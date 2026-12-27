import {wireButtonHints} from './js/button-hints.js';
import {wireVisualGraph,graphPick,closeGraph,toggleGraphAndContents} from './js/visual-graph.js';
import {wireElementEditor,pickElement} from './js/element-editor.js';
import {pickGraphDrawing} from './js/variable-graph.js';
import {wireParameterData} from './js/parameter-data.js';
import {renderGroups,wireGroups} from './js/parameter-groups.js';
import {pickDrawing as pickScriptDrawing} from './js/project-script.js';
import * as variables from './js/variables.js';
import {wireNumberGrips} from './js/parameter-controls.js';
wireNumberGrips();
import {wireViewAngle} from './js/view-angle.js';
import {wireActualSize} from './js/actual-size.js';
import {wireTiledPlot} from './js/tiled-plot.js';
import * as layouts from './js/layouts.js';
// Poiesis: boot, wiring, and the plan/plot actions.
//
// Every panel renders from the store and nothing else. Button enablement is
// computed in one place from the whole state, rather than each panel setting
// `disabled` and a later render undoing it.

import { $, api, guard, toast } from './js/api.js';
import {canvasMap} from './js/plotter-pose.js';
import { clearSelection, plotLocks, applyProjectState, effectiveArea, areaExcluded, plotPaths, setState, state, subscribe, travelWarning,
         selectedArea, selectedArtwork } from './js/store.js';
import { icon } from './js/icons.js';
import * as stage from './js/stage.js';
import * as preview from './js/preview.js';
import * as canvasTools from './js/canvas-tools.js';
import * as effects from './js/effects.js';
import * as crop from './js/crop.js';
import * as machine from './js/machine.js';
import * as areas from './js/areas.js';
import * as artwork from './js/artwork.js';
import * as plan from './js/plan.js';
import * as generators from './js/generators.js';
import * as photos from './js/photos.js';
import * as projects from './js/projects.js';
import * as settings from './js/settings.js';
import * as seg from './js/segment.js';
import * as sheets from './js/sheets.js';
import * as studio from './js/studio.js';
import * as simulation from './js/simulation.js';

let plotStarting = false, optimizing = false, preparedRoute = null;
function routeContext(){
  const v=state.documentVersion;
  return JSON.stringify([v?.session,v?.project,v?.revision,v?.composition,state.settings,$('plot-scope').value]);
}
function currentRoute(){
  return preparedRoute?.context===routeContext()?preparedRoute:null;
}
async function optimizePlot(){
  if(optimizing || plotStarting || state.status?.busy)return;
  if(currentRoute()){preparedRoute=null;applyEnablement();return;}
  optimizing=true;
  applyEnablement();
  try {
    if((await Promise.all([photos.flush(),effects.flush()])).includes(false))return;
    const context=routeContext(), version=state.documentVersion;
    const route=await api('/api/plot/optimize','POST',{...scopeBody('chosen'),estimate:true});
    if(context!==routeContext() || route.document_version.revision!==version?.revision ||
       route.document_version.session!==version?.session || route.document_version.project!==version?.project){
      throw Error('The plot changed. Run Optimize again.');
    }
    preparedRoute={...route,context};
  } finally {optimizing=false;applyEnablement();}
}
let restoring = false;
const historyControls = document.querySelectorAll('[data-history]');

// --- what can be pressed ----------------------------------------------------

function hasGraphInk(project){
  const graph=project?.visual_graph;
  return graph?.enabled && graph.nodes.some(n=>n.kind==="output" || n.kind==="placed_program");
}

function applyHistoryEnablement(){
  for (const button of historyControls) {
    button.disabled = restoring || state.status?.busy || plotStarting || crop.isOpen() || !state.history?.[button.dataset.history];
  }
}

function applyEnablement() {
  const issues=state.plan?.effect_errors || [];
  const warning=$('canvas-preview-issue');
  warning.hidden=!issues.length;
  warning.title=issues.join(' · ');
  warning.onclick=()=>toast(warning.title,true);
  const st = state.status;
  const connected = !!(st && st.connected);
  const busy = !!(st && st.busy);
  const cropping = crop.isOpen();
  applyHistoryEnablement();
  // Two different questions. `area` is what an action aimed at "this area"
  // means, which with a piece selected is the area that piece sits in; `shown`
  // is the area the inspector is actually editing, and only it has controls.
  const area = effectiveArea();
  const shown = state.focus === 'area' ? selectedArea() : null;
  const art = state.focus === 'art' ? selectedArtwork() : null;

  // A running plot owns the machine. CSS greys out what this disables, so the
  // lock is visible rather than something to discover by clicking.
  document.body.dataset.mode = busy ? 'plotting' : 'edit';

  // Moving the machine needs a machine that knows where it is.
  document.querySelectorAll('[data-jog]').forEach((b) => {
    b.disabled = !connected || busy;
  });
  for (const id of ['btn-home', 'btn-goto', 'btn-penup', 'btn-pendown',
                    'btn-pentest', 'btn-motors-off', 'btn-motors-on',
                    'btn-reset-home']) {
    if ($(id)) $(id).disabled = !connected || busy;
  }
  seg.disable($('jog-step'), busy);

  // Capturing a corner reads the carriage position, so it needs both.
  document.querySelectorAll('[data-set]').forEach((b) => {
    b.disabled = !connected || busy || !shown;
  });
  $('btn-area-trace').disabled = !connected || busy || !shown || !shown.quad;
  $('btn-area-clear-corners').disabled = !shown || busy;
  for (const id of ['btn-area-rename', 'btn-area-delete', 'btn-area-apply']) {
    $(id).disabled = !shown;
  }
  $('area-parent').disabled = !shown;
  seg.disable($('area-shape'), !shown);

  for (const id of ['btn-art-rename', 'btn-art-delete', 'btn-crop']) {
    $(id).disabled = !art || plotLocks();
  }
  $('art-area').disabled = !art;
  seg.disable($('fit-mode'), !art || plotLocks());
  seg.disable($('fit-align'), !art || plotLocks());

  // Adding to the plan, and the three sheets that are not the drawing.
  $('btn-area-new-top').disabled = busy;
  $('btn-area-new').disabled = busy || !area;
  for (const id of ['btn-art-add', 'btn-project', 'btn-settings']) {
    $(id).disabled = busy;
  }

  // The plan behind the crop editor is stale while corners are moving.
  const nothingToDraw = !hasGraphInk(state.project) && !state.artworks.some((a) => a.enabled && (a.area || a.root_placed));
  $('btn-preview').disabled = cropping || nothingToDraw;
  const route=currentRoute();
  $('optimize-plot').disabled=optimizing || plotStarting || busy || cropping || !state.plan?.polylines?.length;
  $('optimize-plot').textContent=optimizing?'Optimizing…':route?'Use original route':'Optimize plot route';
  $('optimize-result').textContent=route?'Pen-up travel '+route.before_in.toFixed(1)+' → '+route.after_in.toFixed(1)+' in · Est. '+route.time_text:'';

  $('btn-plot').disabled = cropping || busy || plotStarting || optimizing || nothingToDraw || !connected;
  $('btn-plot-area').disabled = cropping || busy || plotStarting || optimizing || !connected || !area
    || !state.artworks.some((a) => a.enabled && a.area === area.id);
  $('btn-stop').disabled = !busy;
  $('btn-connect').disabled = busy;
  const hasJob = state.plan && state.plan.polylines.length;
  if (!st?.position_known || !hasJob || ($('plot-scope').value==='all' && plan.blockedAreas().length)) {
    $('btn-plot').disabled = true;
    $('btn-plot-area').disabled = true;
  }

  for (const id of ['btn-project-new', 'btn-project-duplicate', 'btn-project-delete',
                    'project-open']) {
    if ($(id)) $(id).disabled = busy;
  }
}

// --- the one panel on the right ---------------------------------------------

/** Whose editor is up, and whose name is on it.

    There is one inspector and one selection, so this is a switch rather than
    two panels taking turns to hide themselves. A running plot outranks both:
    the plan is not editable while the pen is on the paper. */
function renderInspector() {
  const busy = !!(state.status && state.status.busy);
  const art = state.focus === 'art' ? selectedArtwork() : null;
  const area = state.focus === 'area' ? selectedArea() : null;
  $('area-editor').inert=!!area && plotLocks('area',area.id);
  $('art-editor').inert=!!art && plotLocks('art',art.id);
  const kind = busy && document.body.dataset.workspace==='plot' ? 'plot' : (art ? 'art' : (area ? 'area' : null));

  if (kind === 'plot') {
    $('area-editor').style.display = 'none';
    $('art-editor').style.display = 'none';
  }
  $('plot-panel').style.display = kind === 'plot' ? 'block' : 'none';
  $('insp-empty').style.display = kind ? 'none' : 'block';
  $('insp-foot').style.display = kind === 'plot' ? 'block' : 'none';

  for (const [id, want] of [['area-title', 'area'], ['art-title', 'art'],
                            ['plot-title', 'plot']]) {
    $(id).style.display = kind === want ? 'block' : 'none';
  }
  for (const [id, want] of [['btn-area-rename', 'area'], ['btn-area-delete', 'area'],
                            ['btn-art-rename', 'art'], ['btn-art-delete', 'art']]) {
    $(id).style.display = kind === want ? 'inline-flex' : 'none';
  }

  const glyph = kind === 'plot' ? 'plot'
    : kind === 'art' ? plan.kindIcon(art)
    : kind === 'area' ? (area.is_rect === false ? 'quad' : 'area')
    : null;
  // Accent, because the inspector is showing what is selected. A running plot
  // is not a selection, so its glyph stays plain.
  $('insp-icon').replaceChildren(
    ...(glyph ? [icon(glyph, kind === 'plot' ? 'i big' : 'i big sel')] : []));
}

// --- plot summary -------------------------------------------------------------

function renderPlotSummary() {
  const n = state.plan?.pieces.filter(piece => plotPaths(piece).length).length || 0;
  $('btn-plot').querySelector('.lbl').textContent =
    n ? `Plot all — ${n} piece${n === 1 ? '' : 's'}` : 'Plot all';
}

// --- rendering --------------------------------------------------------------

function renderAll() {
  simulation.sync(state.status,state.project?.slug);
  if (simulation.isActive() && !state.status?.busy && document.body.dataset.workspace === 'compose') simulation.dismiss();
  renderPlotScope();
  machine.render();
  plan.render();
  areas.render();
  layouts.render();
  artwork.render();
  generators.render();
  photos.render();
  projects.render();
  settings.render();
  stage.render();
  // After the two editors, because it is the one that decides which of them is
  // up at all.
  renderInspector();
  renderPlotSummary();
  applyEnablement();
  studio.render();
  effects.render();
  variables.render();renderGroups();
}

// --- plan and plot ----------------------------------------------------------

function showReport(rep) {
  if (!rep) return;
  $('stat-time').textContent = rep.time_text;
}

let scopeStamp='';
function renderPlotScope(){
  const menu=$('plot-scope');
  const options=[['all','All drawings'],...state.areas.map(a=>['area:'+a.id,a.name+' · '+(a.parent?'Region':'Paper')]),
    ...state.artworks.filter(a=>a.enabled).map(a=>['artwork:'+a.id,a.name+' · Drawing'])];
  const stamp=JSON.stringify([state.project?.slug,options]);
  if(scopeStamp!==stamp){
    const previous=menu.value;
    menu.replaceChildren(...options.map(([value,label])=>new Option(label,value)));
    if(options.some(([v])=>v===previous))menu.value=previous;
    scopeStamp=stamp;
  }
  menu.disabled=plotStarting||optimizing||!!state.status?.busy;
}
let estimateWorker;
function estimateCanvas(plan){
  if(!plan.polylines.length || plan.effect_errors?.length)return;
  estimateWorker?.terminate();
  const worker=estimateWorker=new Worker(new URL('/usb/estimate-worker.mjs',location.href),{type:'module'});
  worker.onmessage=({data})=>{
    worker.terminate();
    if(state.plan!==plan || data.error)return;
    const seconds=Math.round(data.seconds);
    plan.estimate={time_estimate:data.seconds,time_text:Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')};
    showReport(plan.estimate);
  };
  worker.postMessage({paths:plan.polylines,settings:{...state.settings,strict_order:plan.strict_order,breaks:plan.pen_lift_before}});
}
function scopeBody(scope) {
  if (scope === 'chosen' || document.body.dataset.workspace==='plot') {
    const [scope,id]=$('plot-scope').value.split(':');
    return {scope:scope||'all',id:id||null};
  }
  if (scope === 'area') {
    const area = effectiveArea();
    return { scope: 'area', id: area ? area.id : null };
  }
  return { scope: 'all', id: null };
}

// Only references to recent, already-rendered canvas paths. History and plotting
// stay authoritative on the server; these pieces bridge the fresh estimate.
const historyInkCache=new Map();
let cacheProject=null,cachedPoints=0;
function rememberInk(frame,pieces){
  if(cacheProject!==state.project?.slug){
    historyInkCache.clear();cachedPoints=0;cacheProject=state.project?.slug;
  }
  if(!frame || !pieces)return;
  const count=pieces.reduce((n,p)=>n+p.polylines.reduce((m,line)=>m+line.length,0),0);
  if(count>400000)return;
  cachedPoints-=historyInkCache.get(frame)?.count || 0;
  historyInkCache.delete(frame);
  historyInkCache.set(frame,{pieces,count});cachedPoints+=count;
  while(historyInkCache.size>6 || cachedPoints>400000){
    const key=historyInkCache.keys().next().value;
    cachedPoints-=historyInkCache.get(key).count;historyInkCache.delete(key);
  }
}
let planRequest = 0;
let plannedDocument = null;
let parameterPlanTimer=null;
function scheduleParameterPlan(){
  clearTimeout(parameterPlanTimer);
  const version=state.documentVersion,slug=state.project.slug;
  // The local ink is available immediately. Let successive control edits share one estimate.
  parameterPlanTimer=setTimeout(()=>{
    parameterPlanTimer=null;
    if(state.project?.slug===slug && state.documentVersion?.session===version.session)void guard(()=>doPlan(state.scope.scope,true));
  },2000);
}

let openingFit = null;

function queueOpeningFit(fresh=false) {
  if (stage.viewRotation()) stage.setViewAngle(0);
  openingFit = fresh ? 'bed' : $('set-opening-view').value;
  if (openingFit==='contents' && state.project?.drawing_bounds) {
    preview.fitContents(state.project.drawing_bounds);
    openingFit=null;
  }
  $('preview-wrap').setAttribute('aria-busy',String(openingFit==='contents'));
}

async function doPlan(scope = 'all', quiet = false, restored=null) {
  clearTimeout(parameterPlanTimer);
  parameterPlanTimer=null;
  const request = ++planRequest;
  const version=restored?.document_version ?? state.documentVersion;
  if (crop.isOpen()) {
    if (restored) applyProjectState(restored,{external:true});
    return null;
  }
  const source=restored || state;
  function publish(update, retrying=false) {
    const planState={pendingCanvasPieces:null,...(!retrying && {previewPieces:null}),...update};
    if (restored) {
      if (!applyProjectState(restored,{external:true,preview:planState})) return false;
    } else {
      if (!retrying && state.project) delete state.project.opening_ink;
      setState(planState);
    }
    if (!retrying && openingFit && stage.stageName()==='machine') {
      if (openingFit==='contents') preview.fitContents();
      else preview.fit();
      openingFit=null;
      $('preview-wrap').removeAttribute('aria-busy');
    }
    return true;
  }
  plannedDocument = restored?.document_version ?? state.documentVersion;
  const enabled = source.artworks.filter(a => a.enabled);
  const missingPaper = enabled.some(art => {
    const area = source.areas.find(a => a.id === art.area);
    if(!area && art.root_placed)return false;
    return !area || (!areaExcluded(area.id,source.areas) && area.enabled && (!area.quad || area.problem));
  });
  const hasCanvasInk = hasGraphInk(source.project) || source.artworks.some(art => {
    const area = source.areas.find(a => a.id === art.area);
    return (area || art.root_placed) && (art.kind === 'photo' || art.path_count > 0);
  });
  // Incomplete documents and excluded/empty drawings have no plan to request.
  if (!hasCanvasInk || (missingPaper && scopeBody(scope).scope==='all')) {
    if (!publish({plan:null})) return null;
    generators.planApplied();
    photos.planApplied();
    $('stat-time').textContent='—';
    return null;
  }
  const body = scopeBody(scope);
  let plan;
  try {
    plan = await api('/api/plan', 'POST', { ...body, estimate: !document.body.dataset.browserStudio, canvas: true });
  } catch (e) {
    if (request !== planRequest || crop.isOpen()) return null;
    if (!quiet || e.message.startsWith('Project script:')) toast(e.message, true);
    // A concurrent edit can invalidate a slow estimate. Keep the last ink
    // on the editing canvas while the status poll requests the current plan.
    if (!e.status || e.status===409 || e.status>=500) {
      plannedDocument=null;
      const pendingCanvasPieces=state.plan?.pieces || state.pendingCanvasPieces;
      if (publish({plan:null,pendingCanvasPieces},true)) {
        $('stat-time').textContent='…';
      }
      return null;
    }
    if (!publish({plan:null})) return null;
    photos.planApplied();
    return null;
  }
  // A later edit or empty-document guard supersedes this request, including
  // when its response reaches the browser first.
  if (request !== planRequest || crop.isOpen()) return null;
  const pose=source.project?.plotter_pose;
  const toCanvas=canvasMap(pose);
  let offset = 0;
  for (const piece of plan.pieces) {
    const count = piece.plot_path_count ?? piece.polylines.length;
    piece.outputPaths = plan.polylines.slice(offset, offset + count);
    if (pose && (pose.x || pose.y || pose.angle)) piece.outputPaths=piece.outputPaths.map(line=>line.map(toCanvas));
    offset += count;
  }
  plan.documentVersion=version;
  if (!publish({plan,scope:body})) return null;
  if (plan.effect_errors?.length) toast(plan.effect_errors.join(' · '), true);
  if(body.scope==='all' && state.documentVersion?.session===version?.session && state.documentVersion?.revision===version?.revision)
    rememberInk(state.historyFrames?.current,plan.pieces);
  generators.planApplied();
  photos.planApplied();

  showReport(plan.estimate);
  if (!plan.estimate) {
    $('stat-time').textContent = '—';
    if(document.body.dataset.browserStudio)estimateCanvas(plan);
  }
  const warning = travelWarning(plan);
  if (warning && !quiet) {
    toast(warning);
  } else if (!quiet) {
    const overflow = plan.pieces.find(piece => piece.plot_path_count && piece.fit.overflow);
    if (overflow) toast(`${overflow.name} is larger than ${overflow.area_name} at actual size`, true);
  }
  return plan;
}

import {choosePens} from './js/pen-passes.js';
let nextPen=null;
async function doPlot(scope,continuation=null) {
  if (plotStarting || optimizing || state.status?.busy) return;
  const target=state.status?.target;
  plotStarting = true;
  applyEnablement();
  try {
    const saved = await Promise.all([photos.flush(), effects.flush()]);
    if (saved.includes(false)) return;
    const route=scope==='chosen'?currentRoute():null;
    const built=route?null:await doPlan(scope);
    if (!route && !built?.polylines.length) return;
    const version=routeContext();
    const selected=JSON.stringify(scopeBody(scope));
    if(continuation && (version!==continuation.version || selected!==continuation.selected || target!==continuation.target)){
      toast('Plot settings changed. Start a new set of pen passes.',true);return;
    }
    const pass=await choosePens(built,continuation?.next,state.artworks);
    if(!pass)return;
    if(version!==routeContext() || selected!==JSON.stringify(scopeBody(scope)) || target!==state.status?.target){
      toast('Drawing or destination changed. Choose pens again.',true);return;
    }
    simulation.begin(state.status);
    stage.render();
    const st = await guard(() => api('/api/plot', 'POST', {...(built?.scope ?? scopeBody(scope)),pen_colors:pass.colors,prepared_route:route?.prepared_route,estimate:!document.body.dataset.browserStudio,target,wait_for_view:!!state.status?.mock}));
    if (!st || st.skipped) {
      if(route && !st)preparedRoute=null;
      simulation.dismiss();
      if (st) {
        setState({status:st});
      } else stage.render();
      return;
    }
    nextPen=pass.next?{scope,next:pass.next,version,selected,target}:null;
    setState({ status: st });
    machine.startPolling(true);
  } finally {
    plotStarting = false;
    applyEnablement();
  }
}

// --- boot -------------------------------------------------------------------

// --- the stage bar ----------------------------------------------------------

const VIEW_TOGGLES = {
  'tgl-areas': 'areas', 'tgl-labels': 'labels',
  'tgl-travel': 'travel', 'tgl-grid': 'grid', 'tgl-plotter':'plotter',
};

let openObjectRotation;
function wireStageBar() {
  openObjectRotation=wireViewAngle();
  const viewMenu = $('view-options');
  // A canvas selection can start on pointerdown and a button activates on
  // click. Consume both parts of the dismissing tap, including Safari's click.
  let dismissingPointer = null;
  function consume(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  window.addEventListener('pointerdown', event => {
    dismissingPointer = null;
    const addOpen=!$('canvas-add-options').hidden;
    const menu=$('contents-add').open ? $('contents-add') : addOpen ? $('canvas-add') : viewMenu.open ? viewMenu : null;
    if (!menu || menu.contains(event.target)) return;
    $('contents-add').open=false;
    dismissingPointer = event.pointerId;
    consume(event);
    viewMenu.open = false;
    canvasTools.closeAddMenu();
  }, true);
  window.addEventListener('pointerup', event => {
    if (dismissingPointer === event.pointerId) consume(event);
  }, true);
  window.addEventListener('pointercancel', event => {
    if (dismissingPointer === event.pointerId) dismissingPointer = null;
  }, true);
  window.addEventListener('click', event => {
    if (dismissingPointer === null || !event.detail) return;
    dismissingPointer = null;
    consume(event);
  }, true);
  $('btn-view-fit').onclick = preview.toggleFit;
  wireActualSize();
  for (const [id, key] of Object.entries(VIEW_TOGGLES)) {
    const preference = 'poiesis.view-' + key;
    try {
      const saved = localStorage.getItem(preference);
      if (saved === 'on' || saved === 'off') state.view[key] = saved === 'on';
    } catch { /* Storage may be unavailable. */ }
    $(id).classList.toggle('on', !!state.view[key]);
    $(id).setAttribute('aria-pressed',String(!!state.view[key]));
    $(id).onclick = () => {
      state.view[key] = !state.view[key];
      $(id).classList.toggle('on', state.view[key]);
      $(id).setAttribute('aria-pressed',String(state.view[key]));
      try {localStorage.setItem(preference,state.view[key]?'on':'off');} catch { /* optional preference */ }
      preview.draw();
    };
  }
}

const compactWorkspace = () => window.matchMedia('(max-width: 1180px)').matches;

async function restoreEdit(direction) {
  const slug = state.project?.slug;
  if (!slug || restoring) return;
  restoring = true;
  applyEnablement();
  try {
    if ((await Promise.all([photos.flush(), effects.flush()])).includes(false)) return;
    const path = '/api/projects/' + encodeURIComponent(slug) + '/composition';
    if(state.project?.slug!==slug)return;
    const displayed=state.documentVersion;
    const frame=state.historyFrames?.[direction];
    const cached=cacheProject===slug && historyInkCache.get(frame);
    if(cached)preview.historyInk(cached.pieces);
    let data;
    try{
      data=await api(path+'/history','POST',{direction,session:displayed.session,revision:displayed.revision});
    }catch(error){
      if(error.status===409 && state.project?.slug===slug){
        const fresh=await api('/api/project');
        if(fresh.project.slug===slug){applyProjectState(fresh,{external:true});void doPlan(state.scope.scope,true);}
      }
      throw error;
    }
    if(data.project.slug!==slug || state.project?.slug!==slug)return;
    if(cached && frame===data.history_frames?.current){
      if(applyProjectState(data,{external:true,preview:{plan:null,pendingCanvasPieces:cached.pieces}})){
        $('stat-time').textContent='…';
        void doPlan(state.scope.scope,true).catch(error=>toast(error.message,true));
      }
      return;
    }
    // Translation can reuse the current pen paths. A resize can regenerate
    // text, photos or programs, so publish the restored geometry with its plan.
    const reshaped=data.areas.some(area=>{
      const before=state.areas.find(a=>a.id===area.id)?.quad, after=area.quad;
      return before && after && after.some((p,i)=>p.some((v,j)=>
        Math.abs((v-after[0][j])-(before[i][j]-before[0][j]))>1e-7));
    });
    if (reshaped) await doPlan(state.scope.scope,true,data);
    else {
      applyProjectState(data,{external:true});
      void doPlan(state.scope.scope,true).catch(error=>toast(error.message,true));
    }
  } finally {
    preview.historyInk(null);
    restoring = false;
    applyEnablement();
  }
}

function wireActions() {
  for (const button of historyControls) {
    button.onclick = () => guard(() => restoreEdit(button.dataset.history));
  }
  $('btn-preview').onclick = () => doPlan(state.scope.scope);
  $('optimize-plot').onclick=()=>guard(optimizePlot);
  $('plot-scope').onchange=()=>{preparedRoute=null;void doPlan('chosen');};
  $('btn-plot-close').addEventListener('click',()=>{
    if($('plot-scope').value!=='all'){
      $('plot-scope').value='all';preparedRoute=null;void doPlan('all',true);
    }
  });
  $('btn-plot').onclick = () => doPlot('chosen');
  $('btn-plot-area').onclick = () => doPlot('area');
  $('btn-stop').onclick = () => guard(async () => {
    setState({ status: await api('/api/plot/stop', 'POST') });
    toast(state.status?.mock ? 'Simulation stopped.' : 'Stopping after the current segment…');
  });

  // The three sheets: what to draw, which project, and how the machine behaves.
  $('btn-project').onclick = () => sheets.open('sheet-project');
  $('btn-settings').onclick = () => {
    sheets.open('sheet-settings');
    settings.refreshVersion();
  };
  wireStageBar();

  // Arrow keys jog, brackets work the pen. Not while typing in a field.
  const typing = (ev) => {
    const tag = (ev.target.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  };
  // Nor while a sheet or a confirmation is up: what is on screen then is the
  // thing being answered, not the machine.
  const covered = () => !!document.querySelector('#plotter-alignment[open]') || crop.isOpen() || sheets.isOpen()
    || $('modal').classList.contains('show');
  const graph=$('visual-graph');
  let graphActive=false;
  // Rebuilding a card or its toolbar can return keyboard focus to the document.
  // Keep the last interacted pane as the shortcut owner across that redraw.
  for(const event of ['pointerdown','focusin']){
    document.addEventListener(event,ev=>{
      if(ev.target!==document.body && ev.target!==document.documentElement)graphActive=graph.contains(ev.target);
    },true);
  }
  const paneChordWindow=90;
  let pendingPaneKey=null;
  function paneKey(key,time,action){
    if(pendingPaneKey){
      const previous=pendingPaneKey;
      clearTimeout(previous.timer);
      pendingPaneKey=null;
      if(previous.key!==key && time-previous.time<=paneChordWindow){
        guard(toggleGraphAndContents);
        return;
      }
      previous.action();
    }
    pendingPaneKey={key,time,action,timer:setTimeout(()=>{
      pendingPaneKey=null;
      action();
    },paneChordWindow)};
  }
  function paneShortcut(ev){
    if(ev.defaultPrevented || typing(ev) || ev.target.isContentEditable || covered() || ev.altKey || ev.isComposing)return;
    const key=ev.key.toLowerCase();
    const layout=document.body.dataset.graphLayout;
    const inGraph=layout==='full' || (layout==='split' && graphActive);
    const shortcut={f:inGraph?'vg-fit':'btn-view-fit',g:layout?'vg-close':'btn-canvas-graph',t:'btn-objects'};
    if(Object.hasOwn(shortcut,key) && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey){
      const button=$(shortcut[key]);
      const treeCoversCanvas=key==='g' && !layout && $('btn-objects').getAttribute('aria-expanded')==='true';
      if(key==='t' && layout==='full' && !document.querySelector('dialog[open]')){
        ev.preventDefault();
        if(!ev.repeat)paneKey(key,ev.timeStamp,()=>{
          if(graph.inert)button.click(); // Contents runs when the closing graph settles.
          else {
            $('vg-expand').click();
            if(button.getAttribute('aria-expanded')!=='true')button.click();
          }
        });
        return;
      }
      if(document.querySelector('dialog[open]') || (!treeCoversCanvas && (!button.getClientRects().length || button.closest('[inert]'))))return;
      ev.preventDefault();
      if(!ev.repeat){
        if(key==='f')button.click();
        else paneKey(key,ev.timeStamp,()=>button.click());
      }
      return;
    }
    if(!(ev.metaKey || ev.ctrlKey) || (key!=='z' && !(ev.ctrlKey && key==='y')))return;
    ev.preventDefault();
    const direction = key === 'y' || ev.shiftKey ? 'redo' : 'undo';
    const button=inGraph ? $('vg-'+direction) : document.querySelector('[data-history="'+direction+'"]');
    if (!ev.repeat)button.click();
  }
  // The graph consumes key events locally, so share the dispatcher with the window.
  graph.addEventListener('keydown',paneShortcut);
  window.addEventListener('keydown',paneShortcut);
  window.addEventListener('keydown', (ev) => {
    if (typing(ev) || covered() || document.body.dataset.workspace!=='plot' && !(state.focus==='area'&&document.body.dataset.areaEditor==='capture')) return;
    const jog = { ArrowUp: [0, -1], ArrowDown: [0, 1],
                  ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[ev.key];
    if (jog) {
      ev.preventDefault();
      if (ev.shiftKey) machine.bumpJogStep(1);
      if (ev.altKey) machine.bumpJogStep(-1);
      $('jog-controls').querySelector('[data-jog="'+jog.join(',')+'"]').click();
      return;
    }
    if (ev.key === '[' || ev.key === ']') {
      ev.preventDefault();
      guard(async () => setState({
        status: await api('/api/pen', 'POST', { action: ev.key === '[' ? 'up' : 'down' }),
      }));
    }
  });

  // ⇧ and ⌥ change gear on their own too, so you can pick a step without also
  // moving the machine. A modifier is only a shortcut when it is *tapped* -
  // held down for a jog, a shift-click or a shift-scroll zoom it is a modifier
  // like any other, and anything arriving before it comes back up says so.
  let tapped = null;
  const held = (ev) => (ev.key === 'Shift' ? ev.altKey : ev.shiftKey)
                       || ev.metaKey || ev.ctrlKey;
  window.addEventListener('keydown', (ev) => {
    if (ev.key === tapped) return;                    // still down, not a new key
    tapped = (ev.key === 'Shift' || ev.key === 'Alt') && !held(ev) ? ev.key : null;
  }, true);
  window.addEventListener('keyup', (ev) => {
    const was = tapped;
    tapped = null;
    if (ev.key !== was || typing(ev) || covered()) return;
    machine.bumpJogStep(was === 'Shift' ? 1 : -1);
  }, true);
  const notATap = () => { tapped = null; };
  window.addEventListener('mousedown', notATap, true);
  window.addEventListener('wheel', notATap, { capture: true, passive: true });
  window.addEventListener('blur', notATap);     // a keyup that never arrives
}

// Inspectors keep their selection and local form drafts while an agent applies a layout.
// The status poll is serialized, so only one snapshot read needs to be in flight.
async function syncComposition(version) {
  if (restoring || canvasTools.savingRotation(version.project) || state.project?.slug !== version.project) return;
  const current = state.documentVersion;
  if (current?.session !== version.session || current.composition < version.composition) {
    const data = await guard(() => api('/api/project'));
    if (restoring || canvasTools.savingRotation(version.project) || state.project?.slug !== version.project || data?.project?.slug !== version.project ||
        data.document_version?.session !== version.session) return;
    applyProjectState(data, {external:true});
  }
  const latest = state.documentVersion;
  if (latest?.session === version.session && !crop.isOpen() &&
      (plannedDocument?.project !== latest.project || plannedDocument.session !== latest.session ||
       plannedDocument.composition !== latest.composition)) {
    doPlan(state.scope.scope, true);
  }
}

async function boot() {
  subscribe(renderAll);
  settings.initTheme();
  sheets.wire();
  wireTiledPlot();
  wireActions();
  layouts.wire(doPlan);

  // The preview owns #preview until a crop editor takes it; closing one puts
  // the machine view back. Picking an area in the drawing points the tree and
  // the inspector at it, unfolding whatever was hiding it.
  const showMachine = () => preview.show((id, kind='area', {keepInspector=false}={}) => {
    if(id && plotLocks(kind,id))return;
    if(id && (graphPick(id) || pickElement(id)))return;
    if(kind==='art' && id && (pickGraphDrawing(id) || pickScriptDrawing(id)))return;
    if(state.scriptTrace)return;
    if(!id) {
      const {workspace,pane}=document.body.dataset;
      clearSelection({keepEditor:workspace==='compose' && pane==='place'});
      return;
    }
    // An open inspector follows the selection through state. Picking a drawing
    // on the canvas only changes that selection; its pencil opens the editor.
    const art=kind==='art' && state.artworks.find(a=>a.id===id);
    const inspect = !keepInspector && (document.body.dataset.workspace!=='compose' ||
      (kind==='area' && !compactWorkspace()) || art?.kind==='gen');
    if(inspect && art?.kind==='gen'){closeGraph();$('drawing-section').open=true;}
    if(kind==='art')artwork.select(id,{inspect});
    else areas.select(id,{inspect});
    plan.revealCanvasRow(kind,id,kind==='art'?art?.area:state.areas.find(area=>area.id===id)?.parent);
    if(inspect) studio.inspect();
  });
  // Opening the inspector changes the exposed rectangle of the same drawing.
  const cameraResize = new ResizeObserver(() => stage.refreshScale());
  cameraResize.observe($('preview'));
  cameraResize.observe(document.querySelector('.canvas-caption'));

  plan.wire({
    onCopy:canvasTools.selectCanvasItem,
    onPicked: () => artwork.render(),
    onChanged: () => doPlan(state.scope.scope, true),
    onSelect: studio.inspect,
  });
  async function previewParameterInk(request,version,slug){
    // The full plan is authoritative and may finish before the individual pieces.
    try{
      const pieces=await request;
      const current=state.documentVersion,planned=state.plan?.documentVersion;
      if(state.project?.slug!==slug || current?.session!==version.session || current.revision!==version.revision)return;
      if(planned?.session===version.session && planned.revision===version.revision)return;
      setState({previewPieces:{...state.previewPieces,...Object.fromEntries(pieces.map(p=>[p.artwork,p]))}});
    }catch{
      // Superseded documents and unsupported previews fall back to the full plan.
    }
  }
  const refreshParameters=async({backgroundPlan=false,previewBindings=false}={})=>{
    const slug=state.project.slug,data=await api('/api/project');
    if(slug!==state.project?.slug || data.project.slug!==slug)return;
    if(!applyProjectState(data,{external:true}))return;
    if(previewBindings){
      const artworks=[...new Set((data.project.variables?.bindings || []).map(binding=>binding.artwork))];
      const graph=data.project.visual_graph;
      const graphOutputs=graph?.enabled && graph.nodes.some(n=>['field','output','placed_program'].includes(n.kind));
      const version=data.document_version;
      if(artworks.length){
        const request=api('/api/preview/resize','POST',{areas:[],artworks,document_version:version});
        void previewParameterInk(request.then(r=>r.pieces),version,slug);
      }
      if((artworks.length || graphOutputs) && state.plan && document.body.dataset.workspace==='compose'){
        ++planRequest;
        plannedDocument=data.document_version;
        $('stat-time').textContent='…';
        scheduleParameterPlan();
        if(graphOutputs){
          const request=api('/api/projects/'+encodeURIComponent(slug)+'/visual-graph/preview','POST',graph).then(result=>{
            const pieces=result.pieces.slice(), present=new Set(pieces.map(p=>p.artwork));
            for(const n of graph.nodes){
              const id='graph-output-'+n.id;
              if(['output','placed_program'].includes(n.kind) && !present.has(id) && !result.errors[n.id])pieces.push({artwork:id,polylines:[]});
            }
            return pieces;
          });
          void previewParameterInk(request,version,slug);
        }
        return;
      }
    }
    if(backgroundPlan)void guard(()=>doPlan(state.scope.scope,true));
    else await doPlan(state.scope.scope,true);
  };
  document.addEventListener('poiesis:control-preview',()=>{
    if(parameterPlanTimer!==null)scheduleParameterPlan();
  });
  wireButtonHints();wireVisualGraph(refreshParameters);wireParameterData(refreshParameters);wireGroups();wireElementEditor(refreshParameters);variables.wire(refreshParameters);
  machine.wire({ onMoved: () => stage.render(), onDocumentVersion: syncComposition });
  const navigateAfterChange=event=>{
    if(!event?.open)return;
    if(event.createdRegion)canvasTools.showSelectionActions(state.project.selected_area,'area');
    if(event.createdRegion && compactWorkspace())studio.pane('canvas');
    else studio.inspect();
  };
  const refreshAfterEdit=event=>{
    const version=state.documentVersion;
    if (event?.selectionOnly && state.scope.scope==='all' && plannedDocument &&
        plannedDocument.session===version?.session && plannedDocument.revision===version.revision) return;
    doPlan(state.scope.scope,true);
  };
  areas.wire({ onChanged: event => { navigateAfterChange(event); refreshAfterEdit(event); } });
  artwork.wire({ onFreehandStart:studio.showView, onChanged: event => {
    navigateAfterChange(event);
    if (!stage.stageName()) showMachine(); // returning from the dedicated crop editor
    refreshAfterEdit(event);
  } });
  settings.wire({ onGridChanged: preview.draw, onChanged: () => doPlan(state.scope.scope, true) });
  photos.wire({ onChanged: () => doPlan(state.scope.scope, true) });
  generators.wire({ onChanged: () => doPlan(state.scope.scope, true) });

  studio.wire({ onChanged: () => doPlan('all', true) });
  effects.wire(() => doPlan(state.scope.scope, true));
  canvasTools.wire({
    exportDrawings:preview.exportDrawings,
    openObjectRotation,
    onProgramLabel:id=>plan.revealCanvasRow('program',id,state.project.visual_graph?.nodes.find(n=>n.id===id)?.settings.area),
    onDrawingTarget:(source,id)=>studio.openAdd(source,id,true),
    // The local rotation publishes its saved outlines and ink together.
    // Discard estimates already in flight before handing off the dragged geometry.
    onRotationCommit:()=>{planRequest++;plannedDocument=null;},
    onStart:()=>{if(crop.isOpen())crop.close();studio.showView();},
    onChanged:event=>{navigateAfterChange(event);return doPlan(state.scope.scope,true);},
  });
  const initialProject = api('/api/project');
  const initialSettings = settings.refresh();
  const catalogReady = Promise.all([settings.loadFonts(), generators.refresh(), projects.init({ onChanged: event => {
    if(event?.reset) {
      studio.showView();
      queueOpeningFit(event.fresh);
    }
    generators.refresh();
    doPlan('all', true);
  } })]);

  const [project] = await Promise.all([initialProject, initialSettings]);
  applyProjectState(project);
  showMachine();
  queueOpeningFit();
  plannedDocument = state.documentVersion; // boot builds the initial plan after the first status read
  // Saved placement context does not mean the user has opened an editor.
  setState({focus:null});
  await machine.refresh();
  machine.onPlotFinished((st) => {
    const pending=nextPen;nextPen=null;
    if(pending && !st.plot.error && !st.plot.stopped && st.plot.report){
      setTimeout(()=>doPlot(pending.scope,pending),0);
    }
    if (st.plot.error) toast('Plot failed: ' + st.plot.error, true);
    else if (st.plot.stopped) toast(st.mock ? 'Simulation stopped.' : 'Plot stopped.');
    else if (st.plot.report) toast(st.mock ? 'Simulation complete.' : 'Plot complete.');
    if (st.plot.report) showReport(st.plot.report);
    applyEnablement();
  });
  machine.startPolling(false);

  await Promise.all([doPlan('all', true), catalogReady]);
  renderAll();
  document.body.dataset.ready = 'true';
}

// Hold a socket open for as long as this page exists. A launcher started with
// --exit-with-browser stops the server once the last one drops. Closing a tab
// drops it even though nothing on the page gets to run - which is why this is
// not a pagehide beacon; those are dropped when a tab is torn down. Switching
// tabs keeps the socket, so it is not mistaken for leaving. A reload drops it
// and the new page reconnects inside the server's grace period.
(function keepAlive() {
  if (document.body.dataset.browserStudio) return;
  let sock;
  const connect = () => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    try { sock = new WebSocket(`${proto}//${location.host}/api/live`); }
    catch { return; }
    // Reconnect so a restarted server is picked back up. A closed page never
    // runs this: its whole context is gone, which is exactly the point.
    sock.onclose = () => setTimeout(connect, 1000);
  };
  connect();
  window.addEventListener('pagehide', () => {
    if (sock) { sock.onclose = null; sock.close(); }   // no reconnect on the way out
    navigator.sendBeacon('/api/bye');                  // best effort; the close is what counts
  });
})();

export const studioReady = boot();
if (!document.body.dataset.browserStudio) studioReady.catch(e => toast('Could not start Poiesis: ' + e.message, true));
