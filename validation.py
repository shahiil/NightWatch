"""CSV input checks shared by the live feed and the late collector file."""
import hashlib
import io
from contextlib import contextmanager
from pipeline import interval, rows
from detection import maintenance_utc


class HashedInput(io.RawIOBase):
    def __init__(self, stream):
        self.stream = stream
        self.digest = hashlib.sha256()

    def readable(self):
        return True

    def readinto(self, buffer):
        size = self.stream.readinto(buffer)
        self.digest.update(memoryview(buffer)[:size])
        return size


@contextmanager
def hashed_csv(path):
    with path.open("rb") as source:
        reader = HashedInput(source)
        with io.TextIOWrapper(io.BufferedReader(reader), encoding="utf-8-sig", newline="") as stream:
            yield stream, reader.digest


def fingerprint(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def inventory(data):
    cells = {}
    for row in rows(data / "cells.csv", ["cell_id", "site_id", "vendor"]):
        cell = row["cell_id"]
        if not cell or not row["site_id"] or cell in cells:
            raise ValueError(f"Missing cell/site or duplicate inventory entry {cell!r}")
        if row["vendor"] not in {"ALPHA", "BRAVO", "CHARLIE"}:
            raise ValueError(f"Unknown vendor for {cell}")
        if row.get("decommissioned_at"):
            interval(row["decommissioned_at"])
        elif row.get("status") == "decommissioned":
            raise ValueError(f"Missing retirement time for {cell}")
        cells[cell] = row
    if not cells:
        raise ValueError("Empty cell inventory")
    windows = list(rows(data / "maintenance.csv", ["ticket", "site_id", "start_ist", "end_ist"]))
    sites = {r["site_id"] for r in cells.values()}
    for w in windows:
        if not w["ticket"] or w["site_id"] not in sites or (
                maintenance_utc(w["start_ist"]) >= maintenance_utc(w["end_ist"])):
            raise ValueError(f"Invalid maintenance window {w['ticket']}")
    return cells, windows


def validate(row):
    try:
        if None in row or any(v is None for v in row.values()):
            raise ValueError("Wrong number of columns")
        if not 0 <= int(row["avail_sec"]) <= 300:
            raise ValueError(f"Invalid availability {row['avail_sec']}")
        for field in ("ingest_seq", "dl_bytes_total", "rrc_conn", "drop_calls", "call_attempts"):
            if row[field] == "" and field in ("drop_calls", "call_attempts"):
                continue
            if int(row[field]) < 0:
                raise ValueError(f"Negative {field}")
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{exc} for {row.get('cell_id')} at {row.get('ts')} (seq {row.get('ingest_seq')})") from exc
    return row
