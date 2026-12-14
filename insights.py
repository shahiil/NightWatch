"""Compact replay data and quality checks built once per snapshot."""
from collections import Counter
from datetime import datetime, timezone
from contextlib import closing
import json
import sqlite3

from detection import STEP
from pipeline import interval


def record(output, run_id, state, **details):
    if output is None:
        return
    with closing(sqlite3.connect(output / "history.db")) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS events (ts TEXT, run_id TEXT, state TEXT, details TEXT)")
        db.execute("INSERT INTO events VALUES (?,?,?,?)",
                   (datetime.now(timezone.utc).isoformat(), run_id, state, json.dumps(details)))


def vendor_audit(profiles):
    audit = {}
    for vendor, p in profiles.items():
        documented = "ratio" if vendor == "BRAVO" else "percent"
        observed = "uncertain"
        if p["above_one"]:
            observed = "percent"
        elif p["n"] >= 100 and p["maximum"] and p["maximum"] <= 1:
            observed = "likely ratio"
        audit[vendor] = dict(**p, documented=documented, observed=observed,
                             mismatch=observed != "uncertain" and not observed.endswith(documented))
    return audit


class Summary:
    """Workers own disjoint cells. Transfer one byte per slot instead of full readings."""
    def __init__(self):
        self.days = {}
        self.traffic = Counter()
        self.available = self.observed = 0
        self.resets = []
        self.retired = Counter()

    def add(self, cell, day, slot, sec, volume, reset, stamp, retirement, ts):
        self.traffic[cell] += volume
        if reset:
            self.resets.append((stamp, cell))
        if retirement and ts >= retirement:
            self.retired[cell] += 1
            return
        key = cell, day
        if key not in self.days:
            self.days[key] = bytearray(b"?" * 288)
        self.days[key][slot] = 68 if sec == 0 else 72  # D or H
        self.available += sec
        self.observed += 1


def prepare(db, report, late, summaries):
    cells = {r["cell_id"]: dict(r) for r in db.execute("SELECT * FROM cells ORDER BY cell_id")}
    timeline = {r["ts"]: dict(r) for r in db.execute("SELECT * FROM timeline ORDER BY ts")}
    first, last = interval(min(timeline)), interval(max(timeline))
    # The assessment covers two UTC days, including any entirely silent slots.
    start = first.replace(hour=0, minute=0)
    n = max(576, (last - start) // STEP + 1)
    times = [(start + i*STEP).isoformat() for i in range(n)]
    slots = {ts: i for i, ts in enumerate(times)}
    states = {}
    for key, cell in cells.items():
        end = interval(cell["decommissioned_at"]) if cell["decommissioned_at"] else None
        count = min(n, max(0, (end-start)//STEP)) if end else n
        states[key] = bytearray(b"?" * count + b"R" * (n-count))
    retired_activity = Counter()
    reset_rows = []
    available = observed = 0
    by_vendor, by_cluster, by_site = Counter(), Counter(), Counter()
    for summary in summaries:
        retired_activity.update(summary.retired)
        reset_rows.extend(summary.resets)
        available += summary.available
        observed += summary.observed
        for (cell, day), values in summary.days.items():
            i = slots[day + "T00:00:00+00:00"]
            stop = states[cell].find(b"R", i, i+288)
            length = stop - i if stop >= 0 else min(288, n-i)
            states[cell][i:i+length] = values[:length]
        for cell, volume in summary.traffic.items():
            info = cells[cell]
            by_vendor[info["vendor"]] += volume
            by_cluster[info["cluster"] or "Unknown"] += volume
            by_site[info["site_id"]] += volume
    for event in report["incidents"]:
        if event["planned"]:
            for key in event["cells"]:
                for i in range((event["start"]-start)//STEP, (event["end"]-start)//STEP):
                    if states[key][i] == ord("D"):
                        states[key][i] = ord("P")
    for event in report["sleeping"]:
        i = (event["start"]-start)//STEP
        states[event["cell"]][i:i+event["count"]] = b"S" * event["count"]
    missing = {}
    for key, values in states.items():
        cells[key]["states"] = values.decode()
        if values.count(b"?"):
            missing[key] = values.count(b"?")
    quality = dict(late=late, duplicates=report["duplicates"], missing=sum(missing.values()),
                   gaps=missing, after_retirement=retired_activity, resets=sorted(reset_rows),
                   invalid_availability=db.execute("SELECT count(*) FROM readings WHERE avail_sec NOT BETWEEN 0 AND 300").fetchone()[0], empty_prb=report["empty_prb"], vendors=vendor_audit(report["prb"]))
    frames = [timeline.get(t, dict(ts=t, traffic_bytes=None, observed=0, down=0, mean_prb=None))
              for t in times]
    return dict(cells=list(cells.values()), timeline=frames, quality=quality,
                traffic=dict(vendors=by_vendor, clusters=by_cluster, top_sites=by_site.most_common(10)),
                availability=round(available / (observed*3), 4) if observed else None)
