import {wirePaperBackground,renderPaperBackground} from './paper-background.js';
import {canvasCenter} from './stage.js';
import {paperAlignmentDelta} from './plotter-pose.js';
import {alignPaperToOrigin} from './canvas-tools.js';
import {deleteSelection, renameItem} from './contents-drag.js';
// Drawing areas: how one is placed, and its four corners.
//
// Capturing corners by jogging happens right here, next to the jog pad and
// under a bar that names the corner wanted next. The same area can be typed
// instead - as a rectangle, or as four free corners - in inches, centimetres or
// millimetres against the machine, or as a fraction of whatever it sits inside.
// A rectangle is the easy spelling of a quad, not a different kind of area, so
// the two are one Shape control over the same Apply.
//
// The list of areas lives in plan.js: areas and the artwork placed in them are
// one tree, and this is the editor for whichever of them it is pointing at.

import { $, api, upload, confirmBox, fmt, guard, promptBox, text, toast } from './api.js';
import { plotLocks, applyProjectState, areaById, effectiveArea, selectedArea, setState,
         state, selectComponent, selectionIntent, selectionCurrent } from './store.js';
import {icon} from './icons.js';
import * as seg from './segment.js';

export function newPaperRect() {
  const w = 8.5, h = 11;
  const [x, y] = canvasCenter() ?? (state.travel || [w,h]).map(length => length / 2);
  const names=new Set(state.areas.map(area=>area.name));
  let number=1;
  while(names.has('Paper '+number))number++;
  return {name:names.has('Paper')?'Paper':'Paper '+number, kind:'paper', u:x-w/2, v:y-h/2, w, h, units:'in'};
}

const CORNERS = [['tl', 'Top left'], ['tr', 'Top right'],
                 ['bl', 'Bottom left'], ['br', 'Bottom right']];

const NEXT_ORDER = ['tl', 'tr', 'br', 'bl'];

let onChanged = null;
let shownArea = null, shownGeometry = null, shownParents = null, shownUnits = null;
let aligningPaper = false;
const editedGeometry = new Set();
let shownFrame = null, shownVersion = null;
const kind = area => area?.kind || (area?.parent ? 'region' : 'paper');
const enclosing = area => area.parent ? areaById(area.parent) : null;

const apply = (data, intent=null, inspect=true, createdRegion=false, selectionOnly=false) => {
  if (!data) return;
  const open=selectionCurrent(intent);
  if (!applyProjectState(data,{select:open?'area':null,intent})) return;
  onChanged?.({open:open && inspect,createdRegion,selectionOnly});
  return open;
};

async function addPaper() {
  const intent = selectionIntent();
  const data = await api('/api/areas', 'POST', newPaperRect());
  if (apply(data, intent)) $('paper-setup').open = true;
}

// --- the editor for the selected one ----------------------------------------

function renderParentChoices(area) {
  const sel = $('area-parent');
  sel.replaceChildren();
  const machine = text('option', null, 'Canvas origin');
  machine.value = '';
  sel.append(machine);
  for (const other of state.areas) {
    if (other.id === area.id) continue;
    // An area cannot sit inside its own descendants; the server refuses it too,
    // but offering it and then refusing is a worse way to say so.
    if (isDescendant(other, area.id)) continue;
    const o = text('option', null, '   '.repeat(other.depth) + other.name);
    o.value = other.id;
    sel.append(o);
  }
  sel.value = area.parent || '';
}

function isDescendant(candidate, ancestorId) {
  let node = candidate;
  const guardDepth = state.areas.length + 1;
  for (let i = 0; i < guardDepth && node; i++) {
    if (node.id === ancestorId) return true;
    node = node.parent ? areaById(node.parent) : null;
  }
  return false;
}

function renderUnits(area) {
  const sel = $('area-units');
  sel.replaceChildren();
  const relative = !!(area.parent && area.coupled);
  const options = [['in', 'Inches'], ['cm', 'Centimeters'], ['mm', 'Millimeters'],
    ['norm', relative ? `Fraction of ${kind(enclosing(area))}` : 'Fraction of travel']];
  const measuredParent = enclosing(area)?.extent_in?.every(n => n > 0);
  for (const [value, label] of options) {
    const o = text('option', null, label);
    o.value = value;
    o.disabled = relative && value !== 'norm' && !measuredParent;
    sel.append(o);
  }
  let preferred;
  try { preferred = localStorage.getItem(unitsKey(area)); } catch {}
  const candidate = preferred || area.units;
  sel.value = options.some(([v]) => v === candidate) && (!relative || candidate === 'norm' || measuredParent)
    ? candidate : relative ? 'norm' : 'in';
  sel.disabled = false;
  shownUnits = sel.value;
}

const unitsKey = area => `poiesis.area-units:${state.project.slug}:${area.id}`;

// A linked region is still stored in its parent's normalized coordinates.
// Physical entries use the same parent dimensions as its drawing programs.
function unitScale(area, units) {
  const relative = !!(area.parent && area.coupled);
  if (relative && units === 'norm') return [1, 1];
  if (!relative && units === 'norm') return state.travel.map(n => 1 / n);
  const per = { in: 1, cm: 2.54, mm: 25.4 }[units];
  return relative ? enclosing(area).extent_in.map(n => n * per) : [per, per];
}

export const displayPoint = (pt, area, units) => pt.map((v, i) => v * unitScale(area, units)[i]);
const modelPoint = (pt, area, units) => pt.map((v, i) => v / unitScale(area, units)[i]);

function changeUnits(area) {
  const units = $('area-units').value;
  const before = unitScale(area, shownUnits), after = unitScale(area, units);
  // Convert the draft in place: switching units must not restore saved values.
  const convert = (id, axis) => {
    const input = $(id);
    if (input.value === '') return;
    const n = Number(input.value);
    if (Number.isFinite(n)) input.value = Number((n / before[axis] * after[axis]).toFixed(4));
  };
  for (const [key, axis] of [['u', 0], ['v', 1], ['w', 0], ['h', 1]]) convert('area-' + key, axis);
  for (const [key] of QUAD) {
    convert('area-q-' + key + '-x', 0);
    convert('area-q-' + key + '-y', 1);
  }
  shownUnits = units;
  try { localStorage.setItem(unitsKey(area), units); } catch {}
}

// The order a quad is stored in, everywhere: TL TR BR BL. Deliberately not
// `CORNERS` above, which is the reading order of the 2x2 capture grid - using
// that here would transpose the bottom two vertices.
const QUAD = [['tl', 'Top left'], ['tr', 'Top right'],
              ['br', 'Bottom right'], ['bl', 'Bottom left']];

/** Which spelling the editor is showing. Defaults to the area's own shape. */
function shapeMode(area) {
  return seg.value($('area-shape')) || (area.is_rect === false ? 'quad' : 'rect');
}

function fillShape(area) {
  editedGeometry.clear();
  const relative = !!(area.parent && area.coupled);
  const units = $('area-units').value;
  const mode = shapeMode(area);
  $('area-rect-fields').style.display = mode === 'rect' ? 'grid' : 'none';
  $('area-quad-fields').style.display = mode === 'quad' ? 'block' : 'none';

  // Rectangle: the bounding box either way, which for a free quad is what
  // applying it would snap to.
  let vals;
  if (relative) {
    const r = area.rect || [0, 0, 1, 1];
    vals = [...displayPoint(r.slice(0, 2), area, units), ...displayPoint(r.slice(2), area, units)];
  } else if (!area.quad) {
    vals = null;
  } else {
    const xs = area.quad.map((p) => p[0]);
    const ys = area.quad.map((p) => p[1]);
    const box = [Math.min(...xs), Math.min(...ys),
                 Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
    const [x, y] = displayPoint([box[0], box[1]], area, units);
    const [w, h] = displayPoint([box[2], box[3]], area, units);
    vals = [x, y, w, h];
  }
  ['u', 'v', 'w', 'h'].forEach((k, i) => {
    $('area-' + k).value = vals ? Number(vals[i].toFixed(4)) : '';
  });

  // Quadrilateral: the real four corners. A coupled area is typed against its
  // parent, so its uv is what it means; anything else is typed on the machine.
  const src = relative ? area.uv : area.quad;
  QUAD.forEach(([k], i) => {
    const pt = src && src[i] ? displayPoint(src[i], area, units) : null;
    $('area-q-' + k + '-x').value = pt ? Number(pt[0].toFixed(4)) : '';
    $('area-q-' + k + '-y').value = pt ? Number(pt[1].toFixed(4)) : '';
  });
  // Squaring up only means anything against a parent, and only when it is not
  // already square.
  $('btn-area-rectify').style.display =
    relative && area.is_rect === false ? 'block' : 'none';
}

function renderReadout(area) {
  const dl = $('area-readout');
  dl.replaceChildren();
  const rows = [];
  if (area.problem) {
    rows.push(['Problem', area.problem, true]);
  } else if (!area.quad) {
    rows.push(['Position', 'Not set']);
  } else {
    rows.push(['Size', `${fmt(area.extent_in[0], 2)} × ${fmt(area.extent_in[1], 2)} in`]);
    rows.push(['Aspect', area.aspect.decimal
      + (area.aspect.common ? ` (${area.aspect.common})` : '')]);
    if (area.skew && (area.skew.edge_pct > 1 || area.skew.angle_dev_deg > 1)) {
      rows.push(['Skew', `${fmt(area.skew.edge_pct, 1)}% edges · `
        + `${fmt(area.skew.angle_dev_deg, 1)}° corners`]);
    }
    if (area.mark_guide) {
      rows.push(['Largest here', `${fmt(area.mark_guide.max_width, 2)} × `
        + `${fmt(area.mark_guide.max_height, 2)} in`]);
    }
  }
  if (area.depth > 1) {
    rows.push(['Mapping', `${area.depth} nested regions`]);
  }
  for (const [k, v, bad] of rows) {
    dl.append(text('dt', null, k));
    dl.append(text('dd', bad ? 'bad' : null, v));
  }
}

/** How many of the four have actually been captured on the machine. */
const captured = (area) =>
  NEXT_ORDER.filter((k) => area.corners && area.corners[k]).length;

/** The corner the machine is about to be told it is standing on, if any.

    An area typed as a rectangle already has all four, so nothing is "next"
    there; one that is part-way through a capture, or has no corners at all,
    has an obvious answer. */
export function nextCorner(area) {
  if (!area) return null;
  const n = captured(area);
  if (n >= 4) return null;
  if (n === 0 && area.quad) return null;
  return NEXT_ORDER.find((k) => !(area.corners && area.corners[k])) || null;
}

function renderCorners(area) {
  const connected = !!(state.status && state.status.connected);
  const next = nextCorner(area);
  const partial=captured(area)>0 && captured(area)<4;
  for (const [k] of CORNERS) {
    const node = $('corner-' + k);
    const pt = (partial ? null : area.quad?.[NEXT_ORDER.indexOf(k)]) || area.corners?.[k];
    const set = !!pt;
    node.classList.toggle('set', set);
    node.classList.toggle('next', k === next);
    node.querySelector('.val').textContent = pt
      ? `${fmt(pt[0], 2)}, ${fmt(pt[1], 2)}` : '—';
    node.querySelector('.mark').textContent = set ? '✓' : '○';
    node.querySelector('[data-goto]').disabled = !pt || !connected;
  }
  $('corner-count').textContent = `${area.quad && !partial ? 4 : captured(area)} / 4`;

  $('corner-hint').textContent = next ? `Next: ${CORNER_NAME[next]}` : '';
}

const CORNER_NAME = Object.fromEntries(CORNERS);

// Capturing is local to Position with pen. An unset paper does not put the
// entire application into a capture mode or add a second instruction bar.
function renderModeBar() {
  $('modebar').hidden = true;
}

export function render() {
  if (!state.project) return;
  // One selection: the inspector shows an area only while the tree is pointing
  // at one. A selected piece of artwork puts its own editor here instead.
  const area = state.focus === 'area' ? selectedArea() : null;
  renderPaperBackground(area);
  const areaEye=$('area-eye');
  areaEye.hidden=!area || document.body.dataset.workspace==='plot';
  if(!areaEye.hidden) {
    areaEye.disabled=plotLocks();
    if(areaEye.getAttribute('aria-pressed')!==String(area.enabled)) {
      areaEye.setAttribute('aria-pressed',String(area.enabled));
      areaEye.replaceChildren(icon(area.enabled?'plotted':'excluded'));
    }
  }
  if(area)areaEye.title=area.enabled?`Exclude ${kind(area)} from plot`:`Include ${kind(area)} in plot`;
  if(area)areaEye.setAttribute('aria-label',`Include ${kind(area)} in plot`);
  const panel = $('area-editor');
  const origin = $('btn-paper-origin');
  const atOrigin = area?.quad && Math.hypot(...paperAlignmentDelta(area.quad,state.project.plotter_pose)) < 1e-7;
  origin.hidden = !area || kind(area) !== 'paper';
  origin.disabled = aligningPaper || plotLocks() || !area?.quad || !!area?.problem || atOrigin;
  renderModeBar(area);
  if (!area) {
    panel.style.display = 'none';
    shownArea = shownGeometry = shownParents = shownUnits = shownFrame = shownVersion = null;
    editedGeometry.clear();
    return;
  }
  panel.style.display = 'block';
  $('area-title').textContent = area.name;
  const identity = `${state.project.slug}:${area.id}`;
  const parents = JSON.stringify([identity, area.parent, state.areas.map(a => [a.id, a.name, a.parent])]);
  if (parents !== shownParents) {
    renderParentChoices(area);
    shownParents = parents;
  }
  // Geometry is edited as a draft until Apply. Status, name, inclusion, and
  // unrelated-object updates must not re-fill these inputs or reset units.
  const geometry = JSON.stringify([identity, area.parent, area.coupled,
    enclosing(area)?.parent, area.units, area.rect, area.uv, area.quad, state.travel]);
  const frame = JSON.stringify([identity, area.parent, area.coupled]);
  const version = state.documentVersion;
  if (geometry !== shownGeometry) {
    // Keep only the fields being drafted. New coordinates on the other axes
    // still come through, so applying a width needn't undo a concurrent move.
    const changedExternally = version?.session !== shownVersion?.session ||
                              version?.composition !== shownVersion?.composition;
    const draft = changedExternally && frame === shownFrame
      ? Array.from(editedGeometry, field => [field, field.value]) : [];
    const previousUnits = shownUnits;
    renderUnits(area);
    if (identity !== shownArea) {
      shownArea = identity;
      seg.set($('area-shape'), area.is_rect === false ? 'quad' : 'rect');
    }
    fillShape(area);
    if (previousUnits === shownUnits) {
      for (const [field, value] of draft) {
        if (field.value !== value) { field.value = value; editedGeometry.add(field); }
      }
    }
    shownGeometry = geometry;
    shownFrame = frame;
  }
  shownVersion = version;
  $('area-units-hint').textContent = area.parent && area.coupled
    ? `Linked to ${enclosing(area)?.name || 'paper'}` : 'Origin: plotter home';

  renderReadout(area);
  renderCorners(area);

  const relative = !!area.parent;
  $('area-couple').style.display = relative ? 'inline-block' : 'none';
  $('area-couple').textContent = area.coupled ? 'Keep fixed on plotter' : `Move with ${kind(enclosing(area))}`;

}

// --- wiring -----------------------------------------------------------------

export function wire(opts = {}) {
  onChanged = opts.onChanged;
  const referenceFile=$('reference-photo-file');
  let referenceTarget;
  for(const button of document.querySelectorAll('[data-add-reference]'))button.onclick=()=>{
    referenceTarget={slug:state.project.slug,center:canvasCenter() || state.travel.map(n=>n/2)};
    const details=button.closest('details');
    if(details)details.open=false;else $('btn-canvas-add').click();
    referenceFile.click();
  };
  referenceFile.onchange=()=>guard(async()=>{
    const file=referenceFile.files[0],target=referenceTarget;referenceFile.value='';
    if(!file || state.project.slug!==target.slug)return;
    const base='/api/projects/'+encodeURIComponent(target.slug);
    const image=await upload(base+'/paper-backgrounds',file);
    const scale=6/Math.max(image.width,image.height),width=image.width*scale,height=image.height*scale;
    const [cx,cy]=target.center;
    const doc=await api(base+'/composition');
    const key='ref-photo-'+Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-');
    const name=file.name.replace(/\.[^.]+$/,'').slice(0,80) || 'Photo';
    const result=await api(base+'/composition/apply','POST',{base_revision:doc.revision,areas:[
      {key,name,kind:'paper',reference_photo:true,background:{asset:image.asset},
       rect:{x:cx-width/2,y:cy-height/2,width,height,unit:'in'}}
    ]});
    if(state.project.slug===target.slug)await select(result.refs[key].id);
  });
  wirePaperBackground(data=>applyProjectState(data,{external:true}));
  seg.wire($('area-shape'));
  for (const id of ['area-rect-fields','area-quad-fields']) {
    $(id).addEventListener('input', e => { if (e.target.matches('input')) editedGeometry.add(e.target); });
  }

  $('btn-paper-origin').onclick = async () => {
    const area = state.focus === 'area' ? selectedArea() : null;
    if (!area?.quad || area.problem || kind(area) !== 'paper' || plotLocks() || aligningPaper) return;
    aligningPaper = true;
    render();
    try {
      await alignPaperToOrigin(area);
    } finally {
      aligningPaper = false;
      render();
    }
  };

  $('btn-mode-done').onclick = () => { $('modebar').hidden = true; };

  $('btn-area-new').onclick = () => guard(async () => {
    // "Inside" means inside whatever the tree is pointing at - which, with a
    // piece selected, is the area that piece sits in.
    const parent = effectiveArea();
    if (!parent) return addPaper();
    const name = await promptBox('Name the new region', 'Region');
    if (name === null) return;
    const body = {name, kind:'region', auto_parent:true, parent:parent.id, u:0.25, v:0.25, w:0.5, h:0.5, units:'norm'};
    const intent = selectionIntent();
    apply(await api('/api/areas', 'POST', body), intent, true, true);
  });

  $('btn-canvas-page').onclick = $('btn-area-new-top').onclick = () => guard(addPaper);

  $('btn-area-rename').onclick = () => renameItem({kind:'area',id:selectedArea()?.id});

  $('btn-area-delete').onclick = async () => {
    const area = selectedArea();
    if (!area) return;
    await deleteSelection({areas:[area.id],artworks:[]});
  };

  $('area-parent').onchange = () => guard(async () => {
    const area = selectedArea();
    if (!area) return;
    const parent = $('area-parent').value || null;
    // Re-expressed against the new parent, so it does not move on the paper.
    apply(await api(`/api/areas/${area.id}/parent`, 'PUT', { parent }));
  });

  $('area-units').onchange = () => { const a = selectedArea(); if (a) changeUnits(a); };

  $('area-shape').onchange = () => { const a = selectedArea(); if (a) fillShape(a); };

  $('btn-area-apply').onclick = () => guard(async () => {
    const area = selectedArea();
    if (!area) return;
    const units = $('area-units').value;
    const relative = !!(area.parent && area.coupled);
    const storedUnits = relative ? 'norm' : units;
    if (shapeMode(area) === 'quad') {
      const corners = {};
      for (const [k] of QUAD) {
        const pt = [parseFloat($('area-q-' + k + '-x').value) || 0,
                    parseFloat($('area-q-' + k + '-y').value) || 0];
        corners[k] = relative ? modelPoint(pt, area, units) : pt;
      }
      apply(await api(`/api/areas/${area.id}/quad`, 'PUT', { corners, units: storedUnits }));
      return;
    }
    const num = (k) => parseFloat($('area-' + k).value) || 0;
    const [u, v] = relative ? modelPoint([num('u'), num('v')], area, units) : [num('u'), num('v')];
    const [w, h] = relative ? modelPoint([num('w'), num('h')], area, units) : [num('w'), num('h')];
    apply(await api(`/api/areas/${area.id}/rect`, 'PUT', {
      u, v, w, h, units: storedUnits,
    }));
  });

  $('btn-area-rectify').onclick = () => guard(async () => {
    const area = selectedArea();
    if (!area) return;
    apply(await api(`/api/areas/${area.id}/rectify`, 'POST'));
    seg.set($('area-shape'), 'rect');   // it is one now, so show it as one
    render();
    toast(`Region squared to its ${kind(enclosing(area))}.`);
  });

  $('area-couple').onclick = () => guard(async () => {
    const area = selectedArea();
    if (!area) return;
    const verb = area.coupled ? 'decouple' : 'couple';
    apply(await api(`/api/areas/${area.id}/${verb}`, 'POST'));
    toast(area.coupled
      ? 'Region fixed at its current position on the plotter.'
      : `Region now moves with ${enclosing(area)?.name || 'its paper'}.`);
  });

  $('area-eye').onclick = () => guard(async () => {
    const area = selectedArea();
    if (!area) return;
    apply(await api(`/api/areas/${area.id}/enabled`, 'PUT',
      { enabled: !area.enabled }));
  });

  document.querySelectorAll('[data-set]').forEach((b) => {
    b.onclick = () => guard(async () => {
      const area = selectedArea();
      if (!area) return;
      apply(await api(`/api/areas/${area.id}/corner`, 'POST', { which: b.dataset.set }));
    });
  });

  document.querySelectorAll('[data-goto]').forEach((b) => {
    b.onclick = () => guard(async () => {
      const area = selectedArea();
      if (!area) return;
      const st = await api(`/api/areas/${area.id}/goto_corner`, 'POST',
                           { which: b.dataset.goto });
      setState({ status: st });
    });
  });

  $('btn-area-clear-corners').onclick = async () => {
    const area = selectedArea();
    if (!area) return;
    if (!await confirmBox(`Clear the position of “${area.name}”?`,
      `The ${kind(area)} and its drawings stay. Its size or four corners will need to be set again before plotting.`)) return;
    guard(async () => apply(await api(`/api/areas/${area.id}/clear_corners`, 'POST')));
  };

  $('btn-area-trace').onclick = () => guard(async () => {
    const area = selectedArea();
    if (!area) return;
    const st = await api(`/api/areas/${area.id}/trace`, 'POST');
    setState({ status: st });
  });
}

export function select(areaId, {inspect=true}={}) {
  const intent=selectComponent('area',areaId);
  return guard(async () => apply(await api(`/api/areas/${areaId}/select`, 'POST'),intent,inspect,false,true));
}
