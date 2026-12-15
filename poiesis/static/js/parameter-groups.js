import {$,guard,toast} from './api.js';
import {state,clearSelection} from './store.js';
import * as contents from './contents-drag.js';
import {icon} from './icons.js';
import * as stage from './stage.js';
import * as sheets from './sheets.js';
import {button,node,sameRef,refOf,scopeName,editParameters} from './parameter-data.js';

// Lay out controls in a fixed local coordinate system, then project the whole panel.
const PANEL_PX_PER_INCH=96;
let config=null,project=null;
const panels=new Map(),locations=new Map(),pendingValues=new Map();
let saveErrorSignature;
const groupSaves=new Map();
const model=()=>state.project?.variables || {};
const definitions=()=>model().definitions || [];
const groups=()=>model().groups || [];
const currentGroup=id=>groups().find(g=>g.id===id);
function requiredGroup(model,id){
  const g=model.groups.find(g=>g.id===id);
  if(!g)throw Error('This group has been removed.');
  return g;
}
const label=(text,el)=>{const l=node('label',text);l.className='field';l.append(el);return l;};
function numberInput(value,title){
  const input=node('input');input.type='number';input.step='any';input.value=value;input.setAttribute('aria-label',title);return input;
}
function axisForm(axis){
  const kind=$('pg-kind').value, numeric=kind!=='text', select=node('select'),name=node('input');
  const available=[...definitions(),...config.defs].filter(d=>d.python==null && d.type===(numeric?'number':'text'));
  select.add(new Option('New variable…',''));
  for(const d of available)select.add(new Option(scopeName(d)+' · '+d.name,JSON.stringify(refOf(d))));
  const host=node('div');host.className='pg-axis';
  const base=kind==='xy'?axis.toLowerCase():kind;
  const used=new Set([...definitions(),...config.defs].filter(d=>d.scope==null).map(d=>d.name));
  let suggested=base;
  for(let suffix=2;used.has(suggested);suffix++)suggested=base+suffix;
  name.placeholder='Variable name';name.value=suggested;
  host.append(label(kind==='xy'?axis+' variable name':'Variable name',name));
  if(available.length){
    const options=node('details');options.append(node('summary','Use an existing variable'),select);host.append(options);
    select.setAttribute('aria-label',kind==='xy'?axis+' existing variable':'Existing variable');
    select.onchange=()=>{name.parentElement.hidden=!!select.value;};
  }
  const low=numberInput(0,axis+' minimum'),high=numberInput(100,axis+' maximum');
  if(numeric){const limits=node('div');limits.className='grid2';limits.append(label('Minimum',low),label('Maximum',high));host.append(limits);}
  $('pg-axes').append(host);
  return ()=>{
    const ref=select.value?JSON.parse(select.value):{name:name.value.trim(),scope:null};
    if(!ref.name.match(/^[A-Za-z][A-Za-z0-9_]{0,47}$/))throw Error('Enter a Python variable name.');
    const min=low.valueAsNumber,max=high.valueAsNumber;
    if(numeric && !(min<max))throw Error('Maximum must exceed minimum.');
    if(!select.value && [...definitions(),...config.defs].some(d=>sameRef(d,ref)))throw Error('Choose the existing variable from the list.');
    return {ref,min,max,def:select.value?null:{...ref,type:numeric?'number':'text',value:numeric?Math.max(min,Math.min(0,max)):''}};
  };
}
function fields(){
  $('pg-axes').replaceChildren();
  config.axes=[axisForm('X')];
  if($('pg-kind').value==='xy')config.axes.push(axisForm('Y'));
}
function members(){
  $('pg-members').replaceChildren(...config.group.inputs.map((c,i)=>{
    const row=node('div');row.className='row';row.append(node('span',c.variable.name+(c.y?' / '+c.y.name:'')),button('Remove',()=>{config.group.inputs.splice(i,1);members();}));return row;
  }));
}
function configure(g,draft){
  const prior=g && groupSaves.get(g.id);
  if(prior?.saving){toast('Saving '+g.name+'…');return;}
  draft ??= prior;
  if(g?.script_owned){document.dispatchEvent(new Event('poiesis:open-element-script'));return;}
  const at=stage.canvasCenter() || [0,0],s=stage.scale();
  const initialWidth=250*s,initialHeight=180*s;
  config=draft || {slug:state.project.slug,original:g && structuredClone(g),group:g?structuredClone(g):{
    id:'group-'+Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-'),name:'Parameters',x:at[0]-initialWidth/2,y:at[1]-initialHeight/2,
    width:initialWidth,height:initialHeight,inputs:[]
  },defs:[]};
  $('pg-name').value=config.group.name;$('pg-delete').hidden=!config.original;
  $('pg-feedback').textContent=config.error || '';
  members();fields();sheets.open('sheet-parameter-group');
}
const refKey=r=>JSON.stringify([r.scope ?? null,r.name]);
function visibleValue(defs,ref){
  return pendingValues.get(refKey(ref))?.value ?? defs.find(d=>sameRef(d,ref))?.value;
}
async function editValues(changes){
  const entries=changes.map(([ref,value])=>({ref,value}));
  for(const entry of entries)pendingValues.set(refKey(entry.ref),entry);
  try{
    await editParameters(m=>{
      for(const {ref,value} of entries){
        const d=m.definitions.find(d=>sameRef(d,ref));
        if(!d || d.python!=null)throw Error('This variable is no longer editable.');
        d.value=value;
      }
    },{previewBindings:true});
  }finally{
    for(const entry of entries){
      if(pendingValues.get(refKey(entry.ref))===entry)pendingValues.delete(refKey(entry.ref));
    }
    renderGroups();
  }
}
function track(handle,move,end){
  handle.onpointerdown=e=>{
    if(e.button!==0)return;
    e.preventDefault();handle.setPointerCapture(e.pointerId);
    const update=move(e);
    handle.onpointermove=ev=>{if(ev.pointerId===e.pointerId)update(ev);};
    const finish=ev=>{
      if(ev.pointerId!==e.pointerId)return;
      handle.onpointermove=handle.onpointerup=handle.onpointercancel=null;
      if(ev.type==='pointerup')update(ev);
      end(ev.type==='pointercancel');
    };
    handle.onpointerup=handle.onpointercancel=finish;
  };
}
function moveHandle(handle,id,resize){
  let result,previous,active=false;
  track(handle,e=>{
    previous=locations.get(id);const base=previous || currentGroup(id);active=false;
    const [x,y]=stage.toUnits(e.clientX,e.clientY),min=48/PANEL_PX_PER_INCH;
    return ev=>{
      const [a,b]=stage.toUnits(ev.clientX,ev.clientY);
      if(!active && a===x && b===y)return;
      active=true;
      result={x:base.x,y:base.y,width:base.width,height:base.height};
      if(resize){result.width=Math.max(min,base.width+a-x);result.height=Math.max(min,base.height+b-y);}
      else{result.x+=a-x;result.y+=b-y;}
      locations.set(id,result);positionPanels();
    };
  },cancel=>{
    if(!active)return;
    if(cancel){if(previous)locations.set(id,previous);else locations.delete(id);positionPanels();return;}
    const box=result;
    guard(async()=>{try{await editParameters(m=>{Object.assign(requiredGroup(m,id),box);});}
      finally{if(locations.get(id)===box)locations.delete(id);positionPanels();}});
  });
}
function selectPanel(id){
  panels.get(id)?.move.focus({preventScroll:true});
  clearSelection({keepEditor:true});
  contents.setSelection('parameter',id);
}
function deletePanel(id){
  return contents.deleteSelection({areas:[],artworks:[],groups:[id]},{finishSelection:true});
}
function highlightPanels({groups}){
  for(const [id,{panel,move}] of panels){
    const selected=groups.includes(id);
    panel.classList.toggle('selected',selected);
    move.setAttribute('aria-pressed',String(selected));
  }
}
function makePanel(g){
  const panel=node('section');panel.className='parameter-panel';panel.dataset.group=g.id;
  const header=node('header'),move=button(g.name,()=>selectPanel(g.id));move.className='pg-move';move.title='Drag to move group';
  const settings=button('⚙',()=>configure(currentGroup(g.id)));settings.setAttribute('aria-label','Edit parameter group');
  const trash=button('',()=>deletePanel(g.id));trash.title='Delete parameter group';
  trash.setAttribute('aria-label',trash.title);trash.append(icon('delete'));
  header.append(move,settings,trash);
  panel.addEventListener('click',event=>{
    if(!event.target.closest('button,input,label,.pg-pad'))selectPanel(g.id);
  });
  const body=node('div');body.className='pg-controls';
  const resize=button('◢',()=>{});resize.className='pg-resize';resize.setAttribute('aria-label','Resize parameter group');
  moveHandle(move,g.id,false);moveHandle(resize,g.id,true);
  panel.append(header,body,resize);$('parameter-panels').append(panel);
  return {panel,move,body,trash,signature:'',updates:[]};
}
function control(body,c){
  if(c.kind==='readout'){
    const out=node('output',String(c.value));body.append(label(c.label,out));return ()=>{};
  }
  const text=c.kind==='text',input=node('input'),out=node('output');
  input.type=text?'text':'range';input.setAttribute('aria-label',c.variable.name);
  const wrapper=label(c.variable.name+(c.y?' / '+c.y.name:''),input);body.append(wrapper);
  let gesture;
  function dispatch(detail){
    document.dispatchEvent(new CustomEvent('poiesis:control-preview',{detail:{slug:state.project.slug,...detail}}));
  }
  function preview(changes){
    gesture ??= Symbol();
    dispatch({gesture,changes});
  }
  function endGesture(){
    const ended=gesture;gesture=null;
    return ()=>{if(ended)dispatch({gesture:ended,changes:[]});};
  }
  function write(changes){
    const finish=endGesture();
    guard(async()=>{try{await editValues(changes);}finally{finish();}});
  }
  if(c.kind!=='xy'){
    if(!text){input.min=c.low;input.max=c.high;input.step='any';wrapper.append(out);input.oninput=()=>{out.textContent=input.value;};}
    let editing=false;input.addEventListener('input',()=>{editing=true;preview([[c.variable,text?input.value:input.valueAsNumber]]);});
    input.onchange=()=>{editing=false;write([[c.variable,text?input.value:input.valueAsNumber]]);};
    return defs=>{
      const value=visibleValue(defs,c.variable);if(value===undefined || editing)return;
      if(input.value!==String(value))input.value=value;
      if(!text)out.textContent=value;
    };
  }
  input.remove();const pad=node('div'),dot=node('i');pad.className='pg-pad';pad.append(dot);
  wrapper.append(pad,out);let x,y,dragging=false;
  const show=()=>{dot.style.left=100*(x-c.low)/(c.high-c.low)+'%';dot.style.bottom=100*(y-c.y_low)/(c.y_high-c.y_low)+'%';out.textContent=[x,y].map(v=>Number(v.toFixed(3))).join(', ');};
  const read=e=>{
    // Project pointer coordinates along the panel's two local axes, including rotated views.
    const m=document.querySelector('#preview .stage-scene').getScreenCTM(),angle=Math.atan2(m.b,m.a);
    const zoom=Math.hypot(m.a,m.b)/PANEL_PX_PER_INCH;
    const box=pad.getBoundingClientRect(),dx=e.clientX-(box.left+box.width/2),dy=e.clientY-(box.top+box.height/2);
    const clamp=v=>Math.max(0,Math.min(1,v));
    x=c.low+clamp(.5+(dx*Math.cos(angle)+dy*Math.sin(angle))/(pad.offsetWidth*zoom))*(c.high-c.low);
    y=c.y_low+clamp(.5-(-dx*Math.sin(angle)+dy*Math.cos(angle))/(pad.offsetHeight*zoom))*(c.y_high-c.y_low);show();
    preview([[c.variable,x],[c.y,y]]);
  };
  track(pad,e=>{dragging=true;read(e);return read;},cancel=>{dragging=false;if(cancel){endGesture()();renderGroups();}else write([[c.variable,x],[c.y,y]]);});
  return defs=>{
    if(dragging)return;
    x=Number(visibleValue(defs,c.variable) ?? c.low);y=Number(visibleValue(defs,c.y) ?? c.y_low);show();
  };
}
export function positionPanels(){
  if(!panels.size)return;
  const scene=document.querySelector('#preview .stage-scene'),m=scene?.getScreenCTM();if(!m)return;
  const host=$('parameter-panels').getBoundingClientRect(),scale=Math.hypot(m.a,m.b);
  for(const g of groups()){
    const p=panels.get(g.id)?.panel;if(!p)continue;
    const box=locations.get(g.id) || g,at=new DOMPoint(box.x,box.y).matrixTransform(m);
    p.style.transform='translate('+(at.x-host.left)+'px,'+(at.y-host.top)+'px) rotate('+Math.atan2(m.b,m.a)+'rad) scale('+scale/PANEL_PX_PER_INCH+')';
    p.style.width=box.width*PANEL_PX_PER_INCH+'px';p.style.height=box.height*PANEL_PX_PER_INCH+'px';
  }
}
export function renderGroups(){
  if(project!==state.project?.slug){
    project=state.project?.slug;locations.clear();panels.clear();pendingValues.clear();$('parameter-panels').replaceChildren();
    if(config && config.slug!==project && sheets.isOpen('sheet-parameter-group'))sheets.close();
  }
  for(const [id,p] of panels)if(!currentGroup(id)){p.panel.remove();panels.delete(id);locations.delete(id);}
  for(const g of groups()){
    let p=panels.get(g.id);if(!p){p=makePanel(g);panels.set(g.id,p);}
    p.trash.disabled=!!state.status?.busy;
    p.move.textContent=g.name;const signature=JSON.stringify(g.inputs);
    if(p.signature!==signature){
      p.body.replaceChildren();p.updates=g.inputs.map(c=>control(p.body,c));p.signature=signature;
      if(!g.inputs.length)p.body.append(button('Add controls',()=>configure(currentGroup(g.id))));
    }
    for(const update of p.updates)update(definitions());
  }
  highlightPanels(contents.getSelection());
  const failed=[...groupSaves.values()].filter(e=>e.slug===project && e.error);
  const signature=JSON.stringify(failed.map(e=>e.group.id));
  if(signature!==saveErrorSignature){
    saveErrorSignature=signature;
    $('parameter-save-errors').replaceChildren(...failed.map(e=>button('Review unsaved '+e.group.name,()=>configure(null,e))));
  }
  positionPanels();
}
export function wireGroups(){
  contents.subscribeSelection(highlightPanels);
  $('add-parameter-group').onclick=()=>{$('btn-canvas-add').click();configure(null);};
  const feedback=$('pg-feedback');
  const markPending=()=>{config.pending=true;feedback.textContent='Control has unsaved changes.';};
  $('pg-kind').onchange=()=>{fields();markPending();};
  $('pg-axes').oninput=markPending;
  $('pg-axes').onchange=markPending;
  function addControl(){
    const [a,b]=config.axes.map(get=>get());
    if(b && sameRef(a.ref,b.ref))throw Error('Choose two different variables for the XY pad.');
    config.group.inputs.push({kind:$('pg-kind').value,variable:a.ref,low:a.min,high:a.max,...(b?{y:b.ref,y_low:b.min,y_high:b.max}:{})});
    config.defs.push(...[a.def,b?.def].filter(Boolean));
    config.pending=false;
    members();fields();
    feedback.textContent='Added '+[a.ref.name,b?.ref.name].filter(Boolean).join(' / ')+'. Save group to keep it.';
  }
  $('pg-add-input').onclick=()=>{
    config.pending=true;
    try{addControl();}catch(error){feedback.textContent=error.message;}
  };
  $('pg-save').onclick=async()=>{
    const edit=config;
    if(edit.saving)return;
    try{
      edit.group.name=$('pg-name').value.trim();
      if(!edit.group.name)throw Error('Enter a group name.');
      if(edit.pending)addControl();
      edit.saving=true;delete edit.error;groupSaves.set(edit.group.id,edit);
      sheets.close();toast('Saving '+edit.group.name+'…');
      await editParameters(m=>{
        for(const d of edit.defs){
          if(!edit.group.inputs.some(c=>sameRef(c.variable,d)||sameRef(c.y,d)))continue;
          if(m.definitions.some(v=>sameRef(v,d)))throw Error('The variable '+d.name+' already exists.');
          m.definitions.push(d);
        }
        if(edit.original){const g=requiredGroup(m,edit.group.id);g.name=edit.group.name;g.inputs=edit.group.inputs;}
        else m.groups.push(edit.group);
      },{onSaved:()=>{
        if(state.project?.slug===edit.slug)toast('Saved '+edit.group.name+' with '+edit.group.inputs.length+' control'+(edit.group.inputs.length===1?'':'s')+'.');
      }});
      groupSaves.delete(edit.group.id);
    }catch(error){
      if(!edit.saving){feedback.textContent=error.message;return;}
      edit.error=error.message;
      if(state.project?.slug===edit.slug){
        renderGroups();
        if(config===edit && !sheets.isOpen())configure(null,edit);
        else toast('Could not save '+edit.group.name+'. Open Contents to retry.',true);
      }
    }finally{edit.saving=false;}

  };
  $('pg-delete').onclick=()=>guard(async()=>{const edit=config;if(await deletePanel(edit.group.id) && config===edit)sheets.close();});
}
