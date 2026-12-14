"""Measure fresh CLI processes, checking full reports against a reference."""
import argparse
from uuid import uuid4
import sqlite3
from contextlib import closing
from insights import record
import json
from pathlib import Path
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

import psutil


def trial(script, data, workers, directory, extra):
    cmd = [sys.executable, str(script), "process", "--data", str(data), "--workers", str(workers), *extra]
    peak = 0
    cpu = {}
    start = perf_counter()
    with subprocess.Popen(cmd, cwd=directory, stdout=subprocess.DEVNULL) as proc:
        root = psutil.Process(proc.pid)
        while proc.poll() is None:
            try:
                processes = [root, *root.children(recursive=True)]
                for process in processes:
                    t = process.cpu_times()
                    cpu[process.pid] = t.user + t.system
                peak = max(peak, sum(p.memory_info().rss for p in processes))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
            try:
                proc.wait(timeout=0.05)
            except subprocess.TimeoutExpired:
                pass
        if proc.returncode:
            raise RuntimeError(f"Failed run: {cmd}")
    elapsed = perf_counter() - start
    report = json.loads((Path(directory)/"output/profile.json").read_text())
    with closing(sqlite3.connect(Path(directory)/"output/nightwatch.db")) as db:
        hashes = dict(db.execute("SELECT * FROM inputs"))
    # CPU time is sampled and may miss short-lived processes or their last ticks.
    return report, elapsed, peak/2**20, sum(cpu.values()), hashes


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--script", type=Path, default=Path("main.py"))
    parser.add_argument("--data", type=Path, default=Path("data"))
    parser.add_argument("--workers", type=int, nargs="+", default=[1, 4])
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--history", type=Path, default=Path("output"))
    parser.add_argument("--extra", nargs=argparse.REMAINDER, default=[])
    args = parser.parse_args()
    args.history.mkdir(exist_ok=True, parents=True)
    session = uuid4().hex
    expected_hashes = None
    reference = json.loads(args.reference.read_text()) if args.reference else None
    with TemporaryDirectory() as directory:
        for workers in args.workers:
            times, peaks, cpu_times = [], [], []
            for _ in range(args.repeat):
                report, elapsed, peak, cpu, hashes = trial(args.script.resolve(), args.data.resolve(), workers, directory, args.extra)
                if reference is None:
                    reference = report
                if expected_hashes is None:
                    expected_hashes = hashes
                if hashes != expected_hashes:
                    record(args.history, session, "benchmark failed", reason="Inputs changed")
                    raise ValueError("Inputs changed between benchmark runs")
                if report != reference:
                    record(args.history, session, "benchmark failed", reason="Report changed")
                    raise ValueError("Report differs from reference")
                cpu_times.append(cpu)
                times.append(elapsed)
                peaks.append(peak)
            record(args.history, session, "benchmark", workers=workers,
                   trials=len(times), median_seconds=round(median(times), 3),
                   rows_per_second=round(report["raw"]/median(times)),
                   sampled_peak_mib=round(median(peaks), 1),
                   sampled_cpu_seconds=round(median(cpu_times), 3),
                   cpu_core_equivalents=round(median([c/t for c,t in zip(cpu_times,times)]), 2),
                   feed_sha256=expected_hashes["kpi_5min.csv"])
            print(f"{workers} workers: {median(times):.3f}s, {report['raw']/median(times):,.0f} rows/s, "
                  f"{median(peaks):.1f} MiB sampled peak RSS, times {[round(t,3) for t in times]}", flush=True)
