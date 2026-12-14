import tempfile
from pathlib import Path
from unittest import TestCase

from fastapi.testclient import TestClient
from api import create_app
from dispatcher import FIELDS
from main import run
from rules import Rules


class ConsoleTests(TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.output = self.root / "output"
        (self.root/"cells.csv").write_text("cell_id,site_id,vendor,decommissioned_at\n"
            "A,S,ALPHA,\nB,S,BRAVO,2026-12-07T00:05:00Z\n")
        (self.root/"maintenance.csv").write_text("ticket,site_id,start_ist,end_ist\n")
        self.feed = self.root/"kpi_5min.csv"
        self.feed.write_text(",".join(FIELDS)+"\n"
            "1,2026-12-07T00:00:00Z,A,4,14,0,0,0,0\n"
            "2,2026-12-07T00:05:00Z,A,5,12,0,0,0,0\n"
            "3,2026-12-07T00:00:00Z,A,3,14,0,0,0,0\n"
            "4,2026-12-07T00:05:00Z,B,9,25,1,0,1,300\n")
        self.client = TestClient(create_app(self.output))

    def test_favicon(self):
        response = self.client.get("/favicon.svg")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "image/svg+xml")
        self.assertIn(b"<svg", response.content)

    def test_replay_and_simulation(self):
        run(self.root, Rules(workers=1), self.output)
        baseline = self.client.get("/api/replay").json()
        replay = baseline["replay"]
        self.assertEqual(len(replay["timeline"]), 576)
        self.assertEqual(replay["quality"]["missing"], 575)
        self.assertEqual(replay["quality"]["after_retirement"], {"B": 1})
        self.assertEqual(replay["quality"]["late"], 1)
        self.assertEqual(replay["cells"][0]["states"][:3], "DD?")
        self.assertEqual(replay["cells"][1]["states"][:2], "?R")
        self.assertEqual(len(self.client.get("/api/cells/A").json()["series"]), 3)
        self.assertEqual(self.client.get("/api/cells/nope").status_code, 404)
        self.assertIn("1 unplanned", self.client.get("/api/handover").text)
        result = self.client.post("/api/simulate", json=dict(incident_min_intervals=3,
            sleep_min_intervals=6, sleep_baseline_bytes=10000000)).json()
        self.assertEqual(result["before"]["A3"], 1)
        self.assertEqual(result["after"]["A3"], 0)
        self.assertEqual(self.client.get("/api/replay").json(), baseline)
        self.assertEqual(self.client.post("/api/simulate", json={}).status_code, 422)

    def test_analytics_and_exports(self):
        run(self.root, Rules(workers=1), self.output)
        info = self.client.get("/api/analytics").json()
        self.assertTrue(all(info["checks"].values()))
        self.assertEqual(len(info["hourly"]), 48)
        self.assertEqual(info["daily"], [2, 0])
        self.assertEqual(info["evidence"][0]["minutes"], 10)
        for name in ["incidents.csv", "sleeping.csv", "hourly.csv", "resets.csv",
                     "answers.json", "analytics.json", "handover.pdf"]:
            response = self.client.get("/api/export/" + name)
            self.assertEqual(response.status_code, 200)
            self.assertIn("attachment", response.headers["content-disposition"])
            if name.endswith(".pdf"):
                self.assertTrue(response.content.startswith(b"%PDF"))
        self.assertEqual(self.client.get("/api/export/revised.csv").status_code, 404)

    def test_traffic_simulation_is_isolated(self):
        with self.feed.open("a") as f:
            f.write("5,2026-12-07T00:10:00Z,A,2,14,0,0,0,300\n"
                    "6,2026-12-07T00:20:00Z,A,100000002,14,0,0,0,300\n")
        run(self.root, Rules(workers=1), self.output)
        baseline = self.client.get("/api/replay").json()
        settings = dict(incident_min_intervals=2, sleep_min_intervals=6, sleep_baseline_bytes=1)
        for rule, removed in [("official",0),("skip_resets",2),("skip_gaps",100000000)]:
            sim = self.client.post("/api/simulate", json=dict(settings, traffic_rule=rule)).json()
            self.assertEqual(sim["excluded_bytes"], removed)
            self.assertEqual(sim["total_bytes"], baseline["report"]["total_bytes"] - removed)
        self.assertEqual(self.client.get("/api/replay").json(), baseline)

    def test_bad_availability_is_reported(self):
        self.feed.write_text(self.feed.read_text().replace(",300", ",301"))
        with self.assertRaisesRegex(RuntimeError, "Invalid availability"):
            run(self.root, Rules(workers=1), self.output)
        event = self.client.get("/api/history").json()[0]
        self.assertIn("Invalid availability", event["details"]["reason"])
        self.assertEqual(self.client.get("/api/replay").status_code, 503)
    def test_revalidation_after_atomic_refresh(self):
        run(self.root, Rules(workers=1), self.output)
        paths = ["/api/replay", "/api/cells/A"]
        tags = {}
        for path in paths:
            response = self.client.get(path)
            tags[path] = {"If-None-Match": response.headers["ETag"]}
            cached = self.client.get(path, headers=tags[path])
            self.assertEqual((cached.status_code, cached.content), (304, b""))
        self.feed.write_text(self.feed.read_text().replace("A,5,12", "A,9,12"))
        run(self.root, Rules(workers=1), self.output)
        for path in paths:
            fresh = self.client.get(path, headers=tags[path])
            self.assertEqual(fresh.status_code, 200)
            self.assertNotEqual(fresh.headers["ETag"], tags[path]["If-None-Match"])
        self.assertEqual(self.client.get(paths[0]).json()["report"]["total_bytes"], 6)

    def test_simulation_keeps_subthreshold_slots_and_breaks_on_gaps(self):
        lines = [",".join(FIELDS)]
        for day, volumes in [(7, [1, 5, 8, 15, 19]), (8, [20]*5)]:
            for i, counter in enumerate(volumes):
                lines.append(f"{len(lines)},2026-12-{day:02}T00:{i*5:02}:00Z,A,{counter},14,0,0,0,300")
        self.feed.write_text("\n".join(lines))
        run(self.root, Rules(workers=1), self.output)
        for threshold, counts in [(3, [4]), (4, [1, 2]), (8, [])]:
            result = self.client.post("/api/simulate", json=dict(incident_min_intervals=1,
                sleep_min_intervals=1, sleep_baseline_bytes=threshold)).json()
            self.assertEqual([e["count"] for e in result["sleeping"]], counts)

    def test_backfill_winners_gaps_and_threshold(self):
        from change import revision
        run(self.root, Rules(workers=1), self.output)
        database = self.output / "nightwatch.db"
        initial = database.read_bytes()
        self.feed.unlink()  # Backfill must work without the feed.
        late = self.root/"late.csv"
        late.write_text(",".join(FIELDS)+"\n"
            "9,2026-12-07T00:05:00Z,A,2,14,0,0,0,0\n"
            "4,2026-12-07T00:05:00Z,A,90,14,0,0,0,300\n"
            "1,2026-12-07T00:00:00Z,A,0,14,0,0,0,300\n"
            "10,2026-12-07T00:10:00Z,A,7,14,0,0,0,0\n")
        result = revision(database, late)
        self.assertEqual((result["inserted"],result["replaced"],result["ignored"]), (1,1,2))
        self.assertEqual(result["total_bytes"], 7)
        self.assertEqual(result["answers"]["A7"], 1)
        self.assertEqual(result, revision(database, late))
        from main import publish
        publish(self.output/"change.json", result)
        self.assertEqual(self.client.get("/api/change").json()["answers"], result["answers"])
        self.assertIn("Collector revision", self.client.get("/api/handover").text)
        from verify import verify
        publish(self.output/"answers.json", result["answers"])
        self.assertTrue(all(verify(self.output, late).values()))
        publish(self.output/"answers.json", dict(result["answers"], A7=999))
        self.assertFalse(verify(self.output, late)["Revised incidents"])
        publish(self.output/"change.json", dict(result, snapshot_ns=0))
        self.assertIsNone(self.client.get("/api/change").json())
        self.assertEqual(initial, database.read_bytes())
        late.write_text(late.read_text().replace("7,14,0,0,0,0", "7,14,0,0,0,300"))
        revised = revision(database, late)
        self.assertEqual((revised["answers"]["A3"],revised["answers"]["A7"]), (1,0))
    def test_stalled_worker_recovery(self):
        import sqlite3
        from contextlib import closing
        from unittest.mock import patch
        from dispatcher import dispatch
        from validation import fingerprint

        attempts = []
        def freeze_once(path, cells, workers, size, job, timeout):
            attempts.append(1)
            if len(attempts) == 1:
                return dispatch(path, cells, workers, size, freeze, timeout=1)
            return dispatch(path, cells, workers, size, job, timeout=timeout)

        with patch("main.dispatch", side_effect=freeze_once):
            run(self.root, Rules(workers=1), self.output)
        events = self.client.get("/api/history").json()
        self.assertEqual([e["state"] for e in events], ["completed", "retry", "started"])
        self.assertIn("stalled", events[1]["details"]["reason"])
        with closing(sqlite3.connect(self.output/"nightwatch.db")) as db:
            saved = dict(db.execute("SELECT * FROM inputs"))
            self.assertEqual(saved["kpi_5min.csv"], fingerprint(self.feed))

    def test_duplicate_inventory(self):
        inventory = self.root/"cells.csv"
        with inventory.open("a") as stream:
            stream.write("A,S,ALPHA,\n")
        with self.assertRaisesRegex(ValueError, "duplicate inventory"):
            run(self.root, Rules(workers=1), self.output)


def freeze(records, cells, index):
    from time import sleep
    sleep(60)
