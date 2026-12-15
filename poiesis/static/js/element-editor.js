import {$,api,guard,toast} from './api.js';
import {state} from './store.js';
import * as stage from './stage.js';
import {node,button} from './parameter-data.js';

const example='controls = panel("Layout controls")\ndistance = slider(controls, "distance", default=0.25, low=-2, high=2)\n\ndef move_row(items, amount):\n    return translate(items, amount, 0)\n\nrows = simplify(graft(targets))\nplaced = move_row(rows, distance)\noutput(placed)';
let slug=null,captures={},picking=null,preview=null,serial=0,refresh,saved=null;
const endpoint=()=>'/api/projects/'+encodeURIComponent(slug)+'/composition';
const storage=()=>'poiesis.element-draft.'+slug;
const spec=()=>({python:$('element-source').value,captures:structuredClone(captures),enabled:true});
const status=value=>{$('element-status').textContent=value;};
const elements=()=>[...state.areas,...state.artworks.filter(a=>a.area || a.root_placed),...(state.project?.variables?.groups || [])];
const friendly=id=>elements().find(e=>e.id===id)?.name || id;
function invalidate(){
  serial++;preview=null;$('element-apply').disabled=true;$('element-results').replaceChildren();status('');
}
function remember(){
  invalidate();
  try{localStorage.setItem(storage(),JSON.stringify(spec()));}catch{}
}
function captureRows(){
  const host=$('element-captures');host.replaceChildren();
  for(const [name,branches] of Object.entries(captures)){
    const b=button(name+' · '+branches.flat().map(friendly).join(', '),()=>startPick(name));
    const remove=button('Remove',()=>{delete captures[name];remember();captureRows();});
    remove.setAttribute('aria-label','Remove capture '+name);
    const row=node('div');row.className='row';row.append(b,remove);host.append(row);
  }
}
function cancel(){
  picking=null;delete document.body.dataset.elementCapture;state.elementPickIds=null;
  $('element-picker').hidden=true;stage.render();
}
function drawPick(){
  const host=$('element-pick-list');
  const used=new Map(picking.branches.flatMap((branch,i)=>branch.map(id=>[id,i])));
  host.replaceChildren(...elements().map(a=>{
    const b=button(a.name,()=>pickElement(a.id));
    b.setAttribute('aria-pressed',String(used.has(a.id)));
    if(used.has(a.id))b.textContent=a.name+' · branch '+(used.get(a.id)+1);
    return b;
  }));
  state.elementPickIds=new Set(used.keys());stage.render();$('element-keep').disabled=!used.size;
}
function startPick(name){
  invalidate();picking={name,branches:structuredClone(captures[name] || [[]])};
  $('element-name').value=name || (Object.hasOwn(captures,'targets')?'':'targets');
  document.body.dataset.elementCapture='true';$('element-picker').hidden=false;drawPick();
}
export function pickElement(id){
  if(!picking || !document.body.dataset.variables || state.project?.slug!==slug)return false;
  if(!elements().some(a=>a.id===id))return true;
  const found=picking.branches.find(branch=>branch.includes(id));
  if(found)found.splice(found.indexOf(id),1);else picking.branches.at(-1).push(id);
  drawPick();return true;
}
function load(){
  if(!state.project || !$('element-editor').open || !document.body.dataset.variables)return;
  slug=state.project.slug;saved=state.project.element_program;
  let draft;try{draft=JSON.parse(localStorage.getItem(storage()));}catch{}
  const value=draft || saved;
  captures=structuredClone(value?.captures || {});$('element-source').value=value?.python ?? example;
  invalidate();captureRows();$('element-pause').hidden=!saved?.enabled;
}
function previewResult(result){
  const host=$('element-results');host.replaceChildren();
  const outputs=new Set(result.changes.element_outputs || []);
  const shapes=result.areas.filter(a=>outputs.has(a.id) && a.quad).map(a=>({pts:[...a.quad,a.quad[0]],outline:true}));
  for(const piece of result.plan?.pieces || []){
    if(!outputs.has(piece.artwork) && !outputs.has(piece.area))continue;
    for(const pts of piece.polylines || [])if(pts.length)shapes.push({pts});
  }
  if(shapes.length){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
    svg.setAttribute('aria-label','Output placement preview');svg.setAttribute('role','img');
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for(const {pts,outline} of shapes){
      for(const [x,y] of pts){x0=Math.min(x,x0);y0=Math.min(y,y0);x1=Math.max(x,x1);y1=Math.max(y,y1);}
      const path=document.createElementNS(ns,'polyline');path.setAttribute('points',pts.map(p=>p.join(',')).join(' '));
      path.setAttribute('vector-effect','non-scaling-stroke');
      if(outline)path.setAttribute('stroke-dasharray','3 3');svg.append(path);
    }
    const pad=Math.max(.02,(x1-x0)*.035,(y1-y0)*.035);
    svg.setAttribute('viewBox',[x0-pad,y0-pad,x1-x0+2*pad,y1-y0+2*pad].join(' '));host.append(svg);
  }
  for(const step of result.changes.element_stages || []){
    const row=node('div');row.className='element-chain';
    if(step.inputs.length)row.append(node('span',step.inputs.join(', ')));
    for(const op of step.calls)row.append(node('span',op));
    const target=button(step.output,()=>{
      const source=$('element-source'),lines=source.value.split('\n');
      const start=lines.slice(0,step.line-1).reduce((n,s)=>n+s.length+1,0);
      source.focus();source.setSelectionRange(start,start+lines[step.line-1].length);
    });
    target.title='Edit line '+step.line;row.append(target);host.append(row);
  }
  for(const [name,branches] of Object.entries(result.changes.element_branches || {})){
    const details=node('details'),count=branches.reduce((n,b)=>n+b.count,0);
    details.append(node('summary',name+' · '+branches.length+' branches · '+count+' items'));
    for(const b of branches)details.append(node('code','{'+b.path.join(';')+'}  '+b.count+' items'));
    host.append(details);
  }
}
export function wireElementEditor(onChanged){
  refresh=onChanged;
  $('element-editor').ontoggle=()=>{
    if($('element-editor').open){
      $('script-editor').open=$('parameter-graph').open=false;load();
    }else if(picking)cancel();
  };
  for(const id of ['script-editor','parameter-graph'])$(id).addEventListener('toggle',()=>{if($(id).open)$('element-editor').open=false;});
  new MutationObserver(()=>{if(!document.body.dataset.variables){if(picking)cancel();$('element-editor').open=false;}}).observe(document.body,{attributes:true,attributeFilter:['data-variables']});
  $('element-capture').onclick=()=>startPick(null);
  $('element-cancel').onclick=cancel;
  $('element-branch').onclick=()=>{if(picking.branches.at(-1).length){picking.branches.push([]);toast('Picking branch '+picking.branches.length);}};
  $('element-keep').onclick=()=>guard(()=>{
    const name=$('element-name').value.trim();
    if(!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name))throw Error('Enter a Python variable name.');
    if(name!==picking.name && Object.hasOwn(captures,name))throw Error('This capture name is already used.');
    if(picking.name)delete captures[picking.name];captures[name]=picking.branches.filter(b=>b.length);
    cancel();captureRows();remember();
  });
  $('element-source').oninput=remember;
  $('element-preview').onclick=()=>guard(async()=>{
    if(picking)cancel();invalidate();
    const token=serial,url=endpoint(),value=spec();
    const current=await api(url);
    if(token!==serial || current.project.slug!==state.project?.slug)return;
    if(JSON.stringify(current.project.element_program)!==JSON.stringify(saved)){load();throw Error('The saved element script changed. Review your draft, then preview again.');}
    status('Calculating…');
    try{
      const r=await api(url+'/preview','POST',{element_program:value,base_revision:current.revision});
      if(token!==serial || state.project.slug!==slug)return;
      preview={value,revision:r.revision};previewResult(r);$('element-apply').disabled=false;status('Preview ready. Apply to update the canvas.');
    }catch(e){if(token===serial)status(e.message);}
  });
  $('element-apply').onclick=()=>guard(async()=>{
    if(!preview)return;const current=preview,url=endpoint(),p=slug;
    preview=null;$('element-apply').disabled=true;
    try{await api(url+'/apply','POST',{element_program:current.value,base_revision:current.revision});}
    catch(e){status(e.status===409?'The project changed. Preview again.':e.message);return;}
    if(state.project?.slug!==p)return;
    saved=current.value;
    if(JSON.stringify(spec())===JSON.stringify(current.value))localStorage.removeItem(storage());
    await refresh();saved=state.project.element_program;$('element-pause').hidden=false;status('Applied to canvas.');
  });
  $('element-pause').onclick=()=>guard(async()=>{
    const p=slug,url=endpoint(),d=await api(url);if(!d.project.element_program || state.project?.slug!==p)return;
    await api(url+'/apply','POST',{element_program:{...d.project.element_program,enabled:false},base_revision:d.revision});
    if(state.project?.slug===p){await refresh();saved=state.project.element_program;invalidate();$('element-pause').hidden=true;status('Updates paused.');}
  });
}
