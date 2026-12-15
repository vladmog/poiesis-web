// Calibrate physical pixels per inch independently of the canvas or window size.
import {atPhysicalSize, setPhysicalScale} from './stage.js';
import {$} from './api.js';

function displayKey() {
  const dimensions = [screen.width, screen.height].sort((a,b)=>a-b);
  return 'poiesis.display-ppi:' + [dimensions.join('x'), screen.availLeft ?? 0, screen.availTop ?? 0].join(':');
}
function pixelRatio() {
  return window.devicePixelRatio * (window.visualViewport?.scale || 1);
}

export function wireActualSize() {
  const dialog = $('display-calibration');
  // ISO/IEC 7810 ID-1, measured across the card's short dimension.
  const cardHeightMm = 53.98;
  const guides = [...$('card-guides').querySelectorAll('button')];
  let positions = [0, 1];
  function guideHeight() { return $('card-guides').getBoundingClientRect().height; }
  function renderGuides() {
    guides.forEach((guide,i)=>{
      guide.style.top = positions[i]*100 + '%';
      guide.setAttribute('aria-valuenow', String(Math.round(positions[i]*100)));
      guide.setAttribute('aria-valuetext', Math.round(positions[i]*100) + '% from top');
    });
  }
  guides.forEach((guide,i)=>{
    let offset, pointer;
    function move(fraction) {
      const gap = Math.min(44 / guideHeight(), 0.25);
      const low = i ? positions[0] + gap : 0;
      const high = i ? 1 : positions[1] - gap;
      positions[i] = Math.max(low, Math.min(high, fraction));
      renderGuides();
    }
    guide.onpointerdown = event => {
      if (event.button !== 0 || pointer != null) return;
      const rect = guide.getBoundingClientRect();
      offset = event.clientY - (rect.top + rect.height/2);
      pointer = event.pointerId;
      guide.setPointerCapture(pointer);
    };
    guide.onpointermove = event => {
      if (event.pointerId !== pointer) return;
      const rect = $('card-guides').getBoundingClientRect();
      move((event.clientY - offset - rect.top)/rect.height);
    };
    guide.onlostpointercapture = () => { pointer = null; };
    guide.onkeydown = event => {
      const delta = (event.shiftKey ? 10 : 1)/guideHeight();
      const target = {ArrowUp:positions[i]-delta, ArrowDown:positions[i]+delta, Home:0, End:1}[event.key];
      if (target === undefined) return;
      event.preventDefault();
      move(target);
    };
  });
  const session = new Map();
  let monitor, lastKey, lastRatio;
  function savedDensity(key) {
    if (session.has(key)) return session.get(key);
    try { return Number(localStorage.getItem(key)); } catch { return 0; }
  }
  function calibrate() {
    $('view-options').open = false;
    if (dialog.open) return;
    dialog.showModal();
    const density = savedDensity(displayKey());
    const pixelsPerInch = density > 0 ? density/pixelRatio() : 96;
    const gap = Math.min(0.85, pixelsPerInch*cardHeightMm/25.4/guideHeight());
    positions = [(1-gap)/2,(1+gap)/2];
    renderGuides();
  }
  function apply() {
    lastKey = displayKey();
    lastRatio = pixelRatio();
    const density = savedDensity(lastKey);
    if (!(density > 0 && Number.isFinite(density))) { calibrate(); return; }
    setPhysicalScale(density / lastRatio);
    clearInterval(monitor);
    // Moving between two displays can change screen metrics without resizing the window.
    monitor = setInterval(() => {
      if (!atPhysicalSize()) { clearInterval(monitor); return; }
      if (!document.hidden && !dialog.open && (displayKey() !== lastKey || pixelRatio() !== lastRatio)) apply();
    }, 350);
  }
  $('btn-view-actual').onclick = () => { $('view-options').open = false; apply(); };
  $('btn-calibrate-display').onclick = calibrate;
  $('cancel-display-calibration').onclick = () => dialog.close();
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    const distance = (positions[1]-positions[0])*guideHeight();
    const density = distance * pixelRatio() * 25.4 / cardHeightMm;
    if (!(density > 0 && Number.isFinite(density))) return;
    const key = displayKey();
    session.set(key, density);
    try { localStorage.setItem(key, String(density)); } catch {}
    dialog.close();
    apply();
  };
}
