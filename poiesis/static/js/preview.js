import {appendPaperBackground,paperFill} from './paper-background.js';
// The drawing view: physical paper, optional regions, artwork, and plotter bounds.
//
// The scene is machine inches: a corner at (3, 2) is drawn at (3, 2).
// stage.js turns the camera without changing any of these coordinates.

import {canvasMap, poseTransform} from './plotter-pose.js';
import {openAlignment, alignmentPreview, drawAlignmentTargets, pickAlignment, positionAlignmentMenu} from './plotter-alignment.js';
import { bounds, corners } from './resize-geometry.js';
import { api, el } from './api.js';
import { pendingDrawingDelete, submittedSketches, isFreehand, editingPieces, plotLocks, effectiveArea, penCapturePoints, areaExcluded, plotPaths, state } from './store.js';
import * as stage from './stage.js';
import * as canvasTools from './canvas-tools.js';
import { renderGrid } from './effects.js';
import * as simulation from './simulation.js';
import {appendPhotoFrame} from './photo-frame.js';

const PAD = 0.4;
const CORNERS = ['tl', 'tr', 'br', 'bl'];

let node = null;
let svgNode = null;     // kept across redraws, so panning and zooming survive one
let runningPlan = null;
let tileBatch = null;
let restoringInk=null;
export function historyInk(pieces){
  if(!pieces && !restoringInk)return;
  restoringInk=pieces?{slug:state.project?.slug,pieces}:null;draw();
}

function currentTilePlot() {
  const st=state.status, plot=st?.plot;
  if(document.body.dataset.workspace!=='plot' || !plot?.tile_pose ||
     state.project?.slug!==plot.tile_project_slug)return null;
  return st.busy || (st.mock && simulation.isActive()) ? plot : null;
}

function hardwareBatch(plot) {
  const slug=plot.tile_project_slug;
  const query=new URLSearchParams({job_id:plot.tile_job_id,revision:plot.tile_revision});
  const url='/api/projects/'+encodeURIComponent(slug)+'/tiled/batch?'+query;
  if(tileBatch?.url!==url)tileBatch={url,paths:null,pending:false,retryAt:0};
  const batch=tileBatch;
  if(!batch.paths && !batch.pending && Date.now()>=batch.retryAt){
    batch.pending=true;
    api(url).then(result=>{
      if(tileBatch!==batch)return;
      batch.paths=result.paths;
      draw();
    }).catch(()=>{batch.retryAt=Date.now()+3000;})
      .finally(()=>{batch.pending=false;});
  }
  return batch.paths;
}

// One user unit is one inch here, so a stroke-width of 1 would be an inch
// wide. non-scaling-stroke keeps these exactly one pixel at any zoom - the
// trick the crop editor uses on its outline - and it has to go on each line,
// because vector-effect is not inherited from the group.
const HAIRLINE = { 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' };

/** A schematic of the fixed rail and home corner, not a chassis footprint.
    It lives in the existing canvas margin and follows machine coordinates. */
function plotterReference() {
  if(stage.stageName()!=='machine'||!svgNode)return;
  const layer=svgNode.querySelector('.plotter-layer');if(!layer)return;
  const foreground=svgNode.querySelector('.plotter-caption');
  foreground.replaceChildren();
  layer.replaceChildren();
  const bounds=svgNode.getBoundingClientRect();
  if((!state.view.plotter&&!alignmentPreview())||!bounds.width||!bounds.height)return;
  const k=stage.scale(),width=(state.travel||[11.81,8.58])[0],railY=-.32;
  const g=el('g',{class:'plotter-reference','pointer-events':'none',role:'img',
    'aria-label':'Plotter orientation: fixed rail behind the drawing area, home at the upper-left machine origin.'});
  const title=el('title');title.textContent='Plotter orientation · schematic';g.append(title);
  g.append(el('rect',{class:'plotter-rail',x:0,y:railY-2*k,width,height:4*k,rx:k,...HAIRLINE}));
  for(const [x,size]of [[0,10],[width,8]])g.append(el('rect',{
    class:'plotter-motor',x:x-size*k/2,y:railY-size*k/2,width:size*k,height:size*k,rx:1.5*k,...HAIRLINE,
  }));
  g.append(el('path',{class:'plotter-arm',d:`M0 ${railY+5*k}V0`,fill:'none',...HAIRLINE}));
  g.append(el('circle',{class:'plotter-home',cx:0,cy:0,r:3*k,...HAIRLINE}));
  if(width/k>=90) {
    const label=el('g',{transform:`translate(${width/2} ${railY}) rotate(${stage.viewRotation()>90 && stage.viewRotation()<=270?180:0})`});
    label.append(el('rect',{class:'plotter-label-bg',x:-27*k,y:-6*k,width:54*k,height:12*k,rx:2*k}));
    label.setAttribute('data-align-plotter','');label.setAttribute('pointer-events','all');
    label.setAttribute('role','button');label.setAttribute('tabindex','0');
    label.setAttribute('aria-label','Align plotter to paper');label.style.cursor='pointer';
    const name=el('text',{class:'plotter-label','text-anchor':'middle','dominant-baseline':'central',
      'font-size':9*k,'letter-spacing':.8*k});name.textContent='PLOTTER';label.append(name);foreground.append(label);
  }
  layer.append(g);
  positionAlignmentMenu();
}

/** Place each one-inch ruling in the sheet's own four-corner frame. */
function paperGrid(paper) {
  const [width,height]=paper.extent_in;
  const lines=[];
  function rulings(length,origin,vertical) {
    if (!(length>0 && Number.isFinite(length))) return;
    // Keep very large sheets bounded by showing major inch divisions.
    const step=length>1000 ? 10**Math.ceil(Math.log10(length/1000)) : 1;
    const offset=origin==='center' ? length/2 : (origin==='right' || origin==='bottom' ? length : 0);
    const first=Math.floor(-offset/step)+1;
    for (let i=first;i<(length-offset)/step;i++) {
      const t=(offset+i*step)/length;
      if (t<1e-9 || t>1-1e-9) continue;
      const start=canvasTools.map(paper.quad,vertical?t:0,vertical?0:t);
      const end=canvasTools.map(paper.quad,vertical?t:1,vertical?1:t);
      lines.push('M'+start.join(',')+'L'+end.join(','));
    }
  }
  rulings(width,state.view.gridX,true);
  rulings(height,state.view.gridY,false);
  return el('path',{class:'grid','data-area':paper.id,d:lines.join(' '),
    fill:'none','pointer-events':'none',...HAIRLINE});
}

/** The pen-up moves between one stroke and the next.

    The plan carries the ink, not the traverses, so these are the straight lines
    implied between the end of one polyline and the start of the next. It is
    what the carriage will actually do, and it is most of the time a plot takes. */
function travelMoves(svg, lines) {
  const g = el('g', { class: 'travel', fill: 'none', 'pointer-events': 'none' });
  for (let i = 1; i < lines.length; i++) {
    const from = lines[i - 1][lines[i - 1].length - 1];
    const to = lines[i][0];
    if (!from || !to) continue;
    g.appendChild(el('line', {
      x1: from[0], y1: from[1], x2: to[0], y2: to[1],
      ...HAIRLINE, 'stroke-dasharray': '3,3',
    }));
  }
  svg.appendChild(g);
}

// Use scene units for invisible tap targets. WebKit can hit-test a
// non-scaling SVG stroke as if its pixel width were measured in inches.
function updateHitWidths() {
  const scale = stage.scale();
  for (const hit of svgNode?.querySelectorAll('.art-hit, .area-hit') || []) {
    hit.setAttribute('stroke-width', scale * (hit.classList.contains('art-hit') ? 12 : 10));
  }
}

function areaPolygon(svg, area, selected) {
  if (!area.quad) return;
  // The outline and the label are styled apart on purpose. Sharing a class list
  // would let a two-class rule like `.area.sel` out-specify the label's own
  // `stroke: none`, and an SVG stroke defaults to one user unit - which here is
  // one inch, so a stroked label is a black blob the size of the drawing.
  const flags = (area.problem ? ' bad' : '')
    + (area.enabled ? '' : ' off')
    + (selected ? ' sel' : '');
  const pts = (area.boundary || area.quad).map((p) => p.join(',')).join(' ');
  const hit = el('polygon', {
    class:'area-hit', points:pts, fill:'none', stroke:'transparent',
    'stroke-width':10*stage.scale(),
    'pointer-events':'stroke', cursor:'pointer', 'data-area':area.id,
  });
  svg.appendChild(hit);
  const poly = el('polygon', {
    class: 'area' + flags, points: pts, fill: 'transparent', cursor: 'pointer',
    'pointer-events': 'stroke',
    'stroke-width': selected ? 0.022 : 0.014,
    'stroke-dasharray': area.coupled && area.parent ? '0.06,0.05' : '0.12,0.08',
  });
  poly.dataset.area = area.id;
  svg.appendChild(poly);


}

// Settings that have not been committed yet, drawn in place of the ones that
// have. It deliberately does not live in the store: a slider being dragged
// would otherwise re-render every panel in the app on every frame, and this is
// the only view that has anything to say about it.
let photoPreview = null;
export function setPhotoPreview(value) {
  if (!value && !photoPreview) return;
  photoPreview = value;
  draw();
}
let genPreview = null;      // { artwork, polylines } in machine inches

export function setGeneratorPreview(p) {
  genPreview = p;
  draw();
}

function exclusionMark(quad,attrs) {
  const [tl,tr,br,bl]=quad.map(p=>p.join(' '));
  return el('path',{...attrs,d:`M${tl}L${br}M${tr}L${bl}`,'pointer-events':'none',
    'aria-hidden':'true',fill:'none',stroke:'var(--faint-guide)',...HAIRLINE});
}

// A dense engraving can contain tens of thousands of strokes. SVG subpaths
// keep their separate pen lifts while sharing a single browser drawing node.
const compoundPaths = new WeakMap();
function pathData(lines) {
  let path = compoundPaths.get(lines);
  if (path === undefined) {
    path = lines.filter(line=>line.length).map(line=>'M'+line.map(p=>p.join(',')).join('L')).join(' ');
    compoundPaths.set(lines,path);
  }
  return path;
}

import {layers} from './pen-passes.js';
function canvasPieces(plan,jobView,reviewing,includeSketches=false) {
  let pieces = jobView ? [] : plan?.pieces || [];
  if (!jobView && !reviewing && !plan && state.pendingCanvasPieces) {
    const placed=new Set(state.artworks.filter(a=>a.area || a.root_placed).map(a=>a.id));
    pieces=state.pendingCanvasPieces.filter(p=>placed.has(p.artwork));
  }
  if (!reviewing && !jobView) pieces=editingPieces(pieces,includeSketches);
  if(!reviewing && !jobView && state.graphPreviewPieces){
    const ids=new Set(state.graphPreviewPieces.map(p=>p.artwork));
    pieces=[...pieces.filter(p=>!ids.has(p.artwork) && !p.artwork?.startsWith('graph-output-')),...state.graphPreviewPieces];
  }
  const draft = !reviewing && (photoPreview || genPreview);
  const ink = !plan && !reviewing && !state.graphPreviewPieces && !pieces.length && state.project?.opening_ink;
  if (draft && !jobView && !ink && state.artworks.some(a=>a.id===draft.artwork && a.enabled)) {
    // Replace the edited ink in its original paint order. Moving it past its
    // siblings would detach their SVG nodes when the committed plan returns.
    const index=pieces.findIndex(p=>p.artwork===draft.artwork);
    pieces=pieces.slice();
    // Program parameter previews carry only ink. Keep the placed frame until
    // the new program parameters are committed and the planner refits it.
    pieces[index<0 ? pieces.length : index]=draft===genPreview && index>=0
      ? {...draft,effect_quad:pieces[index].effect_quad} : draft;
  }
  return {pieces,draft,ink};
}

export function exportDrawings(ids) {
  // Only explicit drawing selections count. A selected paper never implies its children.
  const selected=new Set(ids);
  const drawings=state.artworks.filter(art=>selected.has(art.id));
  const {pieces}=canvasPieces(state.plan,false,false,true);
  const byId=new Map(pieces.map(piece=>[piece.artwork,piece]));
  const width=(state.settings?.stroke_width_mm ?? 0.3)/25.4;
  const svg=el('svg',{fill:'none',stroke:'black','stroke-width':width,
    'stroke-linecap':'round','stroke-linejoin':'round'});
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const art of drawings){
    const piece=byId.get(art.id);
    if(!piece?.polylines?.length)throw Error('No pen paths available for '+art.name+'.');
    const [dx,dy]=canvasTools.plannedAreaOffset(piece) || [0,0];
    for(const line of piece.polylines){
      for(const [x,y] of line){
        left=Math.min(left,x+dx);
        right=Math.max(right,x+dx);
        top=Math.min(top,y+dy);
        bottom=Math.max(bottom,y+dy);
      }
    }
    for(const [color,lines] of layers(piece.polylines,piece.pen_runs)){
      const path=el('path',{d:pathData(lines),stroke:color});
      if(dx || dy)path.setAttribute('transform','translate('+dx+' '+dy+')');
      const title=el('title',{});
      title.textContent=art.name;
      path.append(title);
      svg.append(path);
    }
  }
  if(!Number.isFinite(left))throw Error('Select a drawing with pen paths to export.');
  // The viewBox uses canvas inches. Include half a stroke on each side for round caps.
  const w=right-left+width,h=bottom-top+width;
  svg.setAttribute('viewBox',[left-width/2,top-width/2,w,h].join(' '));
  svg.setAttribute('width',w+'in');
  svg.setAttribute('height',h+'in');
  const file=new Blob([new XMLSerializer().serializeToString(svg)],{type:'image/svg+xml'});
  const link=document.createElement('a');
  const name=drawings.length===1?drawings[0].name:state.project.name+' selection';
  link.download=name.replace(/[\\/:*?"<>|]/g,'-').replace(/\.svg$/i,'')+'.svg';
  link.href=URL.createObjectURL(file);
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}

// The pen samples already have canvas coordinates. Bridge the save and the
// asynchronous plot estimate without inserting speculative ink into a plot plan.
function frameBorder(frame){
  return el('polygon',{class:'program-border',points:frame.map(p=>p.join(',')).join(' '),
    ...HAIRLINE,fill:'none',stroke:'var(--guide)','stroke-dasharray':'2 4','pointer-events':'stroke','aria-hidden':'true'});
}
function appendSubmittedInk(layer,entry){
  if(entry.slug!==state.project?.slug || pendingDrawingDelete(entry.id) || document.body.dataset.workspace==='plot')return;
  if(entry.id)layer.querySelector('[data-artwork="'+CSS.escape(entry.id)+'"]')?.setAttribute('visibility','hidden');
  const group=el('g',{class:'submitted-sketch'});
  if(entry.piece.area){
    group.dataset.area=entry.piece.area;
    const delta=canvasTools.plannedAreaOffset(entry.piece);
    if(delta)group.setAttribute('transform','translate('+delta.join(' ')+')');
  }
  if(state.view.areas)group.append(frameBorder(entry.piece.effect_quad));
  layer.append(group);
  group.append(el('path',{class:'ink',d:entry.path,fill:'none',
    'stroke-width':'var(--ink-width, 0.012)','stroke-linecap':'round','stroke-linejoin':'round','pointer-events':'none'}));
}
export function submitSketch(slug,id,lines,frame,area){
  const piece={polylines:lines,effect_quad:frame,placement_bounds:bounds(lines.flat()),area:area?.id,quad:area?.quad};
  const entry={slug,id,piece,path:pathData(lines),version:null};
  submittedSketches.add(entry);
  const layer=svgNode?.querySelector('.drawing-layer');
  if(layer){appendSubmittedInk(layer,entry);canvasTools.render();}
  return entry;
}
export function removeSubmittedSketch(entry){
  if(submittedSketches.delete(entry))draw();
}

export function draw() {
  if (stage.stageName() !== 'machine' || !svgNode) return;
  const st = state.status;
  const travel = state.travel || [11.81, 8.58];
  const reviewing = document.body.dataset.workspace === 'plot';
  const tile=currentTilePlot(), registration=tile?null:alignmentPreview();
  const pose=tile?.tile_pose || registration?.pose || state.project?.plotter_pose, transform=poseTransform(pose);
  stage.setContentBox(contentBox(travel,tile?.tile_pose));
  if (!st?.busy || tile) runningPlan=null;
  else if (!runningPlan && state.plan) runningPlan=state.plan;
  const plan = reviewing && st?.busy ? runningPlan : state.plan;
  const simulating = reviewing && simulation.isActive();
  const jobView = !!tile || simulating;
  const capture = !jobView && penCapturePoints();
  const batchPaths=tile && !st.mock?hardwareBatch(tile):null;
  if(!st?.busy || !st.plot?.tile_job_id)tileBatch=null;

  // A fragment, not a new <svg>: the element itself carries the pan and zoom,
  // and this runs on every status poll. Replacing it would snap the view back
  // to fit once a second.
  const svg = document.createDocumentFragment();

  // Travel bounds are a reference outline. The paper itself comes from the
  // user's sheets, so its size and placement match the editable document.
  svg.appendChild(el('rect', {
    class: 'machine-bounds', transform, x: 0, y: 0, width: travel[0], height: travel[1],
    fill: 'none', stroke: 'var(--dim)', opacity: '.45',
    ...HAIRLINE, 'stroke-dasharray': '5,5', 'pointer-events': 'none',
  }));
  for (const paper of state.areas.filter(a => (a.kind || (a.parent?'region':'paper'))==='paper' && a.quad)) {
    const poly = el('polygon', {
      class: 'paper', points: paper.quad.map(p => p.join(',')).join(' '), ...HAIRLINE,
      'pointer-events':'none', 'data-area': paper.id,
    });
    const fill=paperFill(paper);
    if(fill)poly.style.fill=fill;
    poly.appendChild(el('title', {}));
    poly.firstChild.textContent = paper.name;
    svg.appendChild(poly);
    appendPaperBackground(svg,paper);
    if (state.view.grid) svg.appendChild(paperGrid(paper));
  }
  if(!jobView) {
    for(const area of state.areas) {
      if(!area.enabled && area.quad && !areaExcluded(area.parent)) {
        svg.append(exclusionMark(area.quad,{class:'paper-exclusion','data-area':area.id}));
      }
    }
  }

  // A sheet can extend underneath the plotter. Keep its guide above every
  // sheet, and leave drawings and editing handles in the foreground.
  svg.appendChild(el('g', { class: 'plotter-layer', transform, 'pointer-events': 'none' }));
  if(registration) {
    const [x1,y1]=registration.start, [x2,y2]=registration.end;
    svg.append(el('line',{class:'registration-edge',x1,y1,x2,y2,stroke:'var(--guide)',
      'stroke-width':3,'vector-effect':'non-scaling-stroke','pointer-events':'none'}));
  }
  if (!jobView) appendPhotoFrame(svg);

  const selected = state.canvasFocus ? effectiveArea() : null;
  if (state.view.areas && !jobView) {
    for (const area of state.areas) {
      if (area.id === capture?.id) continue;
      areaPolygon(svg, area, !!selected && area.id === selected.id);
      // Dots for whatever has been captured, complete or not, so each corner
      // shows up the moment it is set rather than only once the quad closes.
      if (!area.quad) {
        for (const k of CORNERS) {
          const p = area.corners && area.corners[k];
          if (p) svg.appendChild(el('circle', {
            class: 'corner-dot', cx: p[0], cy: p[1], r: 0.055,
          }));
        }
      }
    }
  }

  // Draw each object separately so the ink is the selection target. A wider
  // transparent stroke makes thin pen lines practical to tap on a phone.
  let {pieces,draft,ink}=canvasPieces(plan,jobView,reviewing);
  let lines = jobView ? [] : plan?.polylines || [];
  if(!reviewing && !jobView && plan?.pieces?.some(piece=>pendingDrawingDelete(piece.artwork))){
    let offset=0;
    lines=plan.pieces.flatMap(piece=>{
      const start=offset;offset+=piece.plot_path_count;
      return pendingDrawingDelete(piece.artwork)?[]:lines.slice(start,offset);
    });
  }
  if (lines.length && state.view.travel && !draft) {travelMoves(svg, lines);svg.lastChild.setAttribute('transform',transform);}
  if (!pieces.length && lines.length && (reviewing || !state.graphPreviewPieces)) pieces = [{ polylines: lines }];
  const penLayer=el('g',{'pointer-events':'none',fill:'none','stroke-width':'var(--ink-width, 0.012)','stroke-linecap':'round','stroke-linejoin':'round'});
  const drawingLayer = el('g', { class: 'drawing-layer', 'data-project':state.project?.slug || '' });
  if(state.view.areas && !jobView && !reviewing){
    const byId=new Map(pieces.map(piece=>[piece.artwork,piece]));
    for(const program of canvasTools.placedProgramFrames(byId)){
      const border=frameBorder(program.frame);
      border.dataset.area=program.area;border.dataset.programFrame=program.id;
      border.setAttribute('pointer-events','none');
      drawingLayer.append(border);
    }
  }
  if(batchPaths?.length)drawingLayer.append(el('path',{
    class:'ink tiled-batch',d:pathData(batchPaths),fill:'none','stroke-width':'var(--ink-width, 0.012)',
    'stroke-linecap':'round','stroke-linejoin':'round','pointer-events':'none',
    'aria-label':'Current plot batch','data-tile-job':tile.tile_job_id,
  }));
  if (ink) {
    const attrs = {x:ink.x, y:ink.y, width:ink.w, height:ink.h};
    const mask = el('mask', {id:'opening-ink-mask', maskUnits:'userSpaceOnUse', ...attrs});
    mask.append(el('image', {...attrs, href:'data:image/png;base64,' + ink.png, preserveAspectRatio:'none'}));
    drawingLayer.append(mask, el('rect', {...attrs, class:'opening-ink', fill:'var(--plot-ink)',
      mask:'url(#opening-ink-mask)', 'pointer-events':'none'}));
  }
  for (const piece of pieces) {
    const drawing = state.artworks.find(a => a.id === piece.artwork);
    const ownerExcluded = areaExcluded(piece.area || drawing?.area);
    const excluded = ownerExcluded || drawing?.enabled===false;
    const valid = reviewing && !excluded ? plotPaths(piece) : piece.polylines || [];
    if (!valid.length) continue;

    const selected = state.canvasFocus === 'art' && state.project?.selected_artwork === piece.artwork;
    const g = el('g', {
      class: 'ink artwork' + (excluded ? ' paper-muted' : '') + (selected ? ' selected' : ''), fill: 'none', 'stroke-width': 'var(--ink-width, 0.012)',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', cursor: 'pointer',
    });
    const offset=canvasTools.plannedAreaOffset(piece);
    if (offset) g.setAttribute('transform',`translate(${offset.join(' ')})`);
    if (piece.artwork && !piece.artwork.startsWith("graph-output-")) {
      if(state.scriptTrace?.ids.has(piece.artwork) || state.graphIds?.has(piece.artwork)){
        g.classList.add('script-traced');
        if(piece.effect_quad)g.append(el('polygon',{class:'script-trace-frame',points:piece.effect_quad.map(p=>p.join(',')).join(' '),
          ...HAIRLINE,'pointer-events':'none','aria-hidden':'true'}));
      }
      g.dataset.artwork = piece.artwork;
      g.setAttribute('role', 'button');
      g.setAttribute('tabindex', '0');
      g.setAttribute('aria-label', `Edit ${drawing?.name || 'artwork'}`);
    }
    const placement=piece.artwork?.startsWith('graph-output-') && state.project?.visual_graph?.nodes?.find(n=>n.kind==='placed_program' && 'graph-output-'+n.id===piece.artwork);
    if(placement && !document.body.dataset.graphLayout && !reviewing){
      const hit=el('path',{class:'art-hit',d:pathData(valid),stroke:'transparent','stroke-width':12*stage.scale(),'pointer-events':'stroke'});
      hit.setAttribute('aria-label','Edit '+piece.name);hit.setAttribute('role','button');hit.setAttribute('tabindex','0');
      const show=()=>document.dispatchEvent(new CustomEvent('poiesis:open-placement',{detail:placement.id}));
      hit.onclick=show;hit.onkeydown=e=>{if(e.key==='Enter')show();};g.append(hit);
    }
    if (state.view.areas && (drawing?.kind === 'gen' || isFreehand(drawing))) {
      const quad = state.areas.find(a=>a.id===drawing.area)?.quad;
      const frame = piece.effect_quad || (quad && (drawing.canvas_frame
        ? drawing.canvas_frame.map(([u,v])=>canvasTools.map(quad,u,v)) : quad));
      if(frame)g.appendChild(frameBorder(frame));
    }
    const runs=reviewing && !excluded ? piece.plot_runs : piece.pen_runs;
    if(runs?.length){
      for(const [color,lines] of layers(valid,runs)){
        const path=el('path',{class:'art-stroke',d:pathData(lines)});
        // Dark themes subtract monochrome ink from paper. Keep physical
        // pen colors outside that blend so red never turns cyan.
        if(color==='#000000')g.append(path);
        else {
          path.setAttribute('stroke',color);
          if(offset)path.setAttribute('transform',g.getAttribute('transform'));
          if(excluded)path.setAttribute('opacity','.38');
          penLayer.append(path);
        }
      }
    } else if (valid.length > 300 || valid.some(line=>line.length>500)) {
      g.appendChild(el('path', {class:'art-stroke', d:pathData(valid)}));
    } else for (const pl of valid) {
      g.appendChild(el('polyline', { class: 'art-stroke', points: pl.map(p => p.join(',')).join(' ') }));
    }
    if (piece.artwork && !piece.artwork.startsWith("graph-output-")) {
      g.appendChild(el('path', {
        class: 'art-hit', d: pathData(valid),
        stroke: 'transparent', 'stroke-width': 12*stage.scale(),
        'pointer-events': 'stroke',
      }));
    }
    if(drawing?.enabled===false && !ownerExcluded) {
      const box=piece.placement_bounds || bounds(valid.flat());
      if(box)g.append(exclusionMark(corners(box),{class:'drawing-exclusion'}));
    }
    drawingLayer.appendChild(g);
  }
  if(restoringInk && restoringInk.slug===state.project?.slug && !jobView && !reviewing){
    for(const piece of restoringInk.pieces){
      if(!state.artworks.some(art=>art.id===piece.artwork)){
        drawingLayer.append(el('path',{class:'ink history-ink',d:pathData(piece.polylines),fill:'none',
          'stroke-width':'var(--ink-width, 0.012)','stroke-linecap':'round','stroke-linejoin':'round','pointer-events':'none'}));
      }
    }
  }
  for(const entry of submittedSketches){
    const v=plan?.documentVersion;
    if(entry.version && (entry.slug!==state.project?.slug ||
        (v?.session===entry.version.session && v.revision>=entry.version.revision))){
      submittedSketches.delete(entry);
    }else if(!reviewing)appendSubmittedInk(drawingLayer,entry);
  }
  svg.appendChild(drawingLayer);
  if(penLayer.childElementCount)svg.appendChild(penLayer);

  if (capture) {
    const guide = el('g', {class:'pen-capture-guide','pointer-events':'none'});
    capture.points.forEach((p,i) => {
      if (!p) return;
      const next=capture.points[(i+1)%4];
      if (next) guide.append(el('line', {class:'area sel',x1:p[0],y1:p[1],x2:next[0],y2:next[1],
        ...HAIRLINE,'stroke-dasharray':'5 3'}));
    });
    capture.measured.forEach(p => {
      if (p) guide.append(el('circle', {class:'corner-dot',cx:p[0],cy:p[1],r:4*stage.scale()}));
    });
    svg.append(guide);
  }

  // Live pen position.
  if (st && st.connected && st.position_known && !simulating) {
    const [x, y] = canvasMap(pose)(st.position);
    const c = el('g', { class: 'pen' + (st.pen_up ? '' : ' down'), 'stroke-width': 0.02, 'pointer-events': 'none' });
    if (st.mock) c.classList.add('simulated-pen');
    c.appendChild(el('line', { x1: x - 0.18, y1: y, x2: x + 0.18, y2: y }));
    c.appendChild(el('line', { x1: x, y1: y - 0.18, x2: x, y2: y + 0.18 }));
    c.appendChild(el('circle', { cx: x, cy: y, r: 0.09, fill: 'none' }));
    svg.appendChild(c);
  }

  // Only the caption floats above the drawing. Keep explicit alignment
  // targets above it so paper/edge selection still works during alignment.
  svg.appendChild(el('g',{class:'plotter-caption plotter-reference',transform,'pointer-events':'none'}));
  drawAlignmentTargets(svg);
  stage.replaceContent(svg);
  if (simulating) simulation.mount(svgNode);
  else {
    simulation.unmount();
    if (st?.mock) simulation.syncView(svgNode);
  }
  plotterReference();
  canvasTools.render();
  renderGrid();
}

function travelQuad([w,h],pose=state.project?.plotter_pose) {
  return [[0,0],[w,0],[w,h],[0,h]].map(canvasMap(pose));
}
function contentBox(travel,pose) {
  const [l,t,r,b]=bounds(travelQuad(travel,pose));
  return [l-PAD,t-PAD,r+PAD,b+PAD];
}

// Plans retain the full pen paths, including parked ink and effect output.
// Cache their extents so each trackpad event only visits four points per piece.
const pieceExtents=new WeakMap();
function pieceOutline(piece) {
  if(!pieceExtents.has(piece)) {
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
    function include([x,y]) {
      left=Math.min(left,x);top=Math.min(top,y);
      right=Math.max(right,x);bottom=Math.max(bottom,y);
    }
    corners(piece.placement_bounds).forEach(include);
    for(const point of piece.effect_quad || [])include(point);
    for(const line of piece.polylines || [])for(const point of line)include(point);
    pieceExtents.set(piece,corners([left,top,right,bottom]));
  }
  const outline=pieceExtents.get(piece),offset=canvasTools.plannedAreaOffset(piece);
  return offset ? outline.map(([x,y])=>[x+offset[0],y+offset[1]]) : outline;
}

function parameterGroupOutlines() {
  return (state.project?.variables?.groups || []).map(({x,y,width,height})=>corners([x,y,x+width,y+height]));
}

function panGeometry() {
  const outlines=state.areas.map(a=>a.quad || Object.values(a.corners || {}).filter(Boolean));
  const tile=currentTilePlot();
  if(tile)outlines.push(travelQuad(state.travel,tile.tile_pose));
  for(const piece of state.plan?.pieces || [])outlines.push(pieceOutline(piece));
  outlines.push(...parameterGroupOutlines());
  const targets=outlines.filter(points=>points.length);
  return targets.length ? targets : [travelQuad(state.travel||[11.81,8.58])];
}

/** Fit the whole bed in the pane. */
export function fit() {
  const bedBounds = () => contentBox(state.travel || [11.81, 8.58],currentTilePlot()?.tile_pose);
  stage.fitView(bedBounds(), bedBounds);
}

// Measure the same ink layer the user sees, including live variable, script,
// effect and graph results. Saved frames also count while ink is loading.
function canvasContentsBox(cachedBounds) {
  const pose=currentTilePlot()?.tile_pose || alignmentPreview()?.pose || state.project?.plotter_pose;
  const points=travelQuad(state.travel || [11.81,8.58],pose);
  const areas=new Map(state.areas.map(area=>[area.id,area]));
  for(const area of areas.values())points.push(...(area.quad || Object.values(area.corners || {}).filter(Boolean)));
  for(const art of state.artworks){
    if(!art.canvas_frame)continue;
    const parent=areas.get(art.area)?.quad;
    if(parent)points.push(...art.canvas_frame.map(([u,v])=>canvasTools.map(parent,u,v)));
    else if(art.root_placed)points.push(...art.canvas_frame);
  }
  for(const outline of parameterGroupOutlines())points.push(...outline);
  for(const piece of editingPieces()){
    points.push(...pieceOutline(piece));
  }
  const layer=svgNode?.querySelector('.drawing-layer');
  if(layer?.dataset.project===state.project?.slug && layer.childElementCount){
    const {x,y,width,height}=layer.getBBox();
    points.push(...corners([x,y,x+width,y+height]));
  }
  points.push(...corners(cachedBounds));
  const [l,t,r,b]=bounds(points);
  return [l-PAD,t-PAD,r+PAD,b+PAD];
}

// Only an explicit Fit-to-drawings press advances the button to the drawing area.
// Opening a project can frame the same geometry without consuming the first press.
const fitButtonDrawings = () => canvasContentsBox(state.plan ? null : state.project?.drawing_bounds);

export function toggleFit() {
  if(stage.stageName()!=='machine' || stage.hasFitTarget(fitButtonDrawings))stage.fitView(undefined,undefined,true);
  else stage.fitView(fitButtonDrawings(),fitButtonDrawings,true);
}

export function fitContents(savedDrawingBounds,animate=false) {
  stage.fitView(canvasContentsBox(savedDrawingBounds),
    ()=>canvasContentsBox(state.plan ? null : savedDrawingBounds),animate);
}

/** Take over #preview. onPick receives the selected ID and kind. */
export function show(onPick) {
  node = document.createElement('div');
  node.className = 'stage';
  const svg = el('svg', { preserveAspectRatio: 'xMidYMid meet' });
  node.appendChild(svg);
  const selectionAt = (target,event) => {
    const pick=target.closest('[data-align-pick]');
    if(pick)return ['alignment',pick.dataset.alignPick];
    if (target.closest('[data-align-plotter]')) return ['plotter'];
    const art = target.closest('[data-artwork]');
    if (art) return [art.dataset.artwork, 'art'];
    const area = target.closest('[data-area]');
    if(area)return [area.dataset.area,'area'];
    const rail=svg.querySelector('.plotter-rail'), matrix=rail?.getScreenCTM();
    if(matrix && Number.isFinite(event?.clientX)){
      const point=new DOMPoint(event.clientX,event.clientY).matrixTransform(matrix.inverse());
      const b=rail.getBBox(), pad=6*stage.scale();
      if(point.x>=b.x-pad && point.x<=b.x+b.width+pad && point.y>=b.y-pad && point.y<=b.y+b.height+pad)return ['plotter'];
    }
    return null;
  };
  // HTML name tags and parameter panels are siblings above the SVG. Use
  // the actual rotated SVG hit shape rather than its axis-aligned bounds.
  const surface=document.getElementById('preview-wrap');
  let overlayTap=null;
  const overlayDown=ev=>{
    if(overlayTap)overlayTap=null;
    if(!ev.isPrimary || ev.button!==0 || document.body.dataset.alignPhase ||
       !ev.target.closest('#canvas-names,#parameter-panels'))return;
    if(!document.elementsFromPoint(ev.clientX,ev.clientY).some(n=>n.closest('[data-align-plotter]')))return;
    ev.stopPropagation();
    ev.preventDefault();
    surface.setPointerCapture(ev.pointerId);
    overlayTap=ev;
  };
  const overlayEnd=ev=>{
    if(overlayTap?.pointerId!==ev.pointerId)return;
    const start=overlayTap;
    if(ev.type==='pointermove' && Math.hypot(ev.clientX-start.clientX,ev.clientY-start.clientY)<=6)return;
    overlayTap=null;
    if(ev.type==='pointerup' && Math.hypot(ev.clientX-start.clientX,ev.clientY-start.clientY)<=6 &&
       !simulation.isActive())openAlignment();
  };
  const overlayListeners=new AbortController();
  for(const type of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture']){
    surface.addEventListener(type,type==='pointerdown'?overlayDown:overlayEnd,
      {capture:true,signal:overlayListeners.signal});
  }
  let pressed = null, origin = null, moved = false;
  const pointers = new Set();
  const releasePointer = ev => {
    pointers.delete(ev.pointerId);
    if(ev.type==='pointercancel'){moved=true;pressed=null;}
  };
  node.addEventListener('lostpointercapture', ev => {
    if (ev.target === svg && pointers.has(ev.pointerId) && !svg.hasPointerCapture(ev.pointerId)) {
      pointers.delete(ev.pointerId); moved=true; pressed=null;
    }
  });
  window.addEventListener('pointerup',releasePointer,true);
  window.addEventListener('pointercancel',releasePointer,true);
  // The pan handler captures pointers on the SVG. Save the original object
  // before capture retargets click to that SVG, and reject pans and pinches.
  node.addEventListener('pointerdown', ev => {
    if (ev.pointerType === "touch" && ev.isPrimary) pointers.clear();
    pointers.add(ev.pointerId);
    if (pointers.size === 1) {
      pressed = selectionAt(ev.target,ev);
      origin = [ev.clientX, ev.clientY];
      moved = false;
    } else moved = true;
  }, true);
  node.addEventListener('pointermove', ev => {
    if (origin && Math.hypot(ev.clientX-origin[0], ev.clientY-origin[1]) > 6) moved = true;
  }, true);
  node.addEventListener('pointerup', ev => { pointers.delete(ev.pointerId); }, true);
  node.addEventListener('pointercancel', ev => { pointers.delete(ev.pointerId); moved = true; pressed = null; }, true);
  node.addEventListener('click', ev => {
    const target = ev.detail === 0 ? selectionAt(ev.target,ev) : (!moved && (pressed || selectionAt(ev.target,ev)));
    pressed = null;
    origin = null;
    if (moved || ev.defaultPrevented || (state.status?.busy ? target && plotLocks(target[1],target[0]) : simulation.isActive())) return;
    if(pickAlignment(target))return;
    stage.selectAfterTap(ev,()=>{
      if (target?.[0]==='plotter')openAlignment();
      else if (target) canvasTools.selectCanvasItem(...target);
      else onPick?.(null,null);
    });
  });
  node.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    const target = selectionAt(ev.target,ev);
    if(pickAlignment(target))return;
    if (target?.[0]==='plotter') {openAlignment();return;}
    if (target && !(state.status?.busy ? plotLocks(target[1],target[0]) : simulation.isActive())) canvasTools.selectCanvasItem(...target);
  });

  stage.mount('machine', node, { render: draw, unmount: () => {
    simulation.unmount();
    overlayListeners.abort();
    svgNode = null;
    window.removeEventListener('pointerup',releasePointer,true);
    window.removeEventListener('pointercancel',releasePointer,true);
  } });
  // After the mount, never before: mounting runs the *previous* view's unmount,
  // and showing the machine view twice in a row would have that closure clear
  // the node this call just made.
  svgNode = svg;
  stage.attach(svgNode, contentBox(state.travel || [11.81, 8.58]),
               panOnly => {
                 simulation.syncView(svgNode);
                 if(panOnly)positionAlignmentMenu();
                 else {updateHitWidths();plotterReference();}
                 canvasTools.render();renderGrid();
               },panGeometry,canvasTools.marqueeTools);
  canvasTools.attach(svgNode,onPick);
  draw();
}
