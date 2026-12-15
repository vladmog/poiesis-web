import {width as defaultWidth,height as defaultHeight,sample,plot} from './motion.mjs';
import {EbbPort} from './serial.mjs';
const $=id=>document.getElementById(id);
let paths=structuredClone(sample), device, run, stroke, busy=false;
let width=defaultWidth, height=defaultHeight;
if(new URLSearchParams(location.search).has('studio')){
  paths=[];
  try{
    const {loadJob}=await import('./studio-job.mjs');
    const job=await loadJob(new URLSearchParams(location.search).get('studio'));
    [width,height]=job.travel.map(v=>v*25.4);
    if(![width,height].every(n=>Number.isFinite(n)&&n>0)) throw Error('Invalid plotter travel');
    paths=job.paths.map(path=>path.map(point=>point.map(v=>v*25.4)));
    $('sheet').setAttribute('viewBox',`0 0 ${width} ${height}`);
    $('sheet').setAttribute('aria-label','Studio plot paths');
    document.querySelector('section p').textContent='Review the planned strokes from Studio.';
    document.querySelectorAll('section')[1].querySelector('p').textContent=
      `Park the carriage at home. Confirm the configured travel (${width.toFixed(1)} × ${height.toFixed(1)} mm) matches your AxiDraw before plotting.`;
  }catch(e){$('status').textContent='Could not load Studio drawing. '+e.message;}
}
const ns='http://www.w3.org/2000/svg';
function line(layer,points) {
  const el=document.createElementNS(ns,'polyline');
  el.setAttribute('points',points.map(p=>p.join(',')).join(' '));
  layer.append(el); return el;
}
function render(){
  $('ink').replaceChildren(); paths.forEach(p=>line($('ink'),p));
  $('trace').replaceChildren(); $('tip').setAttribute('hidden','');
}
function controls(){
  const locked=busy||!!run;
  for(const id of ['clear','example','connect']) $(id).disabled=locked;
  $('connect').disabled ||= !navigator.serial;
  $('start').disabled=locked||!device||!paths.length;
  $('preview').disabled=locked||!paths.length;
  $('pause').disabled=!run||run.stop;
  $('stop').disabled=!run||run.stop;
  $('pause').textContent=run?.paused?'Resume':'Pause';
  $('connect').textContent=device?'Disconnect':'Connect AxiDraw';
}
function point(e){
  const p=new DOMPoint(e.clientX,e.clientY).matrixTransform($('sheet').getScreenCTM().inverse());
  return [Math.max(0,Math.min(width,p.x)),Math.max(0,Math.min(height,p.y))];
}
$('sheet').onpointerdown=e=>{
  if(run||busy||stroke||e.button!==0) return;
  $('sheet').setPointerCapture(e.pointerId);
  const points=[point(e)];
  stroke={id:e.pointerId,points,el:line($('ink'),points)};
};
$('sheet').onpointermove=e=>{
  if(stroke?.id!==e.pointerId) return;
  const p=point(e), last=stroke.points.at(-1);
  if(Math.hypot(p[0]-last[0],p[1]-last[1])<.18) return;
  stroke.points.push(p); stroke.el.points.appendItem(Object.assign($('sheet').createSVGPoint(),{x:p[0],y:p[1]}));
};
function finish(e){
  if(stroke?.id!==e.pointerId) return;
  if(e.type==='pointerup' && stroke.points.length>1) paths.push(stroke.points);
  stroke=null; render(); controls();
}
$('sheet').onpointerup=finish; $('sheet').onpointercancel=finish;
$('clear').onclick=()=>{paths=[]; render(); controls();};
$('example').onclick=()=>{paths=structuredClone(sample); render(); controls();};
async function disconnect(){
  const old=device; device=null;
  if(old){old.onclose=null; await old.close();}
  $('device').textContent='Disconnected';
}
$('connect').onclick=async()=>{
  busy=true; controls();
  try {
    if(device) await disconnect();
    else {
      device=await EbbPort.connect(navigator.serial);
      $('device').textContent=device.version;
      device.onclose=()=>{
        const old=device; device=null;
        old?.close().catch(()=>{});
        if(run) run.stop=true;
        $('device').textContent='USB disconnected'; controls();
      };
    }
  } catch(e){$('status').textContent=e.message;}
  finally {busy=false; controls();}
};
function showPause(){
  $('status').textContent=run.paused?'Pausing at the next movement boundary. Resume when ready.':'Running…';
  controls();
}
$('pause').onclick=()=>{run.paused=!run.paused; showPause();};
$('stop').onclick=()=>{run.stop=true; $('status').textContent='Stopping…'; controls();};
document.addEventListener('visibilitychange',()=>{
  if(run && document.hidden){run.paused=true; showPause();}
});
window.addEventListener('beforeunload',e=>{if(run){e.preventDefault();e.returnValue='';}});
async function start(real){
  if(run||busy||stroke||!paths.length||(real&&!device)) return;
  const target=real?device:{command:async()=>{}};
  run={paused:false,stop:false}; controls(); render();
  $('status').textContent=real?'Plotting…':'Simulating…';
  $('tip').removeAttribute('hidden');
  let previous=[0,0], traceLine;
  try {
    await plot(paths,target,run,(x,y,down)=>{
      if(down){
        traceLine ||= line($('trace'),[previous]);
        const p=$('sheet').createSVGPoint(); p.x=x;p.y=y;traceLine.points.appendItem(p);
      } else traceLine=null;
      previous=[x,y]; $('tip').setAttribute('cx',x); $('tip').setAttribute('cy',y);
    },undefined,[width,height]);
    $('status').textContent=real?'Plot complete. Carriage at home.':'Simulation complete.';
  } catch(e){
    $('status').textContent=real?e.message:'Simulation stopped.';
    if(real && device){
      try{await device.command('SP,1,250'); await device.command('EM,0,0');}catch{}
      await disconnect().catch(()=>{});
      $('status').textContent=e.message+' Re-home before reconnecting.';
    }
  } finally {run=null; controls();}
}
$('preview').onclick=()=>start(false); $('start').onclick=()=>start(true);
if(!navigator.serial) $('device').textContent='For USB plotting, open this page in desktop Chrome on localhost or HTTPS.';
render(); controls();
