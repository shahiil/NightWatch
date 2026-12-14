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
