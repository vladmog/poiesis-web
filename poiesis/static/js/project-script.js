import {$,api,guard,toast} from './api.js';
import {state,selectedArtwork,subscribe} from './store.js';
import * as artwork from './artwork.js';
import * as studio from './studio.js';
import {render as redrawCanvas} from './stage.js';
import * as tracing from './script-trace.js';

const example='wording = "ADMIT ONE"\nangle = 20\n\nfor index, block in enumerate(blocks):\n    block.text = wording\n    block.hatch_angle = -angle if index % 2 else angle\n    block.offset_x_mm = index * 2';
let slug,owner,doc,pick=null,result=null,generation=0,reopen,refreshProject,saving=false;
const selectedTarget=':drawings';
let selectedIds=[];
const draftKey=()=> 'poiesis.script-preview.'+slug;
function target(){
  const paper=$('script-paper').value;
  return paper===selectedTarget?{drawings:[...selectedIds]}:{paper};
}
function draft(){
  return {...target(),source:$('script-source').value};
}
function sameTarget(a,b){
  return a?.paper===b?.paper && JSON.stringify(a?.drawings)===JSON.stringify(b?.drawings);
}
function matches(fields,script){
  return !!script && sameTarget(fields,script) && fields.source===script.python;
}
function remember(){
  try{
    const value=draft();
    if(matches(value,doc?.project.project_script))localStorage.removeItem(draftKey());
    else localStorage.setItem(draftKey(),JSON.stringify(value));
  }catch{}
}
function updateControls(){
  const saved=doc?.project.project_script;
  const fields=draft();
  $('script-apply').hidden=matches(fields,saved);
  const ready=!!(fields.paper || fields.drawings?.length);
  $('script-run').disabled=$('script-trace').disabled=!ready;
  $('script-apply').disabled=saving || !ready || !fields.source.trim();
  $('script-apply').textContent=saved?.enabled?'Apply changes':'Save and enable';
  $('script-toggle').hidden=!saved;
  $('script-toggle').disabled=saving;
  $('script-toggle').textContent=saved?.enabled?'Disable script':'Enable saved script';
  $('script-live').textContent=saved?.enabled?'Canvas and plot use the saved script.':'Canvas and plot use the starting layout.';
}
function sameScript(a,b){
  return a?.enabled===b?.enabled && sameTarget(a,b) && a?.python===b?.python;
}
function syncSaved(saved){
  const prior=doc.project.project_script;
  if(sameScript(prior,saved))return;
  const useSaved=saved && matches(draft(),prior);
  doc.project.project_script=saved;
  if(useSaved){
    $('script-source').value=saved.python;
    setTarget(saved);
  }
  remember();clearResult();updateControls();
}
function onPaper(art,paper){
  if(art.kind!=='text' || art.merged || art.members[0]?.text_options?.font!=='Helvetica')return false;
  const seen=new Set();
  for(let id=art.area;id && !seen.has(id);id=doc.areas.find(a=>a.id===id)?.parent){
    if(id===paper)return true;
    seen.add(id);
  }
  return false;
}
function inTarget(art){
  return $('script-paper').value===selectedTarget?selectedIds.includes(art.id):onPaper(art,$('script-paper').value);
}
function setTarget(spec){
  const select=$('script-paper');
  select.querySelector('option[value=":drawings"]')?.remove();
  selectedIds=[...(spec?.drawings || [])];
  if(selectedIds.length){
    select.add(new Option('Selected text blocks ('+selectedIds.length+')',selectedTarget));
    select.value=selectedTarget;
  }else if(spec?.paper)select.value=spec.paper;
}
function startTargetPick(){
  cancelPick();
  const ids=new Set($('script-paper').value===selectedTarget?selectedIds:[]);
  const arts=doc.artworks.filter(a=>a.area && a.kind==='text' && !a.merged && a.members[0]?.text_options?.font==='Helvetica');
  const host=$('script-target-options');
  host.replaceChildren();
  for(const art of arts){
    const paper=doc.areas.find(a=>a.kind==='paper' && onPaper(art,a.id));
    const b=document.createElement('button');
    b.type='button';b.textContent=[paper?.name,art.name].filter(Boolean).join(' · ');
    b.dataset.drawing=art.id;b.onclick=()=>pickDrawing(art.id);host.append(b);
  }
  for(const id of ids)if(!arts.some(a=>a.id===id))ids.delete(id);
  pick={ids,slug};
  document.body.dataset.scriptPick=slug;
  $('script-target-picker').hidden=false;
  renderTargetPick();
}
function renderTargetPick(){
  for(const b of $('script-target-options').children){
    b.setAttribute('aria-pressed',String(pick.ids.has(b.dataset.drawing)));
  }
  $('script-target-done').disabled=!pick.ids.size;
  $('script-target-done').textContent='Use text blocks ('+pick.ids.size+')';
  state.scriptTargetIds=pick.ids;redrawCanvas();
}
function cancelPick(){
  pick=null;delete document.body.dataset.scriptPick;
  $('script-target-picker').hidden=true;
  $('script-fields').hidden=$('script-pick-notice').hidden=true;
  if(state.scriptTargetIds){state.scriptTargetIds=null;redrawCanvas();}
}
function clearResult(){
  tracing.close();
  generation++;result=null;$('script-results').hidden=true;$('script-status').textContent='';
}
export function load(snapshot,scope){
  const sameProject=slug===snapshot.project.slug;
  if(!sameProject || doc?.revision!==snapshot.revision)clearResult();
  if(!sameProject){cancelPick();$('script-editor').open=false;}
  slug=snapshot.project.slug;owner=scope;doc=snapshot;
  let local;
  try{local=JSON.parse(localStorage.getItem(draftKey()));}catch{}
  const papers=doc.areas.filter(a=>a.kind==='paper' && doc.artworks.some(art=>onPaper(art,a.id)));
  $('script-paper').replaceChildren(...papers.map(a=>new Option(a.name,a.id)));
  const saved=doc.project.project_script;
  const previous=papers.find(p=>p.id===(local?.paper ?? saved?.paper)) || papers.find(p=>p.id===scope);
  const spec=local ?? saved;
  setTarget(spec?.drawings?spec:{paper:previous?.id});
  $('script-source').value=local?.source ?? saved?.python ?? example;
  updateControls();
  if(!papers.length && !selectedIds.length)$('script-status').textContent='Add Block Text to a paper to preview it here.';
}
function showResult(which){
  const paths=[],values=[];
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const d of result.drawings){
    for(const lines of [d.before,d.after])for(const line of lines)for(const [x,y] of line){
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
    }
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d',d[which].filter(l=>l.length).map(line=>'M'+line.map(p=>p.join(',')).join('L')).join(''));
    path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');
    paths.push(path);
    const v=which==='before'?d.base:d.result,li=document.createElement('li');
    li.textContent=d.name+' · '+v.text+' · '+v.hatch_angle+'° · X offset '+v.offset_x_mm+' mm';values.push(li);
  }
  const svg=$('script-ink');svg.replaceChildren(...paths);
  if(Number.isFinite(left)){
    const pad=Math.max(.015,(right-left)*.035,(bottom-top)*.035);
    svg.setAttribute('viewBox',[left-pad,top-pad,right-left+2*pad,bottom-top+2*pad].join(' '));
    svg.setAttribute('stroke-width',pad/12);
  }
  $('script-values').replaceChildren(...values);
  $('script-before').setAttribute('aria-pressed',String(which==='before'));
  $('script-after').setAttribute('aria-pressed',String(which==='after'));
  $('script-results').hidden=false;
}
async function run(){
  cancelPick();const token=++generation,project=slug;
  const status=$('script-status');status.textContent='Generating pen paths…';
  try{
    const data=await api('/api/projects/'+encodeURIComponent(project)+'/script/preview','POST',{
      ...target(),python:$('script-source').value,
    });
    if(token!==generation || state.project?.slug!==project)return;
    result=data;showResult('after');status.textContent='Preview only · '+data.drawings.length+' drawings';
  }catch(error){
    if(token===generation)status.textContent=error.message+(result?' · Showing the last successful preview.':'');
  }
}
function fieldButton(host,title,action){
  const b=document.createElement('button');b.type='button';b.textContent=title;
  b.onclick=()=>guard(action);host.append(b);
}
async function insert(code){
  const saved=pick;
  cancelPick();
  if(!saved || state.project?.slug!==saved.slug)return;
  if(!document.body.dataset.variables)await reopen(saved.owner);
  if(state.project?.slug!==saved.slug || !document.body.dataset.variables)return;
  const source=$('script-source');
  $('script-editor').open=true;source.value=saved.source;
  if(code!==null)source.setRangeText(code,saved.start,saved.end,'end');
  else source.setSelectionRange(saved.start,saved.end);
  remember();clearResult();updateControls();source.focus();
}
async function startTrace(originId,field){
  const project=state.project.slug;
  if(originId){
    await reopen(null);
    if(state.project?.slug!==project || !document.body.dataset.variables || !state.project.project_script?.enabled)return;
  }
  cancelPick();
  const version=tracing.versionKey(),token=++generation;
  const saved=state.project.project_script;
  const chosen=originId?saved:{...target(),python:$('script-source').value};
  if(!chosen)return;
  const live=saved?.enabled && sameTarget(saved,chosen) && saved.python===chosen.python;
  let trace=live && tracing.savedTrace();
  if(!trace){
    $('script-status').textContent='Tracing assignments…';
    try{
      const data=await api('/api/projects/'+encodeURIComponent(project)+'/script/preview','POST',{
        paper:chosen.paper,drawings:chosen.drawings,python:chosen.python
      });
      trace=data.trace;
    }catch(error){
      if(generation===token)$('script-status').textContent=error.message;
      return;
    }
  }
  if(token!==generation || project!==state.project?.slug ||
      !document.body.dataset.variables || (!$('script-editor').open && !originId))return;
  if(version!==tracing.versionKey()) {
    $('script-status').textContent='The project changed. Trace again to see the current assignments.';return;
  }
  $('script-status').textContent='';
  if(!trace){$('script-status').textContent='Restart Studio to load script tracing.';return;}
  tracing.show(chosen.python,trace,{id:originId,line:trace[originId]?.[field]?.line,saved:live});
}
export function pickDrawing(id){
  if(tracing.pick(id))return true;
  if(!pick || pick.slug!==state.project?.slug)return false;
  const intent=pick,art=state.artworks.find(a=>a.id===id);
  if(pick.ids){
    if(!$('script-target-options').querySelector('[data-drawing="'+CSS.escape(id)+'"]')){
      toast('Choose a Block Text drawing.');return true;
    }
    if(!pick.ids.delete(id)){
      if(pick.ids.size>=128){toast('Choose up to 128 text blocks.');return true;}
      pick.ids.add(id);
    }
    renderTargetPick();return true;
  }
  if(!art || !inTarget(art)){
    toast('Choose Block Text included in the script target.');return true;
  }
  guard(async()=>{
    await artwork.select(id);
    if(pick!==intent || state.project?.slug!==intent.slug || selectedArtwork()?.id!==id)return;
    studio.inspect();$('drawing-section').open=true;$('script-pick-notice').hidden=false;
  });
  return true;
}
function chooseField(){
  cancelPick();const source=$('script-source');
  pick={start:source.selectionStart,end:source.selectionEnd,source:source.value,slug,owner};
  document.body.dataset.scriptPick=slug;
  const host=$('script-fields');host.replaceChildren();host.hidden=false;
  const hint=document.createElement('p');hint.textContent='Choose a variable or a drawing. You can also tap a drawing’s canvas label.';host.append(hint);
  for(const v of doc.values || []){
    const scope=doc.areas.find(a=>a.id===v.scope)?.name || 'Project';
    fieldButton(host,scope+' · '+v.name+' = '+v.value,()=>insert(variableRef(v.name,v.scope)));
  }
  for(const a of doc.artworks.filter(inTarget)){
    fieldButton(host,a.name,()=>pickDrawing(a.id));
  }
  fieldButton(host,'Cancel',cancelPick);
}
function variableRef(name,scope){
  return 'var('+[name,...(scope?[scope]:[])].map(x=>JSON.stringify(x)).join(', ')+')';
}
async function saveScript(toggle){
  if(saving)return;
  const project=slug,url='/api/projects/'+encodeURIComponent(project)+'/composition';
  const before=doc.project.project_script, fields=draft();
  const next=toggle?{...before,enabled:!before.enabled}:{...target(),python:fields.source,enabled:true};
  const active=()=>slug===project && state.project?.slug===project;
  saving=true;updateControls();
  try{
    const current=await api(url);
    if(!active())return;
    if(!sameScript(current.project.project_script,before)){
      syncSaved(current.project.project_script);
      throw Error('The saved script changed. Review it before applying your edit.');
    }
    await api(url+'/apply','POST',{project_script:next,base_revision:current.revision});
    if(!active())return;
    await refreshProject();
  }catch(error){
    if(active())$('script-status').textContent=error.message;
  }finally{
    saving=false;updateControls();
  }
}
export function wire(open,refresh){
  reopen=open;refreshProject=refresh;
  tracing.wire((id,field)=>guard(()=>startTrace(id,field)));
  $('script-choose-drawings').onclick=startTargetPick;
  $('script-target-done').onclick=()=>{
    setTarget({drawings:[...pick.ids]});cancelPick();remember();clearResult();updateControls();
  };
  $('script-target-cancel').onclick=cancelPick;
  new MutationObserver(()=>{
    if(pick?.ids && !document.body.dataset.variables)cancelPick();
  }).observe(document.body,{attributes:true,attributeFilter:['data-variables']});
  $('script-editor').addEventListener('toggle',()=>{if(pick?.ids && !$('script-editor').open)cancelPick();});
  $('script-trace').onclick=()=>guard(()=>startTrace());
  subscribe(()=>{
    if(pick && state.project?.slug!==pick.slug)cancelPick();
    if(doc && state.project?.slug===slug)syncSaved(state.project.project_script);
    tracing.sync();
  });
  $('script-apply').onclick=()=>saveScript(false);
  $('script-toggle').onclick=()=>saveScript(true);
  $('script-run').onclick=run;
  $('script-restore').onclick=()=>{
    cancelPick();
    $('script-source').value=example;
    remember();clearResult();updateControls();
    if($('script-paper').value)run();
    else $('script-status').textContent='Example restored. Add Block Text to a paper to preview it.';
  };
  $('script-source').oninput=()=>{cancelPick();remember();clearResult();updateControls();};
  $('script-paper').onchange=()=>{cancelPick();remember();clearResult();updateControls();};
  $('script-before').onclick=()=>showResult('before');
  $('script-after').onclick=()=>showResult('after');
  $('script-insert').onclick=chooseField;
  $('script-pick-cancel').onclick=()=>guard(()=>insert(null));
  // Intercept before the regular scrub, text focus and variable-link handlers.
  for(const type of ['pointerdown','click'])window.addEventListener(type,e=>{
    if(!pick || pick.ids)return;
    if(pick.slug!==state.project?.slug){cancelPick();return;}
    const field=e.target.closest?.('#text-input,#block-angle,[for="block-angle"],[data-script-variable]');
    if(!field || !field.closest('#inspector'))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(type!=='click')return;
    if(field.dataset.scriptVariable){
      guard(()=>insert(variableRef(...JSON.parse(field.dataset.scriptVariable))));return;
    }
    const art=selectedArtwork();
    if(!art || !inTarget(art)){toast('Choose Block Text included in the script target.');return;}
    guard(()=>insert('drawing('+JSON.stringify(art.id)+').'+(field.id==='text-input'?'text':'hatch_angle')));
  },true);
  $('btn-editor-close').addEventListener('click',cancelPick);
}
