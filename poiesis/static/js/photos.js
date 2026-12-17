import * as segment from './segment.js';
// A photo's source framing and drawing parameters stay independent.
import {$, api, toast, upload} from './api.js';
import { plotLocks,selectedArtwork, effectiveArea, state, applyProjectState} from './store.js';
import * as stage from './stage.js';
import * as simulation from './simulation.js';
import {centerPoint,wireCenterPad,wireCanvasPick} from './parameter-controls.js';
import {inverse} from './canvas-tools.js';
import {setPhotoPreview} from './preview.js';
import {photoMarginAt, updatePhotoFrame} from './photo-frame.js';

export const isPhotoFile = file => /\.(heic|heif|jpe?g|png|webp)$/i.test(file.name) || /^image\/(heic|heif|jpeg|png|webp)$/i.test(file.type);
const projectQuery = slug => '?project='+encodeURIComponent(slug);
export function uploadPhoto(file,area=effectiveArea()?.id,project=state.project.slug) {
  return upload('/api/artwork/photo/upload'+projectQuery(project), file, {area});
}

const ranges = [
  ['spacing_mm', 'Line spacing', .8, 10, .1, v => v.toFixed(1)+' mm'],
  ['smoothness', 'Smoothness', 0, 1, .01, v => Math.round(v*100)+'%'],
  ['density', 'Density', .2, 2, .05, v => v.toFixed(2)+'×'],
  ['waves_amplitude', 'Wave amplitude', 0, 2, .01, v => v.toFixed(2)],
  ['wavelength_mm', 'Wavelength', .5, 20, .1, v => v.toFixed(1)+' mm'],
  ['spiral_center_x', 'Spiral center X', 0, 1, .01, v => Math.round(100*v)+'%'],
  ['spiral_center_y', 'Spiral center Y', 0, 1, .01, v => Math.round(100*v)+'%'],
  ['spiral_amplitude', 'Wave amplitude', 0, 2, .01, v => v.toFixed(2)],
  ['contrast', 'Contrast', .25, 3, .05, v => v.toFixed(2)+'×'],
  ['zoom', 'Photo zoom', 1, 8, .05, v => v.toFixed(2)+'×'],
];
const currentPhoto = () => state.focus==='art' && selectedArtwork()?.kind==='photo' ? selectedArtwork() : null;
const blocked = () => state.status?.busy ? plotLocks() : simulation.isActive();
const keyOf = art => art && state.project.slug+':'+art.id;
const contextOf = art => JSON.stringify([art.members[0].asset,art.area,art.enabled,art.frame_quad,art.effects,state.areas.map(a=>[a.id,a.enabled,a.effects]),state.scope]);
const edits = new Map();
const replacing = new Set();
let onChanged, framing = null, drag = null, outsideTap = null, lastSelection = null, lastContext = '';
let previewTimer, previewPending = false, previewDirty = false, previewEpoch = 0;
let writes = Promise.resolve(), awaitingPlan = null;
const transactions = new Set();

function localValues(art) {
  const options=edits.get(keyOf(art))?.values || art.members[0].photo_options;
  if(options.style==='spiral' && options.spiral_amplitude==null){
    const {amplitude_mm,...rest}=options;
    return {...rest,spiral_amplitude:amplitude_mm!=null ? 2*amplitude_mm/rest.spacing_mm : .9*rest.amplitude};
  }
  return options;
}
function route(edit, suffix='') {return '/api/artwork/'+encodeURIComponent(edit.id)+'/photo'+suffix+projectQuery(edit.slug);}

function abandonPreview() {
  clearTimeout(previewTimer); previewDirty=false; previewEpoch++;
  setPhotoPreview(null);
}

async function previewLatest() {
  if (previewPending || !previewDirty) return;
  previewDirty=false;
  const art=currentPhoto(), edit=edits.get(keyOf(art));
  if (!edit || !art.frame_quad || !art.enabled || blocked()) return;
  if (state.scope.scope==='all' && !state.areas.find(area=>area.id===art.area)?.enabled) return;
  const epoch=previewEpoch, rev=edit.rev;
  previewPending=true;
  try {
    const preview=await api(route(edit,'/preview'),'POST',edit.values);
    if (epoch===previewEpoch && rev===edit.rev && edits.get(edit.key)===edit && currentPhoto()?.id===edit.id && !blocked()) {
      if (preview.placed && preview.ok) setPhotoPreview({artwork:edit.id,polylines:preview.polylines});
      else setPhotoPreview(null);
    }
  } catch (e) {
    if (epoch===previewEpoch && rev===edit.rev) toast(e.message,true);
  } finally {
    previewPending=false;
    if (previewDirty) previewLatest();
  }
}
function change(values) {
  const art=currentPhoto();
  if (!art || blocked() || replacing.has(keyOf(art))) return;
  const key=keyOf(art);
  let edit=edits.get(key);
  if (!edit) edit={key,id:art.id,slug:state.project.slug,rev:0,values:{...localValues(art)}};
  if (Object.entries(values).every(([k,v])=>edit.values[k]===v)) return;
  edit.values={...edit.values,...values};
  if (values.style && values.style!=='spiral') edit.values.spacing_mm=Math.max(.8,edit.values.spacing_mm);
  edit.rev++;
  if (awaitingPlan?.key===key) awaitingPlan=null;
  edits.set(key,edit);
  if (!previewDirty) {
    previewDirty=true;
    previewTimer=setTimeout(previewLatest,55);
  }
  render();
}
function finish(edit) {
  if (edits.get(edit.key)!==edit) return;
  edits.delete(edit.key);
  if (keyOf(currentPhoto())===edit.key) {abandonPreview(); render();}
}
export function planApplied() {
  if (awaitingPlan) {
    const {edit,rev}=awaitingPlan;
    awaitingPlan=null;
    if (rev===edit.rev) finish(edit);
  }
}
function commit(edit=edits.get(keyOf(currentPhoto()))) {
  if (!edit || edit.queued===edit.rev) return;
  const rev=edit.rev, values={...edit.values};
  edit.queued=rev;
  const write=writes.then(async () => {
    if (state.project?.slug!==edit.slug || edit.queued!==rev) return;
    const basis=state.artworks;
    let data=await api(route(edit),'PUT',values);
    if (state.project?.slug!==edit.slug || rev!==edit.rev) return;
    if (basis!==state.artworks) data=await api('/api/project');
    return data;
  });
  // Motion estimates can take longer than the write. Subsequent edits can save
  // immediately, while an older plan is still being calculated.
  writes=write.catch(()=>{});
  const task=write.then(async data=>{
    if (rev!==edit.rev) return true;
    if (!data || state.project?.slug!==edit.slug || data.project.slug!==edit.slug) {
      finish(edit); return true;
    }
    if (keyOf(currentPhoto())===edit.key) awaitingPlan={key:edit.key,edit,rev};
    else edits.delete(edit.key);
    applyProjectState(data);
    await onChanged?.();
    return true;
  }).catch(error=>{
    if (rev===edit.rev) {toast(error.message,true);finish(edit);}
    return false;
  });
  track(task);
}
function track(task) {
  transactions.add(task);
  task.finally(()=>transactions.delete(task));
}
export async function flush() {
  commit();
  return (await Promise.all([...transactions])).every(Boolean);
}

async function replacePhoto(target, file, previousSaves) {
  const sameProject=()=>state.project?.slug===target.slug;
  const refresh=async data=>{
    if (sameProject() && data.project.slug===target.slug && applyProjectState(data,{external:true})) await onChanged?.();
  };
  try {
    if (!await previousSaves || !sameProject() || blocked()) return false;
    const basis=state.artworks;
    const data=await upload(route(target,'/replace'),file,{expected_asset:target.asset});
    if (sameProject()) await refresh(basis===state.artworks ? data : await api('/api/project'));
    return true;
  } catch (error) {
    if (sameProject()) {
      toast(error.message,true);
      if (error.status===409) {
        try { await refresh(await api('/api/project')); } catch { /* Keep the last saved view. */ }
      }
    }
    return false;
  } finally {
    replacing.delete(target.key);
    render();
  }
}

function wireReplacement() {
  const input=$('photo-replace-file');
  input.accept=$('photo-file').accept;
  let target=null;
  $('photo-replace').onclick=()=>{
    const art=currentPhoto();
    if (!art || blocked() || replacing.has(keyOf(art))) return;
    target={id:art.id,slug:state.project.slug,key:keyOf(art),asset:art.members[0].asset};
    input.click();
  };
  input.oncancel=()=>{target=null;};
  input.onchange=()=>{
    const photo=target, [file]=input.files;
    input.value=''; target=null;
    if (!file || !photo || keyOf(currentPhoto())!==photo.key || blocked()) return;
    // Save any slider draft first. Plot and Simulate also wait for this upload.
    const previousSaves=flush();
    replacing.add(photo.key);
    track(replacePhoto(photo,file,previousSaves));
    render();
  };
}

function frameMode(on) {
  const art=currentPhoto();
  if (on && (!art?.enabled || !art.frame_quad || blocked())) return;
  if (on) {
    document.dispatchEvent(new Event('poiesis:photo-frame'));
    stage.cancelGesture();
  } else if (drag) commit();
  framing=on ? keyOf(art) : null;
  outsideTap=null;
  drag=null;
  document.body.dataset.photoFraming=String(on);
  $('photo-frame-done').hidden=!on;
  $('photo-reframe').setAttribute('aria-pressed',String(on));
  $('photo-reframe').textContent=on ? 'Done framing' : 'Move photo in frame';
  updatePhotoFrame(on ? art : null, on ? localValues(art) : null, state.project?.slug);
  stage.render();
}
function outsideFraming() {
  return blocked() || document.body.dataset.workspace==='plot' || document.body.dataset.effectGrid==='true';
}
export function render() {
  const art=currentPhoto(), key=keyOf(art);
  $('photo-replace').hidden=!art;
  const context=art ? contextOf(art) : '';
  if (lastSelection!==key || context!==lastContext) {
    const prior=lastSelection;
    lastSelection=key; lastContext=context;
    if (prior && prior!==key && edits.has(prior)) {
      if (awaitingPlan?.key===prior) planApplied();
      else commit(edits.get(prior));
    }
    abandonPreview();
  }
  if (framing && (framing!==key || !art?.enabled || !art.frame_quad || outsideFraming())) frameMode(false);
  if (!art) return;
  const opts=localValues(art), busy=blocked() || replacing.has(key);
  $('photo-replace').textContent=replacing.has(key) ? 'Replacing…' : 'Replace photo';
  $('photo-replace').disabled=busy;
  segment.set($('photo-polarity'),opts.polarity ?? 'dark_on_light');
  segment.disable($('photo-polarity'),busy);
  $('photo-style-select').value=opts.style;
  $('photo-fit').value=opts.frame;
  $('photo-style-select').disabled=$('photo-fit').disabled=busy;
  for (const [name,,,,,format] of ranges) {
    const input=$('photo-'+name);
    const spiral=opts.style==='spiral';
    if(name==='spacing_mm')input.min=spiral ? .5 : .8;
    const center=name.startsWith('spiral_center_');
    const physicalWave=center || name==='spiral_amplitude' || name==='wavelength_mm';
    input.parentElement.hidden=name==='smoothness' ? opts.style!=='scribble' : physicalWave ? !spiral : name==='density' ? spiral : name==='waves_amplitude' && opts.style!=='waves';
    if(input.parentElement.hidden)continue;
    const value=opts[name] ?? (name==='smoothness' ? 0 : name==='spiral_amplitude'
      ? (opts.amplitude_mm != null ? 2*opts.amplitude_mm/opts.spacing_mm : .9*opts.amplitude)
      : center ? .5 : name==='waves_amplitude' ? .98*opts.amplitude : 1/opts.density);
    input.value=value; input.disabled=busy;
    input.labels[0].textContent=name==='density' && opts.style==='waves' ? 'Wave frequency'
      : name==='spacing_mm' && spiral ? 'Turn spacing'
      : name==='spacing_mm' && opts.style==='stipple' ? 'Sample spacing'
      : name==='spacing_mm' && opts.style==='scribble' ? 'Step length' : input.dataset.label;
    const label=format(Number(value));
    input.setAttribute('aria-valuetext',label);
    $('photo-'+name+'-value').value=label;
  }
  $('photo-picker').hidden=opts.style!=='spiral';
  if (opts.style==='spiral') {
    const pad=$('photo-pad'), member=art.members[0], q=art.frame_quad;
    pad.disabled=busy;
    centerPoint(pad,opts.spiral_center_x??.5,opts.spiral_center_y??.5);
    const dist=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
    const iw=member.detail.width_px, ih=member.detail.height_px;
    const w=q?(dist(q[0],q[1])+dist(q[2],q[3]))/2:iw;
    const h=q?(dist(q[1],q[2])+dist(q[3],q[0]))/2:ih;
    const scale=(opts.frame==='fit'?Math.min:Math.max)(w/iw,h/ih);
    const sw=(opts.frame==='stretch'?1:scale*iw/w)*opts.zoom, sh=(opts.frame==='stretch'?1:scale*ih/h)*opts.zoom;
    const x=(1-sw)/2+opts.offset_x,y=(1-sh)/2+opts.offset_y;
    const left=Math.max(0,x),top=Math.max(0,y);
    const cw=Math.min(1,x+sw)-left,ch=Math.min(1,y+sh)-top;
    pad.hidden=cw<=0 || ch<=0;
    const pick=$('photo-pick-canvas');
    pick.disabled=busy || pad.hidden || !q;
    pick.dataset.crop=JSON.stringify([left,top,cw,ch]);
    if(!pad.hidden){
      const query=new URLSearchParams({project:state.project.slug,source:member.asset});
      pad.style.backgroundImage='url("/api/artwork/'+encodeURIComponent(art.id)+'/photo/image?'+query+'")';
      pad.style.backgroundSize=(100*sw/cw)+'% '+(100*sh/ch)+'%';
      const pos=(start,visible,size)=>Math.abs(visible-size)<1e-9?0:100*start/(visible-size);
      pad.style.backgroundPosition=pos(x-left,cw,sw)+'% '+pos(y-top,ch,sh)+'%';
    }
  }
  $('photo-reframe').disabled=!art.enabled || !art.frame_quad || busy;
  $('photo-center').disabled=busy || !(opts.offset_x || opts.offset_y);
  if (framing) updatePhotoFrame(art,opts,state.project.slug);
}

function makeRange([name,label,min,max,step]) {
  const row=document.createElement('div');
  row.className='photo-knob';
  const title=document.createElement('label'), display=document.createElement('output'), input=document.createElement('input');
  input.id='photo-'+name; input.name=name; input.type='range'; input.dataset.label=label;
  input.min=min; input.max=max; input.step=step;
  title.htmlFor=input.id; title.textContent=label;
  display.id=input.id+'-value'; display.setAttribute('for',input.id);
  input.oninput=()=>change({[name]:input.valueAsNumber});
  const finishRange=()=>{change({[name]:input.valueAsNumber});commit();};
  input.onchange=finishRange;
  // WebKit can send input and pointerup for a touch on the track without a
  // change event. Commit the visible value at release. commit() deduplicates
  // a native change for the same edit revision.
  input.onpointerup=finishRange;
  row.append(title,display,input);
  $(name==='zoom'?'photo-zoom-field':'photo-parameters').append(row);
}
function wireCanvas() {
  let consumeDismissClick=false;
  const canvas=$('preview'), stop=ev=>{ev.preventDefault();ev.stopImmediatePropagation();};
  const point=(ev,margin) => {
    const quad=currentPhoto()?.frame_quad;
    const world=stage.toUnits(ev.clientX,ev.clientY);
    if (margin) {
      const p=new DOMPoint(...world).matrixTransform(margin);
      return [p.x,p.y];
    }
    return quad && inverse(quad,world);
  };
  canvas.addEventListener('pointerdown',ev=>{
    consumeDismissClick=false;
    if (!framing || ev.button!==0) return;
    stop(ev);
    const margin=photoMarginAt(stage.toUnits(ev.clientX,ev.clientY));
    const pos=point(ev,margin);
    outsideTap=null;
    if (drag || !ev.isPrimary || replacing.has(framing)) return;
    if (!pos || (!margin && !pos.every(x=>x>=0 && x<=1))) {
      outsideTap={id:ev.pointerId,x:ev.clientX,y:ev.clientY};
      return;
    }
    const {offset_x,offset_y}=localValues(currentPhoto());
    drag={id:ev.pointerId,pos,margin,offset_x,offset_y};
    canvas.setPointerCapture(ev.pointerId);
  },true);
  const clamp=n=>Math.min(1,Math.max(-1,n));
  function move(ev) {
    const pos=point(ev,drag?.margin);
    if (!pos || drag?.id!==ev.pointerId) return;
    change({offset_x:clamp(drag.offset_x+pos[0]-drag.pos[0]),offset_y:clamp(drag.offset_y+pos[1]-drag.pos[1])});
  }
  canvas.addEventListener('pointermove',ev=>{
    if (!framing) return;
    stop(ev);
    if (outsideTap?.id===ev.pointerId && Math.hypot(ev.clientX-outsideTap.x,ev.clientY-outsideTap.y)>8) outsideTap=null;
    if (drag) move(ev);
  },true);
  for (const name of ['pointerup','pointercancel','lostpointercapture']) canvas.addEventListener(name,ev=>{
    if (!framing) return;
    stop(ev);
    if (name==='pointerup' && outsideTap?.id===ev.pointerId) {
      if (Math.hypot(ev.clientX-outsideTap.x,ev.clientY-outsideTap.y)<=8) {
        consumeDismissClick=true;
        frameMode(false);
      }
      outsideTap=null;
      return;
    }
    if (name==='pointercancel') outsideTap=null;
    if (drag?.id!==ev.pointerId) return;
    if(name==='pointerup')move(ev);
    drag=null;commit();
  },true);
  canvas.addEventListener('click',ev=>{
    if (framing || consumeDismissClick) stop(ev);
    consumeDismissClick=false;
  },true);
  for(const name of ['dblclick','contextmenu']) canvas.addEventListener(name,ev=>{if(framing)stop(ev);},true);
  document.addEventListener('keydown',ev=>{
    if (!framing) return;
    if(ev.key==='Escape') {stop(ev);frameMode(false);$('photo-reframe').focus();return;}
    const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[ev.key];
    if (!delta || !['photo-reframe','photo-frame-done'].includes(document.activeElement?.id)) return;
    stop(ev);
    const opts=localValues(currentPhoto()), step=ev.shiftKey ? .1 : .01;
    change({offset_x:clamp(opts.offset_x+delta[0]*step),offset_y:clamp(opts.offset_y+delta[1]*step)});
    commit();
  },true);
}
export function wire(opts={}) {
  onChanged=opts.onChanged;
  wireReplacement();
  const polarity=$('photo-polarity');
  segment.wire(polarity);
  polarity.onchange=()=>{change({polarity:segment.value(polarity)});commit();};
  ranges.forEach(makeRange);
  wireCenterPad($('photo-pad'),(x,y)=>{change({spiral_center_x:x,spiral_center_y:y});commit();});
  $('photo-pad').addEventListener('pickcancel',render);
  wireCanvasPick($('photo-pick-canvas'),()=>{
    const art=currentPhoto(), key=keyOf(art);
    if(!art?.frame_quad)return;
    const [left,top,w,h]=JSON.parse($('photo-pick-canvas').dataset.crop);
    return (x,y)=>{
      if(keyOf(currentPhoto())!==key || blocked())return;
      const uv=inverse(art.frame_quad,stage.toUnits(x,y));
      if(!uv)return;
      const clamp=n=>Math.max(0,Math.min(1,n));
      change({spiral_center_x:clamp((uv[0]-left)/w),spiral_center_y:clamp((uv[1]-top)/h)});
      commit();
    };
  });
  for (const id of ['photo-style-select','photo-fit']) $(id).onchange=ev=>{change({[ev.target.name]:ev.target.value});commit();};
  $('photo-center').onclick=()=>{change({offset_x:0,offset_y:0});commit();};
  $('photo-reframe').onclick=()=>frameMode(!framing);
  $('photo-frame-done').onclick=()=>frameMode(false);
  $('position-section').addEventListener('toggle',()=>{if(framing && !$('position-section').open)frameMode(false);});
  for(const id of ['btn-canvas-add','btn-review-plot','btn-editor-close','btn-editor-back','btn-objects']) {
    $(id)?.addEventListener('click',()=>{if(framing)frameMode(false);},true);
  }
  document.addEventListener('poiesis:edit-grid',()=>{if(framing)frameMode(false);});
  wireCanvas();
}
