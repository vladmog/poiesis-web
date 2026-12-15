import {changeContents,stopContentsMotion} from './contents-motion.js';
import {canvasControls,controlCenters,moveControls} from './pane-controls.js';
import {isModelFile, uploadModel} from './cad.js';
import {isPhotoFile, uploadPhoto} from './photos.js';
import { $, api, guard, text, el, upload, toast, confirmBox } from './api.js';
import { plotLocks, state, effectiveArea, areaExcluded, plotPaths, selectedArea, selectedArtwork, setState, applyProjectState, travelWarning, truncatedDrawings,
         clearSelection, selectionIntent, selectionCurrent } from './store.js';
import * as sheets from './sheets.js';
import * as stage from './stage.js';
import * as generators from './generators.js';
import * as areas from './areas.js';
import {programLibrary} from './graph-programs.js';
import * as artwork from './artwork.js';
import * as simulation from './simulation.js';

let changed, library = [], graphLibrary = [], projectSlug = null, workspace = 'compose', wasBusy = false;
let jogHome, jogNode, jogAnchor, libraryEpoch = 0, editedArtwork = null, editedArea = null, editedFocus = null;
const mobile = () => matchMedia('(max-width:760px)').matches;
const sidePanels = matchMedia('(min-width:1181px), (min-width:740px) and (min-height:600px)');
const fullWidthTree = matchMedia('(max-width:739px) and (orientation:portrait)');
let editorContents = false;
const isPaper = area => area && (area.kind || (area.parent?'region':'paper'))==='paper';

export function syncNavigation() {
  const current=document.body.dataset.pane;
  document.body.dataset.editing=String(workspace==='compose'&&current==='place'&&(!!state.focus || !!document.body.dataset.variables || !!document.body.dataset.placement));
  const besideEditor = workspace === 'compose' && current === 'place' && sidePanels.matches;
  document.body.dataset.editorContents = String(besideEditor && editorContents);
  const graphOpen=!!document.body.dataset.graphLayout;
  const contentsOpen=workspace === 'compose' && (current === 'plan' || (besideEditor && editorContents));
  document.body.toggleAttribute('data-graph-contents',graphOpen && contentsOpen);
  $('stage-col').inert=contentsOpen && fullWidthTree.matches;
  const toggle = $('btn-objects');
  const home = contentsOpen ? $('tree-toggle-dock') : $('view-options').parentElement;
  if (toggle.parentElement !== home) {
    const focused = document.activeElement === toggle;
    home.prepend(toggle);
    if (focused) toggle.focus({preventScroll:true});
  }
  toggle.setAttribute('aria-expanded', String(contentsOpen));
  const label=contentsOpen ? 'Close Contents' : 'Open Contents';
  toggle.title=label+' (T)';
  toggle.setAttribute('aria-label',label);
}
let cancelInspectorMotion;

function canvasFrame() {
  return {rect:$('stage-col').getBoundingClientRect(),controls:controlCenters(canvasControls())};
}

function animateInspector(from,to,opening,done) {
  const art=$('stage-col'), panel=$('inspector');
  const dock=art.getBoundingClientRect();
  const side=panel.getBoundingClientRect().left >= dock.right-1;
  const edge=side?'right':'bottom', margin=side?'marginRight':'marginBottom';
  const controls=[...from.controls.keys()].filter(el=>to.controls.has(el));
  const started=performance.now();
  let frame;
  panel.style.animation='none';
  function cleanup(){
    cancelAnimationFrame(frame);
    art.style[margin]='';
    panel.style.transform='';
    for(const el of controls)el.style.translate='';
    cancelInspectorMotion=null;
  }
  cancelInspectorMotion=cleanup;
  function draw(now){
    const time=Math.min(1,Math.max(0,(now-started)/180));
    const t=1-(1-time)**3;
    const offset=from.rect[edge]+(to.rect[edge]-from.rect[edge])*t-dock[edge];
    art.style[margin]=-offset+'px';
    panel.style.transform=(side?'translateX(':'translateY(')+offset+'px)';
    stage.refreshScale();
    moveControls(controls,from.controls,to.controls,t);
    if(time<1)frame=requestAnimationFrame(draw);
    else {cleanup();done?.();if(!opening)panel.style.animation='';}
  }
  draw(started);
}
const inspectorMotionAllowed=()=>workspace==='compose'&&!document.body.dataset.graphLayout&&
  !matchMedia('(prefers-reduced-motion: reduce)').matches;
export function pane(name) {
  const previous=document.body.dataset.pane;
  const from=name==='place' && previous==='canvas' && inspectorMotionAllowed()?canvasFrame():null;
  if(previous!==name) {
    stopContentsMotion();
    cancelInspectorMotion?.();
    $('inspector').style.animation=from?'none':'';
  }
  if(name!=='place' && document.body.dataset.placement){delete document.body.dataset.placement;$('placement-inputs').close();}
  if (name!=='place') delete document.body.dataset.variables;
  if(document.body.dataset.pane!==name) restoreCanvasSplit();
  document.body.dataset.pane = name;
  syncNavigation();
  if(from) animateInspector(from,canvasFrame(),true);
}

let lastSplit = 55;
function setCanvasShare(value) {
  const share=Math.max(0,Math.min(75,value));
  if(share) lastSplit=share;
  document.body.dataset.controlsExpanded=String(share===0);
  document.body.style.setProperty('--canvas-share',`${share}fr`);
  document.body.style.setProperty('--controls-share',`${100-share}fr`);
  const divider=$('canvas-resizer');
  divider.setAttribute('aria-valuenow',String(Math.round(share)));
  divider.setAttribute('aria-valuetext',`Drawing ${Math.round(share)}%, controls ${Math.round(100-share)}%`);
}
export function restoreCanvasSplit() {
  if(document.body.dataset.controlsExpanded==='true') setCanvasShare(lastSplit);
}
let inspectorOrigin='canvas';
export function inspectPlacement(id,name){
  clearSelection();
  delete document.body.dataset.variables;
  document.body.dataset.placement=id;
  $('placement-title').textContent=name;
  inspectorOrigin=document.body.dataset.pane==='plan'?'plan':'canvas';
  editorContents=inspectorOrigin==='plan';pane('place');$('insp-body').scrollTop=0;
}
export function inspect(variables=false) {
  if(document.body.dataset.placement){delete document.body.dataset.placement;$('placement-inputs').close();}
  if(variables!==true)delete document.body.dataset.variables;
  if (!state.focus && variables!==true) return;
  if(workspace!=='compose') navigate('compose');
  if(document.body.dataset.pane!=='place') {
    inspectorOrigin=document.body.dataset.pane==='plan'?'plan':'canvas';
    editorContents=inspectorOrigin==='plan';
  }
  if(variables===true){

    document.body.dataset.variables=state.project.slug;
    $('insp-body').scrollTop=0;
  }
  pane('place');
  $('editor-actions').open=false;
}
export function showView() { clearSelection(); navigate('compose'); }
export function showContents() { clearSelection(); navigate('compose'); pane('plan'); }
const showObjects = showContents;
export function openAdd(source='svg',area=null,placed=false) {
  $('toast').classList.remove('show');
  artwork.prepareAdd(source,area);
  const sheet=$('sheet-art');
  sheet.querySelector('h3').textContent=area?'Add to '+(area.name || state.areas.find(a=>a.id===area)?.name || 'region'):'Add to plot';
  sheets.open('sheet-art',{onClose:artwork.finishAdd});
  if(placed && source==='freehand')$('freehand-start').click();
  if(source==='gen')refreshLibrary();
}
export function navigate(name) {
  if(name==='programs') { openAdd('gen'); return; }
  const previous=workspace;
  if(name==='compose' && !state.status?.busy) simulation.dismiss();
  workspace=name;
  document.body.dataset.workspace=name;
  $('btn-review-plot').textContent=name==='plot'?'← Canvas':'Plot →';
  if(name==='plot') { $('machine-jog-host').append(jogNode); pane('place'); }
  else { jogHome.insertBefore(jogNode,jogAnchor); pane('canvas'); }
  if(previous!==name) { $('insp-body').scrollTop=0; setState({}); }
  render();
}
async function openPaper() {
  navigate('compose');
  let area=effectiveArea() || state.areas[0];
  while(area?.parent) area=state.areas.find(a=>a.id===area.parent);
  if(!isPaper(area))area=state.areas.find(isPaper);
  if(area) {
    await areas.select(area.id);
    if(state.focus!=='area'||selectedArea()?.id!==area.id)return;
  } else {
    const intent=selectionIntent();
    apply(await api('/api/areas','POST',areas.newPaperRect()),'area',intent);
    if(!selectionCurrent(intent))return;
  }
  document.body.dataset.areaEditor='dimensions';
  $('paper-setup').open=true;
  inspect();$('insp-body').scrollTop=0;
}

function apply(data, focus = 'art', intent=null) {
  if (!data) return;
  const open=selectionCurrent(intent);
  if(!applyProjectState(data,{select:open?focus:null,intent}))return;
  if(open)inspect();
  changed?.();
}

const paperSizes = {a4:[297,210], letter:[279.4,215.9], a5:[210,148], a6:[148,105], sticky:[76.2,76.2]};
const pendingPaperSizes = new Map();
let paperSave = Promise.resolve();

function renderPaperSize(area, busy) {
  if (!isPaper(area)) return;
  const extent = area.extent_in?.map(n => n * 25.4);
  const dimensions = extent?.slice().sort((a,b) => b-a);
  const preset = Object.entries(paperSizes).find(([,size]) =>
    dimensions && size.every((n,i) => Math.abs(n-dimensions[i]) < 0.05));
  const pending = pendingPaperSizes.get(state.project.slug + '/' + area.id);
  const select = $('paper-preset');
  select.options[0].textContent = extent ? 'Custom' : 'Choose size';
  select.value = pending?.preset ?? preset?.[0] ?? '';
  select.disabled = busy;
  $('paper-orientation').value = pending?.orientation ??
    (extent && extent[0] < extent[1] ? 'portrait' : 'landscape');
  $('paper-orientation').disabled = busy || (!extent && !pending);
}

function savePaperSize() {
  const area = selectedArea();
  if (state.focus !== 'area' || !isPaper(area)) return;
  const slug = state.project.slug;
  const key = slug + '/' + area.id;
  const edit = {preset:$('paper-preset').value, orientation:$('paper-orientation').value};
  pendingPaperSizes.set(key, edit);
  renderPaperSize(area, false);
  paperSave = paperSave.then(() => guard(async () => {
    try {
      if (state.project.slug !== slug || pendingPaperSizes.get(key) !== edit) return;
      const paper = state.areas.find(a => a.id === area.id);
      if (!paper) return;
      const size = paperSizes[edit.preset] || paper.extent_in.map(n => n*25.4).sort((a,b) => b-a);
      const [w,h] = edit.orientation === 'portrait' ? [size[1],size[0]] : size;
      const units = paper.units || 'mm';
      const q = paper.parent && paper.coupled ? paper.uv : paper.quad;
      const tl = q?.[0] || paper.corners?.tl || [0,0];
      const point = p => areas.displayPoint(p, paper, units);
      // Grow along the sheet's own edges, including for a calibrated, tilted sheet.
      const edge = (index, mm) => {
        if (!q) return index === 1 ? [mm/25.4,0] : [0,mm/25.4];
        const machine = paper.quad;
        const length = Math.hypot(...machine[index].map((v,i) => v-machine[0][i]));
        return q[index].map((v,i) => (v-tl[i])*mm/(25.4*length));
      };
      const across = edge(1,w), down = edge(3,h);
      const [u,v] = point(tl);
      let route, body;
      if (across[1] === 0 && down[0] === 0 && across[0] > 0 && down[1] > 0) {
        route = 'rect';
        const dimensions = point([across[0],down[1]]);
        body = {u,v,w:dimensions[0],h:dimensions[1],units};
      } else {
        route = 'quad';
        const corner = (x,y) => point(tl.map((v,i) => v+x*across[i]+y*down[i]));
        body = {corners:{tl:point(tl),tr:corner(1,0),br:corner(1,1),bl:corner(0,1)},units};
      }
      const updated = await api(`/api/areas/${paper.id}/${route}`,'PUT',body);
      if (state.project.slug === slug) apply(updated,'area');
    } finally {
      if (pendingPaperSizes.get(key) === edit) pendingPaperSizes.delete(key);
      render();
    }
  }));
}

async function addProgram(id) {
  const intent=selectionIntent();
  const result = await api('/api/artwork/generated'+await artwork.addQuery(),'POST',{generator:id});
  apply(result,'art',intent);
  if(sheets.isOpen('sheet-art'))sheets.close();
}

function thumbnail(lines) {
  const svg = el('svg', {'aria-hidden':'true', fill:'none', stroke:'currentColor', 'stroke-width':'.75'});
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
  for(const line of lines) for(const [x,y] of line) { x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y); }
  if (!Number.isFinite(x0)) { svg.setAttribute('viewBox','0 0 1 1'); return svg; }
  const pad=Math.max(x1-x0,y1-y0,.1)*.08;
  svg.setAttribute('viewBox',`${x0-pad} ${y0-pad} ${Math.max(x1-x0,.01)+2*pad} ${Math.max(y1-y0,.01)+2*pad}`);
  for (const line of lines) svg.append(el('polyline',{points:line.map(p=>p.join(',')).join(' '),'vector-effect':'non-scaling-stroke'}));
  return svg;
}

const thumbnails = new Map();
let thumbnailsDeferred = false;
function renderLibrary() {
  thumbnailsDeferred = false;
  const query = $('program-search').value.toLowerCase().trim();
  const graphMatches=programLibrary(graphLibrary,query);
  const cards = $('program-cards'); cards.replaceChildren();
  const shown = library.filter(g => !g.shadowed && `${g.name} ${g.description||''}`.toLowerCase().includes(query));
  if (!shown.length && !graphMatches) cards.append(text('p','hint','No programs match.'));
  for (const g of shown) {
    const card=text('article','program-card');card.dataset.program=g.id;
    const art=text('div','program-art');
    const cacheKey=`${projectSlug}:${g.id}`;
    const cached=thumbnails.get(cacheKey);
    if(cached) art.append(thumbnail(cached));
    else if(g.ok) {
      art.append(text('span','eyebrow','DRAWING PREVIEW…'));
      if(!state.status || state.status.busy || simulation.isActive()) thumbnailsDeferred=true;
      else api(`/api/programs/${encodeURIComponent(g.id)}/preview`).then(r=>{
        thumbnails.set(cacheKey,r.polylines); art.replaceChildren(thumbnail(r.polylines));
      }).catch(()=>art.replaceChildren(text('span','eyebrow','PREVIEW UNAVAILABLE')));
    }
    const info=text('div','program-info');
    const meta=text('div','program-meta');
    meta.append(text('span',null,g.scope==='project'?'PROJECT PROGRAM':'PYTHON PROGRAM'),text('span',null,g.space==='area-local'?'PAPER SIZE':''));
    const btn=text('button',null,g.ok?'Add drawing':'Needs repair');
    btn.disabled=!g.ok || !!state.status?.busy;
    btn.onclick=()=>guard(async()=>{btn.disabled=true;try {await addProgram(g.id);} finally {btn.disabled=!!state.status?.busy;}});
    info.append(meta,text('h3',null,g.name),text('p',null,g.ok?(g.description||'A Python drawing program.'):g.error),btn);
    const file=text('details','program-file');file.append(text('summary',null,'Program file'));
    const copy=text('button',null,g.scope==='project'?(g.shadows?'Replace library copy…':'Save to library'):'Copy into project');
    copy.dataset.programFile=g.scope==='project'?'promote':'import';copy.disabled=!!state.status?.busy;
    copy.onclick=()=>guard(async()=>{const replace=g.scope==='project'&&g.shadows;if(replace&&!await confirmBox('Replace library copy?','Other projects that use this program will use this file.'))return;copy.disabled=true;try{const result=await api(`/api/generators/${encodeURIComponent(g.id)}/${copy.dataset.programFile}${replace?'?overwrite=true':''}`,'POST');if(result.areas)apply(result);await generators.refresh();await refreshLibrary();}finally{copy.disabled=false;}});
    file.append(copy);info.append(file);
    card.append(art,info);cards.append(card);
  }
}
async function refreshLibrary() {
  const era=++libraryEpoch;
  const data=await guard(()=>Promise.all([api('/api/generators'),api('/api/graph-programs')]));
  if(!data || era!==libraryEpoch) return;
  library=data[0].generators;graphLibrary=data[1];renderLibrary();
}

function check(title,detail,kind='ok',fix=null,label=null,target=null) {
  const row=text('div','preflight-item '+kind);
  const body=text('div');body.append(text('strong',null,title),text('p',null,detail));
  row.append(text('span',null,kind==='ok'?'✓':kind==='pending'?'○':'!'),body);
  if(fix) {
    const button=text('button',null,label);button.dataset.fix=fix;
    button.onclick=()=>guard(async()=>{
      if(fix==='artwork')openAdd();
      if(fix==='objects')showObjects();
      if(fix==='bounds'&&target?.artwork){navigate('compose');await artwork.select(target.artwork);inspect();$('position-section').open=true; $('position-section').scrollIntoView({block:'nearest'});}
      else if(fix==='paper'||fix==='bounds'){if(target){navigate('compose');await areas.select(target.id);inspect();document.body.dataset.areaEditor='dimensions';$('paper-setup').open=!!isPaper(target);$('area-custom').open=!isPaper(target)||fix==='bounds';}else await openPaper();}
      if(fix==='placement') {
        const art=state.artworks.find(a=>a.enabled&&!a.area);
        if(art)await artwork.select(art.id);inspect();$('position-section').open=true; $('position-section').scrollIntoView({block:'nearest'});
      }
      if(fix==='connection')$('btn-connect').click();
      if(fix==='home') { $('machine-more').open=true; $('btn-reset-home').scrollIntoView({block:'center'}); }
    });row.append(button);
  }
  return row;
}

export function render() {
  const st=state.status, busy=!!st?.busy;
  if(thumbnailsDeferred && st && !busy && !simulation.isActive())renderLibrary();
  if(busy && !wasBusy) { wasBusy=true; navigate('plot'); }
  wasBusy=busy;
  $('contents-add').hidden=busy;
  if(busy)$('contents-add').open=false;
  $('runtime-badge').hidden=!st?.connected;
  $('runtime-badge').textContent=st?.mock?'SIMULATOR':'AXIDRAW';
  $('runtime-badge').classList.toggle('connected',!!st?.connected);
  $('canvas-title').textContent=state.project?.name||'Untitled composition';
  const n=state.artworks.length;
  $('canvas-count').textContent=`${String(n).padStart(2,'0')} DRAWING${n===1?'':'S'}`;
  const emptyCanvas=!!state.project && !n && !state.areas.some(area=>area.quad);
  $('btn-canvas-add').classList.toggle('empty-canvas-cue',emptyCanvas && workspace==='compose');
  const selected=selectedArtwork();
  document.body.dataset.artKind=state.focus==='art' ? selected?.kind || '' : '';
  if(selected?.id !== editedArtwork) { editedArtwork=selected?.id; if(state.focus==='art')$('insp-body').scrollTop=0; }
  if(editedFocus!==state.focus) { editedFocus=state.focus; $('insp-body').scrollTop=0; }
  document.body.dataset.focus=state.focus || '';
  if(document.body.dataset.variables!==state.project?.slug)delete document.body.dataset.variables;
  if(document.body.dataset.placement && (state.focus || !state.project?.visual_graph?.nodes.some(n=>n.id===document.body.dataset.placement))){
    delete document.body.dataset.placement;$('placement-inputs').close();
  }
  if(workspace==='compose'&&document.body.dataset.pane==='place'&&!state.focus&&!document.body.dataset.variables&&!document.body.dataset.placement)pane(inspectorOrigin);
  syncNavigation();
  $('editor-actions').hidden=workspace!=='compose'||!state.focus;
  const area=selectedArea();
  if(area?.id!==editedArea) { editedArea=area?.id; document.body.dataset.areaEditor='dimensions'; if(state.focus==='area')$('insp-body').scrollTop=0; }
  document.querySelectorAll('button[data-area-editor]').forEach(b=>b.classList.toggle('on',b.dataset.areaEditor===document.body.dataset.areaEditor));
  $('btn-art-paper').hidden=!(selected?.area && effectiveArea() && !effectiveArea().quad);
  $('paper-setup').hidden=state.focus!=='area'||!isPaper(area)||!!area?.reference_photo;
  if (busy && state.focus && workspace==='compose' && plotLocks()) {
    clearSelection();pane('canvas');return;
  }
  renderPaperSize(area, plotLocks());
  $('btn-stop-global').hidden=!busy;
  $('btn-stop-global').disabled=!busy;
  $('btn-stop-global').setAttribute('aria-label',st?.mock?'Stop simulation':'Stop plot');
  for(const id of ['btn-upload-program','btn-program-refresh','btn-art-add']) $(id).disabled=busy;
  $('btn-objects').disabled=busy && workspace==='plot';
  document.body.dataset.connected=String(!!st?.connected);
  $('btn-capture-connect').hidden=!!st?.connected;
  $('btn-capture-connect').textContent='Connect…';
  if(workspace==='plot' && !busy) {
    $('area-title').style.display='none';$('art-title').style.display='none';
    $('plot-title').style.display='block';$('plot-title').textContent=st?.connected && st.mock?'Simulate drawing':'Plot drawing';
    if(simulation.isActive())$('plot-title').textContent=st.plot.simulation?.phase==='completed'
      ? 'Simulation complete' : st.plot.simulation?.phase==='stopped' ? 'Simulation stopped' : 'Simulation preview';
    for(const id of ['btn-area-rename','btn-area-delete','btn-art-rename','btn-art-delete']) $(id).style.display='none';
  } else $('plot-title').textContent=st?.mock?'Simulation in progress':'Plot in progress';
  $('plot-word').textContent=st?.mock?'SIMULATING':'PLOTTING';
  const count=state.plan?.pieces.filter(piece=>plotPaths(piece).length).length || 0;
  if(st?.connected && st.mock) {
    const action=simulation.isActive()&&!busy?'Replay simulation':'Start simulation';
    $('btn-plot').querySelector('.lbl').textContent=count ? `${action} · ${count} piece${count===1?'':'s'}` : action;
  }
  if(workspace==='plot' && !busy && $('plot-scope').value!=='all'){
    const name=$('plot-scope').selectedOptions[0]?.textContent;
    $('btn-plot').querySelector('.lbl').textContent=(st?.mock?'Simulate ':'Plot ')+name;
  }
  const enabled=state.artworks.filter(a=>a.enabled && !areaExcluded(a.area));
  const unplaced=enabled.filter(a=>!a.area);
  const invalid=state.areas.filter(a=>!areaExcluded(a.id) && (!a.enabled || !a.quad || a.problem) && enabled.some(w=>w.area===a.id));
  const drawn=state.plan?.pieces?.filter(piece=>enabled.some(art=>art.id===piece.artwork) && piece.polylines?.length).length||0;
  const hasInk=state.plan ? drawn>0 : enabled.some(a=>a.path_count>0);
  const warning=travelWarning(state.plan);
  const issues=[];
  if(!hasInk && !invalid.length && !unplaced.length)
    issues.push(check('Drawings',enabled.length?'Drawing has no lines':n?'All drawings excluded':'No drawings yet','pending',n?'objects':'artwork',n?'Edit drawing':'Add drawing'));
  if(invalid.length || !state.areas.some(a=>a.quad))
    issues.push(check('Paper',invalid[0] && !invalid[0].enabled?'Paper excluded from plot':'Paper size or position needs attention','bad','paper','Set up paper',invalid[0]));
  if(unplaced.length)
    issues.push(check('Placement',unplaced.length+' unplaced drawing'+(unplaced.length===1?'':'s'),'bad','placement','Place drawing'));
  if(warning)
    issues.push(check('Drawing will be clipped',warning,'warning','bounds','Adjust drawing',truncatedDrawings(state.plan)[0]));
  if(st && (!st.connected && !document.body.dataset.browserStudio || st.connected && !st.position_known))
    issues.push(check(st.connected?(st.mock?'Simulator':'AxiDraw'):'Device',st.connected?'Home position unknown':'Disconnected','pending',st.connected?'home':'connection',st.connected?'Establish home':'Connect'));
  $('preflight-checks').replaceChildren(...issues);
  $('plot-preflight').hidden=!issues.length;

  if(state.project?.slug !== projectSlug) {
    projectSlug=state.project?.slug;thumbnails.clear();$('toast').classList.remove('show');
    if(projectSlug) { refreshLibrary(); generators.refresh(); }
    if(!busy)navigate('compose');
  }
}

export function toggleContentsLayout(){
  if(sidePanels.matches && workspace==='compose' && document.body.dataset.pane==='place'){
    editorContents=!editorContents;
    syncNavigation();
  }else if(document.body.dataset.graphLayout){
    pane(document.body.dataset.pane==='plan'?'canvas':'plan');
  }else if(workspace==='compose' && document.body.dataset.pane==='plan')showView();
  else showContents();
  $('btn-objects').focus({preventScroll:true});
}

export function wire(opts={}) {
  changed=opts.onChanged;
  document.body.dataset.areaEditor='dimensions';
  document.querySelectorAll('button[data-area-editor]').forEach(b=>b.onclick=()=>{document.body.dataset.areaEditor=b.dataset.areaEditor;$('insp-body').scrollTop=0;render();stage.render();});
  jogNode=$('jog-controls');jogHome=jogNode.parentElement;
  jogAnchor=document.createComment('jog controls');jogNode.after(jogAnchor);
  $('machine-more').before($('machine-jog-host'));
  $('btn-art-paper').onclick=()=>guard(openPaper);
  $('btn-objects').onclick = () => changeContents(toggleContentsLayout);
  sidePanels.addEventListener('change',syncNavigation);
  fullWidthTree.addEventListener('change',syncNavigation);
  $('btn-editor-back').onclick=showObjects;
  $('btn-editor-close').onclick=()=>{
    if(document.body.dataset.editorContents==='true') showContents();
    else if(inspectorMotionAllowed() && document.body.dataset.pane==='place'){
      const from=canvasFrame();
      cancelInspectorMotion?.();
      document.body.dataset.pane='canvas';
      const to=canvasFrame();
      document.body.dataset.pane='place';
      animateInspector(from,to,false,showView);
    } else showView();
  };
  $('editor-actions').addEventListener('click',ev=>{if(ev.target.closest('button'))$('editor-actions').open=false;});
  $('btn-canvas-edit').onclick=inspect;
  document.addEventListener('poiesis:photo-frame',()=>{
    if (mobile()) setCanvasShare(Number($('canvas-resizer').getAttribute('aria-valuemax')));
  });
  const divider=$('canvas-resizer');
  const sideSplit=matchMedia('(min-width:560px) and (max-width:760px) and (max-height:550px)');
  const orient=()=>divider.setAttribute('aria-orientation',sideSplit.matches?'vertical':'horizontal');
  orient(); sideSplit.addEventListener('change',orient);
  function startResize(ev) {
    if(ev.button!==0 || !mobile() || document.body.dataset.editorContents==='true' || ev.target.closest('button,summary,details')) return;
    const grip=ev.currentTarget, side=sideSplit.matches;
    const rect=document.querySelector('main').getBoundingClientRect();
    const start=side?ev.clientX:ev.clientY;
    const stage=$('stage-col').getBoundingClientRect();
    const initial=side?stage.width:stage.height;
    const extent=side?stage.width+$('inspector').getBoundingClientRect().width:rect.height;
    const direction=side && workspace==='plot' ? -1 : 1;
    const previous=lastSplit;
    ev.preventDefault();grip.setPointerCapture(ev.pointerId);
    const move=e=>{
      if(e.pointerId!==ev.pointerId)return;
      const pixels=initial+direction*((side?e.clientX:e.clientY)-start);
      setCanvasShare(pixels<=20?0:pixels*100/extent);
      if(pixels<=20)lastSplit=previous;
    };
    const end=e=>{
      if(e.pointerId!==ev.pointerId)return;
      grip.removeEventListener('pointermove',move);
      grip.removeEventListener('lostpointercapture',end);
    };
    grip.addEventListener('pointermove',move);
    grip.addEventListener('lostpointercapture',end);
  }
  divider.onpointerdown=startResize;
  $('insp-head').addEventListener('pointerdown',startResize);
  divider.onkeydown=ev=>{
    let value=Number(divider.getAttribute('aria-valuenow'));
    if(sideSplit.matches) {
      const width=$('stage-col').getBoundingClientRect().width;
      value=100*width/(width+$('inspector').getBoundingClientRect().width);
    }
    const right=sideSplit.matches && workspace==='compose' ? 5 : -5;
    const next={ArrowUp:value-5,ArrowDown:value+5,ArrowRight:value+right,ArrowLeft:value-right,Home:0,End:75}[ev.key];
    if(next!==undefined){ev.preventDefault();setCanvasShare(next);}
  };
  divider.ondblclick=()=>setCanvasShare(55);
  $('btn-plot-close').onclick=()=>{
    showView();
    $('btn-review-plot').focus({preventScroll:true});
  };
  for(const id of ['btn-art-add','btn-inspector-add'])$(id).onclick=()=>openAdd();
  $('contents-add-options').addEventListener('click',()=>{$('contents-add').open=false;});
  $('btn-canvas-add-drawing').onclick=e=>openAdd('svg',e.currentTarget.dataset.area);
  $('tab-gen').addEventListener('click',refreshLibrary);
  $('btn-review-plot').onclick=()=>{
    if(workspace==='plot'){showView();return;}
    navigate('plot');if(!state.status?.busy)$('btn-preview').click();
  };
  $('paper-preset').onchange=savePaperSize;
  $('paper-orientation').onchange=savePaperSize;
  $('btn-capture-connect').onclick=()=>$('btn-connect').click();
  $('btn-crop').addEventListener('click',()=>{if(mobile())pane('canvas');});
  document.addEventListener('keydown',ev=>{
    if(ev.key!=='Escape'||ev.defaultPrevented||sheets.isOpen()||$('modal').classList.contains('show')||document.querySelector('dialog[open]'))return;
    if (!$('canvas-add-options').hidden) {
      $('btn-canvas-add').click();$('btn-canvas-add').focus({preventScroll:true});ev.preventDefault();return;
    }
    if($('contents-add').open){$('contents-add').open=false;$('btn-contents-add').focus();ev.preventDefault();return;}
    for(const id of ['editor-actions','view-options'])if($(id).open){$(id).open=false;ev.preventDefault();return;}
    if(document.body.dataset.controlsExpanded==='true'){restoreCanvasSplit();ev.preventDefault();return;}
    if(workspace==='plot' && document.body.dataset.pane==='place' && state.status?.busy) {
      $('btn-plot-close').click();return;
    }
    if($('btn-objects').getAttribute('aria-expanded')==='true'){
      $('btn-objects').click();ev.preventDefault();return;
    }
    if(!state.status?.busy) {
      if(document.body.dataset.placement && (state.focus || !state.project?.visual_graph?.nodes.some(n=>n.id===document.body.dataset.placement))){
    delete document.body.dataset.placement;$('placement-inputs').close();
  }
  if(workspace==='compose'&&document.body.dataset.pane==='place')showContents();
      else showView();
    }
  });
  const drop = $('preview-wrap');
  drop.addEventListener('dragover', ev => { if ([...ev.dataTransfer.types].includes('Files') && !state.status?.busy) { ev.preventDefault(); drop.classList.add('drag-over'); } });
  drop.addEventListener('dragleave', ev => { if (!drop.contains(ev.relatedTarget)) drop.classList.remove('drag-over'); });
  drop.addEventListener('drop', ev => {
    ev.preventDefault(); drop.classList.remove('drag-over');
    if(state.status?.busy) return;
    guard(async () => {
      const files=[...ev.dataTransfer.files].filter(f=>isPhotoFile(f)||isModelFile(f)||f.name.toLowerCase().endsWith('.svg'));
      if(!files.length) { toast('Drop an SVG, photo, OBJ or STL file here.',true); return; }
      const intent=selectionIntent();
      for(const file of files) {
        const data = isModelFile(file) ? await uploadModel(file) : isPhotoFile(file) ? await uploadPhoto(file) : await upload('/api/artwork/svg/upload',file);
        if (data) apply(data,'art',intent);
      }
    });
  });
  $('btn-stop-global').onclick=()=>$('btn-stop').click();
  $('btn-program-guide').onclick=()=>sheets.open('sheet-program-guide',{returnToCurrent:true});
  $('program-search').oninput=renderLibrary;
  $('btn-program-refresh').onclick=()=>guard(async()=>{await api('/api/generators/reload','POST');thumbnails.clear();await generators.refresh();await refreshLibrary();changed?.();toast('Programs refreshed.');});
  $('btn-upload-program').onclick=()=>$('program-file').click();
  $('program-file').onchange=()=>guard(async()=>{
    const f=$('program-file').files[0];$('program-file').value='';if(!f)return;
    const r=await upload('/api/programs/upload',f);
    await generators.refresh();$('program-search').value='';await refreshLibrary();
    const card=[...document.querySelectorAll('.program-card')].find(c=>c.dataset.program===r.id);card?.scrollIntoView({block:'nearest'});
  });
  $('btn-copy-brief').onclick=()=>guard(async()=>{
    const value=$('program-brief').textContent;
    if(navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(value);
    else {
      const field=document.createElement('textarea');field.value=value;
      field.setAttribute('aria-label','Coding brief to copy');
      $('sheet-program-guide').querySelector('.sheet-body').append(field);
      field.focus();field.select();
      const copied=document.execCommand('copy');field.remove();
      if(!copied) { toast('Select the brief above and use Copy.'); return; }
    }
    toast('Coding brief copied.');
  });
  // All existing labels become explicit accessible names without duplicating markup.
  document.querySelectorAll('.field').forEach(field=>{const label=field.querySelector('label'),input=field.querySelector('input,select,textarea');if(label&&input?.id)label.htmlFor=input.id;});
}
