import argparse
import csv
import json
from concurrent.futures import ProcessPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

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


def analyse(path, vendors):
    previous = {}
    profiles = {}
    count = total = resets = 0
    for row in clean_readings(rows(path, FIELDS)):
        cell = row["cell_id"]
        current = int(row["dl_bytes_total"])
        last = previous.get(cell)
        total += traffic(last, current)
        resets += last is not None and current < last
        previous[cell] = current
        count += 1
        if row["prb_util"].strip():
            value = float(row["prb_util"])
            profile = profiles.setdefault(vendors[cell], dict(n=0, above_one=0, maximum=0))
            profile["n"] += 1
            profile["above_one"] += value > 1
            profile["maximum"] = max(profile["maximum"], value)
    return count, total, resets, profiles


def process(data, workers):
    if workers < 1:
        raise ValueError("At least one worker is required")
    cells = {r["cell_id"]: r for r in rows(data / "cells.csv", ["cell_id", "site_id", "vendor"])}
    vendors = {key: r["vendor"] for key, r in cells.items()}
    windows = list(rows(data / "maintenance.csv", ["site_id", "start_ist", "end_ist"]))
    with TemporaryDirectory() as folder:
        paths = [Path(folder) / f"{i}.csv" for i in range(workers)]
        raw = partition(data, paths, cells)
        with ProcessPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(analyse, paths, [vendors] * workers))

    clean = sum(item[0] for item in results)
    total = sum(item[1] for item in results)
    profiles = {}
    for vendor in sorted(set(vendors.values())):
        parts = [item[3][vendor] for item in results if vendor in item[3]]
        profiles[vendor] = dict(n=sum(p["n"] for p in parts),
                                above_one=sum(p["above_one"] for p in parts),
                                maximum=max((p["maximum"] for p in parts), default=None))
    return dict(answers={"A1": clean, "A2": f"{total / 1_000_000_000:.2f}"},
                cells=len(cells), windows=len(windows), raw=raw, duplicates=raw-clean,
                total_bytes=total, resets=sum(item[2] for item in results), prb=profiles)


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
        (output / f"{name}.json").write_text(json.dumps(obj, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))
    print(f"{args.workers} worker(s), {report['raw'] / (perf_counter()-start):,.0f} rows/s")
