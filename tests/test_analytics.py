from unittest import TestCase
from datetime import datetime, timezone
from analytics_nw import proof, hours
from exports_nw import incident_rows, csv_bytes


class InvestigationTests(TestCase):
    def test_overlap_and_single_slot_exclusion(self):
        start = datetime(2026,12,7,tzinfo=timezone.utc)
        event = dict(site="S", start=start.isoformat(), end=start.replace(minute=25).isoformat(),
                     cells=["S-1","S-2"], planned=True, ticket="OK")
        result = proof(event, {"S-1":"PPPHH","S-2":"PHPPP"}, start, 2,
                       [dict(ticket="OK", site_id="S", start_ist="2026-12-07 05:30",
                             end_ist="2026-12-07 05:55")])
        self.assertEqual([s["minutes"] for s in result["spans"]], [15,15])
        self.assertEqual(result["spans"][1]["overlap_minutes"], 5)
        self.assertEqual(result["minutes"], 25)
        self.assertEqual(result["windows"][0]["match"], "Fully covered")
        entry = next(incident_rows([event], "INC"))
        self.assertEqual(entry["cell_count"], 2)
        self.assertEqual(entry["cells"], "S-1, S-2")

    def test_missing_hour_vs_zero_traffic(self):
        frames = [dict(ts=str(i), traffic_bytes=None if i<12 else 0) for i in range(24)]
        first, second = hours(frames)
        self.assertIsNone(first["traffic_bytes"])
        self.assertEqual(second["traffic_bytes"], 0)

    def test_csv_escapes_spreadsheet_formulas(self):
        self.assertIn(b"'=2+2", csv_bytes("site", [dict(site="=2+2")]))
