import argparse
import csv
import json
from concurrent.futures import ProcessPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

from datetime import datetime, timezone
from decimal import Decimal
from detection import Detector, merge_incidents, prb_percent
from pipeline import clean_readings, rows, traffic

FIELDS = "ingest_seq ts cell_id dl_bytes_total prb_util rrc_conn drop_calls call_attempts avail_sec".split()


def partition(data, paths, cells):
    """Spool bounded-memory partitions, keeping each site's arrival order intact."""
    sites = sorted({cell["site_id"] for cell in cells.values()})
    owner = {site: i % len(paths) for i, site in enumerate(sites)}
    count = 0
    with ExitStack() as stack:
        writers = []
        for path in paths:
            stream = stack.enter_context(path.open("w", newline="", encoding="utf-8"))
            writer = csv.DictWriter(stream, FIELDS)
            writer.writeheader()
            writers.append(writer)
        for row in rows(data / "kpi_5min.csv", FIELDS):
            site = cells[row["cell_id"]]["site_id"]
            writers[owner[site]].writerow(row)
            count += 1
    return count


def analyse(path, cells):
    detector = Detector(cells)
    prb_sum = Decimal(0)
    previous = {}
    profiles = {}
    count = total = resets = 0
    for row in clean_readings(rows(path, FIELDS)):
        cell = row["cell_id"]
        current = int(row["dl_bytes_total"])
        last = previous.get(cell)
        volume = traffic(last, current)
        total += volume
        reset = last is not None and current < last
        resets += reset
        previous[cell] = current
        count += 1
        ts = datetime.fromisoformat(row["ts"]).astimezone(timezone.utc)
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


def process(data, workers):
    if workers < 1:
        raise ValueError("At least one worker is required")
    cells = {r["cell_id"]: r for r in rows(data / "cells.csv", ["cell_id", "site_id", "vendor"])}
    vendors = {key: r["vendor"] for key, r in cells.items()}
    windows = list(rows(data / "maintenance.csv", ["ticket", "site_id", "start_ist", "end_ist"]))
    with TemporaryDirectory() as folder:
        paths = [Path(folder) / f"{i}.csv" for i in range(workers)]
        raw = partition(data, paths, cells)
        with ProcessPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(analyse, paths, [cells] * workers))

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


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs="?", choices=["process"], default="process")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--data", type=Path, default=Path("data"))
    args = parser.parse_args()
    start = perf_counter()
    report = process(args.data, args.workers)
    output = Path("output")
    output.mkdir(exist_ok=True)
    for name, obj in [("answers", report["answers"]), ("profile", report)]:
        (output / f"{name}.json").write_text(json.dumps(obj, indent=2, default=datetime.isoformat), encoding="utf-8")
    print(json.dumps(report["answers"], indent=2))
    print(f"{args.workers} worker(s), {report['raw'] / (perf_counter()-start):,.0f} rows/s")
