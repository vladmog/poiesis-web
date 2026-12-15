// The plotter itself: where it is, moving it, and the pen.
//
// This is the one panel that has nothing to do with the drawing. It used to be
// half of "Calibrate", but jogging is jogging - capturing a corner with it is
// the Areas panel's business, not a mode this panel is in.

import { $, api, confirmBox, fmt, guard, text, toast } from './api.js';
import { setState, state } from './store.js';
import * as seg from './segment.js';

const JOG_STEPS = [0.01, 0.1, 0.5, 1];

let polling = null;
let pollingEnabled = false;
let pollingFast = false;
let refreshPending = null;
let wasBusy = false;
let onFinished = null;
let onDocumentVersion = null;

export function jogStep() {
  return parseFloat(seg.value($('jog-step'))) || 0.1;
}

// Shift and Alt change gear rather than overriding one move: they walk the
// step control up and down its ladder, and the choice sticks.
export function bumpJogStep(dir) {
  const box = $('jog-step');
  const i = JOG_STEPS.indexOf(jogStep());
  const next = Math.min(JOG_STEPS.length - 1, Math.max(0, (i < 0 ? 1 : i) + dir));
  seg.set(box, JOG_STEPS[next]);
  showStep();
  box.classList.remove('bumped');
  void box.offsetWidth;                 // restart the flash even at the end
  box.classList.add('bumped');
}

function showStep() {
  const step = jogStep();
  for (const pad of document.querySelectorAll('.jog')) {
    seg.set(pad.querySelector('.jog-step'), step);
    pad.querySelector('.jog-readout').textContent = step.toFixed(2);
  }
}

// Read the displayed machine axes at the moment of each jog. The inverse
// maps a screen direction into motor space; normalize to keep inches per press.
function canvasJogFrame() {
  return document.querySelector('#preview .plotter-layer')?.getScreenCTM();
}

export function wireJogPad(pad, onJog, frame=canvasJogFrame) {
  const steps = pad.querySelector('.jog-step');
  seg.wire(steps);
  steps.addEventListener('change', () => {
    seg.set($('jog-step'), seg.value(steps));
    showStep();
  });
  for (const button of pad.querySelectorAll('[data-jog]')) {
    const [x,y] = button.dataset.jog.split(',').map(Number);
    button.setAttribute('aria-label', 'Jog ' + button.title);
    button.onclick = () => {
      const matrix=frame();
      if (!matrix) return;
      const inverse=matrix.inverse();
      const dx=inverse.a*x+inverse.c*y, dy=inverse.b*x+inverse.d*y;
      const length=Math.hypot(dx,dy);
      if (!Number.isFinite(length) || !length) return;
      const scale=jogStep()/length;
      onJog(dx*scale,dy*scale);
    };
  }
  wireJogDrag(pad.querySelector('.dpad'));
  showStep();
}

// One deliberate swipe takes one step in the same direction as the matching arrow.
function wireJogDrag(pad) {
  let start=null, suppressClick=false;
  pad.addEventListener('pointerdown', e=>{
    if(!e.isPrimary){start=null;suppressClick=true;return;}
    if(e.button!==0)return;
    suppressClick=false;
    start={id:e.pointerId,x:e.clientX,y:e.clientY};
    e.target.setPointerCapture(e.pointerId);
  });
  pad.addEventListener('pointercancel', ()=>{start=null;suppressClick=true;});
  pad.addEventListener('lostpointercapture', e=>{
    if(start?.id===e.pointerId)start=null;
  });
  pad.addEventListener('pointerup', e=>{
    if(start?.id!==e.pointerId)return;
    const dx=e.clientX-start.x, dy=e.clientY-start.y;
    start=null;
    if(Math.max(Math.abs(dx),Math.abs(dy))<18)return;
    suppressClick=true;
    const axis=Math.abs(dx)>Math.abs(dy) ? [Math.sign(dx),0] : [0,Math.sign(dy)];
    pad.querySelector('[data-jog="'+axis.join(',')+'"]').click();
  });
  pad.addEventListener('click', e=>{
    if(suppressClick && e.detail){e.preventDefault();e.stopImmediatePropagation();}
  },true);
}

// --- the status chips -------------------------------------------------------

/** One chip: its words, and which of the three meanings it is wearing. */
function chip(id, label, cls) {
  const node = $(id);
  node.querySelector('.lbl').textContent = label;
  // On a phone the pen and motor chips are down to their icons, so the words
  // have to be readable some other way.
  node.title = label;
  node.className = 'chip' + (cls ? ' ' + cls : '');
}

const clock = (seconds) => {
  const n = Math.max(0, Math.round(seconds));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
};

// --- the plot bar -----------------------------------------------------------

/** Hardware progress is an elapsed-time estimate, not stroke telemetry.
    The simulator has its own accelerated clock, which also drives its ink. */
function renderPlot(st) {
  const bar = $('plotbar');
  if (!st.busy) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const est = st.plot.estimate;
  const sim = st.mock ? st.plot.simulation : null;
  $('plot-clock-label').textContent = st.mock ? 'Playback · total' : 'Elapsed · estimated';
  $('plot-stop-note').hidden = !!st.mock;
  const planning = st.mock && (!sim?.ready || ['planning','waiting'].includes(sim.phase));
  const total = st.mock ? sim?.duration : est?.time_estimate;
  const elapsed = st.mock ? sim?.elapsed || 0 : st.plot.elapsed;
  const pct = !planning && total > 0
    ? Math.max(0, Math.min(99, Math.round(elapsed / (st.mock ? total : Math.max(1, total)) * 100)))
    : null;
  $('plot-fill').style.width = (pct === null ? 0 : pct) + '%';
  $('plot-pct').textContent = pct === null ? '' : pct + '%';
  $('plot-left').textContent = planning ? 'Preparing simulation…' : total
    ? `${clock(total - elapsed)} remaining` : 'No estimate';
  const pieces = (state.plan && state.plan.pieces) || [];
  $('plot-where').textContent = pieces.length
    ? `${pieces.length} piece${pieces.length === 1 ? '' : 's'} in this ${st.mock ? 'simulation' : 'plot'}` : '';

  $('plot-elapsed').textContent = clock(elapsed);
  $('plot-total').textContent = !planning && total ? '/ ' + clock(total) : '/ —';
  const dl = $('plot-readout');
  dl.replaceChildren();
  const rows = [];
  if (est) {
    rows.push(['Pen lifts', String(est.pen_lifts)]);
    rows.push(['Draw length', Number(est.distance_pendown_m).toFixed(1) + ' m']);
  }
  const cfg = state.settings;
  if (cfg) {
    rows.push(['Speed', `${cfg.speed_pendown} · ${cfg.speed_penup} traverse`]);
    rows.push(['Pen heights', `${cfg.pen_pos_down} down · ${cfg.pen_pos_up} up`]);
  }
  for (const [k, v] of rows) {
    dl.append(text('dt', null, k), text('dd', null, v));
  }
}

export function render() {
  const st = state.status;
  if (!st) return;
  showStep();

  chip('chip-conn',
    st.connected ? (st.mock ? 'Mock · ' + st.model_label : st.model_label)
                 : 'Disconnected',
    st.connected ? 'on' : 'dim');
  $('btn-connect').textContent = st.connected ? 'Disconnect' : 'Connect';

  if (st.connected && st.position_known) {
    chip('chip-pos', `X ${fmt(st.position[0], 2)} · Y ${fmt(st.position[1], 2)} in`,
         'mono on');
  } else if (st.connected) {
    chip('chip-pos', 'Position unknown', 'mono warn');
  } else {
    chip('chip-pos', '— , —', 'mono dim');
  }

  // Pen down and motors off are both things that could go wrong if you have
  // forgotten about them, so they are the ones that go red.
  chip('chip-pen', st.pen_up ? 'Pen up' : 'Pen down',
       st.connected ? (st.pen_up ? 'on' : 'warn') : 'dim');
  $('btn-motors-on').textContent = st.automatic_motor_release ? 'Confirm carriage unmoved' : 'Engage motors';
  chip('chip-motors', st.motors_on ? 'Motors on' : 'Motors off',
       st.connected ? (st.motors_on ? 'on' : (st.automatic_motor_release ? 'dim' : 'warn')) : 'dim');

  // Two different situations wear the same "position unknown" label. A stop
  // leaves the motors on, so the EBB's step counters still hold; a motors-off
  // cycle destroys them. Only the second needs the carriage parked by hand.
  const lost = st.connected && !st.position_known;
  const warn = $('pos-warning');
  warn.style.display = lost ? 'block' : 'none';
  if (lost) {
    warn.replaceChildren();
    warn.append(st.motors_on
      ? 'Position unknown — a plot was stopped part-way. The motors stayed on, '
        + 'so the machine can still walk itself back: press ⌂ Home.'
      : 'Position unknown — the motors were off, so the carriage may have been '
        + 'moved by hand. Return it to the home corner and use Confirm carriage at home.');
  }

  renderPlot(st);
  const busy = !!st.busy;
  const finished = wasBusy && !busy;
  // Save the transition before invoking callbacks, which can render again.
  wasBusy = busy;
  if (pollingEnabled && pollingFast !== busy) schedulePoll(busy);
  if (finished) onFinished?.(st);
}

export function refresh() {
  if (refreshPending) return refreshPending;
  const before = state.status;
  refreshPending = (async () => {
    const st = await guard(() => api('/api/status'));
    // A connect, stop, or start response may have arrived while this read was
    // in flight. Its newer state must not be replaced by the earlier read.
    if (st && state.status === before) {
      setState({ status: st });
      if (st.document_version) await onDocumentVersion?.(st.document_version);
    }
    return state.status;
  })().finally(() => { refreshPending = null; });
  return refreshPending;
}

function schedulePoll(fast) {
  if (polling !== null) clearTimeout(polling);
  pollingFast = fast;
  polling = setTimeout(async () => {
    polling = null;
    await refresh();
    // Rendering a busy/idle transition may already have scheduled the next
    // read. Otherwise wait after completion, so slow requests never overlap.
    if (pollingEnabled && polling === null) schedulePoll(!!state.status?.busy);
  }, fast ? 250 : 1000);
}

export function startPolling(fast = false) {
  pollingEnabled = true;
  schedulePoll(!!state.status?.busy || fast);
}

export function stopPolling() {
  pollingEnabled = false;
  if (polling !== null) { clearTimeout(polling); polling = null; }
}

export function onPlotFinished(fn) {
  onFinished = fn;
}

export function wire({ onMoved, onDocumentVersion: onVersion }) {
  onDocumentVersion = onVersion;
  const moved = (st) => { if (st) { setState({ status: st }); onMoved && onMoved(); } };
  wireJogPad($('jog-controls').querySelector('.jog'), (dx,dy) => guard(async () => {
    moved(await api('/api/jog', 'POST', {dx,dy}));
  }));

  $('btn-connect').onclick = () => guard(async () => {
    const st = state.status;
    if(st?.connected){moved(await api('/api/disconnect','POST'));return;}
    if(!st || !('target' in st))throw Error('Restart Studio to choose a connection.');
    const choice=await confirmBox('Connect to…','For AxiDraw, park the carriage at home before connecting.',
      {ok:'Simulator',alternative:'AxiDraw'});
    if(choice)moved(await api('/api/connect','POST',{target:choice==='alternative'?'plotter':'simulator'}));
  });

  $('btn-home').onclick = () => guard(async () => moved(await api('/api/home', 'POST')));

  $('btn-goto').onclick = () => guard(async () => moved(await api('/api/goto', 'POST', {
    x: parseFloat($('goto-x').value) || 0,
    y: parseFloat($('goto-y').value) || 0,
  })));

  $('btn-penup').onclick = () => guard(async () =>
    moved(await api('/api/pen', 'POST', { action: 'up' })));
  $('btn-pendown').onclick = () => guard(async () =>
    moved(await api('/api/pen', 'POST', { action: 'down' })));
  $('btn-pentest').onclick = () => guard(async () =>
    moved(await api('/api/pen_test', 'POST')));

  $('btn-motors-off').onclick = async () => {
    const ok = await confirmBox('Switch the motors off?',
      'The pen will be raised first. Because the AxiDraw has no encoders, it cannot '
      + 'detect the carriage being moved while the motors are off — so the tracked '
      + 'position will be marked unknown, and jogging and plotting will be refused '
      + 'until you re-establish it.');
    if (!ok) return;
    guard(async () => moved(await api('/api/motors', 'POST', { on: false })));
  };

  $('btn-motors-on').onclick = async () => {
    const automatic = state.status?.automatic_motor_release;
    const ok = await confirmBox(automatic ? 'Restore the last position?' : 'Turn motors on and restore position?',
      'Continue only if the carriage has not moved since the motors went off. '
      + 'Its previous position will be restored on your confirmation; the '
      + 'machine cannot detect whether the carriage moved.');
    if (!ok) return;
    guard(async () => {
      moved(await api('/api/motors', 'POST', { on: true, assert_unmoved: true }));
      toast(automatic ? 'Previous position restored.' : 'Motors on. Previous position restored.');
    });
  };

  $('btn-reset-home').onclick = async () => {
    const ok = await confirmBox('Carriage at the home corner?',
      'Confirm once the carriage is physically parked in the home corner — the far '
      + 'travel limit it rests against at startup. Position will be re-zeroed there. '
      + 'Your drawing areas stay valid, because their corners are stored relative to '
      + 'that same mechanical stop.');
    if (!ok) return;
    guard(async () => {
      moved(await api('/api/reset_to_home', 'POST'));
      toast('Home re-established.');
    });
  };
}
