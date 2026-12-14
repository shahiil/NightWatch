"""Read-only, snapshot-scoped analytics for the browser and exports."""
import json
from collections import Counter, defaultdict
from datetime import timedelta

from detection import STEP, maintenance_utc
from pipeline import interval


def hours(frames):
    result = []
    for i in range(0, len(frames), 12):
        group = frames[i:i+12]
        values = [f["traffic_bytes"] for f in group if f["traffic_bytes"] is not None]
        result.append(dict(start=group[0]["ts"], slots=len(values),
                           traffic_bytes=sum(values) if values else None))
    return result


def proof(event, states, start, minimum, windows):
    """Recover individual qualifying runs inside a merged half-open interval."""
    a, b = interval(event["start"]), interval(event["end"])
    left, right = (a-start)//STEP, (b-start)//STEP
    spans = []
    for cell in event["cells"]:
        first = None
        for i in range(left, right+1):
            if i < right and states[cell][i] in "DP":
                if first is None:
                    first = i
            elif first is not None:
                if i-first >= minimum:
                    spans.append(dict(cell=cell, start=(start+first*STEP).isoformat(),
                                      end=(start+i*STEP).isoformat(), minutes=(i-first)*5))
                first = None
    spans.sort(key=lambda s: (s["start"], s["cell"]))
    end = None
    for span in spans:
        t = interval(span["start"])
        span["overlap_minutes"] = max(0, (min(end, interval(span["end"]))-t)//timedelta(minutes=1)) if end else 0
        end = max(end or t, interval(span["end"]))
    checks = []
    for w in windows:
        if w["site_id"] == event["site"]:
            x, y = maintenance_utc(w["start_ist"]), maintenance_utc(w["end_ist"])
            match = "Fully covered" if x <= a and b <= y else "Partial overlap" if a < y and x < b else "Outside"
            checks.append(dict(ticket=w["ticket"], start=x.isoformat(), end=y.isoformat(), match=match))
    return dict(spans=spans, windows=checks, minutes=(right-left)*5)


def comparisons(db):
    groups = {"vendor": defaultdict(Counter), "cluster": defaultdict(Counter)}
    for vendor, cluster, size, traffic, seconds, prb, samples in db.execute("""
        SELECT vendor,cluster,count(*),sum(traffic_bytes),sum(avail_sec),
               coalesce(sum(prb_pct),0),count(prb_pct)
        FROM readings JOIN cells USING(cell_id) GROUP BY vendor,cluster"""):
        for field, name in (("vendor", vendor), ("cluster", cluster)):
            groups[field][name or "Unknown"].update(dict(observed=size, traffic_bytes=traffic,
                seconds=seconds, prb=prb, samples=samples))
    return {key: [dict(name=name, observed=v["observed"], traffic_bytes=v["traffic_bytes"],
                       availability=round(v["seconds"]/v["observed"]/3, 3),
                       prb=round(v["prb"]/v["samples"], 2) if v["samples"] else None)
                  for name,v in sorted(group.items(), key=lambda pair: -pair[1]["traffic_bytes"])]
            for key,group in groups.items()}


def analyse_snapshot(db):
    report, config = db.execute("SELECT report_json,rules_json FROM snapshot").fetchone()
    r, rules = json.loads(report), json.loads(config)
    data = json.loads(db.execute("SELECT payload FROM replay").fetchone()[0])
    frames = data["timeline"]
    start = interval(frames[0]["ts"])
    states = {c["cell_id"]: c["states"] for c in data["cells"]}
    windows = [dict(w) for w in db.execute("SELECT * FROM maintenance")]
    evidence = [proof(e, states, start, rules["incident_min_intervals"], windows) for e in r["incidents"]]
    resets = []
    for ts, cell in data["quality"]["resets"]:
        current = db.execute("SELECT counter_bytes,traffic_bytes FROM readings WHERE cell_id=? AND ts=?",
                             (cell, ts)).fetchone()
        prev = db.execute("SELECT ts,counter_bytes FROM readings WHERE cell_id=? AND ts<? ORDER BY ts DESC LIMIT 1",
                          (cell, ts)).fetchone()
        resets.append(dict(cell=cell, ts=ts, previous_ts=prev[0], previous=prev[1],
                           current=current[0], traffic_bytes=current[1]))
    totals = Counter("".join(states.values()))
    expected = sum(totals.values()) - totals["R"]
    observed = expected - totals["?"]
    hourly = hours(frames)
    daily = [sum(f["traffic_bytes"] or 0 for f in frames[i:i+288]) for i in range(0,len(frames),288)]
    groups = comparisons(db)
    checks = {
        "Raw rows reconcile": r["raw"] == r["answers"]["A1"] + r["duplicates"],
        "Coverage reconciles": observed + sum(data["quality"]["after_retirement"].values()) == r["answers"]["A1"],
        "Daily traffic matches counters": sum(daily) == r["total_bytes"],
        "Vendor and cluster totals agree": all(sum(v["traffic_bytes"] for v in g)==r["total_bytes"] for g in groups.values()),
        "Every incident has continuous evidence": all(p["spans"] and p["spans"][0]["start"]==e["start"]
            and max(s["end"] for s in p["spans"])==e["end"]
            and all(s["overlap_minutes"] for s in p["spans"][1:])
            and any(w["match"]=="Fully covered" for w in p["windows"])==e["planned"]
            for p,e in zip(evidence,r["incidents"])),
        "All reset deltas match": len(resets)==r["resets"] and all(v["previous"]>v["current"]==v["traffic_bytes"] for v in resets)
    }
    return dict(hourly=hourly, daily=daily, groups=groups, evidence=evidence, resets=resets,
                coverage=round(observed*100/expected,3) if expected else None,
                healthy_pct=round(totals["H"]*100/observed,3) if observed else None,
                checks=checks, fingerprints=dict(db.execute("SELECT name,sha256 FROM inputs")))
