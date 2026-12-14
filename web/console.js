"use strict";
const el = id => document.getElementById(id);
const show = (id, text) => el(id).textContent = text;
const zone=()=>el("zone").value;
const fmt=t=>new Date(Date.parse(t)+(zone()==="IST"?19800000:0)).toISOString().slice(5,16).replace("T"," ");
const gb = bytes => bytes == null ? "unknown" : (bytes/1e9).toFixed(2)+" GB";
const colors = {H:"#3fbb93", D:"#ff6767", P:"#c39cfb", S:"#ffbe59", "?":"#8294ad", R:"#344158"};
const labels = {H:"Available",D:"Down",P:"Planned down",S:"Sleeping", "?":"Missing",R:"Retired"};
async function get(url, options) {
  const res = await fetch(url,options);
  if (!res.ok) throw Error(await res.text());
  return res.json();
}
const error = e => show("notice",e.message);
function plot(canvas, lines, cursor=-1) {
  const c = canvas.getContext("2d"), w=canvas.width, h=canvas.height;
  c.clearRect(0,0,w,h);
  const max = Math.max(1,...lines.flat().filter(x=>x!=null));
  lines.forEach((values,i)=>{
    c.beginPath(); c.strokeStyle=i?"#ffc165":"#60d9ef"; c.lineWidth=2;
    let draw=false;
    values.forEach((v,j)=>{
      if(v==null){draw=false;return}
      const x=(j+.5)*w/values.length, y=h-3-(h-8)*v/max;
      if(draw)c.lineTo(x,y);else c.moveTo(x,y);
      draw=true;
    }); c.stroke();
  });
  if(cursor>=0){c.fillStyle="white";c.fillRect((cursor+.5)*w/lines[0].length,0,2,h)}
}
async function historyLog(){
  show("history",(await get("/api/history")).map(e=>[fmt(e.ts),e.run_id.slice(0,6),e.state,
      ...Object.entries(e.details).map(([k,v])=>k+" "+v)].join(" · ")).join("\n"));
}
async function init(){
  const {report:r,rules,replay:d}=await get("/api/replay");
  const patch=await get("/api/change");
  const metricsRequest=get("/api/analytics");
  const exports={"handover.pdf":"PDF handover","answers.json":"Answers","analytics.json":"Full JSON",
    "incidents.csv":"Incidents","sleeping.csv":"Sleeping cells","hourly.csv":"Hourly","resets.csv":"Resets"};
  if(patch)exports["revised.csv"]="Revised incidents";
  for(const [file,title] of Object.entries(exports)){
    const link=document.createElement("a");link.href="/api/export/"+file;
    link.textContent=title+" ↓";el("downloads").append(link);
  }
  if(patch){
    const a=patch.answers;
    el("revision").hidden=false;
    show("revised",patch.late_rows+" late readings · "+patch.inserted+" gaps filled · "+patch.replaced+
      " replaced · Traffic "+a.A2+" → "+a.A6+" GB · Unplanned incidents "+a.A3+" → "+a.A7+
      " (three consecutive down intervals)");
  }
  const frames=d.timeline, n=frames.length, seek=el("seek"), map=el("map"), chart=el("traffic");
  const slot = t => Math.floor((Date.parse(t)-Date.parse(frames[0].ts))/300000);
  const suspects = [...new Set(r.sleeping.map(e=>e.cell))];
  show("summary",[r.cells+" cells",gb(r.total_bytes),r.answers.A3+" unplanned incidents",
    suspects.length+" sleeping suspects",r.answers.A4+"% mean PRB",d.availability+"% observed availability"].join("   /   "));
  show("criteria","Fully available with zero traffic and users for at least "+rules.sleep_min_intervals*5+
      " min. Each prior-day slot carried at least "+rules.sleep_baseline_bytes/1e6+" MB. Gaps and resets break the comparison.");
  const q=d.quality;
  function quality(){show("quality",[q.duplicates+" duplicates removed · "+q.late+" out-of-order rows · "+q.missing+" missing active slots",
    q.resets.length+" counter resets · "+q.invalid_availability+" invalid availability values in published data · "+q.empty_prb+" empty PRB readings",
    "Post-retirement readings "+JSON.stringify(q.after_retirement),
    ...Object.entries(q.vendors).map(([v,p])=>[v,p.documented+" documented",p.observed+" observed","max "+p.maximum,p.mismatch?"CHECK UNITS":""].join(" · ")),
    "\nResets ("+zone()+")",...q.resets.map(([t,c])=>fmt(t)+"  "+c),"\nMissing slots per cell",
    ...Object.entries(q.gaps).sort((a,b)=>b[1]-a[1]).map(x=>x.join("  "))].join("\n"));
  }
  quality();
  el("refresh").onclick=()=>historyLog().catch(error);
  el("refresh").onclick();
  let previousColumn, selected, timer, visible, background=document.createElement("canvas");
  function stop(){clearInterval(timer);timer=null;show("play","Play")}
  function render(){
    const i=+seek.value,f=frames[i];
    show("clock",fmt(f.ts)+" "+zone());
    show("frame",gb(f.traffic_bytes)+" in 5 min · "+f.observed+" reporting · "+f.down+" down · "+
       d.cells.filter(c=>c.states[i]==="?").length+" missing");
    const active=r.incidents.filter(e=>e.start<=f.ts && f.ts<e.end);
    show("active",active.length?"Active incidents · "+active.map(e=>e.site+(e.planned?" (planned)":"")).join(", "):"No active site incidents");
    plot(chart,[frames.map(f=>f.traffic_bytes)],i);
    const c=map.getContext("2d");
    if(previousColumn == null)c.drawImage(background,0,0);
    else c.drawImage(background,previousColumn,0,1,map.height,previousColumn,0,1,map.height);
    previousColumn=105+2*i;
    c.fillStyle="white";c.fillRect(105+2*i,0,1,map.height);
    if(i===n-1)stop();
  }
  function drawMap(){
    previousColumn=null;
    visible=d.cells.filter(c=>c.cell_id.toLowerCase().includes(el("filter").value.trim().toLowerCase()));
    background.width=map.width=104+2*n;
    background.height=map.height=Math.max(1,visible.length)*19;
    const c=background.getContext("2d"); c.font="15px monospace";
    c.fillStyle="#132133";c.fillRect(0,0,map.width,map.height);
    if(!visible.length){c.fillStyle="white";c.fillText("No matching cells",0,15)}
    visible.forEach((cell,y)=>{
      c.fillStyle="#eef6ff";c.fillText(cell.cell_id,0,y*19+14);
      for(let i=0;i<n;i++){c.fillStyle=colors[cell.states[i]];c.fillRect(104+i*2,y*19,2,17)}
    });render();
  }
  for(const [key,label] of Object.entries(labels)){
    const span=document.createElement("span");span.style.color=colors[key];span.textContent=" ■ ";
    el("legend").append(span,label+" ");
  }
  seek.max=n-1;seek.value=n-1;seek.oninput=render;
  el("filter").oninput=drawMap;
  el("play").onclick=()=>{
    if(timer){stop();return}
    if(+seek.value===n-1)seek.value=0;
    show("play","Pause");render();
    timer=setInterval(()=>{seek.value=+seek.value+1;render()},1000/+el("speed").value);
  };
  el("speed").onchange=()=>{if(timer){stop();el("play").click()}};
  for(const action of ["mousemove","click"])map.addEventListener(action,e=>{
    const cell=visible[Math.floor(e.offsetY*map.height/map.clientHeight/19)];
    if(!cell)return;
    const i=Math.min(n-1,Math.max(0,Math.floor((e.offsetX*map.width/map.clientWidth-104)/2)));
    show("hover",cell.cell_id+" · "+fmt(frames[i].ts)+" "+zone()+" · "+labels[cell.states[i]]);
    if(action==="click"){stop();seek.value=i;render();inspect(cell.cell_id,true).catch(error)}
  });
  function cellButton(id,cell){
    const b=document.createElement("button");b.textContent=cell;
    b.onclick=()=>inspect(cell,true).catch(error);el(id).append(b);
  }
  async function inspect(cell,scroll){
    selected=cell;
    const data=await get("/api/cells/"+encodeURIComponent(cell));
    if(selected!==cell)return;
    show("cell",cell+" · "+data.cell.vendor+" · "+data.cell.cluster);
    const daily=[Array(288).fill(null),Array(288).fill(null)];
    const site=new Map();
    for(const row of data.series){
      const i=slot(row.ts);
      if(!site.has(row.cell_id))site.set(row.cell_id,new Map());
      site.get(row.cell_id).set(i,row);
      if(row.cell_id===cell && i>=0 && i<576)daily[Math.floor(i/288)][i%288]=row.traffic_bytes;
    }
    plot(el("compare"),daily);
    const windows=data.windows.map(w=>[slot(w.start_utc),slot(w.end_utc)]);
    if(!windows.length)windows.push([+seek.value,+seek.value+1]);
    show("evidence",data.windows.length?data.windows.map(w=>fmt(w.start_utc)+"–"+fmt(w.end_utc)+
        " "+zone()+" · "+w.intervals*5+" min · "+gb(w.yesterday_bytes)+" yesterday").join(" / "):"No sleeping window. Showing the selected slot.");
    const rows=[];
    for(const [a,b] of windows){
      rows.push(fmt(frames[a].ts)+" "+zone()+" · same-site comparison");
      for(const [name,series] of site){
        for(const offset of [0,-288]){
          if(a+offset<0)continue;
          const points=Array.from({length:b-a},(_,i)=>series.get(a+i+offset)).filter(Boolean);
          const sum=k=>points.reduce((s,p)=>s+p[k],0);
          rows.push(name+(offset?" prior day":" selected ")+" · "+points.length+"/"+(b-a)+" readings · "+
            (points.length?gb(sum("traffic_bytes"))+" · "+(sum("rrc_conn")/points.length).toFixed(1)+" mean users · "+
            sum("avail_sec")+"/"+points.length*300+" available seconds · "+sum("reset")+" resets":"no data"));
        }
      }
    }
    show("peers",rows.join("\n"));
    if(scroll)el("investigate").scrollIntoView();
  }
  for(const id of suspects)cellButton("suspects",id);
  const list=el("incident");
  let metrics;
  const incidentID=(i,prefix="INC")=>prefix+"-"+String(i+1).padStart(3,"0");
  function labelIncidents(){
    r.incidents.forEach((e,i)=>list.options[i+1].text=incidentID(i)+" · "+fmt(e.start)+" "+zone()+" · "+e.site+" · "+(e.planned?"Planned":"Unplanned"));
  }
  r.incidents.forEach((e,i)=>list.add(new Option(incidentID(i)+" · "+fmt(e.start)+" · "+e.site+" · "+(e.planned?"Planned":"Unplanned"),i)));
  function describeIncident(jump){
    show("proof","");
    const e=r.incidents[list.value];
    if(!e){show("incidentInfo","");el("affected").replaceChildren();return}
    if(jump){stop();seek.value=slot(e.start);render()}
    const proof=metrics?.evidence[list.value];
    if(proof)show("proof",[
      ...proof.spans.map(span=>span.cell+"   "+fmt(span.start)+" to "+fmt(span.end)+"   "+span.minutes+" min"+
        (span.overlap_minutes?" · overlaps earlier coverage by "+span.overlap_minutes+" min":"")),
      "Merged site duration "+proof.minutes+" min",
      ...(proof.windows.length?proof.windows.map(w=>w.ticket+"   "+fmt(w.start)+" to "+fmt(w.end)+" · "+w.match):["No approved window at this site"])
    ].join("\n"));
    show("incidentInfo",fmt(e.start)+" to "+fmt(e.end)+" "+zone()+" · "+(slot(e.end)-slot(e.start))*5+" min · "+(e.ticket||"No fully covering maintenance window"));
    el("affected").replaceChildren();for(const id of e.cells)cellButton("affected",id);
  };
  list.onchange=()=>describeIncident(true);
  if(!r.incidents.length)show("incidentInfo","No incidents");
  list.add(new Option("Select an incident", "", true, true),0);
  list.value="";
  seek.value=0;
  drawMap();
  const form=el("sim");
  for(const name of ["incident_min_intervals","sleep_min_intervals"])form.elements[name].value=rules[name];
  form.elements.baseline.value=rules.sleep_baseline_bytes/1e6;
  form.onsubmit=async e=>{
    e.preventDefault();show("delta","Calculating…");
    const p=Object.fromEntries([...new FormData(form)].map(([k,v])=>[k,k==="traffic_rule"?v:+v]));
    p.sleep_baseline_bytes=Math.round(p.baseline*1e6);delete p.baseline;
    try{
      const result=await get("/api/simulate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(p)});
      show("delta",["Unplanned incidents   "+result.before.A3+" → "+result.after.A3,
        "Suspects before   "+(result.before.A5||"none"),"Suspects after    "+(result.after.A5||"none"),
        "Traffic   "+result.before.A2+" GB to "+result.after.A2+" GB",
        result.excluded_intervals+" intervals excluded from traffic only ("+gb(result.excluded_bytes)+"). Saved answers unchanged."].join("\n"));
    }catch(e){show("delta",e.message)}
  };
  el("body").hidden=false;show("notice","");
  if(suspects.length)inspect(suspects[0],false).catch(error);
  const search=el("global"),matches=el("matches");
  function find(){
    matches.replaceChildren();
    const term=search.value.trim().toUpperCase();
    if(!term)return;
    function add(label,action){
      if(matches.childElementCount>=10)return;
      const button=document.createElement("button");
      button.textContent=label;button.onclick=action;matches.append(button);
    }
    for(const site of new Set(d.cells.map(c=>c.site_id))){
      if(site.includes(term))add("Site "+site,()=>{
        el("filter").value=site;drawMap();el("network").scrollIntoView();
      });
    }
    r.incidents.forEach((event,i)=>{
      const label=incidentID(i)+" "+event.site+" "+(event.ticket||"");
      if(label.toUpperCase().includes(term)||event.cells.some(c=>c.includes(term)))
        add(label,()=>{list.value=i;list.onchange();el("explorer").scrollIntoView()});
    });
    for(const c of d.cells)if(c.cell_id.includes(term))add(c.cell_id,()=>inspect(c.cell_id,true).catch(error));
    if(!matches.childElementCount)show("matches","No results");
  }
  search.oninput=find;
  search.onkeydown=e=>{if(e.key==="Enter")matches.querySelector("button")?.click()};
  metrics=await metricsRequest;
  const {daily,hourly,groups,resets,checks,fingerprints}=metrics;
  const diff=daily[0]&&daily[1]!=null?((daily[1]/daily[0]-1)*100).toFixed(2)+"%":"Unavailable";
  show("daily",daily.map((v,i)=>"Day "+(i+1)+"   "+gb(v)).join("   /   ")+"   ·   Change "+diff+"   ·   UTC day boundaries");
  show("health","Coverage "+metrics.coverage+"% of expected active slots · Healthy "+metrics.healthy_pct+
     "% of observed active slots (excludes down and sleeping)");
  show("checks",[...Object.entries(checks).map(([label,ok])=>(ok?"PASS   ":"REVIEW   ")+label),
    "\nInput SHA-256",...Object.entries(fingerprints).map(([k,v])=>k+"  "+v),
    ...(patch?["kpi_late.csv  "+patch.late_sha256]:[])].join("\n"));
  show("breakdown",Object.entries(groups).map(([field,items])=>field+" · traffic / availability / mean PRB\n"+
    items.map(v=>[v.name,gb(v.traffic_bytes),v.availability+"%",v.prb==null?"unknown":v.prb+"%"].join("    ")).join("\n")).join("\n\n")+
    "\n\nTop sites\n"+d.traffic.top_sites.map(([k,v])=>k+"   "+gb(v)).join("\n"));
  const peak=hourly.reduce((a,b)=>b.traffic_bytes>a.traffic_bytes?b:a);
  const canvas=el("hours"),c=canvas.getContext("2d"),width=canvas.width/hourly.length;
  hourly.forEach((h,i)=>{
    const height=(h.traffic_bytes||0)/(peak.traffic_bytes||1)*95;
    c.fillStyle=h===peak?"#ffbe59":i<24?"#60d9ef":"#718ffc";
    c.fillRect(i*width,96-height,width-2,height);
  });
  const hour=el("hour"),reset=el("reset");
  function jump(t){
    stop();seek.value=slot(t);render();el("network").scrollIntoView();
  }
  hour.onchange=()=>jump(hourly[+hour.value].start);
  canvas.onclick=e=>{hour.value=Math.min(hourly.length-1,Math.floor(e.offsetX/canvas.clientWidth*hourly.length));hour.onchange()};
  reset.onchange=()=>{
    const event=resets[+reset.value];
    show("counter",event?fmt(event.previous_ts)+"   "+event.previous.toLocaleString()+" bytes → "+fmt(event.ts)+
      "   "+event.current.toLocaleString()+" bytes\nCounter decreased. Counted "+event.traffic_bytes.toLocaleString()+" bytes in this interval.":"No resets");
  };
  el("jump").disabled=!resets.length;
  el("jump").onclick=()=>{const e=resets[+reset.value];el("filter").value=e.cell;drawMap();jump(e.ts)};
  function relabel(){
    const populate=(select,items,format)=>{
      const i=select.selectedIndex;
      select.replaceChildren(...items.map((item,j)=>new Option(format(item),j)));
      if(i>=0)select.selectedIndex=i;
    };
    populate(hour,hourly,h=>fmt(h.start)+" "+zone()+" · "+gb(h.traffic_bytes)+" · "+h.slots+"/12 intervals");
    populate(reset,resets,e=>fmt(e.ts)+" "+zone()+" · "+e.cell);
    reset.onchange();
    show("peak","Peak hour from "+fmt(peak.start)+" "+zone()+" · "+gb(peak.traffic_bytes)+" · Select a bar to replay");
    show("axis",zone()==="IST"?"05:30–05:30 IST":"00:00–24:00 UTC");
    if(patch){
      const key=e=>[e.site,e.start,e.end,e.planned,e.cells.join(",")].join("|");
      const changed=(a,b,prefix)=>a.flatMap((e,i)=>b.some(v=>key(e)===key(v))?[]:
        [incidentID(i,prefix)+" "+e.site+" "+fmt(e.start)+" to "+fmt(e.end)+" "+zone()+" · "+e.cells.join(", ")]);
      show("changes",["Traffic delta "+gb(patch.total_bytes-r.total_bytes),
        "Removed or changed",...changed(r.incidents,patch.incidents,"INC"),
        "New or changed",...changed(patch.incidents,r.incidents,"REV")].join("\n"));
    }
    labelIncidents();describeIncident(false);render();
  }
  el("zone").onchange=()=>{
    relabel();quality();historyLog().catch(error);
    show("hover","Select a square to inspect a cell.");
    if(selected)inspect(selected,false).catch(error);
  };
  relabel();
}
init().catch(error);
