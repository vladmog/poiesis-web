// Mock playback owns its ink independently of the editable drawing. Geometry
// and timing come from the driver's immutable job, including pen-up travel.
import { api, toast } from './api.js';
import { SimulationSurface, simulationPenScale } from './simulation-surface.js';

let active = false, pending = false, dismissed = null, previous = null;
let job = null, timeline = null, fetching = false, epoch = 0, warned = false;
let liveStatus = null, starting = false;
let anchor = 0, frame = null, surface = null;
let cursor = 0, lastTime = -1;
const draws = s => !s.pen_up && (s.from[0] !== s.to[0] || s.from[1] !== s.to[1]);

export const isActive = () => active;

function resetInk() {
  surface?.clearInk();
  cursor = 0;
}
function reset() {
  epoch++; starting = false; fetching = false; timeline = null; job = null; previous = null; warned = false;
  unmount();
  surface = null; cursor = 0; lastTime = -1;
}

/** Blank the sheet before the start request, even while the driver plans. */
export function begin(status) {
  if (!status?.mock) return;
  dismissed = status.plot?.simulation?.id || null;
  reset(); active = pending = true;
}

/** Keep stopped/completed ink until the user returns to the drawing. */
export function dismiss() {
  dismissed = job?.id || dismissed;
  active = pending = false;
  reset();
}

export function sync(status,projectSlug) {
  liveStatus = status;
  if (!status?.mock) { if (active) dismiss(); return; }
  const next = status.plot?.simulation;
  const tileProject=status.plot?.tile_project_slug;
  if(tileProject && projectSlug!==tileProject){if(active)dismiss();return;}
  if (!next) { if (active && !pending) dismiss(); return; }
  if (next.id === dismissed || next === previous) return;
  if (!active && !status.busy && !(tileProject && document.body.dataset.workspace==='plot')) return;
  previous = next;
  // A status poll sent before the play acknowledgement can arrive after it.
  if (job?.id === next.id && job.phase === 'running' && next.phase === 'waiting') return;
  if (job?.id !== next.id) {
    reset(); active = true; previous = next;
  }
  pending = false; job = next; anchor = performance.now();
  if (next.ready && !timeline && !fetching) {
    fetching = true;
    const ticket = epoch;
    api(`/api/plot/simulation/${encodeURIComponent(next.id)}`).then(data => {
      if (ticket !== epoch) return;
      timeline = data; resetInk(); paint();
    }).catch(error => {
      if (ticket !== epoch || warned) return;
      warned = true; toast(`Simulation preview: ${error.message}`, true);
    }).finally(() => { if (ticket === epoch) fetching = false; });
  }
  paint();
}

// Let the blank first frame reach the screen before releasing the job clock.
function startWhenReady() {
  if (starting || job?.phase !== 'waiting' || !timeline) return;
  const ticket=epoch, id=job.id;
  starting=true;
  requestAnimationFrame(()=>requestAnimationFrame(async()=>{
    if (ticket!==epoch) return;
    try {
      const running=await api('/api/plot/simulation/'+encodeURIComponent(id)+'/play','POST');
      if (ticket===epoch && job.phase==='waiting' && running.phase==='running') {
        job=running; anchor=performance.now(); paint();
      }
    } catch (error) {
      if(ticket===epoch && !warned) {warned=true;toast(error.message,true);}
    } finally { if(ticket===epoch) starting=false; }
  }));
}

function elapsed() {
  if (!job || !timeline) return 0;
  const drift = job.phase === 'running' ? (performance.now() - anchor) / 1000 : 0;
  const time = job.elapsed + drift;
  // Poll latency may place a new sample a few milliseconds behind the last
  // frame. Keep running ink monotonic; only a terminal state can rewind it.
  return Math.max(0, Math.min(timeline.duration, job.phase === 'running' ? Math.max(lastTime, time) : time));
}

function paint() {
  cancelAnimationFrame(frame); frame = null;
  if (!active || !surface) return;
  if (!surface.canvas.isConnected || !surface.matrix) { startWhenReady(); return; }
  const time = elapsed(), segments = timeline?.segments || [];
  // A stop is authoritative. Remove any tip extrapolated beyond its timestamp.
  if (time < lastTime) resetInk();
  const start = cursor;
  while (cursor < segments.length && segments[cursor].t1 <= time) cursor++;
  if (cursor > start) surface.append(segments, start, cursor);
  let position = cursor ? segments[cursor - 1].to : [0, 0];
  let penUp = cursor ? segments[cursor - 1].pen_up : true;
  let partialFrom = null;
  const current = segments[cursor];
  if (current && time >= current.t0) {
    const fraction = Math.min(1, Math.max(0, (time - current.t0) / (current.t1 - current.t0 || 1)));
    position = current.from.map((v, i) => v + (current.to[i] - v) * fraction);
    penUp = current.pen_up;
    if (fraction > 0 && draws(current)) partialFrom = current.from;
  }
  const endpoint = position;
  if (job && job.phase !== 'running') {
    // Retained ink stays frozen; manual jog/Home controls still move the pen.
    const live = !liveStatus?.busy && liveStatus?.connected && liveStatus?.position_known;
    position = live ? liveStatus.position : job.position;
    penUp = live ? liveStatus.pen_up : job.pen_up;
  }
  surface.show(partialFrom, endpoint, position, penUp);
  const data = surface.canvas.dataset;
  data.elapsed = String(time);
  data.phase = pending ? 'planning' : job?.phase || 'planning';
  data.jobId = job?.id || '';
  lastTime = time;
  startWhenReady();
  if (job?.phase === 'running') frame = requestAnimationFrame(paint);
}

export function syncView(stageSvg) {
  if (!surface?.canvas.isConnected) {
    const pen = stageSvg.querySelector('.simulated-pen');
    if (pen) {
      const bed = stageSvg.querySelector('.machine-bounds'), m = bed?.getScreenCTM();
      if (m) pen.style.transform = `scale(${simulationPenScale(bed, stageSvg.getBoundingClientRect(), m)})`;
    }
    return;
  }
  if (surface.configure(stageSvg)) resetInk();
  paint();
}

export function unmount() {
  cancelAnimationFrame(frame); frame = null;
  surface?.canvas.remove();
}

export function mount(stageSvg) {
  if (!active) return;
  if (!surface) surface = new SimulationSurface();
  if (surface.canvas.parentNode !== stageSvg.parentNode) stageSvg.after(surface.canvas);
  syncView(stageSvg);
}
