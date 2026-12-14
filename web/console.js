"use strict";
const el = id => document.getElementById(id);
const show = (id, text) => el(id).textContent = text;
const fmt = t => t.slice(5,16).replace("T"," ");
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
  show("quality",[q.duplicates+" duplicates removed · "+q.late+" out-of-order rows · "+q.missing+" missing active slots",
    q.resets.length+" counter resets · "+q.invalid_availability+" invalid availability values in published data · "+q.empty_prb+" empty PRB readings",
    "Post-retirement readings "+JSON.stringify(q.after_retirement),
    ...Object.entries(q.vendors).map(([v,p])=>[v,p.documented+" documented",p.observed+" observed","max "+p.maximum,p.mismatch?"CHECK UNITS":""].join(" · ")),
    "\nResets (UTC)",...q.resets.map(([t,c])=>fmt(t)+"  "+c),"\nMissing slots per cell",
    ...Object.entries(q.gaps).sort((a,b)=>b[1]-a[1]).map(x=>x.join("  "))].join("\n"));
  show("breakdown",Object.entries(d.traffic).map(([name,values])=>name.replace("_"," ")+"\n"+
    (Array.isArray(values)?values:Object.entries(values)).map(([key,v])=>key+"   "+gb(v)).join("\n")).join("\n\n"));
  el("refresh").onclick=()=>historyLog().catch(error);
  el("refresh").onclick();
  let previousColumn, selected, timer, visible, background=document.createElement("canvas");
  function stop(){clearInterval(timer);timer=null;show("play","Play")}
  function render(){
    const i=+seek.value,f=frames[i];
    show("clock",fmt(f.ts)+" UTC");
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
    show("hover",cell.cell_id+" · "+fmt(frames[i].ts)+" UTC · "+labels[cell.states[i]]);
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
    show("evidence",data.windows.length?data.windows.map(w=>fmt(w.start_utc)+"–"+fmt(w.end_utc).slice(6)+
        " UTC · "+w.intervals*5+" min · "+gb(w.yesterday_bytes)+" yesterday").join(" / "):"No sleeping window. Showing the selected slot.");
    const rows=[];
    for(const [a,b] of windows){
      rows.push(fmt(frames[a].ts)+" UTC · same-site comparison");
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
  r.incidents.forEach((e,i)=>list.add(new Option(fmt(e.start)+" · "+e.site+" · "+(e.planned?"Planned":"Unplanned"),i)));
  list.onchange=()=>{
    const e=r.incidents[list.value];
    if(!e){show("incidentInfo","");el("affected").replaceChildren();return}
    stop();seek.value=slot(e.start);render();
    show("incidentInfo",fmt(e.start)+" to "+fmt(e.end)+" UTC · "+(slot(e.end)-slot(e.start))*5+" min · "+(e.ticket||"No fully covering maintenance window"));
    el("affected").replaceChildren();for(const id of e.cells)cellButton("affected",id);
  };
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
    const p=Object.fromEntries([...new FormData(form)].map(([k,v])=>[k,+v]));
    p.sleep_baseline_bytes=Math.round(p.baseline*1e6);delete p.baseline;
    try{
      const result=await get("/api/simulate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(p)});
      show("delta",["Unplanned incidents   "+result.before.A3+" → "+result.after.A3,
        "Suspects before   "+(result.before.A5||"none"),"Suspects after    "+(result.after.A5||"none"),
        "Traffic stays at "+result.after.A2+" GB under these detection rules."].join("\n"));
    }catch(e){show("delta",e.message)}
  };
  el("body").hidden=false;show("notice","");
  if(suspects.length)await inspect(suspects[0],false);
}
init().catch(error);
