from datetime import datetime, timezone
from decimal import Decimal
from unittest import TestCase

from detection import DAY, STEP, Detector, merge_incidents, prb_percent

T = datetime(2026, 12, 7, tzinfo=timezone.utc)
WINDOW = dict(site_id="S", ticket="T", start_ist="2026-12-07 05:30", end_ist="2026-12-07 05:45")


class DetectionTests(TestCase):
    def test_gap_and_single_down(self):
        d = Detector({"A": {"site_id": "S"}})
        for i in [0, 2, 3]:
            d.observe("A", T + i*STEP, 0, 0, 0, False)
        d.finish()
        self.assertEqual(d.down, [("S", T + 2*STEP, T + 4*STEP, "A")])

    def test_merge_overlap_but_keep_touching_and_other_sites_separate(self):
        runs = [("S", T, T+2*STEP, "A"), ("S", T+STEP, T+3*STEP, "B"),
                ("S", T+3*STEP, T+5*STEP, "C"), ("X", T, T+2*STEP, "D")]
        events = merge_incidents(runs, [WINDOW])
        self.assertEqual([e["ticket"] for e in events], ["T", None, None])
        self.assertEqual(events[0]["cells"], ["A", "B"])

    def test_partial_maintenance_after_merge(self):
        runs = [("S", T, T+3*STEP, "A"), ("S", T+2*STEP, T+4*STEP, "B")]
        self.assertFalse(merge_incidents(runs, [WINDOW])[0]["planned"])

    def test_vendor_scale_and_blank(self):
        self.assertEqual(prb_percent("CHARLIE", "0.125"), Decimal("12.5"))
        self.assertEqual(prb_percent("BRAVO", "0.5"), Decimal("0.5"))
        self.assertIsNone(prb_percent("ALPHA", " "))

    def test_sleep_requires_busy_baseline_and_continuous_service(self):
        for case in ["sleep", "quiet", "gap", "reset", "retired", "down", "users"]:
            with self.subTest(case=case):
                retirement = (T+DAY+4*STEP).isoformat() if case == "retired" else ""
                d = Detector({"A": dict(site_id="S", decommissioned_at=retirement)})
                for day in (T, T+DAY):
                    for i in range(7):
                        today = day != T
                        if today and i == 3 and case == "gap":
                            continue
                        volume = 0 if today or case == "quiet" else 20_000_000
                        d.observe("A", day+i*STEP, 0 if case == "down" else 300,
                                  int(case == "users"), volume, case == "reset" and i == 3)
                d.finish()
                self.assertEqual(len(d.sleep), int(case == "sleep"))
                if d.sleep:
                    self.assertEqual(d.sleep[0]["yesterday_bytes"], 120_000_000)
