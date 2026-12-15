// An editor session keeps a draft camera separate from the saved plot.
import {$, api, upload} from './api.js';
import { plotLocks,applyProjectState, effectiveArea, state} from './store.js';
import * as sheets from './sheets.js';
import {cameraBasis, startOrbit, orbitTo} from './cad-orbit.js';
import {chooseModelDetail} from './cad-import.js';

export const isModelFile = file => /\.(obj|stl)$/i.test(file.name);
export async function uploadModel(file,area=effectiveArea()?.id,project=state.project.slug) {
  // iOS Files may classify an STL as a certificate or generic data.
  // Validate its extension after selection so either classification works.
  if (!isModelFile(file)) throw new Error('Choose an OBJ or STL model.');
  const query='?'+new URLSearchParams({project});
  const endpoint='/api/artwork/cad/upload'+query;
  const fromAdd=sheets.isOpen('sheet-art');
  try {
    return await upload(endpoint,file,{area});
  } catch (err) {
    if (err.status!==422 || err.detail?.code!=='needs_simplification') throw err;
    if (state.project?.slug!==project || (fromAdd ? !sheets.isOpen('sheet-art') : sheets.isOpen())) return null;
    const target=await chooseModelDetail(file,query,err.detail.source_faces,fromAdd);
    if (!target || state.project?.slug!==project) return null;
    return upload(endpoint,file,{area,target_faces:target});
  }
}

const presets = {
  iso:[45,35.264], perspective:[45,25], front:[0,0], back:[180,0],
  right:[90,0], left:[-90,0], top:[0,90], bottom:[0,-90],
};
const ranges = [
  ['azimuth','Orbit angle',-180,180,1,'°','cad-camera-controls'],
  ['elevation','Elevation',-90,90,1,'°','cad-camera-controls'],
  ['roll','Roll',-180,180,1,'°','cad-camera-controls'],
  ['distance','Distance',1.25,12,.05,'','cad-camera-controls'],
  ['focal_length','Focal length',12,200,1,' mm','cad-camera-controls'],
  ['target_x','Target X',-2,2,.01,'','cad-target-controls'],
  ['target_y','Target Y',-2,2,.01,'','cad-target-controls'],
  ['target_z','Target Z',-2,2,.01,'','cad-target-controls'],
  ['light_azimuth','Light angle',-180,180,1,'°','cad-light-controls'],
  ['light_elevation','Light elevation',-90,90,1,'°','cad-light-controls'],
  ['fill_light','Ambient fill',0,1,.01,'','cad-light-controls'],
  ['clip_position','Plane offset',-1,1,.01,'','cad-plane-position'],
];
const choices=['projection','style','clip_axis'], flags=['clip_enabled','clip_flip'];
let session=null, changed;
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));

function current(s) {
  return !!s && s===session && sheets.isOpen('sheet-cad') && state.project?.slug===s.project;
}
function endpoint(s,suffix='') {
  return '/api/artwork/'+encodeURIComponent(s.id)+'/cad'+suffix+'?'+new URLSearchParams({project:s.project});
}
function syncControls() {
  const o=session.options;
  for (const [key,,,,,unit] of ranges) {
    if (key==='roll') {
      $('cad-roll').parentElement.hidden=o.roll===undefined;
      if (o.roll===undefined) continue;
    }
    $('cad-'+key).value=o[key];
    $('cad-'+key+'-value').value=Number(o[key].toFixed(2))+unit;
  }
  for (const key of choices) $('cad-'+key).value=o[key];
  for (const key of flags) $('cad-'+key).checked=o[key];
  const match=Object.entries(presets).find(([name,[az,el]])=>
    Math.abs(o.azimuth-az)<.01 && Math.abs(o.elevation-el)<.01 && Math.abs(o.roll ?? 0)<.01 &&
    o.projection===(name==='perspective'?'perspective':'orthographic'));
  $('cad-preset').value=match?.[0] || 'custom';
  $('cad-focal_length').parentElement.hidden=o.projection!=='perspective';
  $('cad-lighting').hidden=o.style!=='shaded';
  $('cad-clip-controls').hidden=!o.clip_enabled;
  $('cad-orbit').setAttribute('aria-pressed',String(!session.pan));
  $('cad-pan').setAttribute('aria-pressed',String(session.pan));
}

async function preview(s) {
  if (!current(s) || s.pending) return;
  s.pending=true;
  const rev=s.revision;
  try {
    const result=await api(endpoint(s,'/preview'),'POST',s.options);
    if (!current(s)) return;
    // While dragging, display completed frames, then request the newest pose.
    const [w,h]=result.page;
    $('cad-preview').setAttribute('viewBox',`0 0 ${w} ${h}`);
    $('cad-preview-path').setAttribute('d',result.polylines.filter(line=>line.length)
      .map(line=>'M'+line.map(([x,y])=>x+' '+y).join('L')).join(''));
    $('cad-status').textContent=result.polylines.length?'':'No visible paths';
  } catch(err) {
    if (current(s)) $('cad-status').textContent=err.message;
  } finally {
    s.pending=false;
    if (current(s) && s.revision!==rev) schedule(s);
  }
}
function schedule(s) {
  if (s.scheduled || s.pending) return;
  s.scheduled=true;
  requestAnimationFrame(()=>{s.scheduled=false;preview(s);});
}
function edit(values) {
  if (!session || session.saving) return;
  Object.assign(session.options,values);
  session.revision++;
  syncControls();
  schedule(session);
}
export function open(art) {
  if (art?.kind!=='cad' || plotLocks()) return;
  session={id:art.id,project:state.project.slug,options:{...art.members[0].cad_options},revision:0,pan:false};
  $('cad-name').textContent=art.name;
  $('cad-preview-path').removeAttribute('d');
  $('cad-status').textContent='Projecting model…';
  $('cad-apply').disabled=false;
  $('cad-controls').inert=false;
  $('cad-controls').scrollTop=0;
  syncControls();
  sheets.open('sheet-cad');
  schedule(session);
}

function wireViewport() {
  const view=$('cad-viewport');
  function pan(dx,dy) {
    const o=session.options;
    // One screen pixel expressed in model units at the camera's target depth.
    const viewportSide=Math.max(1,Math.min(view.clientWidth,view.clientHeight));
    const lens=o.projection==='perspective' ? o.focal_length/36 : 1.8;
    const scale=o.distance/(viewportSide*lens);
    const {right,up}=cameraBasis(o);
    return Object.fromEntries(['x','y','z'].map((axis,i)=>['target_'+axis,
      clamp(o['target_'+axis]+scale*(dy*up[i]-dx*right[i]),-2,2)]));
  }
  function dragCamera(last,next,panMode) {
    const dx=next.x-last.x, dy=next.y-last.y;
    if (panMode) return edit(pan(dx,dy));
    const o=session.options;
    if (o.roll===undefined) {
      // A still-running older server accepts only the upright camera angles.
      return edit({azimuth:((o.azimuth-dx*.55+540)%360)-180,elevation:clamp(o.elevation+dy*.55,-90,90)});
    }
    next.orbit=last.orbit ?? startOrbit(view.getBoundingClientRect(),last,o);
    edit(orbitTo(next.orbit,next));
  }
  // Read the browser's current contacts on every touch event. Pointer capture
  // can end late on mobile, so it cannot reliably tell us how many fingers remain.
  function touchFrame(touches) {
    if (touches.length!==1 && touches.length!==2) return null;
    const [a,b]=Array.from(touches).sort((a,b)=>a.identifier-b.identifier);
    if (!b) return {ids:String(a.identifier),x:a.clientX,y:a.clientY};
    return {ids:a.identifier+','+b.identifier,x:(a.clientX+b.clientX)/2,
      y:(a.clientY+b.clientY)/2,span:Math.hypot(b.clientX-a.clientX,b.clientY-a.clientY)};
  }
  function touch(ev) {
    if (!current(session)) return;
    ev.preventDefault();
    const last=session.touch, next=touchFrame(ev.targetTouches);
    session.touch=next;
    if (ev.type!=='touchmove' || !next || last?.ids!==next.ids) return;
    const dx=next.x-last.x, dy=next.y-last.y;
    if (next.span===undefined) return dragCamera(last,next,session.pan);
    edit({...pan(dx,dy),distance:clamp(session.options.distance*Math.max(1,last.span)/Math.max(1,next.span),1.25,12)});
  }
  for (const name of ['touchstart','touchmove','touchend','touchcancel']) {
    view.addEventListener(name,touch,{passive:false});
  }
  view.onpointerdown=ev=>{
    if (ev.pointerType==='touch' || !current(session) || ev.button>2) return;
    ev.preventDefault();
    view.setPointerCapture(ev.pointerId);
    session.pointer={id:ev.pointerId,x:ev.clientX,y:ev.clientY};
  };
  view.onpointermove=ev=>{
    if (ev.pointerType==='touch' || !current(session)) return;
    const last=session.pointer;
    if (!ev.buttons || last?.id!==ev.pointerId) return;
    session.pointer={id:ev.pointerId,x:ev.clientX,y:ev.clientY};
    dragCamera(last,session.pointer,session.pan || ev.shiftKey || (ev.buttons&6));
  };
  const release=ev=>{
    if (session?.pointer?.id===ev.pointerId) session.pointer=null;
  };
  for (const name of ['pointerup','pointercancel','lostpointercapture']) view.addEventListener(name,release);
  view.oncontextmenu=ev=>ev.preventDefault();
  view.addEventListener('wheel',ev=>{
    ev.preventDefault();
    edit({distance:clamp(session.options.distance*Math.exp(clamp(ev.deltaY*(ev.deltaMode?16:1),-300,300)*.0025),1.25,12)});
  },{passive:false});
}
export function wire(onChanged) {
  changed=onChanged;
  for (const [key,title,min,max,step,,host] of ranges) {
    const wrap=document.createElement('div'), label=document.createElement('label'),
      output=document.createElement('output'), input=document.createElement('input');
    wrap.className='cad-range';input.id='cad-'+key;input.type='range';input.min=min;input.max=max;input.step=step;
    label.textContent=title;label.htmlFor=input.id;output.id=input.id+'-value';output.setAttribute('for',input.id);
    input.oninput=()=>edit({[key]:input.valueAsNumber});wrap.append(label,output,input);$(host).append(wrap);
  }
  for(const key of choices) $('cad-'+key).onchange=ev=>edit({[key]:ev.target.value});
  for(const key of flags) $('cad-'+key).onchange=ev=>edit({[key]:ev.target.checked});
  $('cad-preset').onchange=ev=>{
    const name=ev.target.value,[azimuth,elevation]=presets[name];
    edit({azimuth,elevation,...(session.options.roll===undefined ? {} : {roll:0}),projection:name==='perspective'?'perspective':'orthographic'});
  };
  for(const pan of [false,true]) $(pan?'cad-pan':'cad-orbit').onclick=()=>{session.pan=pan;syncControls();};
  for(const [key,factor] of [['in',.84],['out',1/.84]]) $('cad-'+key).onclick=()=>edit({distance:clamp(session.options.distance*factor,1.25,12)});
  $('cad-apply').onclick=async()=>{
    const s=session;
    if (!current(s) || s.saving) return;
    s.saving=true;$('cad-apply').disabled=true;$('cad-controls').inert=true;
    try {
      const result=await api(endpoint(s),'PUT',s.options);
      if (applyProjectState(result)) changed?.();
      if (current(s)) sheets.close();
    } catch(err) {
      if (current(s)) $('cad-status').textContent=err.message;
    } finally {
      s.saving=false;
      if (s===session) {$('cad-apply').disabled=false;$('cad-controls').inert=false;}
    }
  };
  wireViewport();
}
