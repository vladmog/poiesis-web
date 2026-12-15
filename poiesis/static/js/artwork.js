// Artwork: what has been imported, what it is called, and where it goes.
//
// Each piece owns its own fit, alignment, margin and rotation. That is why
// merging is a real choice: two files merged keep the positions their own
// documents gave them, while two files left apart are each fitted to their
// area independently and simply overlap.

import { $, api, fmt, guard, text, toast, upload } from './api.js';
import { isFreehand, plotLocks, applyProjectState, plotPaths, selectedArtwork, setState, state,
         selectComponent, selectionIntent, selectionCurrent } from './store.js';
import * as crop from './crop.js';
import {wireFreehand} from './freehand.js';
import * as cad from './cad.js';
import {uploadPhoto} from './photos.js';
import * as generators from './generators.js';
import * as seg from './segment.js';
import * as sheets from './sheets.js';
import * as contents from './contents-drag.js';
import {centerPoint,wireCenterPad,wireCanvasPick} from './parameter-controls.js';
import {icon} from './icons.js';
import {editingPieces} from './store.js';
import {inverse} from './canvas-tools.js';
import {toUnits} from './stage.js';
import {bounds} from './resize-geometry.js';

let onChanged = null;
let shownArtwork = null, shownPlacement = null, shownAreaChoices = null;
let editingTextId = null, editingTextOptions = {}, textFileName = null, textDraftEpoch = 0;
const SOURCES = ['svg', 'photo', 'text', 'block', 'gen', 'cad', 'freehand'];

let creatingText=false;
function selectSource(name) {
  const text=name==='text' || name==='block';
  $('add-text-host').hidden=!text;
  if(text){
    const block=name==='block';
    if(!creatingText)startTextDraft(block);
    $('block-fields').hidden=!block;
    $('text-font').parentElement.hidden=block;
    $('btn-load-text').textContent=block?'Add block text':'Add text';
    textChanged();
  }
  for (const source of SOURCES) {
    $('tab-' + source).classList.toggle('active', source === name);
    if (source !== 'text' && source !== 'block') $('pane-' + source).style.display = source === name ? 'block' : 'none';
  }
}

/** A fresh Add action must never retain the identity of the last text edited. */
let addTarget=null;
async function resolvedTarget(target){
  if(!target)return null;
  const area=await (target.area.ready || target.area);
  if(state.project.slug!==target.project_slug)throw Error('Reopen the drawing’s project before importing.');
  return {area,project_slug:target.project_slug};
}
export async function addQuery(target=addTarget) {
  const resolved=await resolvedTarget(target);
  return resolved ? '?' + new URLSearchParams(resolved) : '';
}
export function prepareAdd(source = 'svg', area=null) {
  addTarget=area ? {area,project_slug:state.project.slug} : null;
  selectSource(source);
}

let shownText = null, textTarget = null;
function showHatchControls() {
  const spiral = $('block-hatch').value === 'spiral';
  $('block-angle').parentElement.hidden = spiral;
  $('block-picker').hidden = !spiral;
  $('block-pick-canvas').hidden = !editingTextId;
  updateBlockPad();
  for (const axis of ['x','y']) $('block-'+axis).parentElement.hidden = !spiral;
}
function updateBlockPad(){
  const pad=$('block-pad');
  pad.firstElementChild.textContent=$('text-input').value;
  pad.firstElementChild.style.fontWeight=$('block-weight').value==='bold'?'bold':'normal';
  centerPoint(pad,Number($('block-x').value)/100,Number($('block-y').value)/100);
}
function blockFields(active, opts={}) {
  $('block-fields').hidden = !active;
  $('text-font').parentElement.hidden = active;
  $('block-weight').value = opts.weight ?? 'regular';
  $('block-hatch').value = opts.hatch ?? 'parallel';
  $('block-spacing').value = opts.hatch_spacing_mm ?? .5;
  $('block-angle').value = opts.hatch_angle ?? 0;
  for (const axis of ['x','y']) $('block-'+axis).value = Math.round(100*(opts['spiral_center_'+axis] ?? .5));
  showHatchControls();
}
function startTextDraft(block=false) {
  creatingText=true;
  blockFields(block);
  textDraftEpoch += 1;
  shownText = null;
  textTarget = addTarget;
  editingTextId = null;
  $('block-pick-canvas').hidden=true;
  editingTextOptions = {};
  textFileName = null;
  $('add-text-host').append($('text-fields'));
  $('btn-load-text').hidden = false;
  $('text-input').value = '';
  updateBlockPad();
  $('btn-load-text').disabled = true;
  $('text-size').value = '0.5';
  $('text-align').value = 'left';
  $('text-line').value = '1.6';
  $('text-wrap').checked = true;
}

export function finishAdd(){
  if(!creatingText)return;
  creatingText=false;
  textDraftEpoch++;
  shownText=null;
  $('text-editor-host').append($('text-fields'));
  render();
}

function fillTextEditor(art) {
  $('text-editor-host').append($('text-fields'));
  const member = art.members[0], opts = member.text_options || {};
  textDraftEpoch += 1;
  editingTextId = art.id;
  editingTextOptions = opts;
  textFileName = null;
  $('text-input').value = member.text || '';
  const font = opts.font || member.detail?.font;
  blockFields(font==='Helvetica',opts);
  if (font && font!=='Helvetica') $('text-font').value = font;
  $('text-size').value = opts.size_in ?? 0.25;
  $('text-align').value = opts.align || 'left';
  $('text-line').value = opts.line_spacing ?? 1.6;
  $('text-wrap').checked = !!opts.wrap_to_area;
  $('btn-load-text').disabled = !member.text?.trim();
  $('btn-load-text').hidden = true;
}

const apply = (data, intent=null, inspect=true, selectionOnly=false) => {
  if (!data) return;
  const open=selectionCurrent(intent);
  if (!applyProjectState(data,{select:open?'art':null,intent})) return;
  onChanged?.({open:open && inspect,selectionOnly});
  return open;
};

// The list of pieces lives in plan.js now, nested under the areas they are
// placed in. Merging is still chosen there - one tick per piece - and acted on
// here, where the piece it would produce is being looked at.

export function canCombineSelection() {
  return state.picked.size >= 2 && !contents.getSelection().areas.length &&
    state.artworks.filter(art => state.picked.has(art.id)).every(art => art.kind === 'svg' && !art.effects?.length);
}

function renderMerge() {
  $('btn-art-merge').disabled = !!state.status?.busy || !canCombineSelection();
  $('btn-art-merge').title = 'Combine SVG files without drawing effects';
  const art = selectedArtwork();
  $('btn-art-split').style.display = art && art.merged ? 'inline-flex' : 'none';
}

// --- the selected piece -----------------------------------------------------

function renderAreaChoices(art) {
  const sel = $('art-area');
  sel.replaceChildren();
  const none = text('option', null, '— not placed —');
  none.value = '';
  sel.append(none);
  for (const area of state.areas) {
    const o = text('option', null, '   '.repeat(area.depth) + area.name);
    o.value = area.id;
    sel.append(o);
  }
  sel.value = art.area || '';
}

function renderMembers(art) {
  const wrap = $('art-members');
  wrap.replaceChildren();
  if (!art.merged) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = 'block';
  wrap.append(text('div', 'sub', 'Files in this drawing'));
  for (const m of art.members) {
    const line = text('div', 'member-row');
    line.append(text('span', 'member-name', m.name));
    if (m.cropped) line.append(text('span', 'badge', 'cropped'));
    const btn = text('button', null, 'Crop…');
    btn.onclick = () => crop.open(art.id, m.id, onChanged);
    line.append(btn);
    wrap.append(line);
  }
  if (art.page_mismatch) {
    // Merging trusts each file's own coordinates. When they were drawn on the
    // same page that is exactly right; when they were not, say so.
    wrap.append(text('div', 'warnbox',
      'These files were drawn on different page sizes ('
      + art.page_mismatch.differing.join(', ')
      + '), so lining them up by their own coordinates is a guess.'));
  }
}

function renderReadout(art) {
  const dl = $('art-readout');
  dl.replaceChildren();
  const rows = [
    // Cropped, Size is the frame you drew; Ink is what actually survives inside
    // it, which is what Contain scales.
    [art.cropped ? 'Crop' : 'Source size',
      `${fmt(art.width_in, 2)} × ${fmt(art.height_in, 2)} in`],
  ];
  const source = art.members[0]?.detail;
  if (art.kind === 'photo' && source?.width_px && source?.height_px) {
    rows[0] = ['Photo size', `${source.width_px} × ${source.height_px} px`];
  }
  if (art.kind === 'cad' && source) {
    rows[0] = ['Model', source.format];
    rows.push(['Triangles', String(source.faces)]);
  }
  const piece=state.plan?.pieces.find(p=>p.artwork===art.id);
  const placed=piece ? bounds(plotPaths(piece).flat()) : null;
  if(placed)rows.unshift(['Plotted size',`${fmt(placed[2]-placed[0],2)} × ${fmt(placed[3]-placed[1],2)} in`]);
  if (art.cropped) {
    rows.push(['Ink', `${fmt(art.ink_size_in[0], 2)} × ${fmt(art.ink_size_in[1], 2)} in`]);
  }
  rows.push(['Paths', String(art.path_count)]);
  if (art.kind === 'text' && art.members[0].detail) {
    rows.push(['Lines', String(art.members[0].detail.lines ?? '—')]);
  }
  if (art.kind === 'gen' && art.members[0].detail) {
    const d = art.members[0].detail;
    rows.push(['Generator', d.generator_name || art.generator || '—']);
    if (d.area_size) {
      rows.push(['Drawn at', `${fmt(d.area_size[0], 2)} × ${fmt(d.area_size[1], 2)} in`]);
    }
  }
  const skipped = art.members.reduce((n, m) => n + ((m.detail && m.detail.skipped) || 0), 0);
  if (skipped) rows.push(['Skipped', String(skipped)]);
  for (const [k, v] of rows) {
    dl.append(text('dt', null, k));
    dl.append(text('dd', null, v));
  }
  if (!art.path_count) {
    dl.append(text('dt', null, 'Note'));
    const empty = {photo:'No ink in this frame with these settings', cad:'No visible lines from this view'};
    dl.append(text('dd', 'bad', empty[art.kind] || 'The crop leaves nothing to plot'));
  }
  if (art.gen_error) {
    dl.append(text('dt', null, 'Note'));
    dl.append(text('dd', 'bad', art.gen_error));
  }
  const gen = art.kind === 'gen' && art.members[0].detail;
  if (gen && gen.placeholder) {
    dl.append(text('dt', null, 'Note'));
    dl.append(text('dd', 'bad',
      'Not in a drawing area yet, so it is drawn at a placeholder size'));
  }
  if (gen && gen.reset_params && gen.reset_params.length) {
    // The .py was edited and the saved settings no longer fit it. Say which,
    // rather than quietly changing the drawing.
    const n = gen.reset_params.length;
    dl.append(text('dt', null, 'Note'));
    dl.append(text('dd', null,
      `${n} setting${n === 1 ? '' : 's'} reset: ${gen.reset_params.join(', ')}`));
  }
  if (art.members.some((m) => m.detail && m.detail.overflowed)) {
    dl.append(text('dt', null, 'Note'));
    dl.append(text('dd', 'bad', 'A word is wider than the column'));
  }
  if (art.members.some((m) => m.detail && m.detail.viewport_ignored)) {
    dl.append(text('dt', null, 'Note'));
    dl.append(text('dd', null,
      'The file gave no usable size, so it was read at 96 units per inch'));
  }
}

export function render() {
  if (!state.project) return;
  // Pieces that no longer exist cannot stay ticked for a merge.
  for (const id of [...state.picked]) {
    if (!state.artworks.some((a) => a.id === id)) state.picked.delete(id);
  }
  // One selection: this editor is up only while the tree is pointing at a piece.
  const art = state.focus === 'art' ? selectedArtwork() : null;
  const panel = $('art-editor');
  const eye = $('art-enabled');
  eye.hidden = !art;
  if (!art) {
    shownText = null;
    panel.style.display = 'none';
    shownArtwork = shownPlacement = shownAreaChoices = null;
    return;
  }
  panel.style.display = 'block';
  renderMerge();
  $('text-editor-host').hidden = art.kind !== 'text';
  const textKey = art.kind === 'text'
    ? JSON.stringify([state.project.slug, art.id, art.members[0].text, art.members[0].text_options]) : null;
  const activeDraft = shownText && editingTextId === art.id && textSaves.has(art.id)
    && $('text-editor-host').contains($('text-fields'));
  if(!creatingText){
    if (textKey && textKey !== shownText && !activeDraft) fillTextEditor(art);
    shownText=textKey;
  }
  $('btn-freehand-edit').hidden = !isFreehand(art);
  $('btn-freehand-assign').hidden=!isFreehand(art);
  $('btn-freehand-assign').disabled=plotLocks();
  $('btn-freehand-edit').disabled = plotLocks();
  $('btn-cad-edit').hidden = art.kind !== 'cad';
  $('btn-cad-edit').disabled = plotLocks();
  $('art-title').textContent = art.name;
  const identity = `${state.project.slug}:${art.id}`;
  const otherArtwork = identity !== shownArtwork;
  const standaloneSvg = art.kind === 'svg' && !art.merged;
  $('drawing-section').hidden = standaloneSvg;
  if (otherArtwork) {
    $('art-details').querySelector('summary').textContent = standaloneSvg ? 'SVG details' : 'Drawing details';
  }
  const choices = JSON.stringify([identity, art.area, state.areas.map(a => [a.id, a.name, a.parent, a.depth])]);
  if (choices !== shownAreaChoices) {
    renderAreaChoices(art);
    shownAreaChoices = choices;
  }
  const placementKey = JSON.stringify([identity, art.fit_mode, art.align, art.margin, art.rotate_deg, art.custom_size]);
  if (placementKey !== shownPlacement) {
    seg.set($('fit-mode'), art.custom_size ? '' : art.fit_mode);
    seg.set($('fit-align'), art.align);
    if (otherArtwork || document.activeElement !== $('fit-margin')) $('fit-margin').value = art.margin;
    if (otherArtwork || document.activeElement !== $('fit-rotate')) $('fit-rotate').value = art.rotate_deg;
    shownPlacement = placementKey;
  }
  shownArtwork = identity;

  if (eye.getAttribute('aria-pressed') !== String(art.enabled)) {
    eye.setAttribute('aria-pressed',String(art.enabled));
    eye.replaceChildren(icon(art.enabled ? 'plotted' : 'excluded'));
    eye.title = art.enabled ? 'Hide drawing and exclude from plot' : 'Show drawing and include in plot';
  }
  eye.disabled = plotLocks();
  // An area-local generator was drawn to the area's own edges, so fit,
  // alignment, margin and rotation have nothing left to decide. Hiding them
  // beats leaving controls up that are quietly ignored.
  $('art-placement').style.display = art.space === 'area-local' ? 'none' : 'block';
  $('btn-crop').style.display = art.croppable ? 'flex' : 'none';
  $('btn-crop').textContent = crop.isOpen() ? 'Editing crop…' : 'Edit crop…';
  $('member-controls').hidden = !art.merged;
  renderMembers(art);
  renderReadout(art);
}

// --- wiring -----------------------------------------------------------------

function placement() {
  // Rotation is a free angle, so keep it in 0-360 whatever gets typed: the
  // spinner runs past its own max, and a negative turn is the same as a
  // positive one the other way round.
  const box = $('fit-rotate');
  const deg = ((parseFloat(box.value) || 0) % 360 + 360) % 360;
  const shown = String(Math.round(deg * 100) / 100);
  if (box.value !== shown) box.value = shown;
  return {
    fit_mode: seg.value($('fit-mode')),
    align: seg.value($('fit-align')),
    margin: parseFloat($('fit-margin').value) || 0,
    rotate_deg: deg,
  };
}

function textOptions() {
  return {
    ...($('block-fields').hidden ? {font:$('text-font').value} : {
      font:'Helvetica', weight:$('block-weight').value, hatch:$('block-hatch').value,
      hatch_spacing_mm:Number($('block-spacing').value), hatch_angle:Number($('block-angle').value),
      spiral_center_x:Number($('block-x').value)/100, spiral_center_y:Number($('block-y').value)/100,
    }),
    size_in: parseFloat($('text-size').value) || 0.25,
    align: $('text-align').value,
    line_spacing: parseFloat($('text-line').value) || 1.6,
    wrap_to_area: $('text-wrap').checked,
    wrap_width_in: $('text-wrap').checked ? undefined
      : editingTextId && !editingTextOptions.wrap_to_area ? editingTextOptions.wrap_width_in : null,
  };
}

// Keep each queued edit tied to its drawing when the inspector changes.
const textSaves = new Map();
function textChanged() {
  if (!$('block-picker').hidden) updateBlockPad();
  const raw = $('text-input').value;
  const blockInputs = $('block-fields').hidden ? [] : [...$('block-fields').querySelectorAll('input')];
  const invalid = blockInputs.some(field => !field.parentElement.hidden && (!field.value || !field.validity.valid));
  $('btn-load-text').disabled = !raw.trim() || invalid;
  const id = editingTextId;
  if (!id) return;
  const slot = textSaves.get(id) || {slug:state.project.slug};
  clearTimeout(slot.timer);
  slot.pending = null;
  if (invalid || !raw.trim() || ['text-size','text-line'].some(key=>{
    const field=$(key);
    return !field.value || field.validity.badInput || field.validity.rangeUnderflow;
  })) {
    if (!slot.saving) textSaves.delete(id);
    return;
  }
  slot.pending = {text:raw, options:textOptions()};
  textSaves.set(id,slot);
  slot.timer = setTimeout(()=>flushText(id,slot),200);
}

async function flushText(id,slot) {
  clearTimeout(slot.timer);
  if (slot.saving || !slot.pending) return;
  slot.saving=true;
  try {
    while (slot.pending && state.project?.slug===slot.slug) {
      const body=slot.pending;
      slot.pending=null;
      const data=await api(`/api/artwork/${id}/text?canvas_preview=true`, 'PUT', body);
      if (applyProjectState(data,{external:true})) onChanged?.({open:false});
    }
  } catch (error) {
    toast(error.message,true);
  } finally {
    slot.saving=false;
    if (slot.pending && state.project?.slug===slot.slug) flushText(id,slot);
    else textSaves.delete(id);
  }
}

export function wire(opts = {}) {
  onChanged = opts.onChanged;
  seg.wire($('fit-mode'));
  seg.wire($('fit-align'));

  for (const name of SOURCES) $('tab-' + name).onclick = () => selectSource(name);
  const editSketch=wireFreehand({
    target:()=>addTarget?.area || state.project?.selected_area,
    start:()=>{sheets.close();opts.onFreehandStart();},
    saved:async(id,slug,intent)=>{
      if(state.project?.slug!==slug)return;
      const data=await api('/api/project');
      if(data.project.slug!==slug)return;
      data.project.selected_artwork=id;
      apply(data,intent,false);
      return data.document_version;
    }
  });
  $('btn-freehand-assign').onclick=()=>guard(()=>editSketch(selectedArtwork(),true));
  $('btn-freehand-edit').onclick=()=>guard(()=>editSketch(selectedArtwork()));
  wireCenterPad($('block-pad'),(x,y)=>{
    $('block-x').value=Math.round(x*100); $('block-y').value=Math.round(y*100);
    textChanged();
  });
  $('block-pad').addEventListener('pickcancel',updateBlockPad);
  wireCanvasPick($('block-pick-canvas'),()=>{
    const id=editingTextId, slug=state.project.slug;
    const quad=editingPieces().find(p=>p.artwork===id)?.effect_quad;
    if(!quad){toast('The drawing preview is still loading.');return;}
    return (x,y)=>{
      if(id!==editingTextId || slug!==state.project.slug)return;
      const uv=inverse(quad,toUnits(x,y));
      if(!uv)return;
      for(const [i,axis] of ['x','y'].entries()) $('block-'+axis).value=Math.round(100*Math.max(0,Math.min(1,uv[i])));
      textChanged();
    };
  });
  $('block-hatch').oninput = showHatchControls;
  $('text-fields').addEventListener('input', ev=>{
    if (!ev.isComposing && ev.target.type!=='file') textChanged();
  });
  $('text-input').addEventListener('compositionend',textChanged);
  $('text-fields').addEventListener('focusout', ev=>{
    if ($('text-fields').contains(ev.relatedTarget)) return;
    const slot=textSaves.get(editingTextId);
    if (slot) flushText(editingTextId,slot);
  });

  // Several files at once: each becomes its own piece, ready to be merged.
  $('svg-file').onchange = async (ev) => {
    const files = [...ev.target.files];
    ev.target.value = '';
    let imported = 0;
    const intent=selectionIntent();
    const target=addTarget;
    for (const f of files) {
      const data = await guard(async() => upload('/api/artwork/svg/upload'+await addQuery(target), f));
      if (!data) break;
      apply(data,intent);
      imported += 1;
    }
    if (imported && imported === files.length) {
      sheets.close();
      if (imported > 1) toast(`Imported ${imported} files.`);
    }
  };

  cad.wire(() => onChanged?.({open:false}));
  $('btn-cad-edit').onclick = () => cad.open(selectedArtwork());
  $('cad-file').onchange = ev => guard(async () => {
    const input = ev.target, [file] = input.files;
    input.value = '';
    if (!file) return;
    const intent = selectionIntent();
    input.disabled = true;
    $('cad-import-status').textContent = 'Importing model…';
    try {
      const target=await resolvedTarget(addTarget);
      const data = await cad.uploadModel(file,target?.area,target?.project_slug);
      if (!data) return;
      apply(data,intent);
      if (selectionCurrent(intent) && sheets.isOpen('sheet-art') && selectedArtwork()?.id === data.project.selected_artwork) {
        sheets.close();
        cad.open(selectedArtwork());
      }
    } finally {
      input.disabled = false;
      $('cad-import-status').textContent = '';
    }
  });

  $('photo-file').onchange = ev => guard(async () => {
    const [file] = ev.target.files;
    ev.target.value = '';
    if (!file) return;
    const intent = selectionIntent();
    ev.target.disabled = true;
    try {
      const target=await resolvedTarget(addTarget);
      const data = await uploadPhoto(file,target?.area,target?.project_slug);
      apply(data, intent);
      if (selectionCurrent(intent)) sheets.close();
    } finally { $('photo-file').disabled = false; }
  });

  $('btn-load-svg').onclick = () => guard(async () => {
    const path = $('svg-path').value.trim();
    if (!path) return;
    const intent=selectionIntent();
    apply(await api('/api/artwork/svg'+await addQuery(), 'POST', { path }),intent);
    sheets.close();
  });

  $('btn-load-text').onclick = () => guard(async () => {
    if (editingTextId) return;
    const raw = $('text-input').value;
    if (!raw.trim()) { $('text-input').focus(); return; }
    const intent=selectionIntent();
    const button = $('btn-load-text'),epoch=textDraftEpoch;
    const payload={text:raw,name:textFileName || raw.trim().split('\n')[0].slice(0,40) || 'Text',options:textOptions()};
    button.disabled = true;
    try {
      const data=await api('/api/artwork/text'+await addQuery(textTarget),'POST',payload);
      if(epoch===textDraftEpoch && sheets.isOpen('sheet-art'))sheets.close();
      if (apply(data,intent)) $('drawing-section').open = true;
    } finally { button.disabled = !$('text-input').value.trim(); }
  });

  $('text-file').onchange = (ev) => guard(async () => {
    const f = ev.target.files[0], epoch = textDraftEpoch;
    ev.target.value = '';
    if (!f) return;
    const raw = await f.text();
    if (epoch !== textDraftEpoch) return;
    textFileName = f.name;
    $('text-input').value = raw;
    textChanged();
    $('text-input').focus({preventScroll: true});
  });

  $('btn-art-rename').onclick = () => contents.renameItem({kind:'art',id:selectedArtwork()?.id});

  $('btn-art-delete').onclick = () => {
    const art = selectedArtwork();
    if (art) return contents.deleteSelection({areas:[], artworks:[art.id]});
  };

  $('btn-art-merge').onclick = () => guard(async () => {
    if (!canCombineSelection()) return;
    const ids = state.artworks.filter((a) => state.picked.has(a.id)).map((a) => a.id);
    const intent=selectionIntent();
    const result = await api('/api/artwork/merge', 'POST', { ids });
    state.picked.clear();
    apply(result,intent);
    toast('Combined. Original file positions kept.');
  });

  $('btn-art-split').onclick = () => guard(async () => {
    const art = selectedArtwork();
    if (!art) return;
    const intent=selectionIntent();
    const result = await api(`/api/artwork/${art.id}/split`, 'POST');
    state.picked.clear();
    apply(result,intent);
  });

  $('art-area').onchange = () => guard(async () => {
    const art = selectedArtwork();
    if (!art) return;
    // A generator's uncommitted drawing was made for the area it was sitting
    // in, so moving it somewhere else calls that drawing off. Otherwise it
    // stays up over the re-planned piece and the move looks like it did
    // nothing until the next setting is touched.
    generators.stopPreview();
    apply(await api(`/api/artwork/${art.id}/area`, 'PUT',
      { area: $('art-area').value || null }));
  });

  $('art-enabled').onclick = () => guard(async () => {
    const art = selectedArtwork();
    if (!art) return;
    apply(await api(`/api/artwork/${art.id}/enabled`, 'PUT',
      { enabled: !art.enabled }));
  });

  // Placement belongs to the piece, not to the app: changing one piece's
  // margin must never quietly move another.
  for (const id of ['fit-mode', 'fit-align', 'fit-margin', 'fit-rotate']) {
    $(id).onchange = () => guard(async () => {
      const art = selectedArtwork();
      if (!art) return;
      apply(await api(`/api/artwork/${art.id}/placement`, 'PUT', placement()));
    });
  }

  $('btn-crop').onclick = () => {
    const art = selectedArtwork();
    if (!art) return;
    if (crop.isOpen()) crop.close();
    else crop.open(art.id, null, onChanged);
  };
}

/** Point the inspector at one piece. The tree calls this; so does nothing else. */
export function select(artworkId, {inspect=true}={}) {
  const intent=selectComponent('art',artworkId);
  return guard(async () =>
    apply(await api(`/api/artwork/${artworkId}/select`, 'POST'),intent,inspect,true));
}
