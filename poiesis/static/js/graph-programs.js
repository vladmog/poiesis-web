// A placement owns its input choices, destination and a pinned copy of its graph.
import {$,api,guard,toast} from './api.js';
import {node,button} from './parameter-data.js';
import {selectionIntent,selectionCurrent,state} from './store.js';
import * as sheets from './sheets.js';
import * as stage from './stage.js';
import {fitContents} from './preview.js';
import {inspectPlacement,showView} from './studio.js';
import {addQuery} from './artwork.js';

const dialog=()=>$('graph-program-form');
const base=slug=>'/api/projects/'+encodeURIComponent(slug);
const areaInput=g=>g.wires.find(w=>w.port==='area' && g.nodes.some(n=>n.id===w.target && n.kind==='output'))?.source;
let editGraph,refresh,pick=null;
export function wirePrograms(edit,update){editGraph=edit;refresh=update;}
function field(host,name,control){
  control.setAttribute('aria-label',name);
  const label=node('label',name);label.className='field';label.append(control);host.append(label);
}
function show(title){
  const d=dialog();d.replaceChildren(node('h3',title));
  d.setAttribute('aria-label',title);
  d.onclose=null;
  if(!d.open)d.showModal();
  return d;
}
export function programPick(id){
  if(!pick)return false;
  const done=pick;
  if(done.area && !state.areas.some(a=>a.id===id)){toast('Choose a paper or region');return true;}
  stopPick();done.choose(id);if(done.modal)dialog().showModal();return true;
}
function stopPick(){
  pick=null;delete document.body.dataset.elementCapture;$('gp-pick-cancel').hidden=true;stage.render();
}
function bindPicker(host,title,items,value,change,area=false){
  const sel=node('select');sel.add(new Option('Choose…',''));
  for(const item of items)sel.add(new Option(item.name,item.id));
  sel.value=value||'';sel.onchange=()=>change(sel.value);field(host,title,sel);
  host.append(button('Pick '+title+' on canvas',()=>{
    const modal=dialog().open;
    if(modal)dialog().close();sheets.close();pick={modal,area,choose:id=>{sel.value=id;change(id);}};
    document.body.dataset.elementCapture='true';fitContents();$('gp-pick-cancel').hidden=false;
    $('gp-pick-cancel').onclick=()=>{stopPick();if(modal)dialog().showModal();};stage.render();
  }));
}
export function boundGraph(entry,area,values){
  const graph=structuredClone(entry.graph),dest=areaInput(graph);
  for(const n of graph.nodes){
    if(n.id===dest)n.settings.ids=area?[area]:[];
    else if(n.input_name && values[n.id]!==undefined){
      const v=values[n.id];
      if(n.kind==='capture')n.settings.ids=v?[v]:[];
      else if(n.kind==='xy')[n.settings.x,n.settings.y]=v;
      else n.settings.value=v;
    }
  }
  return graph;
}
async function placementForSave(slug,context){
  const snap=await api(base(slug)+'/visual-graph');
  const placed=snap.graph?.nodes.find(n=>n.id===context.instance);
  if(!placed || JSON.stringify(placed.settings)!==context.original)throw Error('Placement changed. Reopen it before saving.');
  return {snap,placed};
}

function placementEdit(graph,context){
  const definition=structuredClone(graph),values={},dest=areaInput(definition);
  for(const n of definition.nodes){
    if(n.kind==='capture'){
      if(n.id!==dest && n.input_name){
        if(n.settings.ids.length!==1)throw Error('Choose one element for '+n.input_name);
        values[n.id]=n.settings.ids[0];
      }
      n.settings.ids=[];
    }else if(n.input_name){
      const xy=n.kind==='xy';
      values[n.id]=xy?[n.settings.x,n.settings.y]:n.settings.value;
      // An existing placement override is independent of the program's default.
      const previous=context.entry.graph.nodes.find(old=>old.id===n.id && old.kind===n.kind);
      if(previous && JSON.stringify(values[n.id])===JSON.stringify(context.values?.[n.id])){
        for(const key of xy?['x','y']:['value'])n.settings[key]=previous.settings[key];
      }
    }
  }
  return {definition,values};
}

async function commitPlacement(slug,context,target,entry,values){
  target.placed.settings={...target.placed.settings,program:entry,values};
  await apply(slug,target.snap);
  context.original=JSON.stringify(target.placed.settings);context.values=values;
  await refresh();
}

export async function saveInstance(slug,graph,context){
  const target=await placementForSave(slug,context);
  const {definition,values}=placementEdit(graph,context);
  const entry={...context.entry,graph:definition,customized:true};
  await commitPlacement(slug,context,target,entry,values);
  return entry;
}

export async function saveProgram(slug,graph,name,context,update,baseVersion=context?.entry.version){
  const target=context?.instance?await placementForSave(slug,context):null;
  const edit=target?placementEdit(graph,context):null;
  const entry=await api('/api/graph-programs','POST',{name,graph:edit?.definition || graph,...(update?{id:context.entry.id,base_version:baseVersion}:{})});
  if(target){
    try{await commitPlacement(slug,context,target,entry,edit.values);}
    catch(error){throw Error('Library version saved. Reopen the placement to update it. '+error.message);}
  }
  return entry;
}
export function publishForm(graph,context,after,copyName=null){
  const asCopy=copyName!==null,updating=!!context && !asCopy;
  const title=updating?context.entry.name:asCopy?'Save a new library program':'Save as program';
  const slug=state.project.slug,d=show(title);
  if(updating)d.append(node('p',context.instance?
    'Update the library to use this graph for future placements. Existing copies keep their saved versions.':
    'Future placements will use this graph. Existing copies keep their saved versions.'));
  const details=node('details');details.append(node('summary',updating?'Edit program name and input labels':'Edit input labels'));
  const name=node('input');name.maxLength=120;
  name.value=copyName ?? context?.entry.name ?? '';
  field(updating?details:d,'Program name',name);
  const dest=areaInput(graph),names=new Map();
  const kinds={capture:'Source',slider:'Slider',xy:'XY pad',panel:'Text panel'};
  const inputs=graph.nodes.filter(n=>n.id!==dest && Object.hasOwn(kinds,n.kind));
  const counts={};
  for(const n of inputs){
    if(!names.size)details.append(node('p','Choose the names people see when they place this program.'));
    const input=node('input');input.maxLength=120;
    input.value=n.input_name || (n.kind==='capture'?'Source '+(names.size+1):'');
    counts[n.kind]=(counts[n.kind] || 0)+1;
    const number=inputs.filter(other=>other.kind===n.kind).length>1?' '+counts[n.kind]:'';
    const label=kinds[n.kind]+number+' label'+(n.kind==='capture'?'':' (optional)');
    field(details,label,input);names.set(n.id,input);
    const captured=n.settings.ids?.map(id=>[...state.areas,...state.artworks].find(x=>x.id===id)?.name).filter(Boolean).join(', ');
    if(captured)details.append(node('small',(context?.instance?'Selected in this instance: ':'Current selection: ')+captured));
  }
  if(updating || names.size)d.append(details);
  let busy=false,baseVersion=context?.entry.version;
  async function publish(update){
    if(busy)return;busy=true;
    try{
      if(slug!==state.project.slug)throw Error('Reopen the program in the current project');
      if(update && context.instance){
        const latest=await api('/api/graph-programs/'+context.entry.id);
        if(latest.version!==baseVersion){
          baseVersion=latest.version;
          updateButton.textContent='Replace library version '+baseVersion;
          return;
        }
      }
      const copy=structuredClone(graph);
      for(const n of copy.nodes)if(names.has(n.id))n.input_name=names.get(n.id).value.trim();
      const entry=await saveProgram(slug,copy,name.value,context,update,baseVersion);
      d.close();after(entry);toast('Saved '+entry.name+' · version '+entry.version);
    }finally{busy=false;}
  }
  const updateButton=button('Update library program',()=>guard(()=>publish(true)));
  const actions=node('div');actions.className='program-save-actions';d.append(actions);
  if(updating){
    updateButton.classList.add('solid');
    actions.append(updateButton,button('Save as new program…',()=>{
      const copy=structuredClone(graph);
      for(const n of copy.nodes)if(names.has(n.id))n.input_name=names.get(n.id).value.trim();
      publishForm(copy,context,after,(name.value.trim() || context.entry.name)+' copy');
    }));
    updateButton.focus({preventScroll:true});
  }else{
    const save=button(asCopy?'Save new program':'Save program',()=>guard(()=>publish(false)));
    save.classList.add('solid');actions.append(save);
  }
  actions.append(button('Cancel',()=>d.close()));
}
const apply=(slug,snap)=>api(base(slug)+'/composition/apply','POST',{visual_graph:snap.graph,base_revision:snap.revision});
export function inspectProgram(id){
  const n=state.project.visual_graph?.nodes.find(n=>n.kind==='placed_program' && n.id===id);
  if(n)return configure(n.settings.program,n.settings.area,id,true);
}
async function configure(entry,area,instance=null,inspector=false){
  const intent=inspector && selectionIntent();
  const slug=state.project.slug,snap=await api(base(slug)+'/visual-graph');
  if(slug!==state.project?.slug || (intent && !selectionCurrent(intent)))return;
  if(!snap.graph)snap.graph={nodes:[],wires:[],enabled:true};
  const placed=instance?snap.graph.nodes.find(n=>n.id===instance):null;
  if(instance && !placed)throw Error('Placement no longer exists');
  const values=structuredClone(placed?.settings.values || {});
  const original=placed && JSON.stringify(placed.settings);
  const d=inspector?$('placement-inputs'):show(entry.name);sheets.close();
  if(inspector){
    entry=placed.settings.program;area=placed.settings.area;
    inspectPlacement(instance,entry.name);d.replaceChildren();if(!d.open)d.show();
  }
  const dest=areaInput(entry.graph);
  const dismiss=()=>{if(inspector)showView();else d.close();};
  const edit=inspector && button('Edit graph',()=>guard(async()=>{
    dismiss();await editGraph({entry,area,values,instance,original});
  }));
  const root=document.createElement('div');d.append(root);
  let valid=false,epoch=0;
  function changed(){if(edit){edit.disabled=true;edit.title='Save or cancel your input changes first';}epoch++;valid=false;save.disabled=true;state.graphPreviewPieces=null;stage.render();}
  bindPicker(root,'Output area',state.areas,area,id=>{area=id;changed();},true);
  for(const n of entry.graph.nodes.filter(n=>n.input_name && n.id!==dest)){
    if(n.kind==='capture'){
      const areaOnly=entry.graph.wires.some(w=>w.source===n.id && ['source','destination','containers','area'].includes(w.port));
      bindPicker(root,n.input_name,areaOnly?state.areas:[...state.areas,...state.artworks],values[n.id],id=>{values[n.id]=id;changed();},areaOnly);
    }else if(n.kind==='xy'){
      values[n.id]??=[n.settings.x,n.settings.y];
      for(const [i,axis] of ['X','Y'].entries()){
        const el=node('input');el.type='range';el.min=0;el.max=1;el.step='any';el.value=values[n.id][i];
        el.oninput=()=>{values[n.id][i]=el.valueAsNumber;changed();};field(root,n.input_name+' '+axis,el);
      }
    }else{
      const el=node('input');el.type=n.kind==='slider'?'range':'text';
      if(n.kind==='slider'){el.min=n.settings.min;el.max=n.settings.max;el.step='any';}
      el.value=values[n.id]??n.settings.value;
      el.oninput=()=>{values[n.id]=n.kind==='slider'?el.valueAsNumber:el.value;changed();};field(root,n.input_name,el);
    }
  }
  const draft=placed || {id:'program-'+Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-'),kind:'placed_program',position:[0,0]};
  if(!placed)snap.graph.nodes.push(draft);
  const save=button('Done',()=>guard(async()=>{
    if(!valid || state.project.slug!==slug)return;
    save.disabled=true;
    try{await apply(slug,snap);dismiss();await refresh();}finally{save.disabled=!valid;}
  }));save.disabled=true;
  d.onclose=()=>{if(inspector && pick && !pick.modal)stopPick();if(!pick && !d.open){state.graphPreviewPieces=null;stage.render();}};
  d.append(button('Preview',()=>guard(async()=>{
    if(!area)throw Error('Choose the output area');
    for(const n of entry.graph.nodes)if(n.kind==='capture' && n.id!==dest && !values[n.id])throw Error('Choose '+n.input_name);
    draft.settings={program:entry,area,values};const token=++epoch;
    const result=await api(base(slug)+'/visual-graph/preview?base_revision='+encodeURIComponent(snap.revision),'POST',snap.graph);
    if(epoch!==token || !root.isConnected || !d.open || state.project.slug!==slug)return;
    if(Object.keys(result.errors).length)throw Error(Object.values(result.errors)[0]);
    state.graphPreviewPieces=result.pieces;stage.render();valid=true;save.disabled=false;
  })),save,button('Cancel',dismiss));
  if(edit)d.append(edit,button('Use ink in project graph',()=>{
    dismiss();document.dispatchEvent(new CustomEvent('poiesis:use-placement-ink',{detail:instance}));
  }));
}
export function programLibrary(rows,query){
  const host=$('graph-program-cards');
  host.replaceChildren();
  for(const item of rows.filter(r=>r.name.toLowerCase().includes(query.toLowerCase()))){
    const row=node('article');row.className='program-info';row.append(node('h3',item.name));
    const entry=()=>api('/api/graph-programs/'+item.id);
    row.append(button('Place program',()=>guard(async()=>{
      const area=new URLSearchParams(await addQuery()).get('area') || state.project.selected_area;
      await configure(await entry(),area);
    })),button('Edit graph',()=>guard(async()=>editGraph({entry:await entry()}))));
    for(const n of state.project.visual_graph?.nodes || []){
      if(n.kind!=='placed_program' || n.settings.program.id!==item.id)continue;
      const owner=state.areas.find(a=>a.id===n.settings.area);
      const placement=node('details');placement.append(node('summary',(owner?.name || 'Unassigned')+' · v'+n.settings.program.version+(n.settings.program.customized?' · Customized':'')));
      placementButtons(placement,n);
      if(item.version>n.settings.program.version)placement.append(button('Use latest version',()=>guard(async()=>configure(await entry(),n.settings.area,n.id))));
      row.append(placement);
    }
    host.append(row);
  }
  return host.childElementCount;
}
export function placementButtons(host,n){
  const {program:entry,area,values}=n.settings;
  host.append(node('div',entry.name+' · v'+entry.version+(entry.customized?' · Customized':'')),
    button('Edit inputs',()=>guard(()=>configure(entry,area,n.id))),
    button('Edit graph',()=>guard(()=>editGraph({entry,area,values,instance:n.id,original:JSON.stringify(n.settings)}))));
}
