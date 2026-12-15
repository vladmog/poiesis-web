// The plan: one tree of areas with the artwork placed in them.
//
// This replaces the two lists the app used to have. They were the same thing
// cut in half: the only way to learn which piece landed in which area was to
// select every piece in turn and read its Drawing area select. Here the indent
// is the containment, so it is legible without clicking anything.
//
// There is one selection. The server still keeps two ids - a selected area and
// a selected artwork - because a piece and the area it sits in are different
// records; `state.focus` says which of the two this tree is pointing at, and
// therefore which one the inspector is showing.

import { $, api, fmt, guard, text } from './api.js';
import { plotLocks, applyProjectState, areaById, areaExcluded, plotPaths, state } from './store.js';
import { icon } from './icons.js';
import * as areas from './areas.js';
import * as artwork from './artwork.js';
import * as contents from './contents-drag.js';

const CORNERS = ['tl', 'tr', 'br', 'bl'];

// Which branches are folded shut. Deliberately not in the project file: it is
// about the view, not the work, and a project opened on the phone should not
// change how it looks on the desktop.
const collapsed = new Set();

let onPicked = null;
let onSelect = null;
let onChanged = null;
let combining = false;
let previousPickCount = 0;
let shownProject = null;
let renderedStamp = null;

function renderSelection() {
  const selection=contents.getSelection(), count=selection.areas.length+selection.artworks.length+selection.groups.length;
  $('selection-bar').classList.toggle('has-parameter-selection',!!selection.groups.length);
  document.body.dataset.selecting = String(combining);
  if ($('selection-bar')) $('selection-bar').hidden = !combining;
  if ($('btn-art-select')) {
    $('btn-art-select').hidden = combining;
    $('btn-art-select').disabled = busy() || !state.artworks.length && !state.areas.length && !state.project?.variables?.groups?.length;
    $('btn-art-select').textContent = 'Select';
  }
  $('btn-selection-cancel').hidden = !combining;
  $('selection-count').hidden = !combining;
  $('selection-count').textContent = `${count} selected`;
  $('btn-art-merge').hidden = selection.areas.length>0;
  $('btn-art-merge').disabled = busy() || !artwork.canCombineSelection();
  $('selection-bar').querySelector('[data-save-collection]').disabled = busy() || !count;
  for(const id of ['btn-contents-move','btn-contents-duplicate','btn-contents-delete'])if($(id))$(id).disabled=busy()||!count;
}

function chooseTogether(active) {
  combining = active;
  contents.clearSelection();
  previousPickCount = 0;
  render();
  if (onPicked) onPicked();
  renderSelection();
}

export const capturedCount = (area) => (area.quad ? 4
  : CORNERS.filter((k) => area.corners && area.corners[k]).length);

const busy = () => contents.isBusy();

function pick(node,kind,id,name) {
  const chosen=contents.getSelection(), checked=(kind==='area'?chosen.areas:chosen.artworks).includes(id);
  const input=text('input','pick');input.type='checkbox';input.checked=checked;
  input.setAttribute('aria-label',`Select ${name}`);input.disabled=busy();
  input.onclick=ev=>{ev.stopPropagation();contents.toggleSelection(kind,id);};node.append(input);
}

/** Every artwork placed in one area, in the project's own order. */
const inArea = (id) => state.artworks.filter((a) => a.area === id);

/** Areas that hold work but cannot be drawn in: the plot will refuse them. */
export function blockedAreas() {
  return state.areas.filter((a) => a.enabled && !areaExcluded(a.id)
    && (a.problem || !a.quad)
    && state.artworks.some((w) => w.enabled && w.area === a.id));
}

// --- one row ----------------------------------------------------------------

function shell(depth, extra) {
  const node = text('div', 'row' + (extra ? ' ' + extra : ''));
  node.style.setProperty('--depth', depth);
  if (depth > 0) node.classList.add('child-row');
  node.tabIndex = 0;
  node.setAttribute('role', 'button');
  if (node.classList.contains('sel')) node.setAttribute('aria-current', 'true');
  node.addEventListener('keydown', ev => { if (ev.target === node && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); node.click(); } });
  return node;
}

function caret(area, hasChildren) {
  if (!hasChildren) return text('span', 'slot');
  const {id, name} = area;
  const expanded = !collapsed.has(id);
  const b = text('button', 'caret');
  b.type = 'button';
  b.title = `${expanded ? 'Collapse' : 'Expand'} ${name}`;
  b.setAttribute('aria-expanded', String(expanded));
  b.append(icon(expanded ? 'open' : 'closed'));
  b.onclick = (ev) => {
    ev.stopPropagation();
    if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
    render();
  };
  return b;
}

function rowLabel(node,name) {
  const copy=text('div','row-copy');
  copy.title=name;
  copy.append(text('span','nm',name));
  node.append(copy);
  return copy;
}

function note(node, label, bad, mono) {
  const n = text('span', 'nt' + (bad ? ' bad' : '') + (mono ? ' mono' : ''), label);
  node.querySelector('.row-copy').append(n);
}

function markEffects(node, owner) {
  const count = owner.effects?.length;
  if (count) node.querySelector('.nt').append(text('span', 'effect-count', ` · ${count} ${count === 1 ? 'effect' : 'effects'}`));
}

// --- areas ------------------------------------------------------------------

function areaRow(area,programCount) {
  const region=area.kind==='region'||!area.kind&&!!area.parent;
  const kids = programCount + inArea(area.id).length
    + state.areas.filter((a) => a.parent === area.id).length;
  const selected = state.focus === 'area' && area.id === state.project.selected_area;
  const bad = !!(area.problem || !area.quad);
  const node = shell(area.depth,
    (selected ? 'sel' : '') + (region ? ' region-row' : ' paper-row') + (area.enabled ? '' : ' off'));
  node.dataset.area = area.id;
  if(combining)pick(node,'area',area.id,area.name);
  node.append(caret(area, kids > 0));

  const glyph = icon(!region ? 'page' : area.is_rect === false ? 'quad' : 'area');
  if (bad) glyph.classList.add('bad');
  node.append(glyph);
  rowLabel(node,area.name);

  // Corners first: an area without four of them is the ordinary reason an area
  // cannot be drawn in, and saying how far along it is beats saying "unusable".
  if (!area.quad) {
    const n = capturedCount(area);
    note(node, n ? `${n} of 4 corners captured` : region ? 'Region not set' : 'Paper size not set', true);
  } else if (area.problem) {
    note(node, 'Needs correction', true);

  } else if (busy()) {
    note(node, plotNoteForArea(area), bad);
  } else {
    note(node, `${area.reference_photo ? 'Photo' : area.net_template ? 'Folding net' : region ? 'Region' : 'Paper'} · ${fmt(area.extent_in[0], 2)} × ${fmt(area.extent_in[1], 2)} in`,
         false, true);
  }

  markEffects(node, area);
  if (area.parent && !area.coupled) node.querySelector('.nt').append(' · Detached');
  if (bad || !area.enabled) node.append(icon(bad ? 'blocked' : 'excluded', 'i row-status ' + (bad ? 'bad' : 'quiet')));
  const details=node.querySelector('.nt');
  details.title=details.textContent;
  contents.decorate(node,{kind:'area',id:area.id});
  return node;
}

function plotNoteForArea(area) {
  if (!area.enabled) return 'Skipped';
  const drawn = (state.plan && state.plan.pieces || []).some((p) => p.area === area.id && plotPaths(p).length);
  return drawn ? 'In this plot' : 'Nothing to draw';
}

// --- artwork ----------------------------------------------------------------

/** Which glyph a piece wears. The inspector header borrows it too. */
export const kindIcon = (art) => (!art ? 'svg' : art.merged ? 'merged'
  : { gen: 'gen', text: 'text', photo: 'photo', cad: 'cad' }[art.kind] || 'svg');

function artRow(art, depth) {
  const selected = state.focus === 'art' && art.id === state.project.selected_artwork;
  const node = shell(depth, (selected ? 'sel' : '') + (art.enabled ? '' : ' off'));
  node.dataset.art = art.id;

  // Combining is an explicit action. An ordinary row has no mystery checkbox.
  if (combining) pick(node,'art',art.id,art.name);
  node.append(text('span', 'slot'));

  node.append(icon(kindIcon(art)));
  const copy=rowLabel(node,art.name);
  if (!art.enabled) copy.querySelector('.nm').classList.add('struck');

  if (busy()) {
    const drawn = (state.plan && state.plan.pieces || [])
      .some((p) => p.artwork === art.id && plotPaths(p).length);
    note(node, art.enabled ? (drawn ? 'In this plot' : 'Skipped') : 'Excluded',
         art.enabled && !drawn);
  } else if (!art.enabled) {
    note(node, 'Excluded');
  } else if (art.space === 'area-local') {
    const container=areaById(art.area);
    note(node, container?.kind==='region'||!container?.kind&&container?.parent ? 'Fills its region' : 'Fills its paper');
  } else {
    note(node, [FIT[art.fit_mode] || art.fit_mode, ALIGN[art.align]]
      .filter(Boolean).join(' · '));
  }
  const details=copy.querySelector('.nt');
  if (!busy() && art.enabled) {
    const type={svg:'SVG',gen:'Program',photo:'Plot photo',text:'Text',cad:'CAD',merged:'Combined SVG'}[kindIcon(art)];
    details.prepend(type + (details.textContent ? ' · ' : ''));
  }
  markEffects(node, art);
  details.title=details.textContent;
  const inclusion = text('button', 'ico plot-toggle');
  inclusion.type = 'button';
  inclusion.dataset.toggleArt = art.id;
  inclusion.disabled = busy();
  inclusion.title = `${art.enabled ? 'Exclude' : 'Include'} ${art.name} ${art.enabled ? 'from' : 'in'} plot`;
  inclusion.setAttribute('aria-label', inclusion.title);
  inclusion.setAttribute('aria-pressed', String(art.enabled));
  const eye = icon(art.enabled ? 'plotted' : 'excluded');
  eye.setAttribute('aria-hidden', 'true');
  inclusion.append(eye);
  inclusion.onclick = (ev) => {
    ev.stopPropagation();
    if (busy()) return;
    inclusion.disabled = true;
    guard(async () => {
      try {
        const data = await api(`/api/artwork/${art.id}/enabled`, 'PUT', { enabled: !art.enabled });
        applyProjectState(data);
        if (onChanged) await onChanged();
      } finally { inclusion.disabled = busy(); }
    });
  };
  node.append(inclusion);
  contents.decorate(node,{kind:'art',id:art.id});
  return node;
}

function programRow(program,depth){
  const selected=document.body.dataset.placement===program.id;
  const row=shell(depth,selected?'sel':'');
  row.dataset.program=program.id;
  row.append(text('span','slot'),icon('gen'));
  rowLabel(row,program.name);
  note(row,'Graph program');
  row.onclick=()=>{if(!combining)document.dispatchEvent(new CustomEvent('poiesis:open-placement',{detail:program.id}));};
  return row;
}

const FIT = { contain: 'Fit', stretch: 'Stretch', actual: 'Original size' };
const ALIGN = {
  tl: 'Top left', tc: 'Top', tr: 'Top right',
  cl: 'Left', cc: 'Center', cr: 'Right',
  bl: 'Bottom left', bc: 'Bottom', br: 'Bottom right',
};

// --- the whole tree ---------------------------------------------------------

export function render() {
  if (!state.project) return;
  if(contents.isDragging())return;
  contents.syncSelection();
  const programs=(state.project.visual_graph?.nodes || []).filter(n=>n.kind==='placed_program')
    .map(n=>({id:n.id,area:n.settings.area,name:n.settings.program.name}));
  const stamp=JSON.stringify([programs,document.body.dataset.placement,state.project.slug,state.focus,state.project.selected_area,state.project.selected_artwork,
    state.areas,state.artworks,state.plan?.pieces?.map(p=>[p.artwork,p.area]),busy(),combining,contents.getSelection(),[...collapsed]]);
  if(stamp===renderedStamp){renderSelection();return;}
  renderedStamp=stamp;
  const tree = $('plan-tree');
  const focused=document.activeElement, focusRow=focused?.closest('#plan-tree [data-area],#plan-tree [data-art],#plan-tree [data-program]');
  const focusId=focusRow&&(focusRow.dataset.art||focusRow.dataset.program||focusRow.dataset.area),focusKind=focusRow?.dataset.art?'art':focusRow?.dataset.program?'program':'area';
  const focusPart=focused===focusRow?'':focused?.matches('.contents-handle')?'.contents-handle':focused?.matches('.pick')?'.pick':focused?.matches('.caret')?'.caret':focused?.matches('.plot-toggle')?'.plot-toggle':null;
  const scroll=tree.scrollTop;
  tree.replaceChildren();

  // The document starts with physical paper. Machine travel is a canvas
  // reference, not a second paper object around every sheet.
  if (shownProject !== state.project.slug) {
    shownProject = state.project.slug;
    combining = false;
    contents.clearSelection({silent:true});
  }
  for (const id of state.picked) {
    if (!state.artworks.some(a => a.id === id)) state.picked.delete(id);
  }
  const pickCount=state.picked.size+contents.getSelection().areas.length+contents.getSelection().groups.length;
  if (previousPickCount >= 2 && pickCount === 0) combining = false;
  previousPickCount = pickCount;
  let foldedAt = Infinity;
  for (const area of state.areas) {
    if (area.depth > foldedAt) continue;
    foldedAt = Infinity;
    const placed=programs.filter(p=>p.area===area.id);
    tree.append(areaRow(area,placed.length));
    if (collapsed.has(area.id)) { foldedAt = area.depth; continue; }
    for (const art of inArea(area.id)) tree.append(artRow(art, area.depth + 1));
    for(const program of placed)tree.append(programRow(program,area.depth+1));
  }

  for(const art of state.artworks.filter(a=>!a.area && a.root_placed))tree.append(artRow(art,0));
  const loose = state.artworks.filter((a) => !a.area && !a.root_placed);
  if (loose.length) {
    const head = text('div', 'row group');
    head.append(text('span', 'slot'));
    head.append(icon('blocked', 'i bad'));
    rowLabel(head,'Unassigned drawings');
    note(head, `${loose.length} piece${loose.length === 1 ? '' : 's'}`, true);
    tree.append(head);
    for (const art of loose) tree.append(artRow(art, 1));
  }

  if (!state.areas.length && !state.artworks.length) {
    tree.append(text('p', 'empty',
      'Contents is empty'));
  }
  renderSelection();
  if(tree.scrollTop!==scroll)tree.scrollTop=scroll;
  if(focusId&&focusPart!==null)tree.querySelector(`[data-${focusKind}="${CSS.escape(focusId)}"]${focusPart?' '+focusPart:''}`)?.focus({preventScroll:true});
}

// --- wiring -----------------------------------------------------------------

export function wire(opts = {}) {
  // A label picked on a phone may only become visible in Contents when the drawer opens.
  new ResizeObserver(scrollToPendingRow).observe($('plan-tree'));
  onPicked = opts.onPicked;
  onSelect = opts.onSelect;
  onChanged = opts.onChanged;
  contents.wire({onCopy:opts.onCopy,onChanged:()=>onChanged?.(),onRender:render,onReveal:reveal});
  contents.subscribeSelection((selection,finishSelection)=>{
    if(finishSelection)combining=false;
    else if(selection.areas.length||selection.artworks.length||selection.groups.length)combining=true;
    render();onPicked?.();renderSelection();
  });
  const bar=$('selection-bar');
  for(const [id,label,fn]of [
    ['btn-contents-move','Move to…',()=>contents.openActions(contents.getSelection(),$('btn-contents-move'))],
    ['btn-contents-duplicate','Duplicate',()=>contents.duplicateSelection()],
    ['btn-contents-delete','Delete',()=>contents.deleteSelection()],
  ]){const button=text('button',id.endsWith('delete')?'danger':null,label);button.id=id;button.onclick=fn;bar.insertBefore(button,$('btn-art-merge'));}
  for (const [selector,glyph,label] of [
    ['#btn-contents-move','position','Move to…'],['#btn-contents-duplicate','duplicate','Duplicate'],
    ['#btn-contents-delete','delete','Delete'],['#btn-art-merge','merged','Combine SVG drawings'],
    ['[data-group-regions]','group','Group regions'],['[data-save-collection]','saveCollection','Save collection'],
  ]) {
    const button=bar.querySelector(selector);
    button.title=label;button.setAttribute('aria-label',label);
    button.replaceChildren(icon(glyph));
  }
  if ($('btn-art-select')) $('btn-art-select').onclick = () => chooseTogether(true);
  if ($('btn-selection-cancel')) $('btn-selection-cancel').onclick = () => chooseTogether(false);
  $('plan-tree').addEventListener('click', (ev) => {
    const row = ev.target.closest('[data-area], [data-art]');
    if (!row || plotLocks(row.dataset.art?'art':'area',row.dataset.art||row.dataset.area)) return;
    if (combining) {
      contents.toggleSelection(row.dataset.art?'art':'area',row.dataset.art||row.dataset.area);
      return;
    }
    const id=row.dataset.art || row.dataset.area;
    const kind=row.dataset.art ? 'art' : 'area';
    if (kind==='art') artwork.select(id);
    else areas.select(id);
    onSelect?.();
  });
}

/** Forget the merge ticks, e.g. once the merge has happened. */
export function clearPicks() {
  combining = false;
  contents.clearSelection();
  renderSelection();
}

/** Reveal a row that a fold is hiding, so selecting from the drawing works. */
export function reveal(areaId) {
  let node = areaId ? areaById(areaId) : null;
  while (node) {
    collapsed.delete(node.id);
    node = node.parent ? areaById(node.parent) : null;
  }
}

let pendingRow=null;
function scrollToPendingRow(){
  if(!pendingRow)return;
  const {slug,kind,id}=pendingRow;
  if(slug!==state.project?.slug){pendingRow=null;return;}
  const tree=$('plan-tree');
  if(!tree.clientHeight || !$('btn-objects').matches('[aria-expanded=true]'))return;
  const row=tree.querySelector(`.row[data-${kind}="${CSS.escape(id)}"]`);
  pendingRow=null;
  if(!row)return;
  const bounds=row.getBoundingClientRect(),top=tree.getBoundingClientRect().top+tree.clientTop;
  const offset=bounds.top-top;
  if(offset>=0 && offset+bounds.height<=tree.clientHeight)return;
  tree.scrollTo({top:tree.scrollTop+offset-(tree.clientHeight-bounds.height)/2,
    behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
}

export function revealCanvasRow(kind,id,parent){
  reveal(parent);
  render();
  pendingRow={slug:state.project.slug,kind,id};
  requestAnimationFrame(scrollToPendingRow);
}
