"""Stream KPI readings in arrival order and finalise them in event-time order."""
import csv
from functools import lru_cache
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from heapq import heappop, heappush

LATENESS = timedelta(hours=2)


def rows(path, required):
    with path.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        missing = set(required) - set(reader.fieldnames or [])
        if missing:
            raise ValueError(f"{path}: missing columns {sorted(missing)}")
        yield from reader


@lru_cache(maxsize=64)
def interval(value):
    ts = datetime.fromisoformat(value)
    if ts.tzinfo is None or ts.minute % 5 or ts.second or ts.microsecond:
        raise ValueError(f"Invalid interval start {ts}")
    return ts.astimezone(timezone.utc)


def clean_readings(records, lateness=LATENESS):
    """Keep the highest sequence per cell in each unfinalised time bucket."""
    pending = defaultdict(dict)
    times = []
    latest = None
    for row in records:
        ts = interval(row["ts"])
        if latest is None or ts > latest:
            latest = ts
            cutoff = latest - lateness
            # A correction at the lateness boundary can still arrive.
            while times and times[0] < cutoff:
                yield from pending.pop(heappop(times)).values()
        elif ts < cutoff:
            raise ValueError(f"Reading exceeds {lateness} lateness at sequence {row['ingest_seq']}")

        if ts not in pending:
            heappush(times, ts)
        cell = row["cell_id"]
        previous = pending[ts].get(cell)
        if previous is None or int(row["ingest_seq"]) > int(previous["ingest_seq"]):
            pending[ts][cell] = row

    for ts in sorted(times):
        yield from pending[ts].values()


def traffic(previous, current):
    if previous is None:
        return 0
    return current if current < previous else current - previous
