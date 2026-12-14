"""Local read-only console API. Simulations never publish a new snapshot."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
from threading import Lock

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, PlainTextResponse, Response
from fastapi.middleware.gzip import GZipMiddleware
from pydantic import BaseModel, Field

from detection import Detector, merge_incidents
from pipeline import interval


class Scenario(BaseModel):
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
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    database = output / "nightwatch.db"
    lock = Lock()
    web = Path(__file__).parent / "web"

    @app.get("/")
    def console():
        return FileResponse(web / "index.html")

    @app.get("/console.js")
    def script():
        return FileResponse(web / "console.js", media_type="text/javascript")

    @app.get("/api/replay")
    def replay():
        with connect(database) as db:
            report, rules, retries = db.execute("SELECT * FROM snapshot").fetchone()
            data = db.execute("SELECT payload FROM replay").fetchone()[0]
        return Response('{"report":'+report+',"rules":'+rules+',"retries":'+str(retries)+
                        ',"replay":'+data+'}', media_type="application/json",
                        headers={"Cache-Control": "no-store"})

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

    @app.get("/api/cells/{cell}")
    def evidence(cell: str):
        with connect(database) as db:
            info = db.execute("SELECT * FROM cells WHERE cell_id=?", (cell,)).fetchone()
            if not info:
                raise HTTPException(404, "Cell not found")
            site = info["site_id"]
            series = rows(db, """SELECT cell_id,ts,traffic_bytes,avail_sec,rrc_conn,prb_pct,reset
                       FROM readings WHERE cell_id IN (SELECT cell_id FROM cells WHERE site_id=?)
                       ORDER BY cell_id,ts""", site)
            return dict(cell=dict(info), series=series,
                        maintenance=rows(db, "SELECT * FROM maintenance WHERE site_id=?", site),
                        windows=rows(db, "SELECT * FROM sleeping WHERE cell_id=?", cell))

    @app.get("/api/handover")
    def download():
        with connect(database) as db:
            report = json.loads(db.execute("SELECT report_json FROM snapshot").fetchone()[0])
            data = json.loads(db.execute("SELECT payload FROM replay").fetchone()[0])
        return PlainTextResponse(handover(report, data), headers={
            "Content-Disposition": 'attachment; filename="NightWatch-handover.md"'})

    @app.post("/api/simulate")
    def simulate(rules: Scenario):
        if not lock.acquire(blocking=False):
            raise HTTPException(409, "A comparison is running")
        try:
            with connect(database) as db:
                original = json.loads(db.execute("SELECT report_json FROM snapshot").fetchone()[0])
                cells = {r["cell_id"]: dict(r) for r in db.execute("SELECT * FROM cells")}
                detector = Detector(cells, rules)
                for row in db.execute("""SELECT cell_id,ts,avail_sec,rrc_conn,traffic_bytes,reset
                                         FROM readings ORDER BY ts,cell_id"""):
                    detector.observe(row[0], interval(row[1]), *row[2:])
                detector.finish()
                incidents = merge_incidents(detector.down, rows(db, "SELECT * FROM maintenance"))
                return dict(before=original["answers"],
                            after={**original["answers"], "A3": sum(not e["planned"] for e in incidents),
                                   "A5": ",".join(sorted({e["cell"] for e in detector.sleep}))},
                            incidents=incidents, sleeping=detector.sleep)
        finally:
            lock.release()

    return app
