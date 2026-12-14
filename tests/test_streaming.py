import json
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from dispatcher import FIELDS, receive_batches, routed_records
from main import process, publish


class StreamingTests(TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.data = Path(folder.name)
        (self.data / "cells.csv").write_text("cell_id,site_id,vendor\nA,S,ALPHA\nB,T,CHARLIE\n")
        (self.data / "maintenance.csv").write_text("ticket,site_id,start_ist,end_ist\n")
        self.feed = self.data / "kpi_5min.csv"
        self.sample = (",".join(FIELDS) + "\n"
                       '1,2026-12-07T00:00:00Z,"A",20,11,0,0,0,300\n'
                       '2,2026-12-07T00:05:00Z,B,40,0.25,0,0,0,300\n'
                       '3,2026-12-07T00:05:00Z,A,50,12,0,0,0,300\n'
                       '4,2026-12-07T00:00:00Z,A,30,14,0,0,0,300\n')
        self.feed.write_text(self.sample)

    def test_same_report_across_batch_and_worker_boundaries(self):
        report = process(self.data, 1, 1)
        self.assertEqual(report, process(self.data, 4, 3))
        self.assertEqual(report["total_bytes"], 20)
        self.assertEqual(report["answers"]["A4"], "17.00")
        self.assertEqual(report["duplicates"], 1)

    def test_reordered_columns(self):
        header = FIELDS.copy()
        header[0], header[2] = header[2], header[0]
        records = routed_records(StringIO("A,t,12,100,1,0,0,0,300\n"), header)
        cell, values = next(records)
        self.assertEqual(cell, "A")
        self.assertEqual(next(receive_batches([[values]]))["ingest_seq"], "12")

    def test_bad_worker_input_fails_run(self):
        self.feed.write_text(self.sample.replace("0.25", "1.25"))
        with self.assertRaisesRegex(RuntimeError, "Invalid PRB"):
            process(self.data, 2, 1)

    def test_failed_publish_preserves_last_report(self):
        path = self.data / "report.json"
        publish(path, {"version": 1})
        with patch.object(Path, "replace", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                publish(path, {"version": 2})
        self.assertEqual(json.loads(path.read_text()), {"version": 1})

    def test_recovery_and_snapshot_integrity(self):
        from contextlib import closing
        import sqlite3
        from dispatcher import dispatch
        from main import run
        from rules import Rules

        output = self.data / "output"
        database = output / "nightwatch.db"
        rules = Rules(workers=2, batch_size=1)
        attempts = []

        def disconnect_once(path, cells, workers, size, job, timeout):
            attempts.append(1)
            if len(attempts) == 1:
                return dispatch(path, cells, workers, size, disconnect)
            return dispatch(path, cells, workers, size, job)

        with patch("main.dispatch", side_effect=disconnect_once):
            report = run(self.data, rules, output)
        self.assertEqual(len(attempts), 2)
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("SELECT retries FROM snapshot").fetchone(), (1,))
            self.assertEqual(db.execute("SELECT sum(observed),sum(traffic_bytes) FROM timeline").fetchone(),
                             (report["answers"]["A1"], 20))
            self.assertEqual(db.execute("SELECT count(*) FROM readings").fetchone(), (3,))
        from api import create_app
        from fastapi.testclient import TestClient
        client = TestClient(create_app(output))
        self.assertEqual([e["state"] for e in client.get("/api/history").json()],
                         ["completed", "retry", "started"])
        saved = database.read_bytes()
        self.feed.write_text(self.sample.replace("0.25", "2"))
        with patch("main.dispatch", wraps=dispatch) as calls:
            with self.assertRaisesRegex(RuntimeError, "Invalid PRB"):
                run(self.data, rules, output)
            self.assertEqual(calls.call_count, 1)
        self.assertEqual(database.read_bytes(), saved)
        self.assertEqual(client.get("/api/history").json()[0]["state"], "failed")
        self.assertEqual(client.get("/api/replay").json()["report"]["answers"], report["answers"])

    def test_config_overrides_and_invalid_settings(self):
        from rules import Rules
        config = self.data / "rules.json"
        config.write_text('{"workers": 3, "incident_min_intervals": 3}')
        rules = Rules.load(config, workers=1)
        self.assertEqual((rules.workers, rules.incident_min_intervals), (1, 3))
        with self.assertRaises(ValueError):
            Rules(batch_size=0)
        with self.assertRaises(ValueError):
            Rules(workers=True)

    def test_config_changes_incident_threshold(self):
        from main import run
        from rules import Rules
        self.feed.write_text(self.sample.replace(",300", ",0"))
        self.assertEqual(run(self.data, Rules(workers=1))["answers"]["A3"], 1)
        self.assertEqual(run(self.data, Rules(workers=1, incident_min_intervals=3))["answers"]["A3"], 0)


def disconnect(records, cells, index):
    # Exit this test child before it can reply to the parent.
    raise SystemExit(1)
