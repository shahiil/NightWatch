import argparse
from uuid import uuid4
from insights import record, Summary
import json
import sys
from contextlib import nullcontext
from functools import partial
from rules import Rules
from storage import build_snapshot, shard
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from time import perf_counter
from datetime import datetime, timedelta
from decimal import Decimal
from detection import Detector, merge_incidents, prb_percent
from dispatcher import dispatch
from pipeline import interval, clean_readings, rows, traffic


def analyse(records, cells, index, *, rules, folder):
    with shard(folder, index) if folder else nullcontext() as cursor:
        return consume(records, cells, rules, cursor)


def consume(records, cells, rules, cursor):
    detector = Detector(cells, rules)
    prb_sum = Decimal(0)
    previous = {}
    profiles = {}
    count = total = resets = 0
    summary = Summary()
    last_ts = None
    batch = []
    insert = "INSERT INTO readings VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    for row in clean_readings(records, timedelta(minutes=rules.lateness_minutes)):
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
        available, users = int(row["avail_sec"]), int(row["rrc_conn"])
        if not 0 <= available <= 300:
            raise ValueError(f"Invalid availability {available} for {cell} at {ts}")
        if current < 0 or users < 0:
            raise ValueError(f"Invalid KPI for {cell} at {ts}")
        candidate = detector.observe(cell, ts, available, users, volume, reset)
        vendor = cells[cell]["vendor"]
        percent = prb_percent(vendor, row["prb_util"])
        if cursor is not None:
            if ts != last_ts:
                last_ts = ts
                stamp = ts.isoformat()
                day = stamp[:10]
                slot = ts.hour * 12 + ts.minute // 5
            summary.add(cell, day, slot, available, volume, reset, stamp, detector.retired.get(cell), ts)
            if candidate is not None:
                cursor.execute("INSERT INTO candidates VALUES (?,?,?)", (cell, stamp, candidate))
            batch.append((cell, stamp, int(row["ingest_seq"]), current, volume, available, users,
                          float(percent) if percent is not None else None, reset,
                          row["drop_calls"] or None, row["call_attempts"] or None))
            if len(batch) == 512:
                cursor.executemany(insert, batch)
                batch.clear()
        if percent is not None:
            prb_sum += percent
            value = float(row["prb_util"])
            profile = profiles.setdefault(vendor, dict(n=0, above_one=0, maximum=0))
            profile["n"] += 1
            profile["above_one"] += value > 1
            profile["maximum"] = max(profile["maximum"], value)
    if batch:
        cursor.executemany(insert, batch)
    detector.finish()
    return dict(summary=summary, count=count, total=total, resets=resets, profiles=profiles,
                prb_sum=prb_sum, down=detector.down, sleep=detector.sleep)


def process(data, workers, batch_size=2048):
    return run(data, Rules(workers=workers, batch_size=batch_size))


def run(data, rules, output=None):
    if output:
        output.mkdir(exist_ok=True, parents=True)
    run_id = uuid4().hex
    started = perf_counter()
    record(output, run_id, "started", workers=rules.workers)
    try:
        report = execute(data, rules, output, run_id)
    except Exception as error:
        record(output, run_id, "failed", reason=(str(error).strip() or type(error).__name__).splitlines()[-1])
        raise
    seconds = perf_counter() - started
    record(output, run_id, "completed", seconds=round(seconds, 3), workers=rules.workers,
           rows_per_second=round(report["raw"]/seconds))
    return report


def execute(data, rules, output, run_id):
    cells = {r["cell_id"]: r for r in rows(data / "cells.csv", ["cell_id", "site_id", "vendor"])}
    vendors = {key: r["vendor"] for key, r in cells.items()}
    windows = list(rows(data / "maintenance.csv", ["ticket", "site_id", "start_ist", "end_ist"]))
    if not cells:
        raise ValueError("Empty cell inventory")
    for attempt in range(rules.max_retries + 1):
        with TemporaryDirectory(dir=output) if output else nullcontext() as temp:
            folder = Path(temp) if temp else None
            job = partial(analyse, rules=rules, folder=folder)
            try:
                raw, results, late = dispatch(data / "kpi_5min.csv", cells, rules.workers,
                                        rules.batch_size, job)
            except (EOFError, ConnectionError, ChildProcessError) as exc:
                if attempt == rules.max_retries:
                    raise
                record(output, run_id, "retry", attempt=attempt+1, reason=type(exc).__name__)
                print(f"Worker disconnected ({exc}). Restarting feed, retry {attempt+1}.",
                      file=sys.stderr)
                continue
            if raw == 0:
                raise ValueError("Empty KPI feed")
            report = aggregate(raw, results, cells, vendors, windows)
            if output:
                build_snapshot(folder, output / "nightwatch.db", cells, windows, report, rules, attempt, late,
                               [r["summary"] for r in results])
                publish(output / "profile.json", report)
                publish(output / "answers.json", report["answers"])
            return report


def aggregate(raw, results, cells, vendors, windows):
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
    parser.add_argument("command", nargs="?", choices=["process", "serve", "change"], default="process")
    parser.add_argument("--workers", type=int)
    parser.add_argument("--data", type=Path, default=Path("data"))
    parser.add_argument("--batch-size", type=int)
    parser.add_argument("--config", type=Path, default=Path(__file__).with_name("config.json"))
    parser.add_argument("--output", type=Path, default=Path("output"))
    parser.add_argument("--late", type=Path)
    args = parser.parse_args()
    if args.command == "serve":
        import uvicorn
        from api import create_app
        uvicorn.run(create_app(args.output), host="127.0.0.1", port=8000)
        sys.exit()
    start = perf_counter()
    if args.command == "process":
        rules = Rules.load(args.config, workers=args.workers, batch_size=args.batch_size)
        report = run(args.data, rules, args.output)
        print(f"{rules.workers} worker(s), {report['raw'] / (perf_counter()-start):,.0f} rows/s")
    late = args.late or Path("kpi_late.csv")
    if not args.late and not late.exists():
        late = args.data / "kpi_late.csv"
    if args.command == "change" or args.late or (args.data == Path("data") and late.is_file()):
        from change import revision
        report = revision(args.output / "nightwatch.db", late)
        publish(args.output / "change.json", report)
        publish(args.output / "answers.json", report["answers"])
    print(json.dumps(report["answers"], indent=2))
