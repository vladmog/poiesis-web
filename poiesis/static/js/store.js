// One place the browser's copy of the world lives.
//
// Render functions read from here and write to the DOM. They never fetch:
// with a tree of areas that depend on each other, a render that goes back to
// the server is a render that can trigger itself.

export const state = {
  status: null,        // the machine
  project: null,       // {slug, name, ...}
  documentVersion: null,
  areas: [],           // resolved quads included
  artworks: [],
  travel: [11.81, 8.58],
  settings: null,
  projects: [],        // the other projects on disk
  scriptTrace: null,    // read-only tracing highlights, scoped to this editor session
  plan: null,          // the last plan built
  pendingCanvasPieces: null, // display-only ink while a plan retries
  stage: 'machine',    // which view owns #preview
  scope: { scope: 'all', id: null },
  // The tree keeps two server-side selections - an area and a piece - but only
  // ever points at one of them. This says which, and so which one the
  // inspector is showing: 'area', 'art', or nothing selected at all.
  focus: null,
  canvasDeselected: false,
  get canvasFocus() { return this.canvasDeselected ? null : this.focus; },
  picked: new Set(),   // pieces ticked for a merge
  // What the drawing shows. About looking, not about the work, so it is not
  // part of the project.
  view: { areas: true, labels: true, travel: false, grid: false, gridX: "left", gridY: "top", plotter: true },
};

// The server derives these sets from the resolved composition and registered bed.
export function plotLocks(kind=state.focus, id) {
  if (!state.status?.busy) return false;
  if (document.body.dataset.workspace!=='compose') return true;
  if (!id) id=kind==='art'?selectedArtwork()?.id:kind==='area'?selectedArea()?.id:null;
  const owners=kind==='art'?'artworks':kind==='area'?'areas':null;
  return !owners || !state.plan?.parked?.[owners]?.includes(id);
}

const listeners = new Set();
let selectionRevision = 0;

// Document responses describe saved data; choosing what to edit is a newer,
// local interaction. A slow save must not take that choice back.
export function selectionIntent() {
  return {revision:++selectionRevision, project:state.project?.slug || null};
}
export const selectionCurrent = intent => !!intent
  && intent.revision === selectionRevision
  && intent.project === (state.project?.slug || null);
export function selectComponent(kind, id) {
  const intent = selectionIntent();
  setState({focus:kind, canvasDeselected:false, project:{...state.project,
    [kind === 'art' ? 'selected_artwork' : 'selected_area']:id}});
  return intent;
}
export function clearSelection({keepEditor=false}={}) {
  selectionIntent();
  setState(keepEditor ? {canvasDeselected:true} : {focus:null, canvasDeselected:false});
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Keep the authoritative rows while a delete is in flight. New snapshots update
// those rows so a rejected delete restores the latest version of the drawing.
let documentArtworks=state.artworks, deletingDrawings=null;
export function pendingDrawingDelete(id){
  return deletingDrawings && deletingDrawings.slug===state.project?.slug && deletingDrawings.ids.has(id);
}
export function previewDrawingDelete(slug,ids){
  const operation={slug,ids:new Set(ids)};
  deletingDrawings=operation;setState({});
  return ()=>{
    if(deletingDrawings===operation){deletingDrawings=null;setState({});}
  };
}
export function setState(patch) {
  if(patch.artworks)documentArtworks=patch.artworks;
  Object.assign(state, patch);
  state.artworks=deletingDrawings && deletingDrawings.slug===state.project?.slug ?
    documentArtworks.filter(a=>!deletingDrawings.ids.has(a.id)):documentArtworks;
  for (const fn of listeners) fn(state);
}

// Most routes answer with the whole editable world, so applying one is the
// same operation every time - the browser never has to work out which of
// several caches a change invalidated.
export function applyProjectState(data, {select=null, intent=null, reset=false, renamedFrom, external=false, preview}={}) {
  if (!data || !data.areas) return null;
  // A rename moves the same document to a new slug.
  const same = (renamedFrom ?? data.project?.slug) === state.project?.slug;
  if (state.project && !same && !reset) return null;
  const version = data.document_version;
  const current = state.documentVersion;
  if (same && current && version && !reset) {
    // An old edit or selection response can arrive after an agent's layout.
    // Revision also protects the background read from newer ordinary edits.
    if (version.session === current.session &&
        (version.composition < current.composition || (external && version.revision < current.revision))) return null;
    if (version.session !== current.session && !external) return null;
  }
  const adopt = !!select && selectionCurrent(intent);
  const project = {...data.project};
  let focus = state.focus;
  if (same && !reset && !adopt) {
    project.selected_area = state.project.selected_area;
    project.selected_artwork = state.project.selected_artwork;
  }
  if (!data.areas.some(a=>a.id===project.selected_area)) project.selected_area=null;
  if (!data.artworks.some(a=>a.id===project.selected_artwork)) project.selected_artwork=null;
  if (!same || reset) { selectionRevision++; focus=null; }
  else if (adopt) focus=select;
  if (focus==='area'&&!project.selected_area || focus==='art'&&!project.selected_artwork) focus=null;
  const selectionKey=focus==='art' ? 'selected_artwork' : 'selected_area';
  setState({
    project,
    documentVersion: version || (same ? current : null),
    // Display-only replacements while the current estimate runs.
    previewPieces: data.canvas_piece && same && !reset
      ? {...state.previewPieces, [data.canvas_piece.artwork]:data.canvas_piece}
      : same && !reset && version?.revision===current?.revision && version?.session===current?.session
        ? state.previewPieces : null,
    ...preview,
    history: data.history,
    historyFrames: data.history_frames,
    areas: data.areas,
    artworks: data.artworks,
    travel: data.travel || state.travel,
    focus,
    canvasDeselected: !!focus && same && !reset && state.canvasDeselected && focus===state.focus &&
      project[selectionKey]===state.project[selectionKey],
    ...(!same || reset ? {picked:new Set(), plan:null, pendingCanvasPieces:null} : {}),
  });
  return data;
}

export const submittedSketches=new Set();
export function editingPieces(pieces=state.plan?.pieces || state.pendingCanvasPieces || [],includeSketches=true) {
  let overrides=state.previewPieces;
  if(includeSketches && submittedSketches.size){
    overrides={...overrides};
    for(const e of submittedSketches){
      if(e.id && e.slug===state.project?.slug)overrides[e.id]={...e.piece,artwork:e.id};
    }
  }
  if (!overrides) return deletingDrawings?pieces.filter(p=>!pendingDrawingDelete(p.artwork)):pieces;
  const merged=pieces.map(piece=>overrides[piece.artwork] || piece);
  const seen=new Set(merged.map(piece=>piece.artwork));
  const displayed=merged.concat(Object.values(overrides).filter(piece=>!seen.has(piece.artwork)));
  return deletingDrawings?displayed.filter(p=>!pendingDrawingDelete(p.artwork)):displayed;
}

export const selectedArea = () =>
  state.areas.find((a) => a.id === (state.project && state.project.selected_area)) || null;

export const isFreehand = art => art?.kind==='svg' && !art.merged && art.members[0]?.name==='Freehand';

export const selectedArtwork = () =>
  state.artworks.find((a) => a.id === (state.project && state.project.selected_artwork)) || null;

// The edit canvas keeps all placed ink. The plot preview and its readouts use
// the piece's share of the machine-ready paths returned by the planner.
export function areaExcluded(id, areas=state.areas) {
  const seen=new Set();
  while(id && !seen.has(id)) {
    seen.add(id);
    const area=areas.find(a=>a.id===id);
    if(!area)break;
    if(!area.enabled)return true;
    id=area.parent;
  }
  return false;
}
export const plotPaths = piece => piece.outputPaths ?? piece.polylines ?? [];

export function truncatedDrawings(plan) {
  return (plan?.pieces || []).filter(piece => !piece.in_bounds && piece.plot_path_count > 0);
}

export function travelWarning(plan) {
  const names=truncatedDrawings(plan).map(piece=>piece.name);
  return names.length ? names.join(', ') + ' — only the portion inside plotter travel will be plotted.' : '';
}

// Which area an action aimed at "this area" means. With a piece selected that
// is the area it sits in - the tree is pointing at the piece, but Plot this
// area and Go to a corner are still about somewhere on the paper.
export const effectiveArea = () => {
  if (state.focus === 'art') {
    const art = selectedArtwork();
    if (art && art.area) return areaById(art.area);
  }
  return selectedArea();
};

export const areaById = (id) => state.areas.find((a) => a.id === id) || null;
export const artworkById = (id) => state.artworks.find((a) => a.id === id) || null;

// A pen capture can have new measurements while its last valid plotting quad
// still drives the drawing. Only the capture editor displays the mixed outline.
export function penCapturePoints() {
  if (state.focus !== 'area' || document.body.dataset.workspace !== 'compose' ||
      document.body.dataset.areaEditor !== 'capture') return null;
  const area = selectedArea();
  if (!area?.corners) return null;
  const measured = ['tl','tr','br','bl'].map(key => area.corners[key]);
  if (!measured.some(Boolean) || measured.every(Boolean)) return null;
  return {id:area.id, measured, points:measured.map((p,i) => p || area.quad?.[i])};
}
