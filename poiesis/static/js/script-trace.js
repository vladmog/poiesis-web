// Read-only inspection of the field assignments from one execution.
import {$} from './api.js';
import {state,selectedArtwork} from './store.js';
import {render as redrawCanvas} from './stage.js';

const names={text:'Text',hatch_angle:'Hatch angle',offset_x_mm:'X offset'};
let session=null,inspected=null;

export function versionKey(){
  const v=state.documentVersion;
  return v && [v.session,v.project,v.revision,v.composition].join('/');
}
export function savedTrace(){
  const plan=state.plan, v=plan?.documentVersion;
  if(!state.project?.project_script?.enabled || !v || versionKey()!==[v.session,v.project,v.revision,v.composition].join('/'))return null;
  return plan.script_trace;
}
function formatted(field,value){
  if(field==='text')return '“'+value+'”';
  return String(value)+(field==='hatch_angle'?'°':' mm');
}
function lineButton(number){
  return $('script-trace-lines').querySelector('[data-line="'+number+'"]');
}
function revealLine(number){
  const list=$('script-trace-lines'),button=lineButton(number);
  if(!button)return;
  const box=button.getBoundingClientRect(),view=list.getBoundingClientRect();
  if(box.top<view.top || box.bottom>view.bottom)list.scrollTop+=box.top-view.top-list.clientHeight/3;
}
function textNode(tag,text){
  const el=document.createElement(tag);
  el.textContent=text;
  return el;
}
function showAssignment(line){
  const target=lineButton(line);
  if(!target)return;
  const selected=!target.hasAttribute('aria-current');
  for(const b of $('script-trace-lines').querySelectorAll('[aria-current]'))b.removeAttribute('aria-current');
  for(const b of $('script-trace-values').querySelectorAll('[data-source-line]')){
    b.setAttribute('aria-pressed',String(selected && Number(b.dataset.sourceLine)===line));
  }
  if(!selected)return;
  target.setAttribute('aria-current','location');
  revealLine(line);
  target.focus({preventScroll:true});
  target.scrollIntoView({block:'nearest',inline:'nearest'});
}
function fieldTable(entries,changed){
  const table=document.createElement('table'),header=table.createTHead().insertRow();
  for(const title of changed?['Field','Before script','After script']:['Field','Value']){
    const th=textNode('th',title);
    th.scope='col';header.append(th);
  }
  const body=table.createTBody();
  for(const [field,entry] of entries){
    const row=body.insertRow(),th=textNode('th',names[field]);
    th.scope='row';
    const link=textNode('button','Show line '+entry.line);
    link.type='button';link.dataset.sourceLine=entry.line;
    link.setAttribute('aria-pressed','false');link.onclick=()=>showAssignment(entry.line);
    th.append(link);row.append(th);
    if(changed)row.append(textNode('td',formatted(field,entry.base)));
    row.append(textNode('td',formatted(field,entry.value)));
  }
  return table;
}
function drawingReport(art,entries,line,otherFields){
  const group=document.createElement('section');
  if(line){
    const name=state.artworks.find(a=>a.id===art)?.name || art;
    group.append(textNode('h4',name));
  }
  const changed=entries.filter(([,e])=>e.base!==e.value);
  const unchanged=entries.filter(([,e])=>e.base===e.value);
  if(changed.length)group.append(fieldTable(changed,true));
  if(unchanged.length){
    const details=document.createElement('details');
    details.open=!changed.length;
    details.append(textNode('summary',unchanged.length+(unchanged.length===1?' unchanged field':' unchanged fields')),
      fieldTable(unchanged,false));
    group.append(details);
  }
  if(otherFields.length){
    const details=document.createElement('details');
    details.append(textNode('summary',otherFields.length+(otherFields.length===1?' other scripted field':' other scripted fields')),
      fieldTable(otherFields,true));
    group.append(details);
  }
  return group;
}
function choose({line,id}){
  if(!session)return;
  session.line=line;
  const ids=new Set(),lines=new Set(),writes=new Set(),groups=[];
  if(line)lines.add(line);
  if(id)ids.add(id);
  for(const [art,fields] of Object.entries(line || id?session.trace:{})){
    if(id && art!==id)continue;
    const allFields=Object.entries(fields);
    const entries=line?allFields.filter(([,e])=>e.lines.includes(line)):allFields;
    if(!entries.length)continue;
    ids.add(art);
    if(id)for(const [,entry] of entries){
      writes.add(entry.line);
      for(const n of entry.lines)lines.add(n);
    }
    const otherFields=line?allFields.filter(([,e])=>!e.lines.includes(line)):[];
    groups.push(drawingReport(art,entries,line,otherFields));
  }
  for(const b of $('script-trace-lines').querySelectorAll('button')){
    b.removeAttribute('aria-current');
    b.setAttribute('aria-pressed',String(lines.has(Number(b.dataset.line))));
    b.classList.toggle('trace-write',writes.has(Number(b.dataset.line)));
  }
  const heading=$('script-trace-selection');
  if(id){
    const name=state.artworks.find(a=>a.id===id)?.name || 'Drawing';
    heading.replaceChildren(textNode('span','Selected drawing'),textNode('strong',name));
  }else if(line){
    heading.replaceChildren(textNode('strong','Line '+line+' affects '+ids.size+(ids.size===1?' drawing':' drawings')));
  }else{
    heading.textContent='Tap a line or a drawing.';
  }
  if((id || line) && !groups.length)groups.push(textNode('p',id?'The script assigns no fields on this drawing.':'This line sets no final field value.'));
  $('script-trace-values').replaceChildren(...groups);
  if(writes.size)revealLine(Math.min(...writes));
  state.scriptTrace.ids=ids;
  redrawCanvas();
}
export function pick(id){
  if(!session || !document.body.dataset.variables)return false;
  choose({id});return true;
}
export function show(source,trace,{id,line,saved=false}={}){
  session={trace,version:versionKey()};
  state.scriptTrace={targets:new Set(Object.keys(trace)),ids:new Set()};
  document.body.dataset.scriptTrace='true';
  $('script-editor').open=true;
  $('script-trace-panel').hidden=false;
  $('script-trace-title').textContent=saved?'Trace saved script':'Trace draft';
  const lines=source.split('\n').map((text,index)=>{
    const b=document.createElement('button'),n=document.createElement('span'),code=document.createElement('code');
    b.type='button';b.dataset.line=index+1;b.setAttribute('aria-pressed','false');
    n.textContent=index+1;code.textContent=text || ' ';b.append(n,code);
    b.onclick=()=>choose(session.line===index+1?{}:{line:index+1});return b;
  });
  $('script-trace-lines').replaceChildren(...lines);
  choose(id?{id}:{line});
  if(id && line)showAssignment(line);
  else if(line)revealLine(line);
}
export function close(){
  if(!session)return;
  session=null;state.scriptTrace=null;delete document.body.dataset.scriptTrace;
  $('script-trace-panel').hidden=true;
  $('script-trace-lines').replaceChildren();$('script-trace-values').replaceChildren();
  redrawCanvas();
}
export function sync(){
  if(session && (versionKey()!==session.version || !document.body.dataset.variables))close();
  const art=state.focus==='art' && selectedArtwork();
  const fields=savedTrace()?.[art?.id];
  if(inspected===fields)return;
  inspected=fields;
  for(const [key,name] of Object.entries(names)){
    const button=$('script-origin-'+key),entry=fields?.[key];
    button.hidden=!entry;
    if(entry)button.textContent=name+' from script · '+formatted(key,entry.value)+' · line '+entry.line;
  }
}
export function wire(openOrigin){
  $('script-trace-exit').onclick=()=>{close();$('script-trace').focus();};
  for(const key of Object.keys(names)){
    $('script-origin-'+key).onclick=()=>openOrigin(selectedArtwork()?.id,key);
  }
  new MutationObserver(()=>{
    if(!document.body.dataset.variables || document.body.dataset.workspace!=='compose')close();
  }).observe(document.body,{attributes:true,attributeFilter:['data-variables','data-workspace']});
  $('script-editor').addEventListener('toggle',()=>{if(!$('script-editor').open)close();});
}
