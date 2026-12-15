import {beginPaneMotion,afterPaneMotion} from './pane-motion.js';
import {canvasControls,controlCenters,moveControls} from './pane-controls.js';
// Graph document edits, graph camera and evaluated values have separate lifetimes.
import {inspectProgram,boundGraph,programPick,saveInstance,saveProgram,publishForm,placementButtons,wirePrograms} from './graph-programs.js';
import {$,api,guard} from './api.js';
import {wireCenterPad,centerPoint} from './parameter-controls.js';
import {state,subscribe} from './store.js';
import {node,button} from './parameter-data.js';
import {graphWorkspace} from './graph-workspace.js';
import {graphPicker} from './graph-picker.js';
import {mediaOptions,mediaNumber} from './graph-media.js';
import {graphGroups,graphAction} from './graph-groups.js';
import {graphIssues,previewInk} from './graph-feedback.js';
import * as stage from './stage.js';
import {syncNavigation,toggleContentsLayout} from './studio.js';
import {fitContents} from './preview.js';
import * as sheets from './sheets.js';
import {sketchManifest} from './freehand.js';

let catalog,session,camera,groups,picker,refresh,previewTimer,sequence=0,selected=null,port=null,capture=null;
let imageInspect=null,lastResult=null,undo=[],redo=[],previous='',baseline='',remoteBaseline='',saving=false;
const liveValues=new Map(),livePads=new Map();
let readoutEpoch=0;
let readoutTimer=null,readoutBusy=false,readoutDirty=false;
const panel=()=>$('visual-graph'), plane=()=>$('vg-plane');
const base=()=>'/api/projects/'+encodeURIComponent(session.slug);
function canonical(graph){
  if(graph.groups?.length===0){graph={...graph};delete graph.groups;}
  return JSON.stringify(graph,(k,v)=>v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
}
const storage=(slug,program)=>'poiesis.visual-graph.v1.'+slug+(program?'.program.'+program.entry.id+'.'+program.entry.version+'.'+(program.instance||'library'):'');
const find=id=>session.graph.nodes.find(n=>n.id===id);
const text=(id,value)=>{$(id).textContent=value;};
const clone=value=>structuredClone(value);
const message=value=>text('vg-status',value);

function remember(evaluate=true){
  const value=JSON.stringify(session.graph);
  if(value!==previous){
    undo.push(previous);if(undo.length>40)undo.shift();
    previous=value;redo=[];
  }
  persist();
  if(evaluate){session.holdDraftPreview=false;schedule();}else updateFooter();
}
function persist(){
  try{
    if(previous===baseline)localStorage.removeItem(storage(session.slug,session.program));
    else localStorage.setItem(storage(session.slug,session.program),JSON.stringify({base:remoteBaseline,graph:session.graph}));
  }catch{message('Draft exceeds local storage. Save before closing.');}
}
function restore(back,forward){
  if(!back.length)return;
  forward.push(previous);previous=back.pop();session.graph=JSON.parse(previous);
  groups.reset();selected=find(selected)?selected:null;port=null;persist();render();schedule();
}
function updateFooter(){
  $('vg-draft-review').hidden=previous===baseline;
  $('vg-preview-draft').hidden=!session.holdDraftPreview;
  $('vg-restore-saved').disabled=saving;
  text('vg-draft-state',session.holdDraftPreview?'Showing saved ink':'Unsaved draft');
  $('vg-undo').disabled=!undo.length;$('vg-redo').disabled=!redo.length;
  const title=session.program?.instance?'Update library program or save as new':'Save as program';
  $('vg-publish').textContent=session.program?.instance?'Library…':'Save as…';
  $('vg-publish').setAttribute('aria-label',title);$('vg-publish').title=title;
  const saveLabel=session.program?.instance?'Save to this instance':session.program?'Save program':'Save graph';
  $('vg-save').lastElementChild.hidden=!session.program?.instance;
  $('vg-save').title=saveLabel;$('vg-save').setAttribute('aria-label',saveLabel);
  $('vg-save').disabled=saving || previous===baseline;
  $('vg-enable').setAttribute('aria-pressed',String(session.graph.enabled));
  const play=$('vg-enable');play.textContent=session.graph.enabled?'Ⅱ':'▷';
  play.title=session.graph.enabled?'Pause graph':'Enable graph';play.setAttribute('aria-label',play.title);
}
function schedule(live=false){
  if(!live)readoutEpoch++;
  const token=++sequence;clearTimeout(previewTimer);updateFooter();
  previewTimer=setTimeout(()=>preview(token),100);
}
async function preview(token){
  const s=session;if(!s)return;
  try{
    const query=new URLSearchParams();
    if(s.program?.area)query.set('placement_area',s.program.area);
    const inspectImage=imageInspect && selected===imageInspect && $('vg-info').getAttribute('aria-expanded')==='true'
      ? imageInspect:null;
    if(inspectImage)query.set('inspect',inspectImage);
    const r=await api(base()+'/visual-graph/preview'+(query.size?'?'+query:''),'POST',s.graph);
    r.inspectedImage=inspectImage;
    if(token!==sequence || s!==session)return;
    r.issues=graphIssues(s.graph,r,catalog);
    lastResult=r;
    if(liveValues.size || livePads.size)queueReadouts();else paintReadouts(r.readouts || {});
    const ink=previewInk(s.graph,r,state.graphPreviewPieces ?? state.plan?.pieces);
    const other=s.program?(state.plan?.pieces || []).filter(p=>p.artwork?.startsWith('graph-output-') && p.artwork!=='graph-output-'+s.program.instance):[];
    state.graphPreviewPieces=s.holdDraftPreview?null:[...other,...ink.pieces];stage.render();reportIssues();inspect();
    message(s.holdDraftPreview?'':r.issues.size?(ink.held?'Showing the last valid ink for the blocked output.':''):
      s.graph.nodes.length?(s.graph.enabled?'Live preview':'Paused · draft preview'):'Add a component to begin.');
    if(capture)message('Tap labels to capture elements, then finish picking.');
    else if(port)message('Tap an input to connect.');
  }catch(e){if(token===sequence && s===session)message(e.message);}
}
function paintReadouts(values){
  for(const card of plane().querySelectorAll('.vg-card[data-kind="readout"]')){
    const display=card.querySelector('.vg-readout'),value=values[card.dataset.id] ?? '';
    if(display.textContent!==value)display.textContent=value;
  }
}
// A continuous gesture gets at most one readout request in flight. New samples
// coalesce while the current one runs. Structural edits invalidate old replies.
function queueReadouts(){
  if(!session?.graph.nodes.some(n=>n.kind==='readout'))return;
  readoutDirty=true;
  if(!readoutBusy && readoutTimer===null)readoutTimer=setTimeout(readLive,45);
}
async function readLive(){
  readoutTimer=null;
  const s=session,token=readoutEpoch;if(!s || !readoutDirty)return;
  readoutDirty=false;readoutBusy=true;
  const body={...s.graph,variable_values:[...liveValues.values()].map(v=>v.input)};
  if(livePads.size)body.nodes=body.nodes.map(n=>livePads.has(n.id)?{...n,settings:livePads.get(n.id)}:n);
  try{
    const r=await api(base()+'/visual-graph/preview?readouts_only=true','POST',body);
    if(s===session && token===readoutEpoch)paintReadouts(r.readouts);
  }catch(e){if(s===session && token===readoutEpoch)message(e.message);}
  finally{readoutBusy=false;if(readoutDirty)queueReadouts();}
}
function previewControls({detail}){
  if(!session || detail.slug!==session.slug)return;
  if(!detail.changes.length)readoutEpoch++;
  for(const [key,v] of liveValues)if(v.gesture===detail.gesture)liveValues.delete(key);
  for(const [ref,value] of detail.changes){
    const key=JSON.stringify([ref.scope ?? null,ref.name]);
    liveValues.set(key,{gesture:detail.gesture,input:{...ref,value}});
  }
  queueReadouts();
}
function endCapture(){
  if(!capture)return;
  document.body.dataset.graphLayout=capture.layout;capture=null;
  delete document.body.dataset.elementCapture;state.elementPickIds=null;stage.render();
}
export function graphPick(id){
  if(programPick(id))return true;
  if(!session || !capture)return false;
  const n=find(capture.id),ids=n.settings.ids;
  n.settings.ids=ids.includes(id)?ids.filter(k=>k!==id):[...ids,id];
  state.elementPickIds=new Set(n.settings.ids);stage.render();render();remember();return true;
}
function startCapture(n){
  endCapture();capture={id:n.id,layout:document.body.dataset.graphLayout};
  document.body.dataset.graphLayout='split';document.body.dataset.elementCapture='true';
  state.elementPickIds=new Set(n.settings.ids);stage.render();render();
  requestAnimationFrame(()=>{if(capture?.id===n.id)fitContents();});
  message('Tap labels on the artwork, then finish picking.');
}
let motionFrame=0, movingControls=[], finishMotion, restoreChordLayout;
const motionEnabled=()=>!matchMedia('(prefers-reduced-motion: reduce)').matches;
const stackedGraph=()=>matchMedia('(orientation:portrait) and (max-width:1100px)').matches;
function stopPanelMotion(){
  cancelAnimationFrame(motionFrame);motionFrame=0;
  for(const el of movingControls)el.style.translate='';
  movingControls=[];
  for(const element of [panel(),$('stage-col')]){
    for(const key of ['marginLeft','marginRight','marginTop','marginBottom','transform'])element.style[key]='';
  }
  restoreChordLayout?.();restoreChordLayout=null;
  finishMotion?.();finishMotion=null;
  camera?.finishResize();
  $('rail').style.width='';$('rail').style.height='';
  panel().inert=false;
}
function transition(draw,finish){
  finishMotion=beginPaneMotion('graph');
  const start=performance.now();
  draw(0);
  function tick(now){
    const time=Math.min(1,Math.max(0,(now-start)/220));
    draw(1-(1-time)**3);
    if(time<1)motionFrame=requestAnimationFrame(tick);
    else {stopPanelMotion();finish?.();}
  }
  motionFrame=requestAnimationFrame(tick);
}
// The artwork boundary, its camera and the moving graph share one frame clock.
function slideGraph(artStart,artEnd,offsetStart,offsetEnd,controlStart,controlEnd,treeStart,treeEnd,finish){
  movingControls=[...controlStart.keys()].filter(el=>controlEnd.has(el));
  const stacked=stackedGraph(), stageElement=$('stage-col');
  const base=stageElement.getBoundingClientRect();
  const edge=stacked?'bottom':'right',margin=stacked?'marginBottom':'marginRight';
  transition(t=>{
    stageElement.style[margin]=(base[edge]-artStart[edge]-(artEnd[edge]-artStart[edge])*t)+'px';
    if(treeStart && treeEnd){
      for(const key of ['width','height']){
        if(treeStart[key]!==treeEnd[key])$('rail').style[key]=(treeStart[key]+(treeEnd[key]-treeStart[key])*t)+'px';
      }
      stageElement.style.marginLeft=(artStart.left+(artEnd.left-artStart.left)*t-base.left)+'px';
    }
    const offset=offsetStart+(offsetEnd-offsetStart)*t;
    panel().style.transform=(stacked?'translateY(':'translateX(')+offset+'px)';
    stage.refreshScale();
    moveControls(movingControls,controlStart,controlEnd,t);
  },finish);
}
function chordFrame(){
  const art=$('stage-col'),tree=$('rail');
  return {art:art.getBoundingClientRect(),tree:treeBounds(),graph:panel().getBoundingClientRect(),
    controls:controlCenters(new Set([...canvasControls(),$('btn-objects')]))};
}

// The final layout owns hit testing and the cameras. Slide a departing pane
// over it at its original size until both edges reach their destinations.
function animateChord(before,opening,done){
  if(!motionEnabled()){done?.();return;}
  const after=chordFrame(),art=$('stage-col'),tree=$('rail'),graph=panel();
  const treeEntering=!!after.tree;
  const treeRect=after.tree || before.tree,graphRect=opening?after.graph:before.graph;
  const stacked=stackedGraph();
  const graphDistance=stacked?innerHeight-graphRect.top:innerWidth-graphRect.left;
  const styles=[[tree,['left','top','width','height','visibility','transform']],
    [graph,['top','right','bottom','left','width','height','transform']],
    [art,['visibility','marginLeft','marginRight','marginTop','marginBottom']]];
  const previous=styles.flatMap(([el,props])=>props.map(key=>[el,key,el.style[key]]));
  restoreChordLayout=()=>{
    tree.removeAttribute('data-departing');tree.inert=false;
    for(const [el,key,value] of previous)el.style[key]=value;
  };
  if(!treeEntering){
    tree.setAttribute('data-departing','');
    tree.inert=true;
    Object.assign(tree.style,{visibility:'visible',left:treeRect.left+'px',top:treeRect.top+'px',
      width:treeRect.width+'px',height:treeRect.height+'px'});
  }
  if(!opening){
    graph.inert=true;
    Object.assign(graph.style,{inset:'auto',left:graphRect.left+'px',top:graphRect.top+'px',
      width:graphRect.width+'px',height:graphRect.height+'px'});
  }
  art.style.visibility='visible';
  movingControls=[...before.controls.keys()].filter(el=>after.controls.has(el));
  transition(t=>{
    const remaining=1-t;
    for(const [edge,prop,sign] of [['left','marginLeft',1],['right','marginRight',-1],
      ['top','marginTop',1],['bottom','marginBottom',-1]]){
      art.style[prop]=(before.art[edge]-after.art[edge])*sign*remaining+'px';
    }
    tree.style.transform='translateX('+(-treeRect.right*(treeEntering?remaining:t))+'px)';
    graph.style.transform=(stacked?'translateY(':'translateX(')+graphDistance*(opening?remaining:t)+'px)';
    stage.refreshScale();
    moveControls(movingControls,before.controls,after.controls,t);
  },done);
}

let chordQueue=Promise.resolve();
export function toggleGraphAndContents(){
  const slug=state.project?.slug;
  const run=()=>afterPaneMotion('graph',()=>afterPaneMotion('contents',()=>{
    if(slug!==state.project?.slug)return;
    if(!session)return open(null,true);
    const before=chordFrame();
    toggleContentsLayout();
    delete document.body.dataset.graphLayout;
    syncNavigation();
    animateChord(before,false,close);
  }));
  chordQueue=chordQueue.then(run,run);
  return chordQueue;
}

function treeBounds(){
  return $('btn-objects').getAttribute('aria-expanded')==='true' ? $('rail').getBoundingClientRect() : null;
}
function dismissGraph(){return afterPaneMotion('contents',dismissSettledGraph);}
function dismissSettledGraph(){
  if(!session)return;
  if(!motionEnabled()){close();return;}
  const layout=document.body.dataset.graphLayout, art=$('stage-col'),start=art.getBoundingClientRect();
  const treeStart=treeBounds();
  const rect=panel().getBoundingClientRect(),controlStart=controlCenters(canvasControls());
  stopPanelMotion();
  delete document.body.dataset.graphLayout;
  const end=art.getBoundingClientRect(),treeEnd=treeBounds(),controlEnd=controlCenters(canvasControls());
  document.body.dataset.graphLayout=layout;
  const base=panel().getBoundingClientRect(), stacked=stackedGraph();
  panel().inert=true;
  slideGraph(start,end,stacked?rect.top-base.top:rect.left-base.left,
    stacked?innerHeight-base.top:innerWidth-base.left,controlStart,controlEnd,treeStart,treeEnd,close);
}
export function closeGraph(){if(session)close();}
function close(){
  stopPanelMotion();
  picker.close();$('vg-info').setAttribute('aria-expanded','false');groups.reset();camera.resetGestures();
  sequence++;clearTimeout(previewTimer);clearTimeout(readoutTimer);readoutTimer=null;readoutDirty=false;liveValues.clear();livePads.clear();endCapture();
  panel().hidden=true;delete document.body.dataset.graphLayout;delete document.body.dataset.graphContents;syncNavigation();
  state.graphPreviewPieces=null;session=null;imageInspect=null;lastResult=null;port=null;selected=null;reportIssues();stage.render();
}
async function open(program=null,chord=false){
  if(session)return;
  const slug=state.project.slug,endpoint='/api/projects/'+encodeURIComponent(slug);
  const [defs,snap]=await Promise.all([catalog || api('/api/visual-graph/components'),api(endpoint+'/visual-graph')]);
  return afterPaneMotion('contents',()=>{
    if(session || slug!==state.project?.slug)return;
    sheets.close();catalog=defs;
    const graph=program?boundGraph(program.entry,program.area,program.values || {}):snap.graph || {version:1,enabled:true,nodes:[],wires:[]};
    baseline=JSON.stringify(graph);remoteBaseline=canonical(graph);
    let draft;
    try{draft=JSON.parse(localStorage.getItem(storage(slug,program)));}catch{}
    function withDefaults(source){
      const normalized=clone(source);
      for(const n of normalized.nodes)n.settings={...clone(defs[n.kind].defaults),...n.settings};
      return normalized;
    }
    const saved=withDefaults(graph);
    const restored=draft?.base===remoteBaseline?withDefaults(draft.graph):saved;
    const changed=canonical(restored)!==canonical(saved);
    session={slug,program,revealedPlacements:new Set(),graph:changed?restored:saved,revision:snap.revision,holdDraftPreview:changed};
    panel().querySelector('header strong').textContent=program?program.entry.name:'Graph';
    baseline=JSON.stringify(saved);previous=JSON.stringify(session.graph);undo=[];redo=[];
    $('vg-expand').setAttribute('aria-label','Expand graph');$('vg-expand').title='Expand graph';
    const before=chord?chordFrame():null;
    const treeStart=treeBounds();
    const artwork=$('stage-col').getBoundingClientRect(),controlStart=controlCenters(canvasControls());
    panel().hidden=false;document.body.dataset.graphLayout='split';
    if(chord)toggleContentsLayout();
    syncNavigation();render();camera.frame();$('vg-view').focus({preventScroll:true});schedule();
    if(chord)animateChord(before,true);
    else if(motionEnabled()){
      const split=$('stage-col').getBoundingClientRect();
      const rect=panel().getBoundingClientRect();
      slideGraph(artwork,split,stackedGraph()?innerHeight-rect.top:innerWidth-rect.left,0,controlStart,controlCenters(canvasControls()),treeStart,treeBounds());
    }
  });
}
function editSelection(roots,duplicate){
  const graph=session.graph;
  const ids=new Set(roots.flatMap(groups.members));
  endCapture();
  groups.clearSelection();
  if(duplicate){
    const copies=new Map();
    function copy(id){
      if(copies.has(id))return copies.get(id);
      const newId=makeId(), group=groups.group(id);
      copies.set(id,newId);
      if(group){
        graph.groups.push({...clone(group),id:newId,members:group.members.map(copy)});
      }else{
        const n=find(id);
        graph.nodes.push({...clone(n),id:newId,position:n.position.map(v=>v+32)});
      }
      return newId;
    }
    const copied=roots.map(copy);
    for(const id of roots)groups.parent(id)?.members.push(copies.get(id));
    const wires=graph.wires.filter(w=>ids.has(w.target)).map(w=>({...w,
      source:copies.get(w.source) ?? w.source,target:copies.get(w.target)}));
    graph.wires.push(...wires);
    groups.startSelect(copied);
  }else{
    for(const id of ids)groups.forget(id);
    graph.nodes=graph.nodes.filter(n=>!ids.has(n.id));
    graph.wires=graph.wires.filter(w=>!ids.has(w.source) && !ids.has(w.target));
  }
  remember();render();
}
function choose(id){
  if(selected!==id)imageInspect=null;
  groups.reset();
  selected=id;
  for(const card of plane().querySelectorAll('.vg-card'))card.dataset.selected=String(card.dataset.id===id);
  inspect();
}
function reportIssues(){
  const host=$('vg-issues');host.replaceChildren();
  for(const card of plane().querySelectorAll('.vg-card')){
    const problem=lastResult?.issues.get(card.dataset.id);
    if(problem)card.dataset.issue=problem.blocked?'waiting':'error';
    else delete card.dataset.issue;
  }
  for(const [id,issue] of lastResult?.issues || []){
    const n=session && find(id);
    if(!n || issue.blocked)continue;
    const b=button(catalog[n.kind].title+' · '+issue.text,()=>{
      if(standalonePlacement(n)){revealPlacement(id);return;}
      choose(id);
      camera.centerCard(plane().querySelector('[data-id="'+CSS.escape(id)+'"]'));
    });
    host.append(b);
  }
  host.hidden=!host.childElementCount;
}
function inspect(){
  const host=$('vg-inspect');host.replaceChildren();
  const n=find(selected),info=$('vg-info');info.hidden=!n;
  host.hidden=!n || info.getAttribute('aria-expanded')!=='true';if(!n)return;
  const v=lastResult?.values[n.id];
  const issue=lastResult?.issues.get(n.id);
  const value=issue?.text || (v?v.branches.map(b=>'{'+b.path.join(';')+'} · '+b.count).join(' / '):'');
  const details=node('details');details.append(node('summary',catalog[n.kind].title+' · '+(v?.type || 'Inputs')));
  details.open=!!issue;
  details.append(node('div',value));
  if(v?.sample?.length)details.append(node('div',v.sample.join(', ')));
  host.append(details);
  for(const w of session.graph.wires.filter(w=>w.target===n.id)){
    const b=button('Unwire '+w.port,()=>{
      session.graph.wires=session.graph.wires.filter(item=>item!==w);remember();render();
    });host.append(b);
  }
  if(v?.type==='image'){
    if(imageInspect===n.id && lastResult?.inspectedImage===n.id && lastResult.image_preview){
      const img=node('img');img.alt='Graph image output';img.src=lastResult.image_preview;
      img.style.maxWidth='100%';host.append(img);
    }else{
      host.append(button('Preview image',()=>{imageInspect=n.id;schedule();}));
    }
  }
  if(v?.type==='ink')host.append(button('Bake copy',()=>guard(async()=>{
    const s=session,r=await inspectOutput(n.id);
    if(s!==session || !r.ink.length)return;
    const key='baked-'+makeId();
    const m=sketchManifest(r.ink,null,key,true,{preserveGeometry:true});

    const saved=await api(base()+'/composition/apply','POST',{...m,base_revision:r.revision});
    if(s===session){s.revision=saved.revision;await refresh();}
  })));
  if(['slider','panel','xy','capture'].includes(n.kind)){
    const label=node('label','Program input'),name=node('input');name.maxLength=120;
    name.placeholder='Expose as input…';name.value=n.input_name || '';
    name.onchange=()=>{n.input_name=name.value.trim();remember(false);};
    label.append(name);host.append(label);
  }
}
const inspectOutput=id=>api(base()+'/visual-graph/preview?inspect='+encodeURIComponent(id),'POST',session.graph);
async function drawLayer(n){
  const s=session,w=s.graph.wires.find(w=>w.target===n.id && w.port==='reference');
  const r=w?await inspectOutput(w.source):{ink:[]};
  if(s!==session || !find(n.id))return;
  if(w && r.values[w.source]?.type!=='ink')throw Error('Connect an ink reference first.');
  const layout=document.body.dataset.graphLayout;document.body.dataset.graphLayout='canvas';
  state.graphPreviewPieces=[];stage.render();
  requestAnimationFrame(()=>document.dispatchEvent(new CustomEvent('poiesis:draw-graph-layer',{detail:{
    lines:n.settings.strokes,reference:r.ink,
    save:lines=>{n.settings.strokes=lines;remember();},
    closed:()=>{if(session===s){document.body.dataset.graphLayout=layout;render();schedule();}}
  }})));
}
function makeId(){return Array.from(crypto.getRandomValues(new Uint32Array(3)),x=>x.toString(36)).join('-');}
function add(kind,at){
  groups.reset();
  const def=catalog[kind];
  const n={id:makeId(),kind,version:def.version,position:[0,0],settings:clone(def.defaults)};
  session.graph.nodes.push(n);selected=n.id;render();
  // Measure after the inspector opens so the card fits the visible graph pane.
  const card=plane().querySelector('.vg-card[data-selected="true"]');
  n.position=at?[at[0]-card.offsetWidth/2,at[1]-card.offsetHeight/2]:camera.centeredPosition(card);
  positionCard(card,n);
  remember();
}
function connect(source,target){
  const w={source:source.closest('.vg-card').dataset.id,outlet:source.dataset.out,target:target.closest('.vg-card').dataset.id,port:target.dataset.in};
  const type=catalog[find(w.source).kind].outputs[w.outlet],wants=catalog[find(w.target).kind].inputs[w.port];
  if(type!=='any' && wants!=='any' && !type.split('|').some(k=>wants.split('|').includes(k))){message('This input expects '+wants.split('|').join(' or ')+'.');return;}
  const wires=session.graph.wires.filter(old=>old.target!==w.target || old.port!==w.port);
  const stack=[w.target],seen=new Set();
  while(stack.length){
    const id=stack.pop();if(id===w.source){message('This connection would create a loop.');return;}
    if(seen.has(id))continue;seen.add(id);
    for(const edge of wires)if(edge.source===id)stack.push(edge.target);
  }
  session.graph.wires=[...wires,w];port=null;remember();render();
}
function controls(card,n){
  mediaOptions(card,n,()=>{remember();render();});
  if(n.kind==='placed_program'){placementButtons(card,n);return;}
  const destinations=session.graph.wires.filter(w=>w.source===n.id);
  const countSlider=n.kind==='slider' && destinations.length>0 && destinations.every(w=>
    w.port==='count' && find(w.target)?.kind==='copies');
  function configureRange(el){
    const {min,max}=n.settings;
    const low=Math.max(0,Math.ceil(min)),high=Math.min(256,Math.floor(max));
    el.min=countSlider?low:min;el.max=countSlider?high:max;
    el.step=countSlider?'1':'any';
    el.disabled=countSlider && low>high;
  }
  function input(key,type,label){
    const el=node(type==='textarea'?'textarea':'input');
    if(type!=='textarea')el.type=type;
    el.setAttribute('aria-label',label);
    if(type==='range')configureRange(el);
    el.value=n.settings[key];card.append(el);
    el.oninput=()=>{
      const val=['range','number'].includes(type)?el.valueAsNumber:el.value;
      if(typeof val==='number' && !Number.isFinite(val))return;
      n.settings[key]=val;
      if(n.kind==='slider'){
        const bar=card.querySelector('[type=range]');
        configureRange(bar);bar.value=n.settings.value;
        card.querySelector('[aria-label="Value"]').value=n.settings.value;
      }
      // Keep a slider drag or a typing session as one graph undo step.
      schedule(true);queueReadouts();
    };
    el.onchange=()=>remember();
    return el;
  }
  if(n.kind==='slider'){
    input('value','range','Number slider');input('value','number','Value');
    const limits=node('details');limits.append(node('summary','Range'));card.append(limits);
    for(const key of ['min','max'])limits.append(input(key,'number',key));
  }
  if(n.kind==='xy'){
    const pad=node('div');pad.className='spiral-pad';pad.setAttribute('aria-label','XY pad');
    centerPoint(pad,n.settings.x,n.settings.y);card.append(pad);
    wireCenterPad(pad,(x,y)=>{livePads.delete(n.id);n.settings.x=x;n.settings.y=y;remember();},
      (x,y)=>{livePads.set(n.id,{x,y});queueReadouts();});
    pad.addEventListener('pickcancel',()=>{
      livePads.delete(n.id);centerPoint(pad,n.settings.x,n.settings.y);schedule();
    });
  }
  if(n.kind==='readout'){
    const display=node('pre');display.className='vg-readout';display.setAttribute('aria-label','Panel value');
    if(session.graph.wires.some(w=>w.target===n.id))display.textContent=lastResult?.readouts?.[n.id] ?? '';
    card.append(display);
  }
  if(n.kind==='panel')input('value','textarea','Panel text');
  if(n.kind==='python' || n.kind==='tree_python')input('code','textarea','Python using x and y');
  if(n.kind==='output')input('name','text','Output name');
  if(n.kind==='capture'){
    const names=n.settings.ids.map(id=>[...state.areas,...state.artworks].find(a=>a.id===id)?.name || id);
    card.append(button(capture?.id===n.id?'Finish picking':names.join(', ') || 'Pick elements…',()=>{
      if(capture?.id===n.id){endCapture();render();schedule();}else startCapture(n);
    }));
  }
  if(n.kind==='draw')card.append(button('Edit strokes…',()=>guard(()=>drawLayer(n))));
  if(n.kind==='variable' || n.kind==='field'){
    const field=n.kind==='field',sel=node('select');sel.setAttribute('aria-label',field?'Driven field':'Variable');
    if(field){sel.add(new Option('Text','text'));sel.add(new Option('Hatch angle','hatch_angle'));sel.value=n.settings.field;}
    else{
      sel.add(new Option('Choose variable…',''));
      for(const d of state.project.variables?.definitions || []){
        const key=JSON.stringify([d.scope,d.name]);sel.add(new Option(d.name+' · '+(state.areas.find(a=>a.id===d.scope)?.name || 'Project'),key));
        if(n.settings.scope===d.scope && n.settings.name===d.name)sel.value=key;
      }
    }
    sel.onchange=()=>{
      if(field)n.settings.field=sel.value;
      else [n.settings.scope,n.settings.name]=sel.value?JSON.parse(sel.value):[null,''];
      remember();
    };card.append(sel);
  }
}
function wirePaths(){
  const svg=$('vg-wires');svg.replaceChildren();
  const origin=plane().getBoundingClientRect(),scale=camera.scale();
  function anchor(el,right){
    const r=el.getBoundingClientRect();
    return [((right?r.right:r.left)-origin.left)/scale,(r.top+r.height/2-origin.top)/scale];
  }
  for(const w of session.graph.wires){
    const a=plane().querySelector('[data-id="'+CSS.escape(w.source)+'"] [data-out="'+CSS.escape(w.outlet || 'result')+'"]');
    const b=plane().querySelector('[data-id="'+CSS.escape(w.target)+'"] [data-in="'+CSS.escape(w.port)+'"]');
    if(!a || !b)continue;
    const [x,y]=anchor(a,true),[u,v]=anchor(b,false),bend=Math.max(32,Math.abs(u-x)*.45);
    const line=document.createElementNS(svg.namespaceURI,'path');
    line.setAttribute('d','M'+x+' '+y+' C'+(x+bend)+' '+y+' '+(u-bend)+' '+v+' '+u+' '+v);svg.append(line);
  }
}
function positionCard(card,n){
  card.style.left=n.position[0]+'px';card.style.top=n.position[1]+'px';
}
function standalonePlacement(n){
  return n.kind==='placed_program' && !session.graph.wires.some(w=>w.source===n.id || w.target===n.id)
    && !session.graph.groups?.some(g=>g.members.includes(n.id));
}
function revealPlacement(id){
  session.revealedPlacements.add(id);render();choose(id);
  camera.centerCard(plane().querySelector('[data-id="'+CSS.escape(id)+'"]'));
}
function render(){
  plane().querySelectorAll('.vg-card').forEach(el=>el.remove());
  for(const n of session.graph.nodes){
    if(standalonePlacement(n) && !session.revealedPlacements.has(n.id))continue;
    const def=catalog[n.kind],card=node('article');card.className='vg-card';card.dataset.id=n.id;card.dataset.kind=n.kind;
    card.dataset.selected=String(selected===n.id);positionCard(card,n);
    const title=button(def.title,()=>choose(n.id));title.dataset.grip=n.id;
    const trash=graphAction('Delete component','delete',()=>editSelection([n.id],false));
    trash.className='vg-card-trash';
    card.append(title,trash);controls(card,n);
    const ports=node('div');ports.className='vg-ports';const left=node('div'),right=node('div');ports.append(left,right);card.append(ports);
    for(const name of Object.keys(def.inputs)){
      const wired=session.graph.wires.some(w=>w.target===n.id && w.port===name);
      const b=button((wired?'● ':'○ ')+(def.labels[name] || name),()=>{
        if(port){connect(port,b);return;}
        if(wired)$('vg-info').setAttribute('aria-expanded','true');
        choose(n.id);
        if(!wired)message('Choose an output, then this input.');
      });
      b.dataset.in=name;b.setAttribute('aria-label',def.title+' input '+name);
      left.append(mediaNumber(n,def,name,b,wired,()=>remember()) || b);
    }
    for(const [name,kind] of Object.entries(def.outputs)){
      const b=button((def.labels[name] || (name==='result'?kind:name))+' ●',()=>{
        const clear=port===b;port?.setAttribute('aria-pressed','false');port=clear?null:b;
        b.setAttribute('aria-pressed',String(!clear));choose(n.id);message(clear?'':'Tap an input to connect.');
      });
      b.dataset.out=name;b.setAttribute('aria-label',def.title+' output '+name);right.append(b);
    }
    plane().append(card);
  }
  port=null;reportIssues();groups.render();wirePaths();inspect();updateFooter();
}
async function save(){
  const s=session,graph=clone(s.graph),value=JSON.stringify(graph),url=base();saving=true;updateFooter();
  try{
    if(s.program){
      const context=s.program,oldKey=storage(s.slug,context);
      const entry=context.instance?await saveInstance(s.slug,graph,context):await saveProgram(s.slug,graph,context.entry.name,context,true);
      localStorage.removeItem(oldKey);
      if(session!==s)return;
      if(s.holdDraftPreview){s.holdDraftPreview=false;schedule();}
      context.entry=entry;baseline=value;remoteBaseline=canonical(boundGraph(entry,context.area,context.values || {}));
      persist();message(context.instance?'Saved to this instance.':'Program saved.');return;
    }
    const current=await api(url+'/visual-graph');
    if(session!==s)return;
    if(current.revision!==s.revision){
      const existing=current.graph || {version:1,enabled:true,nodes:[],wires:[]};
      if(canonical(existing)!==remoteBaseline)throw Object.assign(Error('The saved graph changed'),{status:409});
      s.revision=current.revision;
    }
    const r=await api(url+'/composition/apply','POST',{visual_graph:graph,base_revision:s.revision});
    if(s!==session)return;
    if(s.holdDraftPreview){s.holdDraftPreview=false;schedule();}
    s.revision=r.revision;baseline=value;remoteBaseline=canonical(graph);persist();await refresh();message('Graph saved.');
  }catch(e){if(s===session)message(e.status===409?'Project changed. Reopen the graph to review your draft.':e.message);}
  finally{saving=false;if(s===session)updateFooter();}
}
export function wireVisualGraph(onChange){
  $('vg-undo').onclick=()=>restore(undo,redo);
  $('vg-redo').onclick=()=>restore(redo,undo);
  refresh=onChange;
  wirePrograms(async program=>{if(session)close();await open(program);},refresh);
  $('vg-publish').onclick=()=>publishForm({...session.graph,nodes:session.graph.nodes.filter(n=>!standalonePlacement(n))},session.program,entry=>{
    if(session?.program){localStorage.removeItem(storage(session.slug,session.program));close();}
  });
  document.addEventListener('poiesis:use-placement-ink',e=>guard(async()=>{
    if(session?.program)close();
    if(!session)await open();
    if(session && find(e.detail))revealPlacement(e.detail);
  }));
  document.addEventListener('poiesis:open-placement',e=>guard(async()=>{
    if(session)close();
    await inspectProgram(e.detail);
  }));
  document.addEventListener('poiesis:control-preview',previewControls);
  groups=graphGroups(()=>session?.graph,makeId,()=>remember(false),()=>{
    if(port)message('');
    selected=null;port?.setAttribute('aria-pressed','false');port=null;
    $('vg-info').setAttribute('aria-expanded','false');
    for(const card of plane().querySelectorAll('.vg-card'))card.dataset.selected='false';
    inspect();
  },caption=>camera.reveal(caption),editSelection);
  $('vg-info').onclick=()=>{const b=$('vg-info');b.setAttribute('aria-expanded',String(b.getAttribute('aria-expanded')!=='true'));inspect();};
  picker=graphPicker(()=>catalog,add);
  camera=graphWorkspace($('vg-view'),plane(),(id,dx,dy,done,moveSelection)=>{
    const roots=moveSelection?groups.selectedRoots():[id];
    for(const member of roots.flatMap(groups.members)){
      const n=find(member);n.position=[n.position[0]+dx,n.position[1]+dy];
      positionCard(plane().querySelector('[data-id="'+CSS.escape(member)+'"]'),n);
    }
    groups.layout();wirePaths();
    if(done){
      if(!moveSelection){if(groups.group(id))groups.openGroup(id);else choose(id);}
      remember(false);
    }
  },connect,groups,()=>selected,choose,(at,screen)=>picker.open(at,screen));
  $('btn-canvas-graph').onclick=$('open-visual-graph').onclick=$('project-graph').onclick=()=>guard(open);

  $('vg-fit').onclick=()=>camera.frame(true);
  $('vg-expand').onclick=()=>afterPaneMotion('contents',()=>{
    const before=panel().getBoundingClientRect();
    const controlStart=controlCenters(panel().querySelectorAll('header > *, footer > *'));
    stopPanelMotion();
    const full=document.body.dataset.graphLayout==='split';
    const resize=()=>{
      endCapture();document.body.dataset.graphLayout=full?'full':'split';
    };
    if(motionEnabled()){
      const drawCamera=camera.resizeBetween(before,resize);
      const after=panel().getBoundingClientRect();
      const controlEnd=controlCenters(panel().querySelectorAll('header > *, footer > *'));
      movingControls=[...controlStart.keys()].filter(el=>controlEnd.has(el));
      transition(t=>{
        panel().style.marginLeft=(before.left-after.left)*(1-t)+'px';
        panel().style.marginTop=(before.top-after.top)*(1-t)+'px';
        drawCamera(t);
        moveControls(movingControls,controlStart,controlEnd,t);
      });
    }else camera.preserveCenter(resize);
    const label=full?'Split view':'Expand graph';
    $('vg-expand').setAttribute('aria-label',label);$('vg-expand').title=label;
  });
  $('vg-enable').onclick=()=>{session.graph.enabled=!session.graph.enabled;remember();};
  $('vg-preview-draft').onclick=()=>{session.holdDraftPreview=false;schedule();};
  $('vg-restore-saved').onclick=()=>{
    if(saving || previous===baseline)return;
    endCapture();groups.reset();selected=null;port=null;lastResult=null;
    session.graph=JSON.parse(baseline);
    state.graphPreviewPieces=null;stage.render();
    remember();render();
    message('Saved graph restored. Undo brings back your draft.');
  };
  $('vg-close').onclick=dismissGraph;$('vg-save').onclick=save;
  panel().addEventListener('keydown',e=>{
    e.stopPropagation();
    const duplicate=(e.metaKey || e.ctrlKey) && e.key.toLowerCase()==='d';
    const remove=e.key==='Delete' || e.key==='Backspace';
    if((duplicate || remove) && !e.altKey && !e.target.closest('input,textarea,select,form,[contenteditable=true]') &&
       !$('vg-group-tools').querySelector('form') && !groups.editingMembers()){
      const ids=groups.selectedRoots();
      if(!ids.length && selected)ids.push(selected);
      if(ids.length){
        e.preventDefault();
        if(!e.repeat){editSelection(ids,duplicate);$('vg-view').focus({preventScroll:true});}
        return;
      }
    }
    if(e.key==='Escape'){if(capture)endCapture();else if(!$('vg-group-tools').hidden)groups.reset();else if(port){port=null;render();}else dismissGraph();}
  });
  let observed=null;
  subscribe(()=>{
    if(!session)return;
    if(state.project?.slug!==session.slug){close();return;}
    const version=JSON.stringify(state.documentVersion);
    if(observed!==version){observed=version;schedule();}
  });
}
