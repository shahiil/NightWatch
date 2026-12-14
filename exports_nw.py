"""In-memory exports. Dates and hour buckets are always UTC."""
import csv
import io
import json
from datetime import datetime
from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen.canvas import Canvas


def incident_rows(events, prefix):
    for i, e in enumerate(events, 1):
        yield dict(id=f"{prefix}-{i:03}", site=e["site"], start_utc=e["start"], end_utc=e["end"],
                   minutes=duration(e), cell_count=len(e["cells"]), cells=", ".join(e["cells"]),
                   classification="Planned" if e["planned"] else "Unplanned", ticket=e["ticket"])


def duration(e):
    return int((datetime.fromisoformat(e["end"])-datetime.fromisoformat(e["start"])).total_seconds()/60)


def csv_bytes(fields, records):
    buf = io.StringIO(newline="")
    writer = csv.DictWriter(buf, fieldnames=fields.split(), extrasaction="ignore")
    writer.writeheader()
    for row in records:
        writer.writerow({k: "'"+v if isinstance(v,str) and v.lstrip().startswith(("=","+","-","@")) else v
                         for k,v in row.items()})
    return buf.getvalue().encode("utf-8-sig")


def export(name, report, data, metrics, patch):
    if name=="handover.pdf":
        return pdf(report, data, metrics, patch), "application/pdf"
    if name=="answers.json":
        return json.dumps((patch or report)["answers"], indent=2).encode(), "application/json"
    if name=="analytics.json":
        return json.dumps(dict(baseline=report, analytics=metrics, revision=patch)).encode(), "application/json"
    choices = {
        "incidents.csv": ("id site start_utc end_utc minutes cell_count cells classification ticket",
                          incident_rows(report["incidents"], "INC")),
        "sleeping.csv": ("cell start end count yesterday_bytes today_bytes users avail_sec", report["sleeping"]),
        "hourly.csv": ("start slots traffic_bytes", metrics["hourly"]),
        "resets.csv": ("cell ts previous_ts previous current traffic_bytes", metrics["resets"])
    }
    if patch:
        choices["revised.csv"] = (choices["incidents.csv"][0], incident_rows(patch["incidents"], "REV"))
    if name not in choices:
        raise KeyError(name)
    return csv_bytes(*choices[name]), "text/csv"


def pdf(r, data, metrics, patch):
    out = io.BytesIO()
    c = Canvas(out, pagesize=A4)
    c.setTitle("NightWatch | Shift handover")
    ink, teal, grey = "#13283E", "#00766E", "#4C6376"
    def text(x,y,s,size=10,bold=False,color=ink):
        c.setFillColor(HexColor(color))
        c.setFont("Helvetica-Bold" if bold else "Helvetica",size)
        c.drawString(x,y,str(s))
    def date(t):
        return datetime.fromisoformat(t).strftime("%d %b %H:%M")
    def page(title):
        c.setFillColor(HexColor(ink))
        c.rect(0,736,596,106,fill=1,stroke=0)
        text(38,806,"NIGHTWATCH     /     NETWORK OPERATIONS",10,True,"#67E2D3")
        text(38,762,title,25,True,"#FFFFFF")
        text(38,28,"NightWatch    /    All times UTC    /    Decimal GB",9,False,grey)
        text(520,28,f"{c.getPageNumber():02}",10,True,teal)
    def table(y, headers, records, positions, step=20):
        for i,values in enumerate([headers]+records):
            c.setFillColor(HexColor("#DCEDEB" if i==0 else "#F0F5F9" if i%2 else "#FFFFFF"))
            c.rect(38,y-5,520,step,stroke=0,fill=1)
            for x,v in zip(positions,values):
                text(x,y,v,9,i==0,teal if i==0 else ink)
            y-=step
    page("Shift handover")
    frames=data["timeline"]
    text(38,710,f"{date(frames[0]['ts'])} to {date(frames[-1]['ts'])}   /   Last interval start   /   {r['cells']} cells",10,False,grey)
    answers=r["answers"]
    text(38,675,"Network baseline",15,True)
    for x,name,value in [(38,"TRAFFIC",answers["A2"]+" GB"),(222,"UNPLANNED",answers["A3"]),
                         (345,"AVAILABILITY",str(data["availability"])+"%"),(476,"MEAN PRB",str(answers["A4"])+"%")]:
        text(x,650,name,8,True,grey)
        text(x,627,value,15,True,teal)
    text(38,590,"Hourly traffic   /   Original feed",13,True)
    hourly=metrics["hourly"]
    peak=max(hourly,key=lambda h:h["traffic_bytes"] or 0)
    high=peak["traffic_bytes"] or 1
    for i,h in enumerate(hourly):
        width=518/len(hourly)
        c.setFillColor(HexColor(teal if i<24 else "#367FB8"))
        c.rect(38+i*width,490,width*.8,78*(h["traffic_bytes"] or 0)/high,fill=1,stroke=0)
    text(38,473,"Day 1     /     %.2f GB"%(metrics["daily"][0]/1e9),10,True,teal)
    if len(metrics["daily"])>1:
        text(301,473,"Day 2     /     %.2f GB"%(metrics["daily"][1]/1e9),10,True,"#367FB8")
    text(38,451,f"Peak hour began {date(peak['start'])} with {high/1e9:,.2f} GB.")
    text(38,414,"Collector revision",14,True)
    if patch:
        a=patch["answers"]
        text(38,391,f"{a['A6']} GB   /   {a['A7']} unplanned incidents under the three-interval rule",12,True,teal)
        text(38,372,f"{patch['late_rows']} late readings filled {patch['inserted']} gaps and replaced {patch['replaced']} readings.")
    else:
        text(38,391,"No collector revision for this snapshot.")
    text(38,335,"Sleeping-cell investigation   /   Original feed",14,True)
    text(38,313,"Check service on these cells. Each window had full availability, no connected users and zero traffic.",9)
    table(282,["Cell","Start","End","Minutes","Prior day GB"],
          [(e["cell"],date(e["start"]),date(e["end"]),e["count"]*5,f"{e['yesterday_bytes']/1e9:.2f}")
           for e in r["sleeping"][:7]], [45,150,267,383,470])
    if len(r["sleeping"])>7:
        text(38,122,"First seven windows shown. See the sleeping-cell CSV for all windows.",9)
    text(38,97,"Telemetry checks",12,True)
    text(38,76,f"{metrics['coverage']}% coverage   /   {data['quality']['missing']} gaps   /   {r['resets']} counter resets   /   {r['duplicates']} duplicates removed")
    text(38,57,"Review missing readings separately. Availability includes only observed active slots.",9,False,grey)
    c.showPage()
    for title,events,prefix in [("Original incidents",r["incidents"],"INC")]+(
            [("Revised incidents",patch["incidents"],"REV")] if patch else []):
        ordered=sorted(incident_rows(events,prefix), key=lambda e:(e["classification"]=="Planned",-e["minutes"]))
        for index in range(0,len(ordered),30):
            page(title)
            text(38,705,"Investigate the longest unplanned outages first. Ticket IDs mark fully covered maintenance.",10,False,grey)
            table(671,["ID","Site","Start","Min","Cells","Ticket or status"],
                  [(e["id"],e["site"],date(e["start_utc"]),e["minutes"],e["cell_count"],e["ticket"] or "Unplanned")
                   for e in ordered[index:index+30]], [45,115,197,314,376,442],19)
            c.showPage()
    c.save()
    return out.getvalue()
