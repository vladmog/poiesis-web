// The crop editor: a view of one artwork in its OWN inches, not the machine's.
//
// Four handles define the quad that gets plotted. Everything outside it is cut,
// and under Stretch its corners land on the drawing area's corners, so a
// keystoned scan comes out square. The TL/TR/BR/BL labels say which goes where.
//
// The pan, zoom and drag plumbing lives in stage.js; what is left here is what
// is actually about cropping.

import { $, api, el, guard, toast } from './api.js';
import { applyProjectState } from './store.js';
import * as stage from './stage.js';

const KEYS = ['tl', 'tr', 'br', 'bl'];
const HANDLE_PX = 5;      // drawn radius
const GRAB_PX = 13;       // invisible hit target: 5px is not grabbable

const toDict = (q) => Object.fromEntries(KEYS.map((k, i) => [k, q[i]]));
const toQuad = (d) => KEYS.map((k) => [d[k][0], d[k][1]]);

let geom = null;          // what the server handed us
let quad = null;          // the corners being dragged
let saved = null;         // the last set the server accepted
let nodes = null;
let target = null;        // { artwork, member } - which crop is being edited
let onClose = null;

// Same rule the server enforces. A folded quad makes the clip return nonsense
// and the inverse map two-valued, so the drag simply refuses to go there.
function isConvex(q) {
  let pos = 0, neg = 0;
  for (let i = 0; i < 4; i++) {
    const [a, b, c] = [q[i], q[(i + 1) % 4], q[(i + 2) % 4]];
    const z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (z > 0) pos++; else if (z < 0) neg++; else return false;
  }
  return pos === 4 || neg === 4;
}

function refresh() {
  if (!nodes) return;
  const k = stage.scale();
  const pts = quad.map((p) => p.join(',')).join(' ');
  const ok = isConvex(quad);

  nodes.clip.setAttribute('points', pts);
  nodes.outline.setAttribute('points', pts);
  nodes.outline.classList.toggle('bad', !ok);
  nodes.outline.setAttribute('stroke-width', 1.5 * k);
  nodes.outline.setAttribute('stroke-dasharray', `${6 * k},${4 * k}`);

  nodes.handles.forEach((h, i) => {
    const [x, y] = quad[i];
    h.dot.setAttribute('cx', x); h.dot.setAttribute('cy', y);
    h.dot.setAttribute('r', HANDLE_PX * k);
    h.dot.classList.toggle('bad', !ok);
    h.label.classList.toggle('bad', !ok);
    h.hit.setAttribute('cx', x); h.hit.setAttribute('cy', y);
    h.hit.setAttribute('r', GRAB_PX * k);
    // Which corner is which matters under Stretch: this one lands there.
    h.label.setAttribute('x', x + 9 * k);
    h.label.setAttribute('y', y - 9 * k);
    h.label.setAttribute('font-size', 10 * k);
  });
}

function build() {
  const d = geom.polylines
    .map((pl) => 'M' + pl.map((p) => p.join(' ')).join('L')).join('');

  const svg = el('svg', { preserveAspectRatio: 'xMidYMid meet' });
  const defs = el('defs');
  const clipPath = el('clipPath', { id: 'crop-clip', clipPathUnits: 'userSpaceOnUse' });
  const clip = el('polygon');
  clipPath.appendChild(clip);
  defs.appendChild(clipPath);
  svg.appendChild(defs);

  // The whole drawing in grey, then the surviving part in black on top, so
  // what is being cut away stays visible while you drag.
  // non-scaling-stroke keeps every line one pixel wide at any zoom.
  const common = {
    d, fill: 'none', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  };
  svg.appendChild(el('path', { ...common, class: 'crop-ghost' }));
  svg.appendChild(el('path', { ...common, class: 'crop-ink', 'clip-path': 'url(#crop-clip)' }));

  const outline = el('polygon', { class: 'crop-outline', fill: 'none' });
  svg.appendChild(outline);

  const handles = KEYS.map((key, i) => {
    const dot = el('circle', { class: 'crop-handle' });
    const hit = el('circle', { fill: 'transparent', style: 'cursor:grab' });
    const label = el('text', { class: 'crop-handle', 'font-family': 'monospace' });
    label.textContent = key.toUpperCase();
    hit.addEventListener('pointerdown', (ev) => stage.startDrag(
      ev, hit,
      (pt) => { quad[i] = pt; refresh(); },
      () => commit(),
    ));
    svg.appendChild(dot); svg.appendChild(label); svg.appendChild(hit);
    return { dot, hit, label };
  });

  nodes = { clip, outline, handles };

  const bar = document.createElement('div');
  bar.className = 'crop-bar';
  const hint = document.createElement('span');
  hint.textContent = (target.memberName ? `${target.memberName} · ` : '')
    + 'Drag a corner · pinch to zoom · double-click to fit';
  const reset = document.createElement('button');
  reset.textContent = 'Reset';
  reset.onclick = () => resetCrop();
  const done = document.createElement('button');
  done.textContent = 'Done';
  done.onclick = () => close();
  bar.append(hint, reset, done);

  const wrap = document.createElement('div');
  wrap.className = 'stage crop-stage';
  wrap.append(svg, bar);

  stage.mount('crop', wrap, { unmount: () => { nodes = null; } });
  stage.attach(svg, geom.box, refresh,()=>{
    // A crop corner can extend beyond the ink; keep both reachable.
    const [x0,y0,x1,y1]=geom.box;
    const xs=[x0,x1,...quad.map(p=>p[0])],ys=[y0,y1,...quad.map(p=>p[1])];
    const l=Math.min(...xs),r=Math.max(...xs),t=Math.min(...ys),b=Math.max(...ys);
    return [[[l,t],[r,t],[r,b],[l,b]]];
  });
}

// Only commit once the drag ends: a plan costs a real motion-planner run.
async function commit() {
  if (!isConvex(quad)) {
    quad = saved.map((p) => p.slice());
    refresh();
    toast('Those corners fold over each other', true);
    return;
  }
  const sent = quad.map((p) => p.slice());
  const data = await guard(() => api(`/api/artwork/${target.artwork}/crop`, 'PUT', {
    corners: toDict(sent), member: target.member || null,
  }));
  if (!data) {
    quad = saved.map((p) => p.slice());
    refresh();
    return;
  }
  saved = sent;
  applyProjectState(data);
}

async function resetCrop() {
  const q = target.member ? `?member=${encodeURIComponent(target.member)}` : '';
  const data = await guard(() =>
    api(`/api/artwork/${target.artwork}/crop/reset${q}`, 'POST'));
  if (!data) return;
  applyProjectState(data);
  const [x0, y0, x1, y1] = geom.box;
  quad = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  saved = quad.map((p) => p.slice());
  refresh();
}

export function isOpen() {
  return stage.stageName() === 'crop';
}

export async function open(artworkId, member = null, closer = null) {
  // Scope matters: a file inside a merge is edited against its own ink and its
  // own crop, not the assembly's.
  const q = member ? `?member=${encodeURIComponent(member)}` : '';
  const g = await guard(() => api(`/api/artwork/${artworkId}/geometry${q}`));
  if (!g || !g.loaded) return false;
  if (!g.croppable) {
    toast('Text is laid out to fit already - there is nothing to crop', true);
    return false;
  }
  geom = g;
  target = { artwork: artworkId, member, memberName: member ? g.name : null };
  quad = toQuad(g.crop);
  saved = quad.map((p) => p.slice());
  onClose = closer;
  build();
  return true;
}

export function close() {
  if (!isOpen()) return;
  const done = onClose;
  onClose = null;
  stage.unmount();
  if (done) done();
}
