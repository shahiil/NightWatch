"""Reconcile the collector backfill without changing the original snapshot."""
from collections import defaultdict
from contextlib import closing
from validation import validate, fingerprint
from decimal import Decimal
import json
import sqlite3

from detection import Detector, merge_incidents
from dispatcher import FIELDS
from pipeline import interval, rows, traffic
from rules import Rules


def revision(database, late):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        original = json.loads(db.execute("SELECT report_json FROM snapshot").fetchone()[0])
        cells = {r["cell_id"]: dict(r) for r in db.execute("SELECT * FROM cells")}
        windows = [dict(r) for r in db.execute("SELECT * FROM maintenance")]
        updates = defaultdict(dict)
        count = 0
        for row in rows(late, FIELDS):
            validate(row)
            count += 1
            cell = row["cell_id"]
            ts = interval(row["ts"])
            seq, counter, avail = (int(row[k]) for k in ("ingest_seq", "dl_bytes_total", "avail_sec"))
            if cell not in cells or not 0 <= avail <= 300 or counter < 0:
                raise ValueError(f"Invalid late row {count} for {cell}")
            old = updates[cell].get(ts)
            if old is None or seq > old[0]:
                updates[cell][ts] = seq, counter, avail
        if not count:
            raise ValueError("Empty late feed")

        detector = Detector(cells, Rules(incident_min_intervals=3))
        # Re-evaluate ALL previously down slots, including isolated ones.
        for cell, ts in db.execute("SELECT cell_id,ts FROM candidates WHERE baseline=0 ORDER BY cell_id,ts"):
            if cell not in updates:
                detector.apply_candidate(cell, interval(ts), 0)

        total = original["total_bytes"]
        inserted = replaced = 0
        for cell, changes in updates.items():
            history = {}
            for ts, seq, counter, avail, volume in db.execute(
                    "SELECT ts,ingest_seq,counter_bytes,avail_sec,traffic_bytes FROM readings "
                    "WHERE cell_id=? ORDER BY ts", (cell,)):
                history[interval(ts)] = seq, counter, avail
                total -= volume
            for ts, incoming in changes.items():
                if ts not in history:
                    inserted += 1
                elif incoming[0] > history[ts][0]:
                    replaced += 1
                else:
                    continue
                history[ts] = incoming
            # Recalculate adjacent deltas too, including resets and first readings.
            previous = None
            for ts, (_, counter, avail) in sorted(history.items()):
                total += traffic(previous, counter)
                previous = counter
                if avail == 0 and (cell not in detector.retired or ts < detector.retired[cell]):
                    detector.apply_candidate(cell, ts, 0)
        detector.finish()
        incidents = merge_incidents(detector.down, windows)
        answers = dict(original["answers"], A6=f"{Decimal(total)/10**9:.2f}",
                       A7=sum(not e["planned"] for e in incidents))
        return dict(answers=answers, late_rows=count, affected_cells=len(updates),
                    inserted=inserted, replaced=replaced, ignored=count-inserted-replaced,
                    total_bytes=total, clean=answers["A1"]+inserted, incidents=incidents,
                    late_sha256=fingerprint(late), snapshot_ns=database.stat().st_mtime_ns)
