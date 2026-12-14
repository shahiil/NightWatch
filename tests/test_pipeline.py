from unittest import TestCase

from pipeline import clean_readings, traffic


def reading(time, seq, cell="A"):
    return dict(ts=f"2026-12-07T{time}:00Z", ingest_seq=str(seq), cell_id=cell)


class PipelineTests(TestCase):
    def test_boundary_and_numeric_sequence(self):
        rows = [reading("00:00", 9), reading("02:00", 11), reading("00:00", 12),
                reading("00:00", 10), reading("02:05", 13)]
        self.assertEqual(list(clean_readings(rows)), [rows[2], rows[1], rows[4]])

    def test_distinct_cells_and_final_flush(self):
        rows = [reading("01:00", 1), reading("00:00", 2), reading("00:00", 3, "B")]
        self.assertEqual(list(clean_readings(rows)), [rows[1], rows[2], rows[0]])

    def test_excess_lateness_fails(self):
        with self.assertRaises(ValueError):
            list(clean_readings([reading("02:05", 1), reading("00:00", 2)]))

    def test_counter(self):
        self.assertEqual(traffic(None, 100), 0)
        self.assertEqual(traffic(100, 130), 30)
        self.assertEqual(traffic(130, 7), 7)
        self.assertEqual(traffic(7, 7), 0)
