import {syncGraph,wireGraph} from './variable-graph.js';
import {$,api,toast,guard} from './api.js';
import {state,selectedArtwork,selectedArea} from './store.js';
import * as artwork from './artwork.js';
import * as projectScript from './project-script.js';
import * as studio from './studio.js';
import {linkFields,sharedFields} from './link-fields.js';
import {getSelection,subscribeSelection} from './contents-drag.js';
import * as stage from './stage.js';
import * as sheets from './sheets.js';

const textFields={'text-input':'text','text-size':'size_in','text-line':'line_spacing','block-angle':'hatch_angle','block-spacing':'hatch_spacing_mm','block-x':'spiral_center_x','block-y':'spiral_center_y'};
const fields=art=>art?.kind==='text'?Object.entries(textFields):
  art?.kind==='photo'?[...document.querySelectorAll('#art-editor input[id^="photo-"][type="range"]')].map(el=>[el.id,el.name]):[];
const same=(a,b)=>a.scope===b.scope && a.name===b.name;
let slug,scope,snapshot,original,choosing,changed,timer,serial=0,busy=false;
const panelOpen=()=>!!document.body.dataset.variables;
let opening=0;
const base=()=>'/api/projects/'+encodeURIComponent(slug);
const data=()=>structuredClone({definitions:[],bindings:[],...snapshot.project.variables});
function visible(owner,area){
  while(area && area!==owner)area=state.areas.find(a=>a.id===area)?.parent;
  return !owner || area===owner;
}
function config(){
  const type=$('variable-type').value,python=$('variable-source').value==='python';
  return {scope,name:$('variable-name').value.trim(),type,python:python?$('variable-python').value:null,
    value:type==='text'?$('variable-text').value:Number($('variable-number').value)};
}
function withDefinition(){
  const model=data(),d=config();
  if(!original && model.definitions.some(v=>same(v,d)))throw Error('Choose a unique variable name in this scope.');
  if(original)model.definitions[model.definitions.findIndex(v=>same(v,original))]=d;
  else model.definitions.push(d);
  return model;
}
function message(v){$('variable-result').textContent=v;}
function preview(){
  clearTimeout(timer);
  const token=++serial;
  if(!config().name){message('');return;}
  timer=setTimeout(async()=>{
    try{
      const d=config(),rows=await api(base()+'/variables/evaluate','POST',withDefinition());
      if(token===serial)message('Result · '+rows.find(r=>same(r,d)).value);
    }catch(e){if(token===serial)message(e.message);}
  },180);
}
function inputs(){
  const python=$('variable-source').value==='python',text=$('variable-type').value==='text';
  $('variable-help').hidden=$('variable-python').hidden=!python;
  $('variable-number').hidden=python || text;$('variable-text').hidden=python || !text;
  const label=$('variable-input-label');label.textContent=python?'Python calculation':'Value';
  label.htmlFor=python?'variable-python':text?'variable-text':'variable-number';
  preview();
}
function edit(name){
  const model=data(),local=model.definitions.filter(v=>v.scope===scope);
  original=local.find(v=>v.name===name);
  drawRows(local,model);
  const d=original || {name:'',type:'number',value:0};
  $('variable-name').value=d.name;$('variable-name').readOnly=!!original;
  $('variable-type').value=d.type;$('variable-source').value=d.python==null?'value':'python';
  $('variable-python').value=d.python || '';$('variable-number').value=d.type==='number'?d.value:0;
  $('variable-text').value=d.type==='text'?d.value:'';
  $('variable-uses').hidden=$('variable-delete').hidden=!original;
  const choices=state.artworks.filter(a=>!a.merged && (a.kind==='text' || (d.type==='number' && a.kind==='photo')) && visible(scope,a.area));
  const select=$('variable-art');select.replaceChildren(...choices.map(a=>new Option(a.name,a.id)));
  if(choices.some(a=>a.id===selectedArtwork()?.id))select.value=selectedArtwork().id;
  $('variable-use').disabled=!choices.length;
  drawLinks(model,d);
  inputs();
}
async function open(owner,name){
  finishPicker();choosing=null;render();slug=state.project.slug;scope=owner;
  const ticket=++opening;
  sheets.close();studio.inspect(true);
  const panel=$('variables-editor');
  panel.setAttribute('aria-busy','true');
  $('variables-title').textContent=(state.areas.find(a=>a.id===owner)?.name || state.project.name)+' · Variables';
  let current;
  try{current=await api(base()+'/composition');}
  catch(error){if(ticket===opening && panelOpen())$('btn-editor-close').click();throw error;}
  finally{if(ticket===opening)panel.removeAttribute('aria-busy');}
  if(ticket!==opening || !panelOpen())return;
  if(current.project.slug!==slug || current.project.slug!==state.project.slug || scope!==owner)return;
  snapshot=current;
  projectScript.load(current,owner);
  $('variables-title').textContent=(state.areas.find(a=>a.id===owner)?.name || current.project.name)+' · Variables';
  $('variable-definition').open=!!name || !data().definitions.some(v=>v.scope===owner);
  edit(name ?? data().definitions.find(v=>v.scope===owner)?.name);

  if(current.project.variable_error)message(current.project.variable_error);
}
async function save(model,name){
  if(busy)throw Error('Finishing the previous variable edit.');
  busy=true;$('variables-editor').inert=true;const project=slug,ticket=opening,endpoint=base()+'/composition';
  try{
    await api(endpoint+'/apply','POST',{variables:model,base_revision:snapshot.revision});
    if(state.project?.slug!==project || ticket!==opening)throw Error('Project or editor changed during save.');
    const current=await api(endpoint);
    if(state.project?.slug!==project || ticket!==opening)return;
    snapshot=current;
    await changed();
    if(ticket===opening && panelOpen())edit(name);
  }finally{busy=false;$('variables-editor').inert=false;}
}
function pickField(field){
  return guard(async()=>{
    const target=choosing;
    if(!target || busy)return;
    const model=data();
    model.bindings=model.bindings.filter(b=>!(b.artwork===target.artwork && b.field===field));
    model.bindings.push({...target,field});
    await save(model,target.name);
    choosing=null;render();toast('Linked to '+target.name);
  });
}
export function render(){
  if(picker && (!panelOpen() || state.project?.slug!==slug))finishPicker();
  updateEntryPoints();syncGraph();
  const art=selectedArtwork(),active=state.focus==='art' && art;
  if(choosing && (state.project?.slug!==slug || art?.id!==choosing.artwork))choosing=null;
  const links=state.project?.variables?.bindings || [];
  const seen=new Set(),controlled=new Set();
  for(const [id,field] of fields(active)){
    const el=$(id);if(!el || !$('art-editor').contains(el))continue;
    const link=links.find(b=>b.artwork===art.id && b.field===field);
    const pick=choosing && ((original?.type==='text')===(field==='text'));
    if(!link && !pick)continue;
    // Keep the field visible and let the adjacent control explain its owner.
    const owner=el.closest('.photo-knob,.field,.row') || el.parentElement;
    let btn=owner.querySelector('[data-variable-field="'+field+'"]');
    if(!btn){btn=document.createElement('button');btn.type='button';btn.dataset.variableField=field;owner.append(btn);}
    seen.add(btn);controlled.add(el);
    el.dataset.variableControl=field;
    el.setAttribute('aria-describedby',btn.id='binding-'+id);
    el.tabIndex=-1;
    btn.classList.toggle('assign-variable',!!pick);
    btn.textContent=pick?'Use '+choosing.name:'↗ '+link.name;
    btn.onclick=()=>pick?pickField(field):guard(()=>open(link.scope,link.name));
  }
  for(const button of document.querySelectorAll('[data-variable-field]'))if(!seen.has(button))button.remove();
  for(const input of document.querySelectorAll('[data-variable-control]')){
    if(!controlled.has(input)){
      delete input.dataset.variableControl;input.removeAttribute('tabindex');input.removeAttribute('aria-describedby');
    }
  }
  $('variable-stop').hidden=!choosing;
}
export function wire(onChanged){
  changed=onChanged;wireGraph();
  document.addEventListener('poiesis:parameter-edit',()=>guard(async()=>{
    if(!panelOpen() || state.project?.slug!==slug)return;
    const ticket=opening,current=await api(base()+'/composition');
    if(ticket!==opening || !panelOpen() || current.project.slug!==slug)return;
    snapshot=current;projectScript.load(current,scope);edit(original?.name);
  }));
  projectScript.wire(open,async()=>{
    const project=slug,ticket=opening,current=await api(base()+'/composition');
    if(state.project?.slug!==project)return;
    if(ticket===opening)snapshot=current;
    await onChanged();
  });
  // Handle a bound input ahead of slider, scrub and text focus handlers.
  for(const event of ['pointerdown','click'])window.addEventListener(event,e=>{
    const input=e.target.closest?.('[data-variable-control]');
    if(!input || !$('art-editor').contains(input))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(event==='click')document.getElementById('binding-'+input.id)?.click();
  },true);
  document.addEventListener('poiesis:open-element-script',()=>guard(async()=>{await open(null);$('element-editor').open=true;}));
  $('project-variables').onclick=()=>guard(()=>open(null));
  $('area-variables').onclick=()=>guard(()=>open(selectedArea()?.id));

  $('new-variable').onclick=()=>{edit('');$('variable-definition').open=true;$('variable-name').focus();};
  $('group-link').onclick=()=>guard(()=>startPicker(groupArts()));
  $('art-link').onclick=()=>guard(()=>startPicker([selectedArtwork()]));
  subscribeSelection(updateEntryPoints);
  document.addEventListener('poiesis:binding-label',e=>toggleLabel(e.detail));
  document.addEventListener('contextmenu',e=>{
    const el=e.target.closest('#art-editor label');
    const pair=fields(selectedArtwork()).find(([id])=>id===el?.htmlFor);
    if(!pair)return;
    e.preventDefault();guard(()=>startPicker([selectedArtwork()],pair[1]));
  });
  $('variable-source').onchange=$('variable-type').onchange=inputs;
  for(const id of ['variable-name','variable-text','variable-number','variable-python'])$(id).oninput=preview;
  $('variable-save').onclick=()=>guard(()=>save(withDefinition(),config().name));
  $('variable-delete').onclick=()=>guard(()=>{
    const next=data();
    next.definitions=next.definitions.filter(d=>!same(d,original));
    next.bindings=next.bindings.filter(b=>!same(b,original));
    for(const group of next.groups || [])group.inputs=group.inputs.filter(i=>i.kind==='readout' || (!same(i.variable,original) && !(i.y && same(i.y,original))));
    return save(next);
  });
  $('variable-use').onclick=()=>guard(async()=>{
    const id=$('variable-art').value;
    await save(withDefinition(),original.name);
    delete document.body.dataset.variables;
    await artwork.select(id);
    snapshot=await api(base()+'/composition');
    choosing={artwork:id,scope,name:original.name};
    $('drawing-section').open=true;render();
  });
  $('variable-stop').onclick=()=>{choosing=null;render();};
}

function button(label,run){
  const b=document.createElement('button');b.type='button';b.textContent=label;
  b.onclick=()=>guard(run);return b;
}
function drawRows(local,model){
  const host=$('variable-rows');host.replaceChildren();
  for(const d of local){
    const row=document.createElement('div');row.className='variable-row';
    const name=button(d.name,()=>{edit(d.name);$('variable-definition').open=true;});
    const value=document.createElement('input');value.type=d.type==='number'?'number':'text';value.step='any';
    value.dataset.scriptVariable=JSON.stringify([d.name,d.scope]);value.setAttribute('aria-label',d.name+' value');value.readOnly=d.python!=null;
    value.value=snapshot.values?.find(v=>same(v,d))?.value ?? d.value;
    value.onchange=()=>guard(async()=>{
      const next=data();next.definitions.find(v=>same(v,d)).value=d.type==='text'?value.value:value.valueAsNumber;
      await save(next,d.name);
    });
    const count=model.bindings.filter(b=>same(b,d)).length;
    row.append(name,value,button('Used by '+count,()=>{edit(d.name);$('variable-links').scrollIntoView({block:'nearest'});}));
    host.append(row);
  }
}
function drawLinks(model,d){
  const host=$('variable-links');host.replaceChildren();
  for(const link of model.bindings.filter(b=>same(b,d))){
    const art=snapshot.artworks.find(a=>a.id===link.artwork);
    const field=linkFields(art).find(f=>f.field===link.field);
    const row=document.createElement('div'),label=document.createElement('label'),input=document.createElement('input');
    row.className='binding-row';input.value=link.python || link.name;input.spellcheck=false;
    label.textContent=(art?.name || link.artwork)+' · '+(field?.title || link.field);
    label.append(input);const result=document.createElement('output');result.textContent=field?' = '+field.value:'';
    async function update(remove){
      const next=data(),i=next.bindings.findIndex(b=>b.artwork===link.artwork && b.field===link.field);
      if(remove)next.bindings.splice(i,1);
      else next.bindings[i].python=input.value.trim() || null;
      await save(next,d.name);
    }
    const apply=button('Apply formula',()=>update(false));
    input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();apply.click();}};
    row.append(label,result,apply,button('Unlink',()=>update(true)));
    if(field)row.append(button('Link more',()=>startPicker([art],field.field,d)));
    host.append(row);
  }
}
let picker=null;
function groupArts(){
  const selected=getSelection();
  return selected.areas.length?[]:state.artworks.filter(a=>selected.artworks.includes(a.id));
}
function updateEntryPoints(){
  $('group-link').hidden=!sharedFields(groupArts()).length;
  $('art-link').hidden=state.focus!=='art' || !linkFields(selectedArtwork()).length;
}
function finishPicker(){
  picker=null;delete document.body.dataset.bindingLabels;
  document.querySelectorAll('.binding-picked').forEach(n=>n.classList.remove('binding-picked'));
  $('binding-picker').hidden=true;$('variable-manager').hidden=false;
}
function setHint(){
  document.querySelectorAll('#canvas-names [data-key]').forEach(n=>n.classList.toggle('binding-picked',picker.ids.has(n.dataset.key.slice(4)) && n.dataset.key.startsWith('art:')));
  const hint=$('binding-count');
  if(hint)hint.textContent=picker.ids.size+' selected · Tap drawing labels to add or remove.';
}
function toggleLabel({kind,id}){
  if(!picker || busy)return;
  const art=state.artworks.find(a=>a.id===id);
  if(kind!=='art' || !linkFields(art).some(f=>f.semantic===picker.field.semantic)){
    toast('Choose a drawing with the same '+picker.field.title+' field.');return;
  }
  if(picker.ids.has(id))picker.ids.delete(id);
  else{
    if(picker.fixed && !visible(picker.fixed.scope,art.area)){toast('This drawing is outside the variable’s scope.');return;}
    picker.ids.add(id);
  }
  refreshChoices();setHint();stage.render();
}
function commonScopes(ids){
  const arts=state.artworks.filter(a=>ids.has(a.id)),owners=[];
  let id=arts[0]?.area;
  while(id){
    if(arts.every(a=>visible(id,a.area)))owners.push(id);
    id=state.areas.find(a=>a.id===id)?.parent;
  }
  return [...owners,null];
}
function refreshChoices(){
  const {field,ids,fixed}=picker,select=$('bind-existing'),owner=$('bind-scope');
  const scopes=commonScopes(ids),prior=owner.value,existing=select.value;
  const candidates=data().definitions.filter(d=>d.type===field.type && scopes.includes(d.scope));
  select.closest('label').hidden=candidates.length===0;
  select.replaceChildren(new Option('Create variable…',''),...candidates.map(d=>
    new Option(d.name+' · '+(state.areas.find(a=>a.id===d.scope)?.name || 'Project'),JSON.stringify([d.scope,d.name]))));
  select.value=fixed?JSON.stringify([fixed.scope,fixed.name]):existing;
  if(select.selectedIndex<0)select.value='';
  owner.replaceChildren(...scopes.map(id=>new Option(state.areas.find(a=>a.id===id)?.name || 'Project',id || '')));
  if(picker.manualScope && scopes.includes(prior || null))owner.value=prior;
  $('bind-new').hidden=!!select.value;
  $('bind-done').disabled=!ids.size && !fixed;
}
async function startPicker(arts,initial,fixed){
  const shared=sharedFields(arts);
  if(!shared.length)throw Error('Select drawings with a shared field.');
  const field=shared.find(f=>f.field===initial) || shared[0];
  const ids=new Set(arts.map(a=>a.id));
  const openingTicket=opening+1;
  await open(fixed?fixed.scope:commonScopes(ids)[0],fixed?.name);
  if(!panelOpen() || opening!==openingTicket)return;
  if(fixed){
    for(const b of data().bindings.filter(b=>same(b,fixed) && b.field===field.field)){
      const a=state.artworks.find(a=>a.id===b.artwork);
      if(linkFields(a).some(f=>f.semantic===field.semantic))ids.add(b.artwork);
    }
  }
  picker={field,ids,fixed,previous:new Set(ids),shared,manualScope:false};
  $('variable-manager').hidden=true;
  const host=$('binding-picker');host.hidden=false;
  host.innerHTML='<h3>Assign variable</h3><label>Field<select id="bind-field"></select></label><label>Variable<select id="bind-existing"></select></label><div id="bind-new"><label>Name<input id="bind-name" autocapitalize="none" spellcheck="false"></label><label>Scope<select id="bind-scope"></select></label><output id="bind-value"></output></div><p id="binding-count"></p>';
  const fieldSelect=$('bind-field');
  fieldSelect.replaceChildren(...shared.map(f=>new Option(f.title,f.semantic)));fieldSelect.value=field.semantic;
  fieldSelect.disabled=!!fixed;
  function updateField(){
    picker.field=shared.find(f=>f.semantic===fieldSelect.value);
    $('bind-value').textContent='Initial value · '+picker.field.value;
    refreshChoices();setHint();
  }
  fieldSelect.onchange=()=>{
    // Changing fields starts again from the drawings that launched the picker.
    picker.ids=new Set(arts.map(a=>a.id));updateField();
  };
  $('bind-existing').disabled=!!fixed;
  $('bind-existing').onchange=()=>{$('bind-new').hidden=!!$('bind-existing').value;};
  $('bind-scope').onchange=()=>{picker.manualScope=true;};
  const done=button('Done',commitPicker);done.id='bind-done';
  host.append(done,button('Cancel',()=>{finishPicker();stage.render();}));
  $('bind-name').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();done.click();}};
  document.body.dataset.bindingLabels='true';updateField();stage.render();
}
async function commitPicker(){
  const {ids,field,fixed,previous}=picker;
  const model=data(),existing=$('bind-existing').value;
  let def=fixed;
  if(existing){
    const [owner,name]=JSON.parse(existing);
    def=model.definitions.find(d=>d.scope===owner && d.name===name);
  }else if(!def){
    def={name:$('bind-name').value.trim(),scope:$('bind-scope').value || null,type:field.type,value:field.value};
    if(!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(def.name))throw Error('Use a Python variable name, such as base_spacing.');
    if(model.definitions.some(d=>same(d,def)))throw Error('That name already exists in this scope.');
    model.definitions.push(def);
  }
  if(fixed)model.bindings=model.bindings.filter(b=>!(same(b,fixed) && b.field===field.field && previous.has(b.artwork) && !ids.has(b.artwork)));
  for(const artwork of ids){
    const old=model.bindings.find(b=>b.artwork===artwork && b.field===field.field);
    if(old && same(old,def))continue;
    const link={artwork,field:field.field,name:def.name,scope:def.scope};
    if(old)model.bindings[model.bindings.indexOf(old)]=link;
    else model.bindings.push(link);
  }
  const draft=picker;
  await save(model,def.name);
  if(draft!==picker || !panelOpen())return;
  finishPicker();
  scope=def.scope;$('variables-title').textContent=(state.areas.find(a=>a.id===scope)?.name || state.project.name)+' · Variables';
  edit(def.name);stage.render();
}
