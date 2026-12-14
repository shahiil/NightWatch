import argparse
import json
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import perf_counter
from datetime import datetime
from decimal import Decimal
from detection import Detector, merge_incidents, prb_percent
from dispatcher import dispatch
from pipeline import interval, clean_readings, rows, traffic


def analyse(records, cells):
    detector = Detector(cells)
    prb_sum = Decimal(0)
    previous = {}
    profiles = {}
    count = total = resets = 0
    for row in clean_readings(records):
        cell = row["cell_id"]
        current = int(row["dl_bytes_total"])
        last = previous.get(cell)
        volume = traffic(last, current)
        total += volume
        reset = last is not None and current < last
        resets += reset
        previous[cell] = current
        count += 1
        ts = interval(row["ts"])
        detector.observe(cell, ts, int(row["avail_sec"]), int(row["rrc_conn"]),
                         volume, reset)
        vendor = cells[cell]["vendor"]
        percent = prb_percent(vendor, row["prb_util"])
        if percent is not None:
            prb_sum += percent
            value = float(row["prb_util"])
            profile = profiles.setdefault(vendor, dict(n=0, above_one=0, maximum=0))
            profile["n"] += 1
            profile["above_one"] += value > 1
            profile["maximum"] = max(profile["maximum"], value)
    detector.finish()
    return dict(count=count, total=total, resets=resets, profiles=profiles,
                prb_sum=prb_sum, down=detector.down, sleep=detector.sleep)


def process(data, workers, batch_size=2048):
    if workers < 1:
        raise ValueError("At least one worker is required")
    cells = {r["cell_id"]: r for r in rows(data / "cells.csv", ["cell_id", "site_id", "vendor"])}
    vendors = {key: r["vendor"] for key, r in cells.items()}
    windows = list(rows(data / "maintenance.csv", ["ticket", "site_id", "start_ist", "end_ist"]))
    raw, results = dispatch(data / "kpi_5min.csv", cells, workers, batch_size, analyse)
    clean = sum(item["count"] for item in results)
    total = sum(item["total"] for item in results)
    profiles = {}
    for vendor in sorted(set(vendors.values())):
        parts = [item["profiles"][vendor] for item in results if vendor in item["profiles"]]
        profiles[vendor] = dict(n=sum(p["n"] for p in parts),
                                above_one=sum(p["above_one"] for p in parts),
                                maximum=max((p["maximum"] for p in parts), default=None))
    incidents = merge_incidents([run for r in results for run in r["down"]], windows)
    evidence = sorted((e for r in results for e in r["sleep"]), key=lambda e: (e["cell"], e["start"]))
    n = sum(p["n"] for p in profiles.values())
    mean = sum(r["prb_sum"] for r in results) / n if n else None
    answers = {"A1": clean, "A2": f"{total / 1_000_000_000:.2f}",
               "A3": sum(not event["planned"] for event in incidents),
               "A4": f"{mean:.2f}" if n else None,
               "A5": ",".join(sorted({e["cell"] for e in evidence}))}
    return dict(answers=answers, incidents=incidents, sleeping=evidence, empty_prb=clean-n,
                cells=len(cells), windows=len(windows), raw=raw, duplicates=raw-clean,
                total_bytes=total, resets=sum(item["resets"] for item in results), prb=profiles)


def publish(path, obj):
    """Readers see either the previous complete file or the new complete file."""
    payload = json.dumps(obj, indent=2, default=datetime.isoformat)
    temp = NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False)
    staging = Path(temp.name)
    try:
        with temp:
            temp.write(payload)
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs="?", choices=["process"], default="process")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--data", type=Path, default=Path("data"))
    parser.add_argument("--batch-size", type=int, default=2048)
    args = parser.parse_args()
    start = perf_counter()
    report = process(args.data, args.workers, args.batch_size)
    output = Path("output")
    output.mkdir(exist_ok=True)
    for name, obj in [("answers", report["answers"]), ("profile", report)]:
        publish(output / f"{name}.json", obj)
    print(json.dumps(report["answers"], indent=2))
    print(f"{args.workers} worker(s), {report['raw'] / (perf_counter()-start):,.0f} rows/s")
