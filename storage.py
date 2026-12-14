"""Private worker databases are disposable. Only a verified build can go live."""
import json
from insights import prepare
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime
from time import sleep

COLUMNS = """
    cell_id TEXT NOT NULL, ts TEXT NOT NULL, ingest_seq INTEGER NOT NULL,
    counter_bytes INTEGER NOT NULL, traffic_bytes INTEGER NOT NULL,
    avail_sec INTEGER NOT NULL CHECK(avail_sec BETWEEN 0 AND 300),
    rrc_conn INTEGER NOT NULL, prb_pct REAL, reset INTEGER NOT NULL,
    drop_calls INTEGER, call_attempts INTEGER
"""


def create_tables(db):
    db.execute(f"CREATE TABLE readings ({COLUMNS})")
    db.execute("CREATE TABLE candidates(cell_id TEXT, ts TEXT, baseline INTEGER)")


@contextmanager
def shard(folder, index):
    with closing(sqlite3.connect(folder / f"{index}.db")) as db, db:
        # Disposable scratch files are rebuilt from the feed after any failure.
        db.execute("PRAGMA journal_mode=OFF")
        db.execute("PRAGMA synchronous=OFF")
        create_tables(db)
        yield db.cursor()


def build_snapshot(folder, destination, cells, windows, report, rules, retries, late, summaries, hashes):
    staged = folder / "snapshot.db"
    with closing(sqlite3.connect(staged)) as db:
        db.execute("PRAGMA cache_size=-16384")
        create_tables(db)
        for index in range(rules.workers):
            db.execute("ATTACH DATABASE ? AS part", (str(folder / f"{index}.db"),))
            with db:
                db.execute("INSERT INTO readings SELECT * FROM part.readings")
                db.execute("INSERT INTO candidates SELECT * FROM part.candidates")
            db.execute("DETACH DATABASE part")

        db.executescript("""
            BEGIN;
            CREATE UNIQUE INDEX by_cell ON readings(cell_id, ts);
            CREATE INDEX by_time ON readings(ts, cell_id);
            CREATE TABLE cells(cell_id TEXT PRIMARY KEY, site_id, cluster, vendor,
                               band_mhz INTEGER, status, decommissioned_at);
            CREATE TABLE maintenance(ticket, site_id, activity, start_ist, end_ist);
            CREATE TABLE incidents(site_id, start_utc, end_utc, planned INTEGER, ticket, cells_json);
            CREATE TABLE sleeping(cell_id, start_utc, end_utc, intervals INTEGER, yesterday_bytes INTEGER);
            CREATE TABLE timeline AS
              SELECT ts, sum(traffic_bytes) AS traffic_bytes, count(*) AS observed,
                     sum(avail_sec=0) AS down, avg(prb_pct) AS mean_prb
              FROM readings GROUP BY ts;
            CREATE TABLE snapshot(report_json TEXT, rules_json TEXT, retries INTEGER);
        """)
        with db:
            for table, records, fields in [
                ("cells", cells.values(), "cell_id site_id cluster vendor band_mhz status decommissioned_at"),
                ("maintenance", windows, "ticket site_id activity start_ist end_ist"),
            ]:
                keys = fields.split()
                params = ",".join("?" for _ in keys)
                db.executemany(f"INSERT INTO {table} VALUES ({params})",
                               ([r.get(k) or None for k in keys] for r in records))
            db.executemany("INSERT INTO incidents VALUES (?,?,?,?,?,?)", (
                (r["site"], r["start"].isoformat(), r["end"].isoformat(), r["planned"],
                 r["ticket"], json.dumps(r["cells"])) for r in report["incidents"]))
            db.executemany("INSERT INTO sleeping VALUES (?,?,?,?,?)", (
                (r["cell"], r["start"].isoformat(), r["end"].isoformat(), r["count"],
                 r["yesterday_bytes"]) for r in report["sleeping"]))
            db.execute("INSERT INTO snapshot VALUES (?,?,?)",
                       (json.dumps(report, default=datetime.isoformat), json.dumps(vars(rules)), retries))
        totals = db.execute("SELECT count(*), coalesce(sum(traffic_bytes),0), "
                            "coalesce(sum(reset),0) FROM readings").fetchone()
        if totals != (report["answers"]["A1"], report["total_bytes"], report["resets"]):
            raise ValueError("Stored readings disagree with the pipeline report")
        db.row_factory = sqlite3.Row
        replay = prepare(db, report, late, summaries)
        db.row_factory = None
        with db:
            db.execute("CREATE TABLE inputs(name TEXT PRIMARY KEY, sha256 TEXT)")
            db.executemany("INSERT INTO inputs VALUES (?,?)", hashes.items())
            db.execute("CREATE TABLE replay(payload TEXT)")
            db.execute("INSERT INTO replay VALUES (?)", (json.dumps(replay),))
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise ValueError("SQLite integrity check failed")

    # Short-lived readers on Windows can temporarily block a rename.
    for attempt in range(6):
        try:
            staged.replace(destination)
            return
        except PermissionError:
            if attempt == 5:
                raise
            sleep(0.1)
