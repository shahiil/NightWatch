"""Time local HTTP responses, including gzip transfer and decompression."""
from statistics import median
from time import perf_counter
import httpx

with httpx.Client(base_url="http://127.0.0.1:8000/api/", timeout=60, trust_env=False,
                  headers={"Accept-Encoding": "gzip"}) as client:
    data = client.get("replay").json()
    ids = [c["cell_id"] for c in data["replay"]["cells"]][0:60:3]
    rules = {k:data["rules"][k] for k in ("incident_min_intervals","sleep_min_intervals","sleep_baseline_bytes")}
    for label, paths in [("replay",["replay"]*20), ("distinct",["cells/"+c for c in ids]),
                         ("repeat",["cells/"+ids[0]]*20), ("simulate",["simulate"]*3)]:
        times = []
        for path in paths:
            start = perf_counter()
            r = client.post(path,json=rules) if path=="simulate" else client.get(path)
            times.append((perf_counter()-start)*1000)
            r.raise_for_status()
        print(label, "median ms",round(median(times),2), "first ms",round(times[0],2),flush=True)
