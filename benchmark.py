"""Measure fresh CLI processes, checking full reports against a reference."""
import argparse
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
    start = perf_counter()
    with subprocess.Popen(cmd, cwd=directory, stdout=subprocess.DEVNULL) as proc:
        root = psutil.Process(proc.pid)
        while proc.poll() is None:
            try:
                processes = [root, *root.children(recursive=True)]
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
    return report, elapsed, peak/2**20


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--script", type=Path, default=Path("main.py"))
    parser.add_argument("--data", type=Path, default=Path("data"))
    parser.add_argument("--workers", type=int, nargs="+", default=[1, 4])
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--extra", nargs=argparse.REMAINDER, default=[])
    args = parser.parse_args()
    reference = json.loads(args.reference.read_text()) if args.reference else None
    with TemporaryDirectory() as directory:
        for workers in args.workers:
            times, peaks = [], []
            for _ in range(args.repeat):
                report, elapsed, peak = trial(args.script.resolve(), args.data.resolve(), workers, directory, args.extra)
                if reference is None:
                    reference = report
                if report != reference:
                    raise ValueError("Report differs from reference")
                times.append(elapsed)
                peaks.append(peak)
            print(f"{workers} workers: {median(times):.3f}s, {report['raw']/median(times):,.0f} rows/s, "
                  f"{median(peaks):.1f} MiB sampled peak RSS, times {[round(t,3) for t in times]}", flush=True)
