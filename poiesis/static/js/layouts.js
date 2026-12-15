import {$,api,el,guard,promptBox,confirmBox,toast} from './api.js';
import {state,selectedArea,applyProjectState,selectComponent} from './store.js';
import {getSelection,subscribeSelection,clearSelection,selectGroup} from './contents-drag.js';
import {canvasCenter} from './stage.js';
import {presetPatterns,savedFaces,card,animateCards} from './net-preview.js';
import {focusedSelection,saveCollection,writeCollection} from './layout-save.js';
import {refresh as refreshPrograms} from './generators.js';
import * as sheets from './sheets.js';

let replan, diagramKey='', templates=[], placement=null, applying=false;
const projectPath=()=>'/api/projects/'+encodeURIComponent(state.project.slug);
const region=()=>state.focus==='area' && selectedArea()?.kind==='region' ? selectedArea() : null;
function selectedRegions(){
  const s=getSelection();
  return s.artworks.length===0 && s.areas.every(id=>state.areas.find(a=>a.id===id)?.kind==='region') ? s.areas : [];
}
function groupButtons(){
  for(const b of document.querySelectorAll('[data-group-regions]'))b.hidden=selectedRegions().length<2;
}
function netOptions(cut,fold,tabs){
  const border=$(cut).checked, folds=$(fold).checked;
  return {guides:border && folds?'both':border?'cut':folds?'fold':'none',glue_tabs:$(tabs).checked};
}
async function apply(path,manifest,selectKey=null){
  if(applying)return;
  applying=true;
  try{
    const result=await api(path+'/composition/apply','POST',manifest);
    if(path!==projectPath())return;
    const doc=await api('/api/project');
    if(!applyProjectState(doc,{external:true}))return;
    if(selectKey){
      clearSelection();
      selectComponent('area',result.refs[selectKey].id);
    }
  }finally{applying=false;}
  await replan(state.scope.scope,true);
}
async function setShape(a,change){
  const path=projectPath(), snap=await api(path+'/composition');
  const key=Object.keys(snap.refs).find(k=>snap.refs[k].kind==='area' && snap.refs[k].id===a.id) || 'shape-'+a.id;
  await apply(path,{base_revision:snap.revision,areas:[{key,existing_id:a.id,...change}]});
}
function drawEdges(a){
  const svg=$('region-top-edge').querySelector('svg');
  svg.replaceChildren();
  if(!a?.outline_uv?.length)return;
  const points=a.outline_uv.map(([u,v])=>[120*u,100*v]);
  svg.append(el('polygon',{points:points.map(p=>p.join(',')).join(' '),fill:'var(--wash)',stroke:'var(--dim)'}));
  for(const [i,[x,y]] of points.entries()){
    const [x2,y2]=points[(i+1)%points.length];
    const g=el('g',{role:'button',tabindex:0,'aria-label':'Use edge '+(i+1)+' as top','aria-pressed':String(a.top_edge===i)});
    g.append(el('line',{x1:x,y1:y,x2,y2,stroke:'transparent','stroke-width':16}),
      el('line',{x1:x,y1:y,x2,y2,stroke:a.top_edge===i?'var(--accent)':'var(--dim)','stroke-width':a.top_edge===i?4:1}));
    const applyEdge=()=>guard(()=>setShape(a,{top_edge:i}));
    g.onclick=applyEdge;g.onkeydown=e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();applyEdge();}};
    svg.append(g);
  }
  svg.append(el('path',{d:'M0 10V0H15',fill:'none',stroke:'var(--fg)','pointer-events':'none'}));
  const label=el('text',{x:0,y:-8,fill:'var(--fg)','font-size':9});label.textContent='(0,0)  U →';svg.append(label);
  const down=el('text',{x:-18,y:13,fill:'var(--fg)','font-size':9});down.textContent='V ↓';svg.append(down);
}
export function render(){
  const a=region(), n=a?.outline_uv?.length || 0;
  $('net-parameters').hidden=!a?.net_template;
  for(const guide of ['cut','fold'])$('net-'+guide).checked=!!a?.net_guides?.[guide];
  $('net-tabs').checked=!!a?.net_guides?.glue_tabs;
  $('region-outline').hidden=!a?.quad;
  $('save-region-layout').hidden=!state.focus;
  $('region-top-edge').hidden=!n;
  const input=$('region-polygon');
  input.value=[0,3,5,6,8].includes(n)?String(n):'custom';
  input.lastElementChild.textContent=input.value==='custom'?n+' sides…':'Regular polygon…';
  const key=JSON.stringify([state.project?.slug,a?.id,a?.outline_uv,a?.top_edge]);
  if(diagramKey!==key){diagramKey=key;drawEdges(a);}
  groupButtons();
}
export function wire(plan){
  replan=plan;
  subscribeSelection(groupButtons);
  const controls=$('net-parameters').querySelectorAll('input');
  for(const input of controls)input.onchange=()=>guard(async()=>{
    const area=region(), path=projectPath();
    const options=netOptions('net-cut','net-fold','net-tabs');
    for(const control of controls)control.disabled=true;
    try {
      const manifest=await api(path+'/layouts/prepare','POST',{net_area:area.id,...options});
      await apply(path,manifest);
    } finally {for(const control of controls)control.disabled=false;render();}
  });
  $('region-polygon').onchange=()=>guard(async()=>{
    const a=region(); if(!a)return;
    let n=$('region-polygon').value;
    if(n==='custom'){
      const answer=await promptBox('Number of sides (3–32)',String(a.outline_uv?.length||7));
      if(!answer){render();return;}
      n=answer;
    }
    n=Number(n);
    if(!Number.isInteger(n)||n<0||n>32||n===1||n===2){render();throw Error('Choose 3–32 sides.');}
    try{await setShape(a,n?{polygon_sides:n}:{outline_uv:[]});}finally{render();}
  });
  const saveFocused=()=>saveCollection(focusedSelection());
  $('save-region-layout').onclick=saveFocused;
  $('btn-canvas-save-collection').onclick=saveFocused;
  for(const b of document.querySelectorAll('[data-save-collection]'))b.onclick=()=>saveCollection(getSelection());
  for(const b of document.querySelectorAll('[data-group-regions]'))b.onclick=()=>guard(async()=>{
    const path=projectPath();
    const manifest=await api(path+'/layouts/prepare','POST',{regions:selectedRegions()});
    await apply(path,manifest,manifest.areas[0].key);
  });
  for(const b of document.querySelectorAll('[data-add-layout],[data-add-net]'))b.onclick=()=>guard(async()=>{
    $('contents-add').open=false;
    $('canvas-add-options').hidden=true;$('btn-canvas-add').setAttribute('aria-expanded','false');
    placement={path:projectPath(),center:canvasCenter() || [0,0],parent:state.focus==='area'?selectedArea()?.id:null};
    const net=b.hasAttribute('data-add-net');
    const multi=getSelection();
    placement.selection=multi.areas.length || multi.artworks.length ? multi : focusedSelection();
    placement.net=net;
    templates=net?(await api('/api/layouts')).filter(t=>t.net):await api('/api/collections');
    $('layout-heading').textContent=$('layout-insert').textContent=net?'Add folding net':'Add collection';
    $('layout-template').labels[0].textContent=net?'Folding net':'Collection';
    $('layout-template').closest('.field').hidden=net || !templates.length;
    $('layout-insert').hidden=!templates.length;
    const gallery=$('net-gallery'), previews=new Map();
    gallery.hidden=!net;
    gallery.replaceChildren();
    $('layout-empty').hidden=!!templates.length;
    $('layout-template').replaceChildren(...templates.map(t=>new Option(t.name,t.id)));
    if(net){
      const patterns=await presetPatterns();
      const cards=await Promise.all(templates.map(async entry=>{
        const faces=patterns[entry.id] || savedFaces(await api(placement.path+'/layouts/prepare','POST',{template:entry.id,center:[0,0]}));
        const item=card(entry,faces,()=>{
          $('layout-template').value=entry.id;
          syncTemplate();
        });
        item.button.dataset.template=entry.id;
        if(faces.length)previews.set(item.svg,faces);
        return item.button;
      }));
      gallery.replaceChildren(...cards);
    }
    syncTemplate();
    let stop;
    sheets.open('sheet-layout',{onClose:()=>stop?.()});
    if(previews.size)stop=animateCards(previews);
  });
  function syncTemplate(){
    const choice=templates.find(t=>t.id===$('layout-template').value);
    for(const button of $('net-gallery').children)button.setAttribute('aria-pressed',String(button.dataset.template===choice?.id));
    $('collection-manage').hidden=!choice || placement.net;
    $('collection-update').disabled=!placement.selection.areas.length && !placement.selection.artworks.length;
    const net=choice?.net && !choice.saved;
    $('layout-size-field').hidden=$('layout-guide-field').hidden=!net;
  }
  $('layout-template').onchange=syncTemplate;
  const current=()=>templates.find(t=>t.id===$('layout-template').value);
  $('collection-rename').onclick=()=>guard(async()=>{
    const item=current(), name=await promptBox('Rename collection',item.name);
    if(!name)return;
    await api('/api/collections/'+item.id,'PATCH',{name});
    item.name=name;$('layout-template').selectedOptions[0].textContent=name;
  });
  $('collection-update').onclick=()=>guard(async()=>{
    const item=current();
    if(!await confirmBox('Replace '+item.name+'?', 'Future placements will use the current selection.'))return;
    await writeCollection(placement.path,item.name,placement.selection,item.id);
    toast('Collection updated');
  });
  $('collection-delete').onclick=()=>guard(async()=>{
    const item=current();
    if(!await confirmBox('Delete '+item.name+'?', 'Copies already on the canvas will stay there.'))return;
    await api('/api/collections/'+item.id,'DELETE');
    templates=templates.filter(t=>t.id!==item.id);
    $('layout-template').selectedOptions[0].remove();
    $('layout-template').closest('.field').hidden=$('layout-insert').hidden=!templates.length;
    $('layout-empty').hidden=!!templates.length;
    syncTemplate();
  });
  $('layout-insert').onclick=()=>guard(async()=>{
    if(!placement || placement.path!==projectPath() || applying)return;
    const size=$('layout-size');
    if(!size.checkValidity() && !$('layout-size-field').hidden){size.reportValidity();return;}
    const {path,parent,center}=placement;
    if(!placement.net){
      applying=true;
      try{
        const {revision}=await api(path+'/composition');
        const {inserted}=await api(path+'/collections/'+current().id+'/place','POST',{center,base_revision:revision});
        if(projectPath()!==path)return;
        const doc=await api('/api/project');
        applyProjectState(doc,{external:true});
        clearSelection();
        if(inserted.areas.length+inserted.artworks.length===1)
          selectComponent(inserted.areas.length?'area':'art',inserted.areas[0] || inserted.artworks[0]);
        else selectGroup(inserted.areas,inserted.artworks,false);
        sheets.close();
        if(doc.artworks.some(a=>a.kind==='gen'))await refreshPrograms();
        await replan(state.scope.scope,true);
      }finally{applying=false;}
      return;
    }
    const frame=parent && state.areas.find(a=>a.id===parent)?.quad;
    const origin=frame ? frame.reduce(([x,y],[u,v])=>[x+u/4,y+v/4],[0,0]) : center;
    const options=netOptions('layout-border','layout-folds','layout-tabs');
    const manifest=await api(path+'/layouts/prepare','POST',{template:$('layout-template').value,
      edge_length_in:Number(size.value)||1,...options,parent,
      center:origin});
    await apply(path,manifest,manifest.areas[0].key);
    sheets.close();
  });
}
