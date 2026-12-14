"""Independent SQL cross-check of the original and revised saved results."""
import argparse
from contextlib import closing
import csv
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import sqlite3

from validation import fingerprint

# Number consecutive slots into per-cell islands. Merge only true overlaps
# by comparing each start with the furthest end seen so far at its site.
INCIDENTS = """
WITH down AS (
 SELECT cell_id, unixepoch(ts)/300 AS slot,
        unixepoch(ts)/300-row_number() OVER (PARTITION BY cell_id ORDER BY ts) AS grp
 FROM feed JOIN cells USING(cell_id)
 WHERE avail_sec=0 AND (decommissioned_at IS NULL OR unixepoch(ts)<unixepoch(decommissioned_at))
), runs AS (
 SELECT site_id, down.cell_id, min(slot) AS lo, max(slot)+1 AS hi
 FROM down JOIN cells USING(cell_id) GROUP BY down.cell_id,grp HAVING count(*) >= ?
), spans AS (
 SELECT *, max(hi) OVER (PARTITION BY site_id ORDER BY lo,hi,cell_id
                         ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end FROM runs
), grouped AS (
 SELECT *, sum(CASE WHEN prior_end>lo THEN 0 ELSE 1 END)
 OVER (PARTITION BY site_id ORDER BY lo,hi,cell_id) AS event FROM spans
), merged AS (
 SELECT site_id, min(lo)*300 AS a, max(hi)*300 AS b FROM grouped GROUP BY site_id,event
)
SELECT site_id,a,b,exists(SELECT 1 FROM maintenance m WHERE m.site_id=merged.site_id
 AND unixepoch(start_ist,'-330 minutes')<=a AND unixepoch(end_ist,'-330 minutes')>=b)
FROM merged ORDER BY site_id,a
"""


def verify(output, late):
    patch = json.loads((output/"change.json").read_text())
    answers = json.loads((output/"answers.json").read_text())
    database = output/"nightwatch.db"
    with closing(sqlite3.connect(database.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        report, rules = map(json.loads, db.execute("SELECT report_json,rules_json FROM snapshot").fetchone())
        checks = {
            "Snapshot version": database.stat().st_mtime_ns == patch["snapshot_ns"],
            "Late file SHA-256": fingerprint(late) == patch["late_sha256"],
            "Original answers": all(answers.get(k)==v for k,v in report["answers"].items()),
            "Combined answers": answers == patch["answers"]
        }
        db.execute("CREATE TEMP TABLE corrections(cell_id,ts,seq INTEGER,b INTEGER,sec INTEGER, PRIMARY KEY(cell_id,ts))")
        with late.open(encoding="utf-8-sig", newline="") as source:
            for row in csv.DictReader(source):
                ts = datetime.fromisoformat(row["ts"])
                db.execute("""INSERT INTO corrections VALUES (?,datetime(?),?,?,?)
                    ON CONFLICT DO UPDATE SET seq=excluded.seq,b=excluded.b,sec=excluded.sec
                    WHERE excluded.seq>corrections.seq""",
                    (row["cell_id"], ts.isoformat(),row["ingest_seq"],row["dl_bytes_total"],row["avail_sec"]))
        for revised in (False,True):
            db.execute("DROP VIEW IF EXISTS temp.feed")
            if revised:
                db.execute("""CREATE TEMP VIEW feed AS
                  SELECT r.cell_id, r.ts, r.counter_bytes, r.avail_sec FROM readings r
                  WHERE NOT EXISTS (SELECT 1 FROM corrections c WHERE c.cell_id=r.cell_id
                    AND c.ts=datetime(r.ts) AND c.seq>r.ingest_seq)
                  UNION ALL SELECT c.cell_id, strftime('%Y-%m-%dT%H:%M:%S+00:00',c.ts), c.b,c.sec
                  FROM corrections c WHERE NOT EXISTS (SELECT 1 FROM readings r
                    WHERE r.cell_id=c.cell_id AND r.ts=strftime('%Y-%m-%dT%H:%M:%S+00:00',c.ts)
                    AND r.ingest_seq>=c.seq)""")
            else:
                db.execute("CREATE TEMP VIEW feed AS SELECT * FROM readings")
            count, total = db.execute("""WITH counters AS
                (SELECT counter_bytes AS b, lag(counter_bytes) OVER (PARTITION BY cell_id ORDER BY ts) AS prev FROM feed)
                SELECT count(*), sum(CASE WHEN prev IS NULL THEN 0 WHEN b<prev THEN b ELSE b-prev END)
                FROM counters""").fetchone()
            spans = list(db.execute(INCIDENTS,(3 if revised else rules["incident_min_intervals"],)))
            target = patch if revised else report
            label = "Revised" if revised else "Original"
            checks[label+" count"] = count == (patch["clean"] if revised else answers["A1"])
            checks[label+" traffic"] = total == target["total_bytes"] and (
                f"{Decimal(total)/10**9:.2f}" == answers["A6" if revised else "A2"])
            checks[label+" incidents"] = spans == sorted(
                (e["site"],datetime.fromisoformat(e["start"]).timestamp(),
                 datetime.fromisoformat(e["end"]).timestamp(), e["planned"]) for e in target["incidents"]
            ) and sum(not row[3] for row in spans)==answers["A7" if revised else "A3"]
        return checks


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=Path("output"))
    parser.add_argument("--late", type=Path, default=Path("kpi_late.csv"))
    args = parser.parse_args()
    checks = verify(args.output, args.late)
    for name, ok in checks.items():
        print("PASS" if ok else "FAIL", name)
    raise SystemExit(0 if all(checks.values()) else 1)
