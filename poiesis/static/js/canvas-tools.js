import {selectionToolbarPosition,moveArrows} from './selection-tools.js';
import {paperAlignmentDelta} from './plotter-pose.js';
// Direct manipulation uses drawing coordinates; camera rotation is never saved.
import { $, api, el, guard } from './api.js';
import { submittedSketches, editingPieces, plotLocks, state, areaById, selectedArea, selectedArtwork, penCapturePoints, applyProjectState,
  selectionIntent, selectionCurrent } from './store.js';
import * as stage from './stage.js';
import {icon} from './icons.js';
import * as contents from './contents-drag.js';
import * as simulation from './simulation.js';
import {bounds, corners, smallestContainer, transformPoint, cornerResize} from './resize-geometry.js';
import { updateSvgChildren } from './svg-update.js';

let svg=null, pick=null, hooks={}, mode=null, gesture=null, ignoreClick=false;
let hold=null, press=null, saving=false;
// Saved area outlines arrive before the plan containing their newly placed ink.
let pendingInk=null, pendingRegion=null;
let labelActions=null, dismissPlacementClick=false;
let marqueeProject=null;
const unlockedPhotos=new Set();
function photoResizeKey(target){
  return (target?.targetKind || target?.kind)==='area' && areaById(target.id)?.reference_photo
    ? state.project.slug+'/'+target.id : null;
}
function keepRatio(target){
  const key=photoResizeKey(target);
  return key?!unlockedPhotos.has(key):proportional;
}
let proportional=true;
try {proportional=localStorage.getItem('poiesis.resize-proportions')!=='false';} catch { /* optional preference */ }
const pointers=new Map();let multi=false;
const editingBlocked=()=>state.status?.busy ? plotLocks(gesture?.targetKind || state.canvasFocus,gesture?.id) : simulation.isActive();
const point=e=>stage.toUnits(e.clientX,e.clientY);
export const map=(q,u,v)=>[0,1].map(i=>(1-u)*(1-v)*q[0][i]+u*(1-v)*q[1][i]+u*v*q[2][i]+(1-u)*v*q[3][i]);
const cross=(a,b)=>a[0]*b[1]-a[1]*b[0];
const sub=(a,b)=>[a[0]-b[0],a[1]-b[1]];
// Independent client preview of the server's bilinear reference mapping.
export function inverse(q,p) {
  const e1=sub(q[1],q[0]),e2=sub(q[3],q[0]),e3=q[0].map((x,i)=>x-q[1][i]+q[2][i]-q[3][i]),d=sub(p,q[0]);
  const a=-cross(e2,e3),b=cross(d,e3)-cross(e2,e1),c=cross(d,e1);
  const root=Math.sqrt(Math.max(0,b*b-4*a*c)),w=-.5*(b+(b<0?-root:root));
  const candidates=[...(a?[w/a]:[]),...(w?[c/w]:[])];
  return candidates.map(v=>{const den=e1.map((x,i)=>x+v*e3[i]),n=den[0]**2+den[1]**2;
    const u=n>1e-24?((d[0]-v*e2[0])*den[0]+(d[1]-v*e2[1])*den[1])/n:NaN;
    return{uv:[u,v],score:Math.hypot(Math.max(0,-u,u-1),Math.max(0,-v,v-1))};
  }).filter(r=>r.uv.every(Number.isFinite)).sort((a,b)=>a.score-b.score)[0]?.uv;
}
function drawnQuad(a,b,parent) {
  const q=parent?areaById(parent)?.quad:null;
  const u=q?inverse(q,a):a,v=q?inverse(q,b):b;
  if(!u||!v)return null;
  const x=Math.min(u[0],v[0]),y=Math.min(u[1],v[1]),r=Math.max(u[0],v[0]),d=Math.max(u[1],v[1]);
  return [[x,y],[r,y],[r,d],[x,d]].map(p=>q?map(q,...p):p);
}
const hit=target=>{
  const move=target.closest?.('[data-area-move]');if(move)return{kind:'area',id:move.dataset.areaMove};
  const art=target.closest?.('[data-artwork]');if(art)return{kind:'art',id:art.dataset.artwork};
  const area=target.closest?.('[data-area]');return area?{kind:'area',id:area.dataset.area}:null;
};
function selection() {
  const value=contents.getSelection();
  if(value.areas.length||value.artworks.length||value.groups.length)return value;
  return {areas:state.canvasFocus==='area'&&selectedArea()?[selectedArea().id]:[],
    artworks:state.canvasFocus==='art'&&selectedArtwork()?[selectedArtwork().id]:[]};
}
function actions(target,opener) {
  const openedDuringTouch=[...pointers.values()].some(pointer=>pointer.type==='touch');
  clearTimeout(hold);pointers.clear();gesture=null;stage.cancelGesture();
  let value=selection();
  if(target&&!value[target.kind==='art'?'artworks':'areas'].includes(target.id)) {
    contents.clearSelection();pick?.(target.id,target.kind);
    value={areas:target.kind==='area'?[target.id]:[],artworks:target.kind==='art'?[target.id]:[]};
  }
  contents.openActions(value,opener,{openedDuringTouch});
}
function follows(id,ancestor) {
  const seen=new Set();
  for(let area=areaById(id);area&&!seen.has(area.id);area=areaById(area.parent)) {
    if(area.id===ancestor)return true;
    if(!area.coupled)return false;seen.add(area.id);
  }
  return false;
}
function moveArea() {
  const selected=contents.getSelection();
  if(selected.groups.length)return null;
  if(selected.areas.length+selected.artworks.length)return selected.areas.length===1&&!selected.artworks.length?areaById(selected.areas[0]):null;
  return state.canvasFocus==='area'?selectedArea():null;
}
function polygon(q,attrs={}) {return el('polygon',{points:q.map(p=>p.join(',')).join(' '),fill:'none','vector-effect':'non-scaling-stroke',...attrs});}

// A history restore can publish the paper/region geometry before its new plan.
export function plannedAreaOffset(piece) {
  const current=areaById(piece.area)?.quad;
  if (!current || !piece.quad) return null;
  const delta=sub(current[0],piece.quad[0]);
  if (Math.hypot(...delta)<1e-8) return null;
  return current.every((p,i)=>p.every((v,j)=>Math.abs(v-piece.quad[i][j]-delta[j])<1e-7)) ? delta : null;
}

// Graph program placements have saved owners even when their current result has no ink.
export function placedProgramFrames(pieces){
  const graph=state.project?.visual_graph;
  if(!graph || graph.enabled===false)return [];
  const frames=[];
  for(const n of graph.nodes){
    if(n.kind!=='placed_program')continue;
    const area=areaById(n.settings.area);
    if(!area?.quad)continue;
    const piece=pieces.get('graph-output-'+n.id);
    let frame=piece?.effect_quad || area.quad;
    const offset=piece?.effect_quad && plannedAreaOffset(piece);
    if(offset)frame=frame.map(([x,y])=>[x+offset[0],y+offset[1]]);
    frames.push({id:n.id,area:area.id,name:n.settings.program.name,frame});
  }
  return frames;
}

function displayedPieceBounds(piece) {
  if (!piece) return null;
  const box=piece.placement_bounds ?? bounds(piece.polylines.flat());
  const delta=plannedAreaOffset(piece);
  return box && delta ? box.map((v,i)=>v+delta[i%2]) : box;
}

// A released move can be visible before either its document or its ink plan
// arrives. Marquee hit testing and its selection frame use that same position.
// Group boxes are measured along the viewport axes, in drawing inches.
function turn([x,y], degrees) {
  if (!degrees) return [x,y];
  const angle=degrees*Math.PI/180, c=Math.cos(angle), s=Math.sin(angle);
  return [c*x-s*y,s*x+c*y];
}
function worldCorners(target) {
  return corners(target.box).map(p=>turn(p,-(target.axes || 0)));
}
function resizedPoint(p,edit) {
  if (!edit.axes) return transformPoint(p,edit.scale,edit.anchor);
  return turn(transformPoint(turn(p,edit.axes),edit.scale,edit.anchor),-edit.axes);
}
const marqueeInkBounds=new WeakMap();
function inkCorners(piece,axes=stage.viewRotation()) {
  const lines=piece.polylines;
  if (!axes || !lines?.length) return corners(displayedPieceBounds(piece));
  let cached=marqueeInkBounds.get(lines);
  if (cached?.axes!==axes) {
    const angle=axes*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
    let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
    for (const line of lines) for (const [x,y] of line) {
      const u=c*x-s*y,v=s*x+c*y;
      l=Math.min(l,u); r=Math.max(r,u); t=Math.min(t,v); b=Math.max(b,v);
    }
    cached={axes,points:corners([l,t,r,b]).map(p=>turn(p,-axes))};
    marqueeInkBounds.set(lines,cached);
  }
  const delta=plannedAreaOffset(piece);
  return delta ? cached.points.map(([x,y])=>[x+delta[0],y+delta[1]]) : cached.points;
}
function marqueePoints(area, piece=null) {
  const points=piece ? inkCorners(piece) : area?.boundary || area?.quad || [];
  const move=saving?.kind==='move' && saving;
  if (!points.length || !move || move.project!==state.project?.slug) return points;
  const areaId=piece ? piece.area : area.id;
  const inherited=move.targetKind==='group' ? move.value.areas.some(id=>follows(areaId,id)) :
    move.targetKind==='area' && follows(areaId,move.id);
  const direct=piece && (move.targetKind==='art' ? move.id===piece.artwork :
    move.targetKind==='group' && move.value.artworks.includes(piece.artwork));
  // After the save, outlines and inherited ink already use the new area quad.
  const shifted=gesture===move ? inherited || direct :
    direct && !inherited && pendingInk?.plan===state.plan && pendingInk.id===move.id;
  return shifted ? points.map(([x,y])=>[x+move.delta[0],y+move.delta[1]]) : points;
}

const panelCorners = g => corners([g.x,g.y,g.x+g.width,g.y+g.height]);

export const marqueeTools = {
  moveKey:e=>labelAtPress(e)?.dataset.key,
  enabled:()=>!state.scriptTrace && !state.status?.busy && !mode && (!saving || saving.kind==='move') && !editingBlocked() && !document.body.dataset.alignPhase &&
    document.body.dataset.workspace!=='plot',
  select(start,end,additive){
    const axes=stage.viewRotation();
    const [l,t,r,b]=bounds([start,end].map(p=>turn(p,axes)));
    const encloses=points=>points.length && points.every(p=>{
      const [x,y]=turn(p,axes);
      return x>=l-1e-8 && y>=t-1e-8 && x<=r+1e-8 && y<=b+1e-8;
    });
    const areas=state.areas.filter(a=>a.quad && (state.view.areas || a.kind==='paper') && encloses(marqueePoints(a)));
    const pieces=editingPieces().filter(p=>encloses(marqueePoints(null,p)));
    const groups=(state.project.variables?.groups || []).filter(g=>encloses(panelCorners(g))).map(g=>g.id);
    ignoreClick=true;
    if(!additive)pick?.(null,null);
    marqueeProject=state.project.slug;
    contents.selectGroup(areas.map(a=>a.id),pieces.map(p=>p.artwork),additive,{marquee:true,groups});
  }
};

const appleKeyboard=/Mac|iPhone|iPad|iPod/i.test(navigator.platform);
function additivePick(event){
  return event.shiftKey || (appleKeyboard?event.metaKey:event.ctrlKey);
}
function activateGroupLabel(kind,id,additive=false){
  if(kind==='program'){hooks.onProgramLabel?.(id);document.dispatchEvent(new CustomEvent('poiesis:open-placement',{detail:id}));return;}
  if(document.body.dataset.elementCapture){pick?.(id,kind);return;}
  if(state.scriptTrace || document.body.dataset.elementCapture || document.body.dataset.variableGraph || document.body.dataset.scriptPick){
    if(kind==='art')pick?.(id,kind);
    return;
  }
  if(document.body.dataset.bindingLabels){
    document.dispatchEvent(new CustomEvent('poiesis:binding-label',{detail:{kind,id}}));
    return;
  }
  if(additive && document.body.dataset.selecting!=='true'){
    const current=selection();
    if(current.areas.length || current.artworks.length)contents.selectGroup(current.areas,current.artworks,false,{marquee:true});
  }
  toggleGroupLabel(kind,id);
}
function toggleGroupLabel(kind,id){
  marqueeProject=state.project.slug;
  contents.toggleSelection(kind,id,true,{marquee:true});
  render();
}

function groupTarget(){
  if(marqueeProject!==state.project?.slug || document.body.dataset.selecting!=='true' ||
      mode || editingBlocked() || document.body.dataset.alignPhase)return null;
  const value=contents.getSelection(), points=[];
  for(const g of state.project.variables?.groups || [])if(value.groups.includes(g.id))points.push(...panelCorners(g));
  for(const id of value.areas)points.push(...marqueePoints(areaById(id)));
  for(const piece of editingPieces()){
    if(!value.artworks.includes(piece.artwork))continue;
    points.push(...marqueePoints(null,piece));
  }
  const axes=stage.viewRotation(), box=bounds(points.map(p=>turn(p,axes)));
  return box && {axes,kind:'group',id:'marquee',name:'selection',box,base:box,value};
}
function affectedByGroup(edit,area,art){
  return (art && edit.value.artworks.includes(art)) || edit.value.areas.some(id=>follows(area,id));
}
function renderEye(button,value) {
  const visible=contents.hasVisibleRoot(value);
  if(button.getAttribute('aria-pressed')===String(visible))return;
  button.setAttribute('aria-pressed',String(visible));
  button.title=visible?'Hide selection':'Show selection';
  button.setAttribute('aria-label',button.title);
  button.replaceChildren(icon(visible?'plotted':'excluded'));
}
function actionTop(viewport){
  return Math.max(viewport.top+2, $('stage-bar').getBoundingClientRect().bottom+4);
}
function clearLabels(x,y,width,height,occupied,minTop,maxTop){
  const overlaps=top=>occupied.some(r=>x<r.right+2 && x+width>r.left-2 && top<r.bottom+1 && top+height>r.top-1);
  if(!overlaps(y))return y;
  const candidates=occupied.flatMap(r=>[r.top-height-2,r.bottom+2])
    .filter(top=>top>=minTop && top<=maxTop && !overlaps(top));
  candidates.sort((a,b)=>Math.abs(a-y)-Math.abs(b-y));
  return candidates[0] ?? y;
}
function placeGroupButtons(frame,scene,viewport,occupied){
  const bar=$('canvas-group-actions');
  bar.hidden=!frame || !!gesture || saving;
  if(bar.hidden)return;
  $('btn-group-export').hidden=!frame.value.artworks.some(id=>state.artworks.some(art=>art.id===id));
  bar.classList.toggle('has-parameter-selection',!!frame.value.groups.length);
  if(!frame.value.groups.length)renderEye($('btn-group-eye'),frame.value);
  const screen=worldCorners(frame).map(p=>{
    const q=new DOMPoint(...p).matrixTransform(scene.getScreenCTM());return [q.x,q.y];
  });
  const [left,top,right,bottom]=bounds(screen),host=$('preview-wrap').getBoundingClientRect();
  if(right<viewport.left || left>viewport.right || bottom<viewport.top || top>viewport.bottom){bar.hidden=true;return;}
  const minTop=actionTop(viewport),maxTop=viewport.bottom-bar.offsetHeight;
  const {left:x,top:topEdge}=selectionToolbarPosition({left,top,right,bottom},
    {left:viewport.left,right:viewport.right,top:minTop,bottom:viewport.bottom},bar.offsetWidth,bar.offsetHeight);
  bar.style.left=(x-host.left)+'px';
  bar.style.top=(clearLabels(x,topEdge,bar.offsetWidth,bar.offsetHeight,occupied,minTop,maxTop)-host.top)+'px';
}

function frameAxes(quad) {
  return quad ? -bearing(quad[1],quad[0])*180/Math.PI : 0;
}
function areaTarget(area) {
  const axes=frameAxes(area.quad);
  return {kind:'area',id:area.id,name:area.name,base:area.quad,axes,
    box:bounds((area.boundary || area.quad).map(p=>turn(p,axes)))};
}
function artworkAxes(art) {
  const parent=areaById(art?.area)?.quad || (art?.root_placed?corners([0,0,1,1]):null);
  return frameAxes(parent && art.canvas_frame ? art.canvas_frame.map(uv=>map(parent,...uv)) : parent);
}
function artworkTarget(id) {
  const art=state.artworks.find(a=>a.id===id);
  const piece=editingPieces().find(p=>p.artwork===id);
  if(!art || !piece)return null;
  const axes=artworkAxes(art), box=bounds(inkCorners(piece,axes).map(p=>turn(p,axes)));
  return box ? {kind:'art',id,name:art.name,base:displayedPieceBounds(piece),axes,box,custom:art.custom_size} : null;
}
function resizeTarget() {
  const group=groupTarget();
  if(group && !group.value.groups.length && !group.value.areas.some(id=>areaById(id)?.kind==='paper' && !areaById(id).reference_photo))return group;
  if(mode||editingBlocked()||document.body.dataset.selecting==='true')return null;
  const value=selection();
  if(value.areas.length+value.artworks.length!==1)return null;
  if(value.areas.length) {
    const area=areaById(value.areas[0]);
    if (!area?.quad || (area.kind !== 'region' && !area.reference_photo)) return null;
    return areaTarget(area);
  }
  return artworkTarget(value.artworks[0]);
}
const resizing=()=>gesture?.kind==='resize';
function resizeStart(target,input,extra={}) {
  clearTimeout(hold);stage.cancelGesture();ignoreClick=true;
  gesture={...target,kind:'resize',targetKind:target.kind,input,base:structuredClone(target.base),box:[...target.box],
    scale:[1,1],anchor:[0,0],project:state.project?.slug,version:state.documentVersion,...extra};
}
function rotationTarget(target) {
  if(target)return target;
  const frame=groupTarget();
  if(frame)return frame.value.groups.length?null:frame;
  const area=moveArea();
  return area?.quad && area.kind==='paper' ? areaTarget(area) : null;
}
function rotatePoint(p,edit) {
  const [x,y]=sub(p,edit.anchor),c=Math.cos(edit.angle),s=Math.sin(edit.angle);
  return [edit.anchor[0]+x*c-y*s,edit.anchor[1]+x*s+y*c];
}
function rotationStart(target) {
  clearTimeout(hold); stage.cancelGesture(); ignoreClick=true;
  const [l,t,r,b]=target.box;
  gesture={...target,kind:'rotate',targetKind:target.kind,angle:0,anchor:turn([(l+r)/2,(t+b)/2],-(target.axes || 0)),
    value:target.value || {areas:target.kind==='area'?[target.id]:[],artworks:target.kind==='art'?[target.id]:[]},
    project:state.project.slug,version:state.documentVersion};
}
function openRotationActions(target,handle) {
  if(!handle || !target)return;
  const project=state.project?.slug;
  hooks.openObjectRotation(handle,action=>{
    const current=rotationTarget(resizeTarget());
    if(saving || gesture || editingBlocked() || project!==state.project?.slug ||
       current?.id!==target.id || current.kind!==target.kind)return;
    rotationStart(current);
    let degrees=90;
    if(action==='origin'){
      // A marquee's handle frame follows the screen. Use a selected root's
      // actual top edge to determine the rigid turn in document coordinates.
      if(current.kind==='group'){
        const roots=contents.normaliseSelection(current.value);
        degrees=roots.areas.length ? frameAxes(areaById(roots.areas[0])?.quad)
          : artworkAxes(state.artworks.find(a=>a.id===roots.artworks[0]));
      } else degrees=current.axes || 0;
    }
    gesture.angle=degrees*Math.PI/180;
    finishResize();
  });
}
function bearing(p,anchor) {return Math.atan2(p[1]-anchor[1],p[0]-anchor[0]);}
export function savingRotation(project) {
  return saving && gesture?.kind==='rotate' && gesture.project===project;
}
function angleText(kind,id) {
  const art=kind==='art' && state.artworks.find(a=>a.id===id);
  const owner=kind==='area'?id:art?.area;
  const quad=areaById(owner)?.quad;
  if(!quad && kind!=='group')return '—';
  let angle=0;
  if(quad){
    const edge=art?.canvas_frame ? art.canvas_frame.slice(0,2).map(uv=>map(quad,...uv)) : quad;
    angle=bearing(edge[1],edge[0]);
  }
  if(gesture?.kind==='rotate' && (kind==='group' || affectedByGroup(gesture,owner,art?.id)))angle+=gesture.angle;
  const degrees=Math.round(angle*1800/Math.PI)/10;
  return ((degrees%360+540)%360-180).toFixed(1).replace(/\.0$/,'').replace(/^-0$/,'0')+'°';
}
function transformed(p) {
  if(gesture?.kind==='rotate')return rotatePoint(p,gesture);
  if(resizing())return resizedPoint(p,gesture);
  if(gesture?.kind==='move' && gesture.targetKind==='group')return p.map((v,i)=>v+gesture.delta[i]);
  return p;
}
function releasePointers() {
  for(const id of pointers.keys())if(svg?.hasPointerCapture(id))svg.releasePointerCapture(id);
  pointers.clear();
}

function hideCanvasLabels() {
  $('canvas-names').hidden=true;
  $('canvas-item-actions').hidden=true;
}

export function selectCanvasItem(id,kind,options) {
  if(plotLocks(kind,id))return;
  contents.clearSelection({finishSelection:true});
  pick?.(id,kind,options);
  showSelectionActions(id,kind);
}

export function showSelectionActions(id,kind) {
  labelActions={kind,id,project:state.project?.slug};
  render();
}

function coincidentDrawings(area) {
  if (!area?.quad) return [];
  const tolerance=stage.scale(); // One screen pixel in drawing coordinates.
  return editingPieces().filter(piece=>{
    if (piece.area!==area.id) return false;
    const frame=corners(displayedPieceBounds(piece));
    return frame.length===4 && area.quad.every(([x,y])=>
      frame.some(([u,v])=>Math.hypot(x-u,y-v)<=tolerance));
  }).map(piece=>piece.artwork);
}

const labelAxes=new WeakMap();
function layoutLabelStacks(names,stacks,host,zoom) {
  const wrappers=new Map([...names.children].map(node=>[node.dataset.stack,node]));
  // CSS sizes each column to its longest name and stretches its buttons to
  // that width. Keep button nodes alive for focus and pointer gestures.
  for (const stack of stacks.values()) {
    const wrap=wrappers.get(stack.key) || document.createElement('div');
    wrappers.delete(stack.key);
    if (!wrap.isConnected) { wrap.dataset.stack=stack.key; names.append(wrap); }
    stack.wrap=wrap;
    wrap.style.maxWidth=stack.maxWidth+'px';
    const {ux,uy}=stack;
    wrap.style.transform=`matrix(${ux*zoom},${uy*zoom},${-uy*zoom},${ux*zoom},0,0)`;
    labelAxes.set(wrap,{ux,uy,zoom});
    stack.nodes.forEach((node,i)=>{
      if (wrap.children[i]!==node) wrap.insertBefore(node,wrap.children[i] || null);
    });
  }
  for (const wrap of wrappers.values()) wrap.remove();

  // Lay out in each top edge's coordinate system. Move a colliding stack
  // outward along its own normal so its end stays aligned with its corner.
  for (const stack of stacks.values()) {
    const style=getComputedStyle(stack.wrap);
    stack.width=parseFloat(style.width)*zoom;
    stack.height=parseFloat(style.height)*zoom;
  }
  const occupied=[], gap=2*zoom;
  for (const {anchor:[ax,ay],ux,uy,width,height,kind,wrap,parentOutline,nodes} of stacks.values()) {
    const left=kind==='art'?-width:0, right=left+width;
    let bottom=-4*zoom;
    const obstacles=[];
    for(const r of occupied){
      const local=r.quad.map(([x,y])=>[(x-ax)*ux+(y-ay)*uy, (y-ay)*ux-(x-ax)*uy]);
      const [minX,minY,maxX,maxY]=bounds(local);
      if(left<maxX && right>minX)obstacles.push({top:minY,bottom:maxY});
    }
    const toScreen=([x,y])=>[ax+ux*x-uy*y,ay+uy*x+ux*y];
    const labelQuad=()=>corners([left,bottom-height,right,bottom]).map(toScreen);
    const collides=r=>bottom>r.top-gap && bottom-height<r.bottom+gap;
    // When the outside caption would leave its parent or cross another
    // caption, tuck it just inside the child's own top edge.
    if(parentOutline && nodes.length===1 && (obstacles.some(collides) ||
        !smallestContainer(labelQuad(),[{quad:parentOutline}]))){
      bottom=height+4*zoom;
      for(const r of obstacles.sort((a,b)=>a.top-b.top)){
        if(collides(r))bottom=r.bottom+gap+height;
      }
    }else{
      for(const r of obstacles.sort((a,b)=>b.bottom-a.bottom)){
        if(collides(r))bottom=r.top-gap;
      }
    }
    const quad=labelQuad();
    wrap.style.left=(quad[0][0]-host.left)+'px';
    wrap.style.top=(quad[0][1]-host.top)+'px';
    const [x0,y0,x1,y1]=bounds(quad);
    occupied.push({quad,left:x0,top:y0,right:x1,bottom:y1});
  }
  return occupied;
}

function renderCanvasLabels(scene, viewport) {
  const names=$('canvas-names'), actions=$('canvas-item-actions');
  const placing=!!mode?.source;
  const chosen=!placing && document.body.dataset.selecting==='true' ? contents.getSelection() : null;
  if ((mode && !placing) || (state.status?.busy && document.body.dataset.workspace==='plot')) {
    hideCanvasLabels();
    return;
  }
  names.hidden=false;
  // Plot, crop and other modes can hide the layer or one of its ancestors.
  // Intrinsic stack dimensions have no pixel value until the layer is laid out.
  if (!names.getClientRects().length) {
    actions.hidden=true;
    return;
  }
  const host=$('preview-wrap').getBoundingClientRect();
  const matrix=scene.getScreenCTM();
  let actionAnchor=null, selectedLabel=null;
  if (labelActions && (labelActions.project!==state.project?.slug || labelActions.kind!==state.canvasFocus ||
      labelActions.id!==(state.canvasFocus==='art'?selectedArtwork():selectedArea())?.id)) labelActions=null;
  const selectedArt=state.canvasFocus==='art'?selectedArtwork():null;
  const owner=selectedArt?areaById(selectedArt.area):state.canvasFocus==='area'?selectedArea():null;
  const comparingBorders=!state.view.labels && state.view.areas;
  const shared=comparingBorders?coincidentDrawings(owner):[];
  const needsPicker=!state.view.labels && (!state.view.areas ||
    (selectedArt ? shared.includes(selectedArt.id) : shared.length>0));
  const existing=new Map([...names.querySelectorAll('button[data-key]')].map(node=>[node.dataset.key,node]));
  const stacks=new Map();
  const viewScale=1/(96*stage.scale());
  // Captions scale with their owner up to their native CSS size. Geometry
  // and corner anchors keep following the camera past that point.
  const labelScale=Math.min(viewScale,1);
  const clamp=(v,min,max)=>Math.max(min,Math.min(v,max));
  function placeActions(node,x,y,width,height) {
    x=clamp(x,viewport.left+2,viewport.right-width-2);
    const minTop=actionTop(viewport);
    y=clamp(y,minTop,viewport.bottom-height-2);
    y=clearLabels(x,y,width,height,occupied,minTop,viewport.bottom-height-2);
    occupied.push({left:x,right:x+width,top:y,bottom:y+height});
    node.style.left=(x-host.left)+'px';
    node.style.top=(y-host.top)+'px';
  }
  function add(kind,item,points,orientation=points) {
    if (!points?.length || !item || plotLocks(kind,item.id)) return;
    const edit=gesture || (kind==='art' && pendingInk);
    const affected=edit && (edit.targetKind==='group' ? affectedByGroup(edit,kind==='art'?item.area:item.id,kind==='art'?item.id:null) : edit.targetKind==='art' ? kind==='art' && edit.id===item.id : follows(kind==='art'?item.area:item.id,edit.id));
    const transform=(p,applies=affected)=>{
      if (applies && edit.kind==='move') p=p.map((v,i)=>v+edit.delta[i]);
      if (applies && edit.kind==='rotate') p=rotatePoint(p,edit);
      if (applies && edit.kind==='resize') p=resizedPoint(p,edit);
      return p;
    };
    const world=points.map(p=>transform(p));
    const screen=world.map(p=>{
      const q=new DOMPoint(...p).matrixTransform(matrix);
      return [q.x,q.y];
    });
    const [left,top,right,bottom]=bounds(screen);
    const visible=right>=viewport.left && left<=viewport.right && bottom>=viewport.top && top<=viewport.bottom;
    const selected=chosen?(kind==='area'?chosen.areas:chosen.artworks).includes(item.id):kind===state.canvasFocus && item.id===(kind==='art'?selectedArtwork():selectedArea())?.id;
    if (selected && visible) actionAnchor={left,top,right,item,kind};
    const traceTarget=kind==='art' && state.scriptTrace?.targets.has(item.id);
    if (!traceTarget && !document.body.dataset.elementCapture && !document.body.dataset.variableGraph && !document.body.dataset.scriptPick && !document.body.dataset.bindingLabels && !placing && !chosen && !state.view.labels && (!selected || needsPicker)) return;
    const key=(item.programLabel?'program':kind)+':'+item.id;
    const node=existing.get(key) || document.createElement('button');
    existing.delete(key);
    if (!node.dataset.key) {
      node.type='button';node.dataset.key=key;
      node.onclick=e=>{
        if(e.detail!==0)return;
        if(item.programLabel){activateGroupLabel('program',item.id);return;}
        if(mode?.source && kind==='area'){const source=mode.source;cancel();hooks.onDrawingTarget(source,item.id);}
        else if(state.scriptTrace || document.body.dataset.elementCapture || document.body.dataset.variableGraph || document.body.dataset.scriptPick || document.body.dataset.bindingLabels || document.body.dataset.selecting==='true')activateGroupLabel(kind,item.id);
        else selectCanvasItem(item.id,kind);
      };
    }
    if (node.textContent!==item.name) node.textContent=item.name;
    node.classList.toggle('script-traced',kind==='art' && !!state.scriptTrace?.ids.has(item.id));
    node.classList.toggle('script-target-picked',kind==='art' && !!state.scriptTargetIds?.has(item.id));
    node.classList.toggle('graph-marked',kind==='art' && !!state.graphIds?.has(item.id) || !!state.elementPickIds?.has(item.id));
    node.title=item.name;
    node.setAttribute('aria-pressed',String(state.scriptTargetIds && kind==='art'?state.scriptTargetIds.has(item.id):selected));
    const corner=kind==='area'?0:1;
    // Compare corners in document inches, so zoom and pan cannot regroup labels.
    const [start,end]=orientation.slice(0,2).map(p=>transform(p));
    const [dx,dy]=sub(end,start);
    const angle=Math.atan2(matrix.b*dx+matrix.d*dy,matrix.a*dx+matrix.c*dy);
    const ux=Math.cos(angle),uy=Math.sin(angle);
    const cornerKey=kind+':'+[...world[corner],ux,uy].map(v=>Math.round(v*1e6)).join(':');
    let stack=stacks.get(cornerKey);
    if (!stack) {
      const parent=kind==='area' && item.parent && areaById(item.parent);
      const parentOutline=parent && (parent.boundary || parent.quad)?.map(p=>{
        const moving=edit && (edit.targetKind==='group'?affectedByGroup(edit,parent.id,null):edit.targetKind==='area' && follows(parent.id,edit.id));
        const q=new DOMPoint(...transform(p,moving)).matrixTransform(matrix);
        return [q.x,q.y];
      });
      stack={key,kind,ux,uy,anchor:screen[corner],nodes:[],maxWidth:0,parentOutline};
      stacks.set(cornerKey,stack);
    }
    stack.nodes.push(node);
    const edgeWidth=Math.hypot(screen[1][0]-screen[0][0],screen[1][1]-screen[0][1])/labelScale;
    stack.maxWidth=Math.max(stack.maxWidth,clamp(edgeWidth/2-2,42,160));
    if (selected) selectedLabel={node,item,kind,visible};
  }
  const capture=penCapturePoints();
  for (const area of state.areas) {
    const quad=area.id===capture?.id && capture.points.every(Boolean)?capture.points:area.quad;
    add('area',area,quad);
  }
  const pieces=new Map(editingPieces().map(piece=>[piece.artwork,piece]));
  for (const art of placing?[]:state.artworks) {
    const piece=pieces.get(art.id);
    if (!piece) continue;
    // The placement frame includes intentional blank margins inside the drawing.
    // Older previews have only ink bounds.
    const uv=piece.fit?.uv_box;
    const lineOnly=uv && (uv[2]<1e-7 || uv[3]<1e-7);
    let frame=!lineOnly && piece.effect_quad;
    if (frame) {
      const delta=plannedAreaOffset(piece);
      if (delta) frame=frame.map(([x,y])=>[x+delta[0],y+delta[1]]);
    } else frame=corners(displayedPieceBounds(piece));
    add('art',art,frame,piece.effect_quad || frame);
  }
  if(state.view.labels && !placing && !chosen && !state.scriptTrace && !document.body.dataset.elementCapture && !document.body.dataset.bindingLabels && !document.body.dataset.scriptPick && !document.body.dataset.variableGraph){
    for(const program of placedProgramFrames(pieces))add('art',{...program,programLabel:true},program.frame);
  }
  for (const node of existing.values()) node.remove();

  const occupied=layoutLabelStacks(names,stacks,host,labelScale);
  if (selectedLabel) {
    const {node,item,kind,visible}=selectedLabel, rect=node.getBoundingClientRect();
    if (visible || (rect.right>=viewport.left && rect.left<=viewport.right &&
        rect.bottom>=viewport.top && rect.top<=viewport.bottom)) {
      actionAnchor={left:rect.left,right:rect.right,top:rect.top,item,kind};
    }
  }
  // Hiding a native select's ancestor, even briefly, dismisses its open popup.
  const showActions=!chosen && !placing && !!actionAnchor && !!(needsPicker || labelActions);
  if (actions.hidden===showActions) actions.hidden=!showActions;
  if (showActions) {
    const {left,top,right,item,kind}=actionAnchor;
    $('btn-canvas-export').hidden=kind!=='art';
    const saveCollection=$('btn-canvas-save-collection'), hideSave=kind!=='area';
    if (saveCollection.hidden!==hideSave) saveCollection.hidden=hideSave;
    renderEye($('btn-canvas-eye'),selection());
    const addDrawing=$('btn-canvas-add-drawing');
    const hideAdd=!!state.status?.busy || kind!=='area' || state.areas.some(a=>a.parent===item.id) || state.artworks.some(a=>a.area===item.id);
    if(addDrawing.hidden!==hideAdd)addDrawing.hidden=hideAdd;
    addDrawing.dataset.area=item.id;
    addDrawing.setAttribute('aria-label','Add drawing to '+item.name);
    const select=$('canvas-selection-label');
    if (select.hidden===needsPicker) select.hidden=!needsPicker;
    if (!select.hidden) {
      const parent=areaById(kind==='art'?item.area:item.parent);
      const options=[];
      const addOption=(node,type)=>options.push([type+':'+node.id,node.name]);
      if (parent && (!comparingBorders || kind==='art')) addOption(parent,'area');
      addOption(item,kind);
      if (kind==='area') {
        for (const child of state.areas) if(!comparingBorders && child.parent===item.id) addOption(child,'area');
        for (const art of state.artworks) if(art.area===item.id && (!comparingBorders || shared.includes(art.id))) addOption(art,'art');
      }
      const signature=JSON.stringify(options);
      if (select.dataset.options!==signature) {
        select.replaceChildren(...options.map(([value,title])=>new Option(title,value)));
        select.dataset.options=signature;
      }
      const value=kind+':'+item.id;
      if (select.value!==value) select.value=value;
    }
    placeActions(actions,(left+right-actions.offsetWidth)/2,top-actions.offsetHeight-4,actions.offsetWidth,actions.offsetHeight);
  }
  return occupied;
}

export function render() {
  const output=state.focus==='art' ? $('art-canvas-angle') : $('area-canvas-angle');
  const item=state.focus==='art'?selectedArtwork():selectedArea();
  if(item) {
    const angle=angleText(state.focus,item.id);
    if(output.textContent!==angle)output.textContent=angle;
  }
  $('drawing-placement-hint').hidden=!mode?.source;
  $('canvas-group-actions').hidden=true;
  if(!svg||stage.stageName()!=='machine'){$('canvas-transform-bar').hidden=true;hideCanvasLabels();return;}
  if(mode&&(mode.project!==state.project?.slug||editingBlocked()))cancel();
  if(gesture&&(gesture.project&&gesture.project!==state.project?.slug||editingBlocked())) {
    gesture=null;ignoreClick=true;clearTimeout(hold);
  }
  if(simulation.isActive() && document.body.dataset.workspace!=='compose') {
    hideCanvasLabels();
    svg.querySelector('.canvas-manipulation')?.remove();
    $('canvas-transform-bar').hidden=true;
    for(const id of ['btn-canvas-add','btn-canvas-actions','btn-canvas-multi'])$(id).disabled=true;
    return;
  }
  const capture=penCapturePoints();
  const target=capture?null:resizeTarget();
  if(resizing()&&(!target||target.id!==gesture.id||target.kind!==gesture.targetKind)) {
    gesture=null;releasePointers();
  }
  $('canvas-transform-bar').hidden=!target;
  $('btn-resize-ratio').setAttribute('aria-pressed',String(keepRatio(target)));
  $('btn-resize-ratio').querySelector('span').textContent=keepRatio(target)?'Keep proportions':'Free resize';
  $('btn-resize-ratio').querySelector('path').setAttribute('d',keepRatio(target)?'M5 7V5a3 3 0 0 1 6 0v2M3 7h10v7H3z':'M5 7V5a3 3 0 0 1 6 0M3 7h10v7H3z');
  $('btn-resize-ratio').disabled=saving||!!gesture;
  $('btn-resize-reset').hidden=!target?.custom;
  $('btn-resize-reset').disabled=saving||!!gesture;
  const scene=svg.querySelector('.stage-scene');if(!scene)return;
  const controls=scene.querySelector('.canvas-manipulation');
  // Hidden phone panes report an identity CTM. Wait for their ResizeObserver
  // refresh instead of creating a screen-sized handle in drawing inches.
  const viewport=svg.getBoundingClientRect();if(!viewport.width||!viewport.height){controls?.remove();return;}
  const group=el('g',{class:'canvas-manipulation','pointer-events':'none'}),k=stage.scale();
  if(!Number.isFinite(k)||k<=0)return;
  if(pendingInk && (pendingInk.plan!==state.plan || pendingInk.project!==state.project?.slug)) pendingInk=null;
  for(const node of scene.querySelectorAll('[data-area],g.artwork[data-artwork]')) {
    const art=node.dataset.artwork;
    const id=node.dataset.area||state.artworks.find(a=>a.id===art)?.area;
    const inheritedMove=pendingInk?.kind==='move' && pendingInk.targetKind==='group' && pendingInk.value.areas.some(parent=>follows(id,parent));
    const edit=gesture || (art && !inheritedMove && pendingInk);
    const moving=edit?.kind==='move'&&(edit.targetKind==='group'?affectedByGroup(edit,id,art):edit.targetKind==='art'?art===edit.id:follows(id,edit.id));
    const reshaped=(edit?.kind==='resize'||edit?.kind==='rotate')&&(edit.targetKind==='group'?affectedByGroup(edit,id,art):edit.targetKind==='area'?follows(id,edit.id):art===edit.id);
    if(moving||reshaped) {
      if(!node.hasAttribute('data-base-transform'))node.setAttribute('data-base-transform',node.getAttribute('transform')||'');
      const transform=moving?`translate(${edit.delta.join(' ')})`
        :edit.kind==='rotate'?`rotate(${edit.angle*180/Math.PI} ${edit.anchor.join(' ')})`
        :`rotate(${-(edit.axes || 0)}) translate(${edit.anchor.join(' ')}) scale(${edit.scale.join(' ')}) translate(${edit.anchor.map(v=>-v).join(' ')}) rotate(${edit.axes || 0})`;
      node.setAttribute('transform',`${transform} ${node.getAttribute('data-base-transform')}`);
    }else if(node.hasAttribute('data-base-transform')) {
      const old=node.getAttribute('data-base-transform');if(old)node.setAttribute('transform',old);else node.removeAttribute('transform');node.removeAttribute('data-base-transform');
    }
  }
  const chosen=contents.getSelection();
  const frame=groupTarget();
  if(frame)group.append(polygon(worldCorners(frame).map(transformed),{class:'canvas-resize-frame','stroke-width':1}));
  for(const id of frame?[]:chosen.areas) {const area=areaById(id);if(area?.quad)group.append(polygon((area.boundary || area.quad).map(transformed),{class:'canvas-selection','stroke-width':2}));}
  for(const id of frame?[]:chosen.artworks) {
    const drawing=target?.kind==='art' && target.id===id ? target : artworkTarget(id);
    if(drawing)group.append(polygon(worldCorners(drawing).map(transformed),{class:'canvas-selection','stroke-width':2}));
  }
  if(pendingRegion?.slug===state.project?.slug){
    group.append(polygon(pendingRegion.quad,{class:'canvas-new-region','data-pending-region':'','stroke-width':2}));
  }
  if(mode) {
    if(mode.anchor&&mode.end) {const q=mode.source?mode.quad:drawnQuad(mode.anchor,mode.end,drawingReference(mode));if(q)group.append(polygon(q,{class:'canvas-new-region','stroke-width':2}));}
  }else if(!editingBlocked()&&(document.body.dataset.selecting!=='true'||frame)) {
    const area=frame||capture?null:moveArea();
    const moveQuad=frame && !frame.value.groups.length?worldCorners(frame):area?.quad;
    if(moveQuad) {
      const movesHandle=area && gesture?.kind==='move' && gesture.targetKind==='area' && follows(area.id,gesture.id);
      const delta=movesHandle?gesture.delta:[0,0];
      if(area?.kind==='paper' && !state.view.areas && !chosen.areas.includes(area.id)){
        const outline=moveQuad.map(([x,y])=>transformed([x+delta[0],y+delta[1]]));
        group.append(polygon(outline,{class:'canvas-selection','stroke-width':2}));
      }
      let center=transformed([0,1].map(i=>moveQuad.reduce((s,p)=>s+p[i],0)/4+delta[i]));
      const m=scene.getScreenCTM(),screenQuad=moveQuad.map(p=>transformed(p.map((v,i)=>v+delta[i]))).map(p=>{
        const q=new DOMPoint(...p).matrixTransform(m);return[q.x,q.y];
      }),screenBox=bounds(screenQuad);
      if(target && !frame && Math.hypot(screenBox[2]-screenBox[0],screenBox[3]-screenBox[1])<100) {
        // A small element cannot contain a move target and four touch targets.
        // Move its grip outside instead of stacking invisible hit areas.
        const below=screenBox[3]+68;
        const y=below+18<viewport.bottom?below:screenBox[1]-68;
        const outside=stage.toUnits((screenBox[0]+screenBox[2])/2,y);
        group.append(el('line',{x1:center[0],y1:center[1],x2:outside[0],y2:outside[1],class:'canvas-resize-frame','stroke-width':1,'vector-effect':'non-scaling-stroke'}));
        center=outside;
      }
      const handle=el('g',{[frame?'data-group-move':'data-area-move']:(frame||area).id,class:'canvas-move-handle',transform:`translate(${center.join(' ')})`,'pointer-events':'all'});
      handle.append(el('circle',{r:18*k,'stroke-width':1,'vector-effect':'non-scaling-stroke'}));
      handle.append(el('path',{d:moveArrows,transform:`scale(${k})`,fill:'none','stroke-width':1.5,'vector-effect':'non-scaling-stroke'}));
      const title=el('title');title.textContent=`Move ${(frame||area).name}`;handle.append(title);group.append(handle);
    }
    if(target?.box&&!saving&&gesture?.kind!=='move') {
      const points=worldCorners(target).map(transformed);
      if(!frame)group.append(polygon(points,{class:'canvas-resize-frame','stroke-width':1}));
      points.forEach((p,index)=>{
        const diagonal=(index%2===0)!==!!(Math.round((stage.viewRotation()-(target.axes || 0))/90)%2);
        const handle=el('g',{class:'canvas-resize-handle','data-resize-kind':target.kind,'data-resize-id':target.id,'data-resize-corner':index,
          transform:`translate(${p.join(' ')}) rotate(${-(target.axes || 0)})`,'pointer-events':'all',tabindex:0,role:'button',
          'aria-label':`Resize ${['top left','top right','bottom right','bottom left'][index]} of ${target.name}`,style:`cursor:${diagonal?'nwse':'nesw'}-resize`});
        const smallX=target.box[2]-target.box[0]<44*k,smallY=target.box[3]-target.box[1]<44*k;
        const left=index===0||index===3,top=index<2;
        handle.append(el('rect',{x:(smallX?(left?-44:0):-22)*k,y:(smallY?(top?-44:0):-22)*k,width:44*k,height:44*k,fill:'transparent',stroke:'none','stroke-width':0,'pointer-events':'fill'}));
        handle.append(el('rect',{class:'resize-dot',x:-4*k,y:-4*k,width:8*k,height:8*k,'stroke-width':1,'vector-effect':'non-scaling-stroke','pointer-events':'fill'}));
        group.append(handle);
      });
    }
    const rot=capture || mode ? null : rotationTarget(target);
    if(rot && !saving && (!gesture || gesture.kind==='rotate')){
      const [l,,r,b]=rot.box;
      const base=transformed(turn([(l+r)/2,b],-(rot.axes || 0))), p=transformed(turn([(l+r)/2,b+30*k],-(rot.axes || 0)));
      group.append(el('line',{x1:base[0],y1:base[1],x2:p[0],y2:p[1],class:'canvas-resize-frame','vector-effect':'non-scaling-stroke'}));
      const grip=el('g',{'data-rotate-id':rot.id,class:'canvas-rotate-handle',transform:`translate(${p.join(' ')}) scale(${k})`,
        role:'button',tabindex:0,'aria-label':`Rotate ${rot.name}`,'pointer-events':'all'});
      grip.append(el('circle',{r:22,fill:'transparent',stroke:'none'}),
        el('circle',{r:11,class:'rotate-dot'}),
        el('path',{d:'M5 -2A5.5 5.5 0 1 0 5 3 M5 -6V-2H1',fill:'none','stroke-width':1.6}));
      if(gesture?.kind==='rotate'){
        const label=el('text',{x:15,y:4,class:'rotation-angle','pointer-events':'none'});
        label.textContent=angleText(rot.kind,rot.id);
        grip.append(label);
      }
      group.append(grip);
    }
  }
  const occupied=renderCanvasLabels(scene,viewport) || [];
  placeGroupButtons(frame,scene,viewport,occupied);
  if(controls) updateSvgChildren(controls,group);
  else scene.insertBefore(group,scene.querySelector('.effect-grid'));
  const add=$('btn-canvas-add');
  add.classList.toggle('cancel-region',!!mode);
  add.title=mode?'Cancel placement':'Add to canvas';
  add.setAttribute('aria-label',add.title);
  add.disabled=!!state.status?.busy || editingBlocked() || (!mode && (saving || resizing()));
  if(add.disabled) closeAddMenu();
  $('btn-canvas-actions').disabled=!!editingBlocked()||(!selection().areas.length&&!selection().artworks.length);
  $('btn-canvas-multi').textContent=document.body.dataset.selecting==='true'?'Finish selection':'Select multiple';
  $('btn-canvas-multi').disabled=!!editingBlocked();
}

function cancel() {
  if(mode)selectionIntent();
  ignoreClick=!!gesture;mode=null;gesture=null;
  clearTimeout(hold);releasePointers();stage.cancelGesture();
  if(svg)svg.classList.remove('drawing-region');
  render();
}
async function latestSnapshot(data,basis,project) {
  // Another editor can save while this response is in transit. Reconcile
  // against the current document instead of restoring the older snapshot.
  while(state.project?.slug===project&&(basis.areas!==state.areas||basis.artworks!==state.artworks)) {
    basis={areas:state.areas,artworks:state.artworks};data=await api('/api/project');
  }
  return state.project?.slug===project&&data.project?.slug===project?data:null;
}
export function beginRegion(source=null) {
  if(editingBlocked()||saving)return;
  const papers=state.areas.filter(a=>a.kind==='paper' && a.quad && !a.problem)
    .sort((a,b)=>b.last_region_assignment-a.last_region_assignment || b.order-a.order);
  hooks.onStart?.();
  mode={papers,source,project:state.project?.slug,anchor:null,end:null,intent:selectionIntent()};
  svg?.classList.add('drawing-region');render();
}
function drawingReference(draw) {
  for (const paper of draw.papers) {
    if ([draw.anchor,draw.end].every(point=>{
      const uv=inverse(paper.quad,point);
      return uv?.every(n=>n>=-1e-9 && n<=1+1e-9);
    })) return paper.id;
  }
  return null;
}
function placeInNewRegion(current,quad){
  const region={slug:current.project,name:'Region',quad};
  saving=true;pendingRegion=region;
  cancel();
  region.ready=savePlacedRegion(region).finally(()=>{
    pendingRegion=null;saving=false;render();
  });
  guard(()=>region.ready);
  hooks.onDrawingTarget(current.source,region);
}
async function savePlacedRegion(region){
  const url='/api/projects/'+encodeURIComponent(region.slug)+'/composition';
  const snapshot=await api(url);
  if(!snapshot.active || state.project.slug!==region.slug)throw Error('Reopen the project to place this region.');
  const key='region-'+crypto.getRandomValues(new Uint32Array(2)).join('-');
  const parent=smallestContainer(region.quad,snapshot.areas)?.id || null;
  const result=await api(url+'/apply','POST',{base_revision:snapshot.revision,areas:[{key,name:region.name,kind:'region',parent,quad:region.quad}]});
  const data=await api('/api/project');
  if(data.project.slug!==region.slug || state.project.slug!==region.slug)throw Error('Reopen the project before adding the drawing.');
  applyProjectState(data,{external:true});hooks.onChanged?.();
  return result.refs[key].id;
}
async function finishDraw() {
  const current=mode;if(!current?.anchor||!current.end)return;
  saving=true;
  await guard(async()=>{
    const basis={areas:state.areas,artworks:state.artworks};
    const response=await api('/api/areas/draw','POST',{parent:drawingReference(current),auto_parent:true,start:current.anchor,end:current.end,kind:'region'});
    const data=await latestSnapshot(response,basis,current.project);if(!data)return;
    const open=selectionCurrent(current.intent);mode=null;gesture=null;svg?.classList.remove('drawing-region');
    applyProjectState({...data,project:{...data.project,selected_area:response.created_area}},{select:'area',intent:current.intent});contents.clearSelection();
    await hooks.onChanged?.({open,createdRegion:true});
  });
  saving=false;render();
}
async function applyPlacement(response,basis,current,project,previewPieces=null) {
  const data=await latestSnapshot(response,basis,project);
  if(!data)return;
  // Keep only the old plan's ink transformed. The incoming document already
  // supplies the saved outline and handles at their final coordinates.
  if(previewPieces && data.document_version?.session===response.document_version?.session &&
      data.document_version?.revision===response.document_version?.revision) {
    pendingInk=null;
    gesture=null;
    applyProjectState(data,{preview:{previewPieces:{...state.previewPieces,
      ...Object.fromEntries(previewPieces.map(piece=>[piece.artwork,piece]))}}});
    // The saved handles and ink already agree. Release the gesture while timing runs.
    void hooks.onChanged?.();
    return;
  }
  if(current && !(current.kind==='move' && current.targetKind==='area') && gesture===current && state.plan===basis.plan &&
      data.document_version?.revision===response.document_version?.revision) {
    pendingInk={...current,plan:basis.plan};
  }
  gesture=null;
  applyProjectState(data);
  await hooks.onChanged?.();
}
export async function alignPaperToOrigin(area) {
  if (gesture || mode || saving || editingBlocked()) return;
  const delta=paperAlignmentDelta(area.quad,state.project.plotter_pose);
  gesture={kind:'move',targetKind:'area',id:area.id,base:area.quad,delta,project:state.project.slug};
  render();
  await finishMove();
}
// A released area can be grabbed again while its last translation is in flight.
// delta is the visible offset from base; each acknowledgement consumes only
// the displacement it actually saved.
async function saveAreaMoves(move){
  saving=move;
  move.pointer=null;
  try{
    const pending=[...submittedSketches].filter(entry=>entry.slug===move.project && follows(entry.piece.area,move.id));
    await Promise.all(pending.map(entry=>entry.saving));
    while(state.project?.slug===move.project && gesture===move && move.pointer===null && Math.hypot(...move.delta)>1e-8){
      const sent=[...move.delta],basis={areas:state.areas,artworks:state.artworks};
      const response=await api('/api/areas/'+move.id+'/translate','PUT',{delta:sent,base:move.base});
      const data=await latestSnapshot(response,basis,move.project);
      if(!data || gesture!==move)return;
      const savedQuad=response.areas.find(area=>area.id===move.id)?.quad;
      if(JSON.stringify(data.areas.find(area=>area.id===move.id)?.quad)!==JSON.stringify(savedQuad)){
        applyProjectState(data,{external:true});
        throw Error('The area changed in another edit. Drag again from its current position.');
      }
      move.base=savedQuad;
      move.delta=sub(move.delta,sent);
      if(move.start && move.pointer!==null)move.start=move.start.map((v,i)=>v+sent[i]);
      if(move.resumeOffset)move.resumeOffset=sub(move.resumeOffset,sent);
      applyProjectState(data,{external:true});
      void hooks.onChanged?.();
    }
  }catch(error){
    if(gesture===move)gesture=null;
    throw error;
  }finally{
    if(gesture===move && move.pointer===null)gesture=null;
    if(saving===move)saving=false;
    render();
  }
}
async function finishMove() {
  const current=gesture;if(!current||current.kind!=='move')return;
  if(current.project!==state.project?.slug||editingBlocked()){gesture=null;render();return;}
  if(Math.hypot(...current.delta)<1e-8){gesture=null;render();return;}
  if(current.targetKind==='area'){await guard(()=>saveAreaMoves(current));return;}
  saving=current;
  await guard(async()=>{
    // Keep the drag live while the child is attached at the original coordinates.
    const parents=current.targetKind==='group'?current.value.areas:[];
    const pending=[...submittedSketches].filter(entry=>entry.slug===current.project && entry.saving &&
      parents.some(id=>follows(entry.piece.area,id)));
    if(pending.length){
      await Promise.all(pending.map(entry=>entry.saving));
      if(state.project?.slug!==current.project)return;
      if(current.targetKind==='group')current.version=state.documentVersion;
    }
    const basis={areas:state.areas,artworks:state.artworks,plan:state.plan};
    let response;
    if(current.targetKind==='group')response=await transformGroup(current);
    else {
      const art=state.artworks.find(a=>a.id===current.id);
      if(art?.area!==current.parent || JSON.stringify(art.canvas_frame??null)!==JSON.stringify(current.frame) ||
          JSON.stringify(areaById(current.parent)?.quad || (art?.root_placed?corners([0,0,1,1]):null))!==JSON.stringify(current.base)) {
        throw new Error('The drawing placement changed. Drag again.');
      }
      const frame=current.frame || [[0,0],[1,0],[1,1],[0,1]];
      const moved=frame.map(uv=>{
        const p=map(current.base,...uv);
        const to=p.map((v,i)=>v+current.delta[i]);
        const next=inverse(current.base,to);
        if(!next || Math.hypot(...sub(map(current.base,...next),to))>1e-6)
          throw new Error('This position falls outside the usable region mapping.');
        return next;
      });
      response=await api(`/api/artwork/${current.id}/placement`,'PUT',{canvas_frame:moved});
    }
    // Publish this drawing's translated preview when the placement is acknowledged.
    // Subsequent drags can use it while the full, clipped plot plan is recalculated.
    const piece=current.targetKind==='art' && editingPieces().find(p=>p.artwork===current.id);
    const shift=p=>p.map((v,i)=>v+current.delta[i]);
    const preview=piece && basis.plan===state.plan && basis.artworks===state.artworks ? [{
      ...piece,polylines:piece.polylines.map(line=>line.map(shift)),
      effect_quad:piece.effect_quad?.map(shift),
      placement_bounds:piece.placement_bounds?.map((v,i)=>v+current.delta[i%2]),
    }] : null;
    await applyPlacement(response,basis,current,current.project,preview);
  });
  gesture=null;saving=false;render();
}
// Apply all frames in one revision-checked composition edit. Coupled children
// inherit their parent's transform; detached children still need their own.
async function transformGroup(edit){
  const url='/api/projects/'+encodeURIComponent(edit.project)+'/composition';
  const snapshot=await api(url);
  if(!snapshot.active || snapshot.document_version?.session!==edit.version?.session ||
      snapshot.document_version.revision!==edit.version?.revision)
    throw Error('The composition changed. Try the selection edit again.');
  const {areas,artworks}=edit.value;
  const inherited=id=>areas.some(parent=>follows(id,parent));
  const transform=p=>edit.kind==='rotate'?rotatePoint(p,edit):edit.kind==='move'?p.map((v,i)=>v+edit.delta[i]):resizedPoint(p,edit);
  const bind=id=>{
    const known=Object.entries(snapshot.refs).find(([,ref])=>ref.id===id);
    let key=known?.[0] || 'canvas-'+id;
    while(!known && snapshot.refs[key])key+='-';
    return {key,existing_id:id};
  };
  const manifest={base_revision:snapshot.revision,areas:[],elements:[]};
  for(const id of areas){
    const region=areaById(id);
    if(edit.kind==='resize' && region?.kind!=='region' && !region?.reference_photo)throw Error('Paper size is fixed.');
    if(region.coupled && inherited(region.parent))continue;
    manifest.areas.push({...bind(id),quad:region.quad.map(transform)});
  }
  for(const id of artworks){
    const art=state.artworks.find(a=>a.id===id);
    if(inherited(art.area))continue;
    const q=areaById(art.area)?.quad || (art.root_placed?corners([0,0,1,1]):null);
    if(!q)throw Error("Place the drawing before moving it.");
    const old=art.canvas_frame?art.canvas_frame.map(uv=>map(q,...uv)):q;
    const frame=old.map(p=>{
      const next=transform(p),uv=inverse(q,next);
      if(!uv || Math.hypot(...sub(map(q,...uv),next))>1e-6)
        throw Error('This edit falls outside the usable region mapping.');
      return uv;
    });
    manifest.elements.push({...bind(id),placement:{canvas_frame:frame}});
  }
  await api(url+'/apply','POST',manifest);
  return api('/api/project');
}

async function finishResize(reset=false) {
  const current=reset?resizeTarget():gesture;
  if(!current||(!reset && !['resize','rotate'].includes(current.kind)))return;
  if(!reset&&(current.project!==state.project?.slug||editingBlocked())){gesture=null;render();return;}
  if(!reset && (current.kind==='rotate'?Math.abs(current.angle)<1e-7:current.scale.every(v=>Math.abs(v-1)<1e-8))){gesture=null;render();return;}
  const project=state.project?.slug;
  saving=true;
  await guard(async()=>{
    const basis={areas:state.areas,artworks:state.artworks,plan:state.plan};
    const kind=reset?current.kind:current.targetKind;
    if(current.kind==='rotate')hooks.onRotationCommit?.();
    const targets=kind==='group' ? current.value : {
      areas:kind==='area'?[current.id]:[], artworks:kind==='art'?[current.id]:[],
    };
    const orientedResize=!reset && current.kind==='resize' && current.axes;
    const response=kind==='group'||current.kind==='rotate'||orientedResize
      ?await transformGroup({...current,value:targets}):await api(`/api/${kind==='area'?'areas':'artwork'}/${current.id}/resize`,'PUT',
      reset?{reset:true}:{scale:current.scale,anchor:current.anchor,base:current.base});
    let preview=null;
    try {
      preview=await api('/api/preview/resize','POST',{areas:targets.areas,artworks:targets.artworks,
        document_version:response.document_version});
    } catch {
      // The resize is saved. A concurrent edit or unavailable preview uses the full plan.
    }
    await applyPlacement(response,basis,reset?null:current,project,preview?.pieces);
  });
  gesture=null;saving=false;render();
}
function resetContacts() {
  clearTimeout(hold);
  press=null; multi=false;
  if (!saving) gesture=null;
  releasePointers();
  if (mode) { mode.anchor=null; mode.end=null; }
  render();
}
function labelAtPress(event) {
  const direct=event.target.closest('#canvas-names button[data-key]');
  if(direct || event.pointerType!=='touch' || (mode && !mode.source) || !event.isPrimary)return direct;
  if(event.target.closest('[data-area-move],[data-resize-corner],[data-group-move],[data-align-plotter],[role="button"]:not([data-artwork])'))return null;

  const names=$('canvas-names'), clip=names.getBoundingClientRect();
  if(!clip.width || !clip.height)return null;
  const labels=names.querySelectorAll('button[data-key]');
  const previous=!state.scriptTrace && !additivePick(event) && !mode && !document.body.dataset.bindingLabels && document.body.dataset.selecting!=='true' && stage.previousMoveKey(event);
  if(previous){
    const original=[...labels].find(label=>label.dataset.key===previous);
    if(original)return original;
  }
  const {clientX:x,clientY:y}=event;
  let nearest=null, best=Infinity;
  for(const label of labels){
    const r=label.getBoundingClientRect();
    if(!r.width || !r.height || r.right<=clip.left || r.left>=clip.right ||
       r.bottom<=clip.top || r.top>=clip.bottom)continue;
    const {ux,uy,zoom}=labelAxes.get(label.parentElement);
    const cx=x-(r.left+r.right)/2, cy=y-(r.top+r.bottom)/2;
    const width=label.offsetWidth*zoom, height=label.offsetHeight*zoom;
    const dx=Math.max(0,Math.abs(cx*ux+cy*uy)-width/2);
    const dy=Math.max(0,Math.abs(cy*ux-cx*uy)-height/2);
    if(dx>Math.max(0,(44-width)/2) || dy>Math.max(0,(44-height)/2))continue;
    const distance=dx*dx+dy*dy;
    if(distance<=best){nearest=label;best=distance;}
  }
  return nearest;
}

export function attach(node,onPick) {
  svg=node;pick=onPick;gesture=null;clearTimeout(hold);pointers.clear();multi=false;
  // Browsers disagree on whether contextmenu fires on press or release.
  // Resolve a stationary secondary click on release so a drag can always pan.
  let secondary=null;
  node.addEventListener('contextmenu',e=>{e.preventDefault();});
  node.addEventListener('pointerdown',e=>{
    if(e.button===2)secondary={id:e.pointerId,x:e.clientX,y:e.clientY,target:hit(e.target),moved:false};
  },true);
  node.addEventListener('pointermove',e=>{
    if(secondary?.id===e.pointerId && Math.hypot(e.clientX-secondary.x,e.clientY-secondary.y)>5)secondary.moved=true;
  },true);
  node.addEventListener('pointercancel',()=>{secondary=null;},true);
  node.addEventListener('pointerup',e=>{
    if(e.button!==2 || secondary?.id!==e.pointerId)return;
    const press=secondary;secondary=null;
    if(!press.moved && !editingBlocked() && !mode && !document.body.dataset.alignPhase)actions(press.target,node);
  },true);
  const pointerDown=e=>{
    if(document.body.dataset.alignPhase)return;
    const label=labelAtPress(e);
    if((label ? plotLocks(...label.dataset.key.split(':')) : editingBlocked())||e.button!==0)return;
    if(saving?.targetKind==='area' && gesture===saving && e.isPrimary && saving.pointer===null &&
       (e.target.closest('[data-area-move]')?.dataset.areaMove===saving.id || label?.dataset.key==='area:'+saving.id)){
      if(label && e.pointerType==='touch' && !stage.consumeMoveTap(e,label.dataset.key)){
        e.preventDefault();e.stopImmediatePropagation();stage.panFromMoveControl(e,label.dataset.key,()=>selectCanvasItem(label.dataset.key.slice(5),'area'));return;
      }
      e.preventDefault();e.stopImmediatePropagation();node.setPointerCapture(e.pointerId);
      saving.pointer=e.pointerId;saving.resumeOffset=[...saving.delta];saving.start=sub(point(e),saving.delta);
      pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,type:e.pointerType});ignoreClick=true;
      return;
    }
    if(saving){
      // Keep placement writes serialized, but give a new tap its own click
      // origin while the previous drag's save or plot estimate is pending.
      multi=!e.isPrimary;
      ignoreClick=multi;
      press={x:e.clientX,y:e.clientY,target:hit(e.target),type:e.pointerType};
      return;
    }
    if(e.pointerType==='touch' && e.isPrimary && pointers.size) resetContacts();
    if(!pointers.size){multi=false;ignoreClick=false;}pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,type:e.pointerType});
    if(e.pointerType==='touch' && [...pointers.values()].filter(p=>p.type==='touch').length>1){
      multi=true;clearTimeout(hold);
      if(mode||gesture||label) {
        e.preventDefault();
        e.stopImmediatePropagation();
        gesture=null;
        ignoreClick=true;
        if(mode){mode.anchor=null;mode.end=null;}
        stage.startPinch([...pointers].filter(([,p])=>p.type==='touch'));
        render();
      }
      return;
    }
    if(mode?.source){
      e.preventDefault();e.stopImmediatePropagation();node.setPointerCapture(e.pointerId);ignoreClick=true;
      mode.anchor=mode.end=point(e);mode.quad=null;
      gesture={kind:'place',pointer:e.pointerId,start:[e.clientX,e.clientY],label:label?.dataset.key};
      return;
    }
    const target=resizeTarget();
    press={x:e.clientX,y:e.clientY,target:hit(e.target),type:e.pointerType};
    const additive=additivePick(e);
    const pickKey=label?.dataset.key || ((additive || state.scriptTrace) && press.target && !e.target.closest('[data-area-move],[data-group-move],[data-resize-corner],[data-rotate-id]')
      ? press.target.kind+':'+press.target.id : null);
    if(pickKey && !mode && (pickKey.startsWith('program:') || state.scriptTrace || document.body.dataset.elementCapture || document.body.dataset.variableGraph || document.body.dataset.scriptPick || additive || document.body.dataset.selecting==='true' || document.body.dataset.bindingLabels)){
      e.preventDefault();e.stopImmediatePropagation();node.setPointerCapture(e.pointerId);
      gesture={kind:'group-label',key:pickKey,additive,pointer:e.pointerId,start:[e.clientX,e.clientY]};
      ignoreClick=true;return;
    }
    if(label && e.pointerType==='touch' && !mode){
      const key=label.dataset.key;
      if(!stage.consumeMoveTap(e,key)){
        ignoreClick=true;
        e.preventDefault();e.stopImmediatePropagation();
        const [kind,id]=key.split(':');
        stage.panFromMoveControl(e,key,()=>selectCanvasItem(id,kind));
        return;
      }
    }
    // Camera gestures keep the action strip anchored to the selected item.
    if(labelActions && (label || mode || e.target.closest('[data-area-move],[data-resize-corner],[data-group-move]'))){
      labelActions=null;
      render();
    }
    if(e.target.closest('[data-group-move]')){
      const frame=groupTarget();
      if(!frame)return;
      e.preventDefault();e.stopImmediatePropagation();node.setPointerCapture(e.pointerId);ignoreClick=true;
      gesture={...frame,kind:'move',targetKind:'group',pointer:e.pointerId,start:point(e),delta:[0,0],
        project:state.project.slug,version:state.documentVersion};
      render();return;
    }
    if(e.target.closest('[data-rotate-id]')){
      const rot=rotationTarget(target);
      if(!rot)return;
      e.preventDefault();e.stopImmediatePropagation();
      rotationStart(rot);gesture.pointer=e.pointerId;gesture.pressPoint=[e.clientX,e.clientY];gesture.startAngle=bearing(point(e),gesture.anchor);
      node.setPointerCapture(e.pointerId);render();return;
    }
    const corner=e.target.closest('[data-resize-corner]');
    if(corner&&target) {
      e.preventDefault();e.stopImmediatePropagation();
      const index=Number(corner.dataset.resizeCorner);
      resizeStart(target,'corner',{pointer:e.pointerId,corner:index,offset:sub(turn(point(e),target.axes),corners(target.box)[index])});
      node.setPointerCapture(e.pointerId);render();return;
    }
    const move=e.target.closest('[data-area-move]');
    if(mode||move||label) {
      e.preventDefault();e.stopImmediatePropagation();node.setPointerCapture(e.pointerId);ignoreClick=true;
      if(move||label) {
        const [kind,id]=label ? label.dataset.key.split(':') : ['area',move.dataset.areaMove];
        const drawing=kind==='art' && state.artworks.find(a=>a.id===id);
        const area=areaById(drawing?drawing.area:id) || (drawing?.root_placed?{id:null,quad:corners([0,0,1,1])}:null);
        if(!area?.quad)return;
        gesture={kind:'move',targetKind:kind,pointer:e.pointerId,id,base:area.quad.map(p=>[...p]),
          parent:area.id,frame:drawing?.canvas_frame??null,start:point(e),delta:[0,0],awaitingLabelDrag:!!label,project:state.project?.slug};
        if(!label && e.pointerType==='touch')hold=setTimeout(()=>{
          gesture=null;ignoreClick=true;render();
          if(node.hasPointerCapture(e.pointerId))node.releasePointerCapture(e.pointerId);
          actions({kind,id},node);
        },550);
      }else {
        const second=!!mode.anchor;if(!mode.anchor)mode.anchor=point(e);mode.end=point(e);gesture={kind:'draw',pointer:e.pointerId,second,start:[e.clientX,e.clientY]};
      }
      render();return;
    }
    if(e.pointerType==='touch'&&press.target) {
      const target=press.target;hold=setTimeout(()=>{stage.cancelGesture();ignoreClick=true;actions(target,node);},550);
    }
  };
  node.addEventListener('pointerdown',pointerDown,true);
  // The labels are HTML siblings of the SVG. Capture on the SVG so movement,
  // release, cancellation and a second finger follow the canvas gesture path.
  $('canvas-names').onpointerdown=pointerDown;
  const pointerMove=e=>{
    if(pointers.has(e.pointerId))pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,type:e.pointerType});
    if(press&&Math.hypot(e.clientX-press.x,e.clientY-press.y)>6)clearTimeout(hold);
    if(gesture?.kind==='rotate' && !saving && gesture.pointer===e.pointerId){
      e.preventDefault();e.stopImmediatePropagation();
      if(!gesture.dragged && Math.hypot(e.clientX-gesture.pressPoint[0],e.clientY-gesture.pressPoint[1])<=5)return;
      gesture.dragged=true;
      gesture.angle=bearing(point(e),gesture.anchor)-gesture.startAngle;render();return;
    }
    if(resizing()&&!saving) {
      e.preventDefault();e.stopImmediatePropagation();
      if(gesture.input==='corner'&&gesture.pointer===e.pointerId)Object.assign(gesture,cornerResize(gesture.box,gesture.corner,sub(turn(point(e),gesture.axes),gesture.offset),e.shiftKey!==keepRatio(gesture)));
      render();return;
    }
    if((saving && !(saving===gesture && saving.targetKind==='area')) || (gesture&&gesture.pointer!==e.pointerId))return;
    if(gesture?.kind==='move') {
      if(gesture.awaitingLabelDrag && Math.hypot(e.clientX-press.x,e.clientY-press.y)<=6)return;
      if(!gesture.moved && Math.hypot(...sub(point(e),gesture.start))>1e-8){gesture.moved=true;selectionIntent();}
      gesture.awaitingLabelDrag=false;
      gesture.delta=sub(point(e),gesture.start);
      render();
    }
    else if(gesture?.kind==='place'){
      const [x,y]=gesture.start;
      mode.quad=corners(bounds([[x,y],[e.clientX,e.clientY]])).map(p=>stage.toUnits(...p));
      render();
    }
    else if(mode?.anchor) {mode.end=point(e);render();}
  };
  const pointerUp=e=>{
    clearTimeout(hold);
    if((resizing()||gesture?.kind==='rotate')&&!saving&&gesture.pointer===e.pointerId) {
      e.preventDefault();e.stopImmediatePropagation();
      if(gesture.kind==='rotate' && !gesture.dragged) {
        const rot=rotationTarget(resizeTarget());
        gesture=null;releasePointers();render();
        openRotationActions(rot,node.querySelector('[data-rotate-id]'));
      } else {releasePointers();finishResize();}
      return;
    }
    pointers.delete(e.pointerId);
    if(saving && saving===gesture && saving.targetKind==='area' && saving.pointer===e.pointerId){
      e.preventDefault();e.stopImmediatePropagation();saving.pointer=null;delete saving.resumeOffset;
      if(node.hasPointerCapture(e.pointerId))node.releasePointerCapture(e.pointerId);
      return;
    }
    if(!gesture||saving||gesture.pointer!==e.pointerId)return;
    e.preventDefault();e.stopImmediatePropagation();if(node.hasPointerCapture(e.pointerId))node.releasePointerCapture(e.pointerId);
    if(gesture.kind==='group-label'){
      const {key,start,additive}=gesture;gesture=null;
      if(Math.hypot(e.clientX-start[0],e.clientY-start[1])<=6)activateGroupLabel(...key.split(':'),additive);
      return;
    }
    if(gesture.kind==='place'){
      const {start,label}=gesture,current=mode;
      gesture=null;current.anchor=current.end=null;current.quad=null;
      if(Math.hypot(e.clientX-start[0],e.clientY-start[1])<=6){
        const area=label?.startsWith('area:')?areaById(label.slice(5)):smallestContainer([point(e)],state.areas);
        if(area){dismissPlacementClick=true;cancel();hooks.onDrawingTarget(current.source,area.id);}
      }else{
        const quad=corners(bounds([start,[e.clientX,e.clientY]])).map(p=>stage.toUnits(...p));
        if(Math.min(Math.abs(e.clientX-start[0]),Math.abs(e.clientY-start[1]))>=3)placeInNewRegion(current,quad);
      }
      render();return;
    }
    if(gesture.awaitingLabelDrag) {
      const {targetKind,id}=gesture;
      gesture=null;
      stage.selectAfterTap(e,()=>selectCanvasItem(id,targetKind),true);
    } else if(gesture.kind==='move')finishMove();
    else {const done=gesture.second||Math.hypot(e.clientX-gesture.start[0],e.clientY-gesture.start[1])>6;mode.end=point(e);gesture=null;if(done)finishDraw();}
  };
  node.addEventListener('pointermove',pointerMove,true);
  node.addEventListener('pointerup',pointerUp,true);
  // WebKit may send a quick release to the label before SVG capture takes effect.
  $('canvas-names').onpointermove=pointerMove;
  $('canvas-names').onpointerup=pointerUp;
  const cancelContact=e=>{
    if(!pointers.delete(e.pointerId) && gesture?.pointer!==e.pointerId)return;
    clearTimeout(hold);
    if(saving && gesture===saving && saving.targetKind==='area' && saving.pointer===e.pointerId){
      saving.delta=saving.resumeOffset || saving.delta;saving.pointer=null;delete saving.resumeOffset;render();return;
    }
    if(!saving && gesture?.pointer===e.pointerId) {
      gesture=null;ignoreClick=true;
      if(mode){mode.anchor=null;mode.end=null;}
      render();
    }
  };
  $('canvas-names').onpointercancel=cancelContact;
  node.addEventListener('pointercancel',cancelContact,true);
  node.addEventListener('lostpointercapture',e=>{
    if(e.target===node && !node.hasPointerCapture(e.pointerId))cancelContact(e);
  });
  node.addEventListener('keydown',e=>{
    const handle=e.target.closest('[data-rotate-id]');
    if(handle && !saving && !gesture && ['Enter',' '].includes(e.key)){
      e.preventDefault();e.stopImmediatePropagation();openRotationActions(rotationTarget(resizeTarget()),handle);return;
    }
    if(e.target.closest('[data-rotate-id]') && !saving && !gesture && ['ArrowLeft','ArrowRight'].includes(e.key)){
      const rot=rotationTarget(resizeTarget());
      if(!rot)return;
      e.preventDefault();e.stopImmediatePropagation();
      rotationStart(rot);gesture.angle=(e.key==='ArrowLeft'?-1:1)*Math.PI/180;
      finishResize().then(()=>node.querySelector('[data-rotate-id]')?.focus({preventScroll:true}));
      return;
    }
    const corner=e.target.closest('[data-resize-corner]');
    if(!corner||saving||gesture||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;
    const target=resizeTarget();if(!target)return;e.preventDefault();e.stopImmediatePropagation();
    const index=Number(corner.dataset.resizeCorner),p=worldCorners(target)[index],m=node.querySelector('.stage-scene').getScreenCTM();
    const screen=new DOMPoint(...p).matrixTransform(m),delta=e.altKey?1:10;
    const end=stage.toUnits(screen.x+(e.key==='ArrowLeft'?-delta:e.key==='ArrowRight'?delta:0),screen.y+(e.key==='ArrowUp'?-delta:e.key==='ArrowDown'?delta:0));
    resizeStart(target,'keyboard');Object.assign(gesture,cornerResize(target.box,index,turn(end,target.axes),e.shiftKey!==keepRatio(gesture)));render();
    finishResize().then(()=>{
      const current=resizeTarget();
      if(current?.id===target.id&&current.kind===target.kind)
        node.querySelector(`[data-resize-kind="${target.kind}"][data-resize-id="${target.id}"][data-resize-corner="${index}"]`)?.focus({preventScroll:true});
    });
  },true);
  node.addEventListener('click',e=>{
    if(ignoreClick){ignoreClick=false;e.preventDefault();e.stopImmediatePropagation();return;}
    if(multi||(e.detail!==0&&press&&Math.hypot(e.clientX-press.x,e.clientY-press.y)>6))return;
    if((additivePick(e)||document.body.dataset.selecting==='true')&&press&&Math.hypot(e.clientX-press.x,e.clientY-press.y)<=6) {
      const target=press.target;
      e.preventDefault();e.stopImmediatePropagation();
      const additive=additivePick(e);
      stage.selectAfterTap(e,()=>{
        if(!target){
          if(marqueeProject && !additive){
            marqueeProject=null;
            $('btn-selection-cancel').click();pick?.(null,null);render();
          }
          return;
        }
        activateGroupLabel(target.kind,target.id,additive);
      });
    }else if(!additivePick(e) && (press?.type!=='touch' || contents.getSelection().groups.length))contents.clearSelection();
  },true);
}
export function closeAddMenu() {
  $('canvas-add-options').hidden=true;
  $('btn-canvas-add').setAttribute('aria-expanded','false');
}
export function wire(options={}) {
  hooks=options;
  // A touch release can open the importer before its compatibility click lands.
  window.addEventListener('pointerdown',()=>{dismissPlacementClick=false;},true);
  window.addEventListener('click',e=>{
    if(dismissPlacementClick && e.detail){dismissPlacementClick=false;e.preventDefault();e.stopImmediatePropagation();}
  },true);
  // Labels and center handles use pointer events. Suppress WebKit's parallel
  // native touch gesture, including when the touch lands in the label margin.
  $('preview-wrap').addEventListener('touchstart',event=>{
    if(!event.cancelable || event.touches.length!==1 || stage.stageName()!=='machine')return;
    const target=event.target;
    if(!target.closest('#canvas-names, #preview svg'))return;
    const touch=event.touches[0];
    if(target.closest('.canvas-move-handle') || (!saving && gesture?.kind==='move') ||
       labelAtPress({target,clientX:touch.clientX,clientY:touch.clientY,pointerType:'touch',isPrimary:true})){
      event.preventDefault();
    }
  },{capture:true,passive:false});
  $('preview-wrap').addEventListener('selectstart',event=>{
    if(event.target.closest?.('#canvas-names,.canvas-move-handle,.canvas-rotate-handle'))event.preventDefault();
  });
  for (const button of document.querySelectorAll('[data-selection-icon]')) {
    const glyph=icon(button.dataset.selectionIcon);
    glyph.setAttribute('aria-hidden','true');
    button.replaceChildren(glyph);
  }
  for(const button of document.querySelectorAll('[data-selection-icon="exportSvg"]')){
    button.onclick=()=>guard(()=>hooks.exportDrawings(selection().artworks));
  }
  $('btn-canvas-duplicate').onclick=async()=>{
    const kind=state.canvasFocus;
    const item=kind==='area'?selectedArea():kind==='art'?selectedArtwork():null;
    if (!item) return;
    await contents.duplicateSelection({
      areas:kind==='area'?[item.id]:[], artworks:kind==='art'?[item.id]:[],
    },{asGroup:false});
  };
  $('btn-group-eye').onclick=()=>contents.toggleVisibility(contents.getSelection());
  $('btn-canvas-eye').onclick=()=>contents.toggleVisibility(selection());
  $('btn-group-delete').onclick=()=>contents.deleteSelection(undefined,{finishSelection:true});
  $('btn-group-duplicate').onclick=()=>contents.duplicateSelection(contents.getSelection());
  contents.subscribeSelection(value=>{
    if(!value.areas.length && !value.artworks.length && !value.groups.length){marqueeProject=null;}
  });
  $('canvas-selection-label').onchange=e=>{
    const [kind,id]=e.target.value.split(':');
    selectCanvasItem(id,kind,{keepInspector:true});
  };
  $('btn-canvas-delete').onclick=()=>contents.deleteSelection(selection(),{finishSelection:true});
  for (const type of ['blur','pagehide']) window.addEventListener(type,resetContacts);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)resetContacts();});
  $('btn-resize-ratio').onclick=()=>{
    const key=photoResizeKey(resizeTarget());
    if(key){if(unlockedPhotos.has(key))unlockedPhotos.delete(key);else unlockedPhotos.add(key);render();return;}
    proportional=!proportional;
    try {localStorage.setItem('poiesis.resize-proportions',String(proportional));} catch { /* optional preference */ }
    render();
  };
  $('btn-resize-reset').onclick=()=>finishResize(true);
  const add=$('btn-canvas-add');
  add.onclick=()=>{
    if(mode){cancel();return;}
    const menu=$('canvas-add-options');
    menu.hidden=!menu.hidden;
    add.setAttribute('aria-expanded',String(!menu.hidden));
    if(!menu.hidden){
      const anchor=add.getBoundingClientRect(),viewport=$('preview-wrap').getBoundingClientRect();
      const left=Math.max(viewport.left,Math.min(anchor.left,viewport.right-menu.offsetWidth));
      menu.style.left=(left-anchor.left)+'px';
      $('btn-canvas-page').focus({preventScroll:true});
    }
  };
  for(const button of $('canvas-add-options').querySelectorAll('[data-place-source]')){
    button.onclick=()=>{closeAddMenu();beginRegion(button.dataset.placeSource);};
  }
  $('btn-canvas-page').addEventListener('click',closeAddMenu);
  $('btn-region-draw').onclick=()=>{closeAddMenu();beginRegion();add.focus({preventScroll:true});};
  $('btn-canvas-actions').onclick=()=>{ $('view-options').open=false;actions(null,$('btn-canvas-actions')); };
  $('btn-canvas-multi').onclick=()=>{
    $('view-options').open=false;
    $(document.body.dataset.selecting==='true'?'btn-selection-cancel':'btn-art-select').click();render();
  };
  contents.subscribeSelection(render);
  // Modal handoffs can release capture before the finger lifts, so its release
  // may target the dialog instead of the canvas. Never retain that pointer ID.
  for(const type of ['pointerup','pointercancel'])window.addEventListener(type,e=>{
    if(!svg?.contains(e.target))pointers.delete(e.pointerId);clearTimeout(hold);
  },true);
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.target.closest('input,select,textarea,[contenteditable=true]')||document.querySelector('dialog[open],.sheet.show,#modal.show'))return;
    if(e.key==='Escape'&&(mode||gesture)){e.preventDefault();e.stopImmediatePropagation();cancel();return;}
    if(editingBlocked())return;
    const value=selection();if(!value.areas.length&&!value.artworks.length&&!value.groups?.length)return;
    if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();contents.deleteSelection(groupTarget()?undefined:value,{finishSelection:true});}
    else if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='d'){e.preventDefault();contents.duplicateSelection(value);}
  },true);
}
