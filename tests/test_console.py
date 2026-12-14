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

    def test_bad_availability_is_reported(self):
        self.feed.write_text(self.feed.read_text().replace(",300", ",301"))
        with self.assertRaisesRegex(RuntimeError, "Invalid availability"):
            run(self.root, Rules(workers=1), self.output)
        event = self.client.get("/api/history").json()[0]
        self.assertIn("Invalid availability", event["details"]["reason"])
        self.assertEqual(self.client.get("/api/replay").status_code, 503)
