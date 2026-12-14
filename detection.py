"""Detectors consume clean, chronological readings. All times are UTC."""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from rules import Rules

STEP = timedelta(minutes=5)
DAY = timedelta(days=1)
IST = timezone(timedelta(hours=5, minutes=30))


def prb_percent(vendor, raw):
    if not raw.strip():
        return None
    value = Decimal(raw) * (100 if vendor == "CHARLIE" else 1)
    if not 0 <= value <= 100:
        raise ValueError(f"Invalid PRB for {vendor}: {raw}")
    return value


def maintenance_utc(value):
    local = datetime.fromisoformat(value)
    if local.tzinfo is None:
        local = local.replace(tzinfo=IST)
    return local.astimezone(timezone.utc)


def merge_incidents(runs, windows):
    """Merge qualifying half-open cell spans before checking full containment."""
    merged = []
    for site, start, end, cell in sorted(runs):
        if merged and merged[-1]["site"] == site and start < merged[-1]["end"]:
            event = merged[-1]
            event["end"] = max(event["end"], end)
            event["cells"].add(cell)
        else:
            merged.append(dict(site=site, start=start, end=end, cells={cell}))
    for event in merged:
        event["cells"] = sorted(event["cells"])
        event["ticket"] = next((w["ticket"] for w in windows
                                if w["site_id"] == event["site"]
                                and maintenance_utc(w["start_ist"]) <= event["start"]
                                and event["end"] <= maintenance_utc(w["end_ist"])), None)
        event["planned"] = event["ticket"] is not None
    return merged


class Detector:
    def __init__(self, cells, rules=Rules()):
        self.rules = rules
        self.cells = cells
        self.retired = {c: datetime.fromisoformat(r["decommissioned_at"])
                        for c, r in cells.items() if r.get("decommissioned_at")}
        self.history = {}
        self.last = {}
        self.active = {}
        self.down = []
        self.sleep = []

    def observe(self, cell, ts, available, users, volume, reset):
        if cell in self.retired and ts >= self.retired[cell]:
            self.close(cell)
            return

        # One slot per time of day per cell. Check the date in case a day is missing.
        slot = (cell, ts.hour, ts.minute)
        prior_ts, baseline = self.history.get(slot, (None, 0))
        continuous = self.last.get(cell) == ts - STEP and not reset
        self.history[slot] = (ts, volume if continuous and available == 300 else 0)
        self.last[cell] = ts

        # Store every slot that could qualify under any positive threshold.
        candidate = None
        if available == 0:
            candidate = 0
        elif (continuous and available == 300 and volume == 0 and users == 0
              and prior_ts == ts - DAY and baseline > 0):
            candidate = baseline
        self.apply_candidate(cell, ts, candidate)
        return candidate

    def apply_candidate(self, cell, ts, candidate):
        # Missing or skipped slots break runs via the end-time check below.
        kind = None
        if candidate == 0:
            kind = "down"
        elif candidate is not None and candidate >= self.rules.sleep_baseline_bytes:
            kind = "sleep"

        run = self.active.get(cell)
        if run and (run["kind"] != kind or run["end"] != ts):
            self.close(cell)
        if kind:
            run = self.active.setdefault(cell, dict(kind=kind, start=ts, count=0, yesterday_bytes=0))
            run["end"] = ts + STEP
            run["count"] += 1
            if kind == "sleep":
                run["yesterday_bytes"] += candidate

    def close(self, cell):
        run = self.active.pop(cell, None)
        if not run:
            return
        if run["kind"] == "down" and run["count"] >= self.rules.incident_min_intervals:
            self.down.append((self.cells[cell]["site_id"], run["start"], run["end"], cell))
        elif run["kind"] == "sleep" and run["count"] >= self.rules.sleep_min_intervals:
            self.sleep.append(dict(cell=cell, today_bytes=0, users=0, avail_sec=300, **run))

    def finish(self):
        for cell in list(self.active):
            self.close(cell)
