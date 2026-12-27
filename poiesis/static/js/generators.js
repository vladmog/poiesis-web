// Generators: picking one, and tweaking the settings it declares.
//
// The settings form is built from a schema the server read out of a .py file,
// which makes this the one panel whose fields are not written out in the HTML.
// See genform.js for the building; this module is about when to build it, and
// what to do when a value moves.
//
// Live update, in one place:
//
//   dragging   -> oninput  -> POST .../generator/preview -> draw, save nothing
//   letting go -> onchange -> PUT  .../generator         -> commit, re-plan
//
// The split is at the route, not at a timer. The preview route never touches
// the project file, so no amount of dragging can write to disk; the commit
// route writes exactly once. The debounce below is only about not asking the
// server more often than it can answer.

import { $, api, confirmBox, guard, text, toast } from './api.js';
import { applyProjectState, selectedArtwork, selectionIntent, state } from './store.js';
import {matrixForm} from './fret-matrix.js';
import * as genform from './genform.js';
import * as preview from './preview.js';

let onChanged = null;

// The library listing. Not in the store: it changes only when the user asks,
// and putting it there would re-render every panel to no purpose.
let library = { generators: [], shared_dir: null, project_dir: null };

// Which form is currently built, so a re-render does not rebuild it under the
// user's hands. Same latch `areas.js` uses for its shape select.
let shownForm = null;
let commitVersion = 0;
const pendingEdits = new Map();
const commitQueues = new Map();

const apply = (data, intent=null) => {
  if(data&&applyProjectState(data,{select:intent?'art':null,intent}))return onChanged&&onChanged();
};

const found = (id) => library.generators.find((g) => g.id === id) || null;

// --- talking to the preview route ------------------------------------------

let timer = null;
let inFlight = false;
let pending = null;
let era = 0;               // bumped whenever the drawing on screen is called off
let previewContext = null;
let previewError = null;
const DEBOUNCE_MS = 80;

function schedule(aid, params) {
  // A later input invalidates an earlier response even before the next
  // request starts. Keep the last visible draft while the new one is drawn.
  previewContext = { aid, project: state.project?.slug, document:state.documentVersion, version: ++era };
  pending = { ...previewContext, params };
  previewError = null;
  armPreview();
  return era;
}

function armPreview() {
  if (timer || inFlight || !pending) return;
  timer = setTimeout(fire, DEBOUNCE_MS);
}

async function fire() {
  timer = null;
  if (inFlight || !pending) return;
  const { aid, params, project, version: mine } = pending;
  pending = null;
  inFlight = true;
  try {
    const r = await api(`/api/artwork/${aid}/generator/preview`, 'POST', { params });
    // Only draw what is still being asked about: a reply for a piece the user
    // has since navigated away from would put someone else's drawing up, and a
    // reply to a preview that has since been called off would put back a
    // drawing the committed plan has already replaced. The second one is the
    // one that bites: letting go of a slider commits and stops the preview
    // while the last drag's request is still out, so its reply would pin the
    // piece to the settings *and the drawing area* it was drawn for, and every
    // later plan would be painted over by it.
    if (mine !== era || state.project?.slug !== project || state.focus !== 'art'
        || selectedArtwork()?.id !== aid) return;
    previewError = r.ok ? null : r.error;
    showError(r.ok ? null : r.error);
    if (r.ok && selectedArtwork() && selectedArtwork().id === aid) {
      preview.setGeneratorPreview({ artwork: aid, polylines: r.polylines, pen_runs:r.pen_runs });
    }
  } catch (e) {
    // Only the network gets here - a generator that raised answers 200 with a
    // message, because an error while dragging is a state, not an event.
  } finally {
    inFlight = false;
    armPreview();
  }
}

// Call off the uncommitted drawing: nothing queued, nothing on screen, and no
// reply still on its way gets to put one back. Exported because moving a piece
// into another drawing area invalidates a preview drawn for the old one, and
// that happens over in the artwork panel.
export function stopPreview() {
  era += 1;
  pending = null;
  previewContext = null;
  previewError = null;
  if (timer) { clearTimeout(timer); timer = null; }
  preview.setGeneratorPreview(null);
}

// A superseded plan request can finish before its replacement. Only remove a
// saved draft when the app actually applies a current plan (including empty).
export function planApplied() {
  if (previewContext?.committed) stopPreview();
}

function showError(message) {
  const box = $('gen-error');
  box.style.display = message ? 'block' : 'none';
  box.textContent = message || '';
}

// --- the picker -------------------------------------------------------------

function renderPicker() {
  const sel = $('gen-pick');
  const keep = sel.value;
  sel.replaceChildren();
  for (const g of library.generators) {
    if (g.shadowed) continue;          // the project's own copy is the one meant
    const label = g.ok ? g.name : `${g.name} — ${g.error}`;
    const o = text('option', null, label);
    o.value = g.id;
    // A broken generator is still listed, so the reason is visible, but it
    // cannot be chosen.
    o.disabled = !g.ok;
    sel.append(o);
  }
  if (keep && found(keep)) sel.value = keep;
  const picked = found(sel.value);
  $('gen-desc').textContent = picked
    ? (picked.ok ? (picked.description || '') : picked.error)
    : 'No programs found.';
  $('btn-gen-add').disabled = !picked || !picked.ok;
  $('btn-gen-import').disabled = !picked || picked.scope !== 'shared';
  $('gen-where').textContent = library.project_dir
    ? `Shared: ${library.shared_dir} · This project: ${library.project_dir}`
    : '';
}

export async function refresh() {
  const data = await guard(() => api('/api/generators'));
  if (data) {
    library = data;
    renderPicker();
    // A reload can change a schema, which has to rebuild the open form.
    shownForm = null;
    render();
  }
}

// --- the settings form ------------------------------------------------------

function commit(aid, params) {
  const project = state.project?.slug;
  const key = `${project}:${aid}`;
  const version = ++commitVersion;
  pendingEdits.set(key, { version, params });
  // Choice controls have no input event, so also request their live drawing.
  // Retain the last draft until its committed plan has actually been painted.
  const draftVersion = schedule(aid, params);
  const write = (commitQueues.get(key) || Promise.resolve()).then(() => {
    // Coalesce queued changes while preserving server write order. An older
    // slow save must not become the final stored state after a newer edit.
    if (pendingEdits.get(key)?.version !== version || state.project?.slug !== project) return null;
    return api(`/api/artwork/${aid}/generator`, 'PUT', { params, replace: true });
  });
  // Serialize writes only. A slow motion-plan estimate must not prevent the
  // next parameter value being saved or its latest preview being requested.
  const queuedWrite = write.catch(() => {});
  commitQueues.set(key, queuedWrite);
  const task = guard(async () => {
    try {
      let data = await write;
      if (pendingEdits.get(key)?.version !== version) return;
      if (data && state.project?.slug === project) {
        // A save can finish after the user opens another artwork or paper.
        // Refresh that newer document snapshot and keep its current focus.
        if (state.focus !== 'art' || state.project?.selected_artwork !== aid) {
          data = await api('/api/project');
        }
        if (state.project?.slug !== project || pendingEdits.get(key)?.version !== version) return;
        const selection = {
          selected_area: state.project.selected_area,
          selected_artwork: state.project.selected_artwork,
        };
        pendingEdits.delete(key);
        applyProjectState({ ...data, project: { ...data.project, ...selection } });
        if (draftVersion === era && previewContext) previewContext.committed = true;
        await (onChanged && onChanged());
      }
    } finally {
      if (pendingEdits.get(key)?.version === version) {
        pendingEdits.delete(key);
        if (draftVersion === era) stopPreview();
        render();
      }
    }
  });
  task.finally(() => { if (commitQueues.get(key) === queuedWrite) commitQueues.delete(key); });
  return task;
}

export function render() {
  const art = selectedArtwork();
  if (previewContext && (state.project?.slug !== previewContext.project
      || art?.id !== previewContext.aid || state.focus !== 'art')) stopPreview();
  const version = state.documentVersion;
  const changedLayout = previewContext && (previewContext.document?.session !== version?.session ||
                                            previewContext.document?.composition !== version?.composition);
  if (changedLayout) stopPreview(); // stale paths use the old placement, including replies still in flight
  const panel = $('gen-editor');
  if (!art || art.kind !== 'gen') {
    panel.style.display = 'none';
    shownForm = null;
    return;
  }
  panel.style.display = 'block';

  const rec = found(art.generator);
  const params = rec && rec.ok ? rec.params : [];
  const values = pendingEdits.get(`${state.project?.slug}:${art.id}`)?.params
    || (art.members[0] && art.members[0].gen_params) || {};

  $('gen-title').textContent = rec ? rec.name : art.generator;
  $('gen-space').textContent = art.space === 'area-local'
    ? 'Draws straight onto the drawing area’s four corners.'
    : 'Drawn in a square and placed like an imported drawing.';
  $('btn-gen-promote').style.display =
    rec && rec.scope === 'project' ? 'block' : 'none';
  $('btn-gen-promote').textContent = rec?.shadows ? 'Replace library copy…' : 'Save to library';

  // Missing or broken generators have no schema to show, so say why instead.
  if (!rec) {
    showError(`There is no program called “${art.generator}” any more.`);
    $('gen-fields').replaceChildren();
    shownForm = null;
    return;
  }
  if (!rec.ok) {
    showError(rec.error);
    $('gen-fields').replaceChildren();
    shownForm = null;
    return;
  }
  showError(previewError || art.gen_error || null);

  const key = `${state.project?.slug}:${art.id}:${art.generator}:${genform.stamp(params)}`;
  if (key !== shownForm) {
    // A different piece, a different generator, or a schema that changed under
    // us: build the form. Otherwise leave it entirely alone - `renderAll` runs
    // after every mutation in the app, and rebuilding here would take the
    // field out from under whoever is typing in it.
    shownForm = key;
    const form = genform.build(params, values, {
      onInput: () => schedule(art.id, genform.read(params, $('gen-fields'))),
      onChange: () => commit(art.id, genform.read(params, $('gen-fields'))),
    });
    if(art.generator==='fretboard_matrix' && form.querySelector('[data-key=positions]')){
      matrixForm(form,()=>schedule(art.id,genform.read(params,form)),()=>commit(art.id,genform.read(params,form)));
    }
    $('gen-fields').replaceChildren(form);
    return;
  }

  const form=$('gen-fields').firstElementChild;
  if(form?.matrixDragging?.())return;
  // Same form: refresh values the server may have adjusted, but never write
  // into the control the user is currently in.
  for (const p of params) {
    const node = $('gen-fields').querySelector(
      `[data-key="${p.key}"][data-role="value"]`);
    const slider = $('gen-fields').querySelector(
      `[data-key="${p.key}"][data-role="slider"]`);
    // The slider and number box are one value. While either is being edited,
    // preserve both; the commit reads the number box even during a slider drag.
    if (!node || node === document.activeElement || slider === document.activeElement) continue;
    const v = p.key in values ? values[p.key] : p.default;
    if (p.type === 'bool') node.checked = !!v;
    else node.value = v;
    if (slider) slider.value = v;
  }
  genform.updateVisibility(params, $('gen-fields'));
  form?.refreshMatrix?.();
  if (changedLayout && $('gen-fields').contains(document.activeElement) &&
      !pendingEdits.has(`${state.project.slug}:${art.id}`)) {
    schedule(art.id, genform.read(params, $('gen-fields')));
  }
}

// --- wiring -----------------------------------------------------------------

export function wire(opts = {}) {
  onChanged = opts.onChanged;

  $('gen-pick').onchange = renderPicker;

  $('btn-gen-add').onclick = () => guard(async () => {
    const gid = $('gen-pick').value;
    if (!gid) return;
    stopPreview();
    const intent=selectionIntent();
    apply(await api('/api/artwork/generated', 'POST', { generator: gid }),intent);
  });

  $('btn-gen-reload').onclick = () => guard(async () => {
    stopPreview();
    apply(await api('/api/generators/reload', 'POST'));
    await refresh();
    toast('Programs reloaded.');
  });

  $('btn-gen-import').onclick = () => guard(async () => {
    const gid = $('gen-pick').value;
    if (!gid) return;
    apply(await api(`/api/generators/${gid}/import`, 'POST'));
    await refresh();
    toast('Copied into this project. Edits to it now only affect this project.');
  });

  $('btn-gen-promote').onclick = () => guard(async () => {
    const art = selectedArtwork();
    if (!art || !art.generator) return;
    const rec = found(art.generator);
    if (rec?.shadows && !await confirmBox('Replace library copy?',
      'Other projects that use this program will use this file.')) return;
    await api(`/api/generators/${art.generator}/promote${rec?.shadows ? '?overwrite=true' : ''}`, 'POST');
    await refresh();
    toast(rec?.shadows ? 'Library copy replaced.' : 'Program saved to library.');
  });

  $('btn-gen-reset').onclick = () => guard(async () => {
    const art = selectedArtwork();
    const rec = art && found(art.generator);
    if (!rec || !rec.ok) return;
    shownForm = null;                  // the values change, so rebuild
    await commit(art.id, Object.fromEntries(
      rec.params.map((p) => [p.key, p.default])));
  });
}
