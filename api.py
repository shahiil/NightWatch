"""Local read-only console API. Simulations never publish a new snapshot."""
from contextlib import closing
import json
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from decimal import Decimal
from typing import Literal
import sqlite3
from threading import Lock

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, PlainTextResponse, Response
from fastapi.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, Field

from detection import Detector, merge_incidents
from pipeline import interval


class Scenario(BaseModel):
    traffic_rule: Literal["official", "skip_resets", "skip_gaps"] = "official"
    incident_min_intervals: int = Field(ge=1, le=576)
    sleep_min_intervals: int = Field(ge=1, le=288)
    sleep_baseline_bytes: int = Field(ge=1, le=10**12)


def connect(path):
    if not path.is_file():
        raise HTTPException(503, "Run python main.py process to create the snapshot.")
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    return closing(db)


def rows(db, sql, *args):
    return [dict(r) for r in db.execute(sql, args)]


def handover(report, replay):
    answers = report["answers"]
    quality = replay["quality"]
    frames = replay["timeline"]
    lines = ["# NightWatch shift handover", "",
             f"First and last interval starts {frames[0]['ts']} to {frames[-1]['ts']} (UTC)",
             f"{report['cells']} cells carried {answers['A2']} GB. Mean PRB was {answers['A4']}%.",
             f"Availability across observed active slots was {replay['availability']}%.",
             f"{answers['A3']} unplanned incidents and {len(report['incidents'])-answers['A3']} planned incidents.",
             "", "## Recommended investigations", ""]
    for event in sorted(report["incidents"], key=lambda e: interval(e["end"])-interval(e["start"]), reverse=True):
        if not event["planned"]:
            duration = (interval(event["end"])-interval(event["start"])).total_seconds()//60
            lines.append(f"- Review {event['site']} from {event['start']} for {duration:.0f} min. "
                         + ", ".join(event["cells"]))
    lines.extend(["", "## Sleeping-cell evidence", "",
                  "Check service and user counts for the following fully available zero-traffic windows."])
    for e in report["sleeping"]:
        lines.append(f"- {e['cell']} from {e['start']} for {e['count']*5} min. "
                     f"Previous day {e['yesterday_bytes']/1e9:.2f} GB.")
    lines.extend(["", "## Telemetry", "", f"{quality['missing']} missing active slots, "
                  f"{report['duplicates']} duplicate rows, {report['resets']} resets and "
                  f"{quality['late']} out-of-order rows."])
    for cell, count in sorted(quality["gaps"].items(), key=lambda p: -p[1])[:3]:
        lines.append(f"- Check collector coverage for {cell} ({count} gaps).")
    return "\n".join(lines) + "\n"


def create_app(output=Path("output")):
    app = FastAPI(title="NightWatch")
    app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=1)
    database = output / "nightwatch.db"
    lock = Lock()
    web = Path(__file__).parent / "web"

    @app.get("/")
    def console():
        return FileResponse(web / "index.html")

    @app.get("/console.js")
    def script():
        return FileResponse(web / "console.js", media_type="text/javascript")

    @app.get("/favicon.svg")
    def favicon():
        return FileResponse(web / "favicon.svg", media_type="image/svg+xml")

    def version():
        # Published snapshots are immutable and atomically replaced on each build.
        try:
            stat = database.stat()
        except FileNotFoundError:
            raise HTTPException(503, "Run python main.py process to create the snapshot.")
        return stat.st_ino, stat.st_mtime_ns, stat.st_size

    def encode(payload):
        body = payload.encode()
        return body, 'W/"' + sha256(body).hexdigest() + '"'

    def respond(request, cached):
        body, tag = cached
        headers = {"ETag": tag, "Cache-Control": "private, no-cache", "Vary": "Accept-Encoding"}
        if request.headers.get("if-none-match") == tag:
            return Response(status_code=304, headers=headers)
        return Response(body, media_type="application/json", headers=headers)

    @lru_cache(maxsize=1)
    def replay_payload(generation):
        with connect(database) as db:
            report, rules, retries = db.execute("SELECT * FROM snapshot").fetchone()
            data = db.execute("SELECT payload FROM replay").fetchone()[0]
        return encode('{"report":'+report+',"rules":'+rules+',"retries":'+str(retries)+
                      ',"replay":'+data+'}')

    @app.get("/api/replay")
    def replay(request: Request):
        return respond(request, replay_payload(version()))

    @app.get("/api/change")
    def change():
        path = output / "change.json"
        if path.exists() and database.exists():
            revision = json.loads(path.read_text(encoding="utf-8"))
            if revision["snapshot_ns"] == database.stat().st_mtime_ns:
                return revision
        return None

    @lru_cache(maxsize=1)
    def metrics(generation):
        from analytics_nw import analyse_snapshot
        with connect(database) as db:
            return analyse_snapshot(db)

    @app.get("/api/analytics")
    def analytics():
        return metrics(version())

    @app.get("/api/export/{name}")
    def export_file(name: str):
        from exports_nw import export
        generation = version()
        bundle = json.loads(replay_payload(generation)[0])
        try:
            body, mime = export(name, bundle["report"], bundle["replay"], metrics(generation), change())
        except KeyError:
            raise HTTPException(404, "Unknown or unavailable export")
        if generation != version():
            raise HTTPException(409, "Snapshot refreshed. Retry the download.")
        return Response(body, media_type=mime, headers={
            "Content-Disposition": f'attachment; filename="NightWatch-{name}"'})

    @app.get("/api/history")
    def history():
        path = output / "history.db"
        if not path.exists():
            return []
        with connect(path) as db:
            events = rows(db, "SELECT * FROM events ORDER BY rowid DESC LIMIT 100")
            for e in events:
                e["details"] = json.loads(e["details"])
            return events

    @lru_cache(maxsize=16)
    def cell_payload(generation, cell):
        with connect(database) as db:
            info = db.execute("SELECT * FROM cells WHERE cell_id=?", (cell,)).fetchone()
            if not info:
                raise HTTPException(404, "Cell not found")
            site = info["site_id"]
            series = rows(db, """SELECT cell_id,ts,traffic_bytes,avail_sec,rrc_conn,prb_pct,reset
                       FROM readings WHERE cell_id IN (SELECT cell_id FROM cells WHERE site_id=?)
                       ORDER BY cell_id,ts""", site)
            payload = dict(cell=dict(info), series=series,
                        maintenance=rows(db, "SELECT * FROM maintenance WHERE site_id=?", site),
                        windows=rows(db, "SELECT * FROM sleeping WHERE cell_id=?", cell))

        return encode(json.dumps(payload, separators=(",", ":"), allow_nan=False))

    @app.get("/api/cells/{cell}")
    def evidence(request: Request, cell: str):
        return respond(request, cell_payload(version(), cell))

    @app.get("/api/handover")
    def download():
        with connect(database) as db:
            report = json.loads(db.execute("SELECT report_json FROM snapshot").fetchone()[0])
            data = json.loads(db.execute("SELECT payload FROM replay").fetchone()[0])
        text = handover(report, data)
        revised = change()
        if revised:
            answers = revised["answers"]
            text += ("\n## Collector revision (three consecutive down intervals)\n\n"
                     f"{revised['inserted']} gaps filled and {revised['replaced']} readings replaced. "
                     f"Revised traffic was {answers['A6']} GB with {answers['A7']} unplanned incidents. "
                     "The investigation list above uses the original two-interval rule.\n")
        return PlainTextResponse(text, headers={
            "Content-Disposition": 'attachment; filename="NightWatch-handover.md"'})

    @lru_cache(maxsize=2)
    def excluded_traffic(generation, rule):
        with connect(database) as db:
            if rule == "skip_resets":
                query = "SELECT count(*),coalesce(sum(traffic_bytes),0) FROM readings WHERE reset=1"
            else:
                query = """WITH series AS (
                    SELECT traffic_bytes, unixepoch(ts) AS t,
                    lag(unixepoch(ts)) OVER (PARTITION BY cell_id ORDER BY ts) AS previous
                    FROM readings)
                    SELECT count(*),coalesce(sum(traffic_bytes),0) FROM series WHERE t-previous>300"""
            return tuple(db.execute(query).fetchone())

    @app.post("/api/simulate")
    def simulate(rules: Scenario):
        if not lock.acquire(blocking=False):
            raise HTTPException(409, "A comparison is running")
        try:
            generation = version()
            skipped, excluded = (0, 0) if rules.traffic_rule == "official" else excluded_traffic(
                generation, rules.traffic_rule)
            with connect(database) as db:
                original = json.loads(db.execute("SELECT report_json FROM snapshot").fetchone()[0])
                cells = {r["cell_id"]: dict(r) for r in db.execute("SELECT * FROM cells")}
                detector = Detector(cells, rules)
                if db.execute("SELECT 1 FROM sqlite_master WHERE name='candidates'").fetchone():
                    for cell, ts, baseline in db.execute(
                            "SELECT cell_id,ts,baseline FROM candidates ORDER BY ts,cell_id"):
                        detector.apply_candidate(cell, interval(ts), baseline)
                else:
                    # Snapshots created before candidate indexing still work.
                    for row in db.execute("""SELECT cell_id,ts,avail_sec,rrc_conn,traffic_bytes,reset
                                             FROM readings ORDER BY ts,cell_id"""):
                        detector.observe(row[0], interval(row[1]), *row[2:])
                detector.finish()
                detector.sleep.sort(key=lambda e: (e['cell'], e['start']))
                incidents = merge_incidents(detector.down, rows(db, "SELECT * FROM maintenance"))
                if generation != version():
                    raise HTTPException(409, "Snapshot changed. Run the scenario again.")
                volume = original["total_bytes"] - excluded
                return dict(before=original["answers"], traffic_rule=rules.traffic_rule,
                            excluded_intervals=skipped, excluded_bytes=excluded, total_bytes=volume,
                            after={**original["answers"], "A2": f"{Decimal(volume)/10**9:.2f}",
                                   "A3": sum(not e["planned"] for e in incidents),
                                   "A5": ",".join(sorted({e["cell"] for e in detector.sleep}))},
                            incidents=incidents, sleeping=detector.sleep)
        finally:
            lock.release()

    return app
