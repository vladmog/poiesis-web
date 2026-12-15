import {fitMotion} from './fit-motion.js';
import {CONTENT_FIT_MARGIN} from './navigation-gestures.js';
import {positionPanels} from './parameter-groups.js';
import {startsInHomeIndicator,trackpadFrames,DOUBLE_TAP_RADIUS,tapWindow,tapSlop,secondDragKind,ZOOM_DOUBLING_DISTANCE} from './navigation-gestures.js';
// #preview has one owner at a time.
//
// There used to be two views arbitrating with a single boolean, and the
// once-a-second status poll had to be taught not to rebuild the pane from under
// a drag. With a third view that stops scaling, so the pane is a stage: exactly
// one view is mounted, and only the mounted one is ever asked to redraw.
//
// The pan and zoom live here rather than in any one view because none of it is
// about what is being looked at - it is about looking. Scale comes from the
// CTM, so it is exact whatever the letterboxing, device pixel ratio or CSS
// scaling happen to be.

import { $, el } from './api.js';
import { panCorrection } from './camera-bounds.js';
import { updateSvgChildren } from './svg-update.js';

const VIEW_PAD = 0.15;    // room to drag corners outside the art, i.e. add margin

let current = null;       // { name, unmount, render }
let svg = null;
let scene = null;         // unmodified drawing coordinates inside the rotated view
let rotation = 0;
let view = { x: 0, y: 0, w: 1, h: 1 };
let box = [0, 0, 1, 1];   // what the content occupies, for fitting and limits
const portraitViewport = window.matchMedia('(orientation: portrait)');
let fitTarget = null;     // Resolve the fitted bounds again when the device turns.
const flight=fitMotion();
let lastFitView = null;
let physicalSize = false;
export const atPhysicalSize = () => physicalSize;
let screenCamera = null;  // machine/crop inches mapped onto CSS screen pixels
let machineCamera = null; // retained while the crop editor uses its own coordinates
let onChange = null;
let marqueeTools = null;
let panGeometry = null;   // current paper/crop geometry, independent of Fit bounds
let drag = null;
let gesturing = false;
let lastScale = 1;
let cameraListeners = null;
const trackpad=trackpadFrames(({x,y,factor,dx,dy})=>{
  moveCamera(x,y,factor,dx,dy);
},(dx,dy)=>{
  if(!screenCamera || !svg)return false;
  fitTarget=null;
  view.x-=dx*screenCamera.units;view.y-=dy*screenCamera.units;
  svg.setAttribute('viewBox',`${view.x} ${view.y} ${view.w} ${view.h}`);
  return true;
},()=>{
  constrainPan();positionPanels();changed(true);
});

const touches = new Map();
let lastCanvasTap = null;
function isSecondTap(ev) {
  return ev.pointerType==='touch' && lastCanvasTap && (lastCanvasTap.moveKey || marqueeTools?.enabled()) &&
    ev.timeStamp-lastCanvasTap.time<=tapWindow(lastCanvasTap.moveKey) &&
    Math.hypot(ev.clientX-lastCanvasTap.x,ev.clientY-lastCanvasTap.y)<=DOUBLE_TAP_RADIUS;
}
// The second fingertip can land beyond the edge of the first label's hit box.
export function previousMoveKey(ev) {
  return isSecondTap(ev) ? lastCanvasTap.moveKey : null;
}
let tapTimer=null;
function discardTap() {
  clearTimeout(tapTimer);
  tapTimer=null;
  lastCanvasTap=null;
}
function rememberTap(ev,moveKey=null) {
  discardTap();
  lastCanvasTap={time:ev.timeStamp,x:ev.clientX,y:ev.clientY,moveKey};
}
// Labels own their pointer capture but participate in the same canvas gesture.
export function selectAfterTap(ev,select,label=false) {
  if(label && ev.pointerType==='touch' && marqueeTools?.enabled())rememberTap(ev);
  if(!lastCanvasTap || ev.detail===0 && ev.type==='click') {select();return;}
  const tap=lastCanvasTap;
  clearTimeout(tapTimer);
  tapTimer=setTimeout(()=>{
    if(lastCanvasTap!==tap)return;
    discardTap();
    select();
  },Math.max(0,tapWindow(tap.moveKey)-(performance.now()-tap.time)));
}
const touchPair = () => {
  const [a,b] = [...touches.values()];
  return { center:[(a[0]+b[0])/2,(a[1]+b[1])/2], distance:Math.max(1,Math.hypot(a[0]-b[0],a[1]-b[1])) };
};

export const stageName = () => (current ? current.name : null);
export const stageSvg = () => svg;
export const viewRotation = () => rotation;

/** A context menu or editing tool can take over an in-progress camera gesture. */
export function cancelGesture() {
  flight.stop();
  trackpad.cancel();
  if(drag) {
    drag.rectangle?.remove();
    for(const type of ['pointermove','pointerup','pointercancel'])drag.target.removeEventListener(type,type==='pointermove'?onMove:endDrag);
    const ids = new Set([...touches.keys(), drag.pointerId]);
    for (const id of ids) if (id != null && drag.target.hasPointerCapture(id)) drag.target.releasePointerCapture(id);
  }
  drag=null;touches.clear();gesturing=false;discardTap();
}

/** Replace drawing geometry without replacing its view transform. */
export function replaceContent(content) {
  if (!scene) return;
  const controls = scene.querySelector(':scope > .canvas-manipulation, :scope > .effect-grid');
  updateSvgChildren(scene, content, controls);
}

/** Turn the camera only. No paper, artwork or machine coordinates change. */
export function rotateView() {
  rotation = (rotation + 90) % 360;
  fitView();
}

export function setViewAngle(angle) {
  flight.stop();
  if (!scene || !Number.isFinite(angle)) return;
  trackpad.flush();
  const next = ((angle % 360) + 360) % 360;
  const center = new DOMPoint(view.x + view.w/2, view.y + view.h/2)
    .matrixTransform(new DOMMatrix().rotate(next - rotation));
  rotation = next;
  fitTarget = null;
  view = {...view, x:center.x-view.w/2, y:center.y-view.h/2};
  applyView(false);
  changed();
}

export function mount(name, node, opts = {}) {
  cameraListeners?.abort();
  cancelGesture();
  if (stageName() === 'machine') machineCamera = screenCamera;
  screenCamera = null;
  physicalSize = false;
  fitTarget = null;
  if (current && current.unmount) current.unmount();
  current = { name, unmount: opts.unmount, render: opts.render };
  $('preview').replaceChildren(node);
}

export function unmount() {
  cameraListeners?.abort();
  cancelGesture();
  if (stageName() === 'machine') machineCamera = screenCamera;
  screenCamera = null;
  physicalSize = false;
  fitTarget = null;
  if (current && current.unmount) current.unmount();
  current = null;
  svg = null;
  scene = null;
  drag = null;
  touches.clear();
  onChange = null;
  panGeometry = null;
}

/** Redraw whatever is mounted. Views that do not need it simply have no render. */
export function render() {
  if (current && current.render) current.render();
}

// --- the view box -----------------------------------------------------------

export function scale() {
  const m = scene && scene.getScreenCTM();
  return m ? 1 / Math.hypot(m.a, m.b) : 1;
}

function pointIn(node, clientX, clientY) {
  const m = node && node.getScreenCTM();
  if (!m) return [0, 0];
  const p = new DOMPoint(clientX, clientY).matrixTransform(m.inverse());
  return [p.x, p.y];
}

export function toUnits(clientX, clientY) {
  return pointIn(scene, clientX, clientY);
}

/** Center of the drawing viewport in document inches, even from Contents. */
export function canvasCenter() {
  trackpad.flush();
  const active = stageName() === 'machine';
  const box = active ? view : machineCamera?.view;
  if (!box) return null;
  const angle = active ? rotation : machineCamera.rotation;
  const center = new DOMPoint(box.x + box.w / 2, box.y + box.h / 2);
  const point = center.matrixTransform(new DOMMatrix().rotate(-angle));
  return [point.x, point.y];
}

function constrainPan() {
  if(!svg||!scene||drag?.kind==='item')return;
  const viewport=svg.getBoundingClientRect(),m=scene.getScreenCTM();
  if(!viewport.width||!viewport.height||!m)return;
  const k=1/Math.hypot(m.a,m.b);if(!Number.isFinite(k)||k<=0)return;
  const [left,top,right,bottom]=box;
  const polygons=panGeometry?panGeometry():[[[left,top],[right,top],[right,bottom],[left,bottom]]];
  const screenPolygons=polygons.map(poly=>poly.map(p=>{
    const q=new DOMPoint(...p).matrixTransform(m);return[q.x,q.y];
  }));
  const [dx,dy]=panCorrection(viewport,screenPolygons);
  if(!dx&&!dy)return;
  // The scene may rotate, but viewBox translation follows screen axes.
  view.x-=dx*k;view.y-=dy*k;
  svg.setAttribute('viewBox',`${view.x} ${view.y} ${view.w} ${view.h}`);
}

export function applyView(constrain=true) {
  if (svg) {
    svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
    svg.dataset.viewRotation = String(rotation);
  }
  if (scene) scene.setAttribute('transform', `rotate(${rotation})`);
  const readout=$('view-angle').firstElementChild;
  const degrees=(Math.round(rotation*10)/10)%360+'°';
  if(readout.textContent!==degrees)readout.textContent=degrees;
  if(constrain)constrainPan();
  positionPanels();
}

function rotatedBounds([left,top,right,bottom]) {
  const matrix = new DOMMatrix().rotate(rotation);
  const points = [[left,top],[right,top],[right,bottom],[left,bottom]]
    .map(p => new DOMPoint(...p).matrixTransform(matrix));
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];
}

function fittedView(bounds) {
  const [x0,y0,x1,y1] = rotatedBounds(bounds);
  const w = Math.max(x1 - x0, 1e-3);
  const h = Math.max(y1 - y0, 1e-3);
  const pad = stageName() === 'machine' ? CONTENT_FIT_MARGIN : VIEW_PAD;
  // Crop handles and labels have fixed pixel sizes. Reserve room for them
  // even when a short screen leaves only a shallow drawing viewport.
  const handleRoom = stageName() === 'crop' && svg
    ? 24 * Math.max(w / Math.max(1, svg.clientWidth - 48),
                    h / Math.max(1, svg.clientHeight - 48)) : 0;
  const px = Math.max(w * pad, handleRoom), py = Math.max(h * pad, handleRoom);
  if (stageName() === 'machine' && svg) {
    const rect = svg.getBoundingClientRect();
    const toolbar = $('stage-bar').getBoundingClientRect();
    // Paper and edge selection replace the estimates with a full-width
    // instruction bar. Its height can change as the selected name wraps.
    const bottomBar = document.querySelector('.canvas-caption').getBoundingClientRect();
    const review = document.querySelector('#freehand-editor[open].assignment-review');
    const legend = review?.querySelector('#assignment-destinations').getBoundingClientRect();
    const tools = review?.querySelector('.freehand-bar').getBoundingClientRect();
    const above = legend?.height ? Math.max(0,legend.bottom-rect.top) : toolbar.height ? Math.max(0, toolbar.bottom - rect.top) : 0;
    const below = tools?.height ? Math.max(0,rect.bottom-tools.top) : bottomBar.height ? Math.max(0, rect.bottom - bottomBar.top) : 0;
    // Landscape artwork paints past its pane into the safe insets. Fit to the
    // visible pane while expressing the viewBox in the full SVG viewport.
    const pane = $('stage-col').getBoundingClientRect();
    const left = Math.max(0, pane.left - rect.left);
    const right = Math.max(0, rect.right - pane.right);
    const availableWidth = rect.width - left - right;
    const available = rect.height - above - below;
    if (availableWidth > 0 && available > 0) {
      const units = Math.max((w + 2*px) / availableWidth, (h + 2*py) / available);
      return {
        x:(x0+x1-(rect.width+left-right)*units)/2, y:(y0+y1-(rect.height+above-below)*units)/2,
        w:rect.width*units, h:rect.height*units,
      };
    }
  }
  return {
    x: x0 - px, y: y0 - py,
    w: w + px * 2, h: h + py * 2,
  };
}

export function fitView(nextBox=box, onRotate=nextBox === box ? () => box : () => nextBox, animate=false) {
  trackpad.cancel();
  physicalSize = false;
  fitTarget = stageName() === 'machine' ? onRotate : null;
  lastFitView = fittedView(nextBox);
  flight.run({...view},lastFitView,animate,pose=>{
    view=pose;
    applyView(stageName() !== 'machine');
    changed();
  });
}

export function hasFitTarget(resolveBounds) {
  return fitTarget === resolveBounds;
}

export function atDefaultFit() {
  if (!svg) return false;
  const target=fittedView(box);
  const rect=svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  // SVG letterboxing allows different viewBoxes to produce the same camera.
  const pose=flight.active()?lastFitView:view;
  const pixels=Math.min(rect.width/pose.w,rect.height/pose.h);
  const fittedPixels=Math.min(rect.width/target.w,rect.height/target.h);
  return Math.abs(pose.x+pose.w/2-target.x-target.w/2)*pixels < 0.5 &&
    Math.abs(pose.y+pose.h/2-target.y-target.h/2)*pixels < 0.5 &&
    Math.abs(pixels/fittedPixels-1)*Math.max(rect.width,rect.height) < 0.5;
}

/** Changing the bed updates the next Fit and gesture limits only. */
export function setContentBox(nextBox) {
  box = nextBox;
}

function panelLayout() {
  const {workspace, pane, editing, editorContents} = document.body.dataset;
  return [workspace, pane, editing, editorContents, document.body.style.getPropertyValue('--canvas-share')].join('|');
}

function changed(panOnly=false) {
  const rect = svg?.getBoundingClientRect();
  if (rect?.width && rect.height) {
    const m = svg.getScreenCTM();
    if (m?.a > 0) screenCamera = {
      rect, units:1/m.a, originX:m.e, originY:m.f, view:{...view}, rotation,
      fitTarget, fitted:view === lastFitView, portrait:portraitViewport.matches, viewportWidth:window.innerWidth,
      viewportHeight:window.innerHeight, panelLayout:panelLayout()
    };
  }
  if (onChange) onChange(panOnly);
}

/** Clip or reveal the same view when panels resize or move its viewport. */
export function refreshScale() {
  const rect = svg?.getBoundingClientRect();
  if (!rect?.width || !rect.height) return; // Contents may hide the phone canvas.
  if (screenCamera) {
    const {rect:old, units, originX, originY} = screenCamera;
    // A turn can settle in several width, height and canvas-only resizes.
    // Keep the fitted SVG viewBox through all of them. Panel changes keep
    // their existing zoom until the next device resize or explicit Fit.
    const viewportChanged = screenCamera.portrait !== portraitViewport.matches ||
      screenCamera.viewportWidth !== window.innerWidth || screenCamera.viewportHeight !== window.innerHeight;
    const resizedDuringFit = flight.active() && (viewportChanged || old.width!==rect.width || old.height!==rect.height);
    if(resizedDuringFit)flight.stop();
    const target = fitTarget && fittedView(fitTarget());
    if (target && (resizedDuringFit || viewportChanged || (screenCamera.fitted && screenCamera.panelLayout === panelLayout()))) {
      view = lastFitView = target;
    } else if (old.left !== rect.left || old.top !== rect.top || old.width !== rect.width || old.height !== rect.height) {
      // Keep the old midpoint in drawing coordinates, at the current zoom.
      const left = old.left + (old.width - rect.width) / 2;
      const top = old.top + (old.height - rect.height) / 2;
      view = {x:(left-originX)*units, y:(top-originY)*units,
              w:rect.width*units, h:rect.height*units};
    }
  } else if (fitTarget) {
    view = lastFitView = fittedView(fitTarget());
  }
  applyView(false);
  changed();
}

export function setPhysicalScale(pixelsPerInch) {
  flight.stop();
  const rect = svg?.getBoundingClientRect();
  if (!rect?.width || !rect.height) return;
  trackpad.flush();
  const [cx, cy] = pointIn(svg, rect.left + rect.width/2, rect.top + rect.height/2);
  const w = rect.width / pixelsPerInch, h = rect.height / pixelsPerInch;
  fitTarget = null;
  physicalSize = true;
  view = {x:cx-w/2, y:cy-h/2, w, h};
  applyView(false);
  changed();
}

export function panByPixels(dx,dy) {
  flight.stop();
  trackpad.flush();
  fitTarget=null;
  const k=scale();
  view.x-=dx*k; view.y-=dy*k;
  applyView(); changed();
}

export function zoomAt(clientX, clientY, factor) {
  flight.stop();
  trackpad.flush();
  moveCamera(clientX,clientY,factor,0,0);
}

function moveCamera(clientX,clientY,factor,dx,dy){
  fitTarget=null;
  const m=svg.getScreenCTM();
  if(!m || !m.a)return;
  let ratio=1;
  if(factor!==1){
    physicalSize=false;
    const [left,,right]=rotatedBounds(box),base=Math.max(right-left,1e-3);
    const w=Math.min(base*20,Math.max(base/200,view.w/factor));
    ratio=w/view.w;
    const anchor=new DOMPoint(clientX,clientY).matrixTransform(m.inverse());
    view.x+=(anchor.x-view.x)*(1-ratio);
    view.y+=(anchor.y-view.y)*(1-ratio);
    view.w=w;view.h*=ratio;
  }
  view.x-=dx*ratio/m.a;
  view.y-=dy*ratio/m.a;
  applyView();changed(factor===1);
}

// --- input ------------------------------------------------------------------

// Floating controls share the drawing viewport. A pinch there uses the same
// screen anchor as one over the SVG, while panels outside it keep their input.
function overCanvas(ev) {
  if (svg.contains(ev.target)) return true;
  const {left, top, right, bottom} = svg.getBoundingClientRect();
  return ev.clientX >= left && ev.clientX < right && ev.clientY >= top && ev.clientY < bottom;
}

function onWheel(ev) {
  if (!overCanvas(ev)) return;
  flight.stop();
  ev.preventDefault();
  if (gesturing) return;
  trackpad.wheel(ev);
}

// Safari reports a real pinch scale, so it needs no heuristic at all.
function onGestureStart(ev) {
  if (!overCanvas(ev)) return;
  flight.stop();
  ev.preventDefault();
  if (touches.size) return;
  gesturing = true;
  lastScale = ev.scale || 1;
}

function onGestureChange(ev) {
  if (!gesturing && !touches.size) return;
  ev.preventDefault();
  if (touches.size) return;
  const last = lastScale || 1;
  lastScale = ev.scale || 1;
  trackpad.pinch(ev,lastScale/last);
}

// A first press on a move control owns a normal canvas pan. A stationary
// release remembers which control may claim the second press.
export function panFromMoveControl(ev,key,onTap) {
  startPan(ev);
  if(drag?.kind==='pan'){
    Object.assign(drag,{moveKey:key,onTap,tapStart:ev.timeStamp});
  }
}
function claimsMove(ev,key) {
  return key && lastCanvasTap?.moveKey===key && isSecondTap(ev);
}

export function consumeMoveTap(ev,key) {
  if(!claimsMove(ev,key))return false;
  discardTap();
  return true;
}

function startPan(ev) {
  trackpad.flush();
  if(ev.pointerType!=='touch' && ev.button!==0 && ev.button!==2)return;
  if (drag && !touches.size) return;
  if (ev.pointerType === 'touch') {
    touches.set(ev.pointerId,[ev.clientX,ev.clientY]);
    svg.setPointerCapture(ev.pointerId);
    if (touches.size === 2) {
      drag?.rectangle?.remove();
      drag = {kind:'pinch',target:svg,...touchPair()};
      return;
    }
  }
  if (drag) return;
  svg.setPointerCapture(ev.pointerId);
  const from=[ev.clientX,ev.clientY];
  const canSelect=!!marqueeTools?.enabled();
  const touch=ev.pointerType==='touch';
  const doubleTap=isSecondTap(ev);
  discardTap();
  let kind=ev.button===2?'pan':canSelect?'marquee':'idle';
  if(touch)kind=doubleTap?'choose-direction':'pan';
  // Mouse drags belong to the canvas. Native selection or pointer focus on
  // the underlying SVG artwork can paint an inch-scaled outline during pan.
  if(ev.pointerType==='mouse' && (kind==='marquee' || kind==='pan'))ev.preventDefault();
  drag = {kind, doubleTap, tapStart:touch && canSelect && !doubleTap ? ev.timeStamp : null,
    pointerId:ev.pointerId, from, start:from, target:svg, additive:ev.shiftKey};
  svg.addEventListener('pointermove', onMove);
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
}

/** Continue a two-finger camera gesture that began on an editing handle. */
export function startPinch(pointers) {
  cancelGesture();
  for (const [pointerId, point] of pointers) {
    startPan({pointerId, pointerType: 'touch', clientX: point.x, clientY: point.y});
  }
}

/** Start dragging something the view owns. `onDragMove` gets (x, y) in units. */
export function startDrag(ev, target, onDragMove, onDrop) {
  if(ev.button!==0)return;
  ev.preventDefault();
  ev.stopPropagation();          // do not also start a pan
  target.setPointerCapture(ev.pointerId);
  drag = { kind: 'item', pointerId:ev.pointerId, target, onDragMove, onDrop };
  target.addEventListener('pointermove', onMove);
  target.addEventListener('pointerup', endDrag);
  target.addEventListener('pointercancel', endDrag);
}

function onMove(ev) {
  if (!drag || !(touches.has(ev.pointerId) || (!touches.size && drag.pointerId===ev.pointerId))) return;
  if (touches.has(ev.pointerId)) touches.set(ev.pointerId,[ev.clientX,ev.clientY]);
  if (drag.kind === 'pinch' && touches.size >= 2) {
    const next = touchPair();
    const k = scale();
    view.x -= (next.center[0] - drag.center[0]) * k;
    view.y -= (next.center[1] - drag.center[1]) * k;
    applyView(false);
    zoomAt(next.center[0],next.center[1],next.distance/drag.distance);
    Object.assign(drag,next);
    return;
  }
  if(drag.kind==='idle')return;
  if(drag.tapStart!=null) {
    if(Math.hypot(ev.clientX-drag.start[0],ev.clientY-drag.start[1])<=tapSlop(drag.moveKey))return;
    drag.tapStart=null;
  }
  if(drag.kind==='choose-direction') {
    const dx=ev.clientX-drag.start[0],dy=ev.clientY-drag.start[1];
    const kind=secondDragKind(dx,dy);
    if(!kind)return;
    drag.kind=kind;
  }
  if(drag.kind==='touch-zoom') {
    const dy=ev.clientY-drag.from[1];
    if(dy)zoomAt(...drag.start,2**(dy/ZOOM_DOUBLING_DISTANCE));
    drag.from=[ev.clientX,ev.clientY];
    return;
  }
  if(drag.kind==='marquee'){
    if(!drag.rectangle){
      if(Math.hypot(ev.clientX-drag.start[0],ev.clientY-drag.start[1])<=6)return;
      drag.rectangle=el('rect',{class:'selection-marquee','pointer-events':'none','vector-effect':'non-scaling-stroke'});
      svg.append(drag.rectangle);
    }
    const [x,y]=pointIn(svg,...drag.start),[u,v]=pointIn(svg,ev.clientX,ev.clientY);
    for(const [key,value] of Object.entries({x:Math.min(x,u),y:Math.min(y,v),width:Math.abs(x-u),height:Math.abs(y-v)}))
      drag.rectangle.setAttribute(key,value);
    return;
  }
  if (drag.kind === 'item') {
    drag.onDragMove(toUnits(ev.clientX, ev.clientY));
    return;
  }
  const k = scale();
  if (ev.clientX !== drag.from[0] || ev.clientY !== drag.from[1]) fitTarget = null;
  view.x -= (ev.clientX - drag.from[0]) * k;
  view.y -= (ev.clientY - drag.from[1]) * k;
  drag.from = [ev.clientX, ev.clientY];
  applyView();
  changed();
}

function endDrag(ev) {
  const d = drag;
  if (!d || !(touches.has(ev.pointerId) || (!touches.size && d.pointerId===ev.pointerId))) return;
  if(d.tapStart!=null && ev.type==='pointerup' && ev.timeStamp-d.tapStart<=tapWindow(d.moveKey) &&
      Math.hypot(ev.clientX-d.start[0],ev.clientY-d.start[1])<=tapSlop(d.moveKey)) {
    rememberTap(ev,d.moveKey);
    if(d.onTap)selectAfterTap(ev,d.onTap);
  }
  touches.delete(ev.pointerId);
  if (d.target.hasPointerCapture?.(ev.pointerId)) d.target.releasePointerCapture(ev.pointerId);
  if (d.kind === 'pinch' && touches.size >= 2) {
    drag = { kind: 'pinch', target: d.target, ...touchPair() };
    return;
  }
  if (d.kind === 'pinch' && touches.size === 1) {
    drag = {kind:'idle',target:d.target,pointerId:touches.keys().next().value,from:[...touches.values()][0]};
    return;
  }
  d.target.removeEventListener('pointermove', onMove);
  d.target.removeEventListener('pointerup', endDrag);
  d.target.removeEventListener('pointercancel', endDrag);
  drag = null;
  if(d.rectangle){
    d.rectangle.remove();
    if(ev.type==='pointerup' && marqueeTools?.enabled())
      marqueeTools.select(toUnits(...d.start),toUnits(ev.clientX,ev.clientY),d.additive);
  }
  if (d.kind === 'item' && d.onDrop) d.onDrop();
}

/** Mount camera gestures, restoring the machine view when returning from crop. */
export function attach(node, contentBox, redraw, getPanGeometry=null, selectionTools=null) {
  svg = node;
  scene = el('g', { class: 'stage-scene' });
  scene.append(...node.childNodes);
  node.appendChild(scene);
  box = contentBox;
  onChange = redraw;
  panGeometry = getPanGeometry;
  marqueeTools = selectionTools;
  node.addEventListener('pointerdown', startPan);
  if (stageName() === 'crop') node.addEventListener('dblclick', () => fitView());
  const surface = $('preview-wrap');
  cameraListeners = new AbortController();
  const input = { passive: false, signal: cameraListeners.signal };
  surface.addEventListener('contextmenu', ev=>{if(overCanvas(ev))ev.preventDefault();},input);
  surface.addEventListener('pointerdown', ev=>{
    if(ev.button===2 && !node.contains(ev.target) && overCanvas(ev))startPan(ev);
  },input);
  surface.addEventListener('wheel', onWheel, input);
  surface.addEventListener('gesturestart', onGestureStart, input);
  surface.addEventListener('gesturechange', onGestureChange, input);
  const endGesture = () => { gesturing = false; };
  window.addEventListener('gestureend', endGesture, { capture: true, signal: cameraListeners.signal });
  const capture = { capture:true, signal:cameraListeners.signal };
  // A sheet or editing tool can receive the release after taking capture.
  // Finish camera contacts before descendant handlers consume that event.
  const releaseCamera = ev => { if (drag?.kind !== 'item') endDrag(ev); };
  for (const type of ['pointerup','pointercancel']) window.addEventListener(type, releaseCamera, capture);
  node.addEventListener('lostpointercapture', ev => {
    if (ev.target === node && !node.hasPointerCapture(ev.pointerId)) releaseCamera(ev);
  }, capture);
  let suppressGestureClick=false;
  window.addEventListener('pointerdown', ev => {
    const canvasTarget=node.contains(ev.target) || ev.target.closest?.('#canvas-names');
    if(canvasTarget && startsInHomeIndicator(ev)){
      ev.stopPropagation();
      return;
    }
    if(canvasTarget)flight.stop();
    if (ev.pointerType === 'touch' && ev.isPrimary && touches.size) cancelGesture();
    const centerHandle=ev.isPrimary && ev.target.closest?.('[data-area-move],[data-group-move]');
    if(canvasTarget && !centerHandle && (isSecondTap(ev) || (ev.pointerType==='touch' && drag?.doubleTap && touches.size))) {
      suppressGestureClick=true;
      if(lastCanvasTap?.moveKey && claimsMove(ev,marqueeTools.moveKey(ev))){
        clearTimeout(tapTimer);
        return; // The move control consumes this press below.
      }
      ev.stopImmediatePropagation();
      startPan(ev);
    } else {
      suppressGestureClick=false;
      discardTap();
    }
  }, capture);
  surface.addEventListener('click', ev=>{
    if(suppressGestureClick && ev.detail!==0) {
      ev.preventDefault();ev.stopImmediatePropagation();
    }
  },capture);
  window.addEventListener('blur', cancelGesture, {signal:cameraListeners.signal});
  window.addEventListener('pagehide', cancelGesture, capture);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelGesture(); }, capture);
  if (stageName() === 'machine' && machineCamera?.rotation === rotation) {
    screenCamera = machineCamera;
    fitTarget = machineCamera.fitTarget;
    view = {...machineCamera.view};
    applyView(false);
    refreshScale();
  } else {
    fitView(contentBox);
  }
}
