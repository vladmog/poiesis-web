// Machine settings and browser display preferences.

import { $, api, guard, text } from './api.js';
import { setScrollInput } from './navigation-gestures.js';
import { setState, state } from './store.js';

const PEN_HEIGHTS = ['pen_pos_up', 'pen_pos_down'];
const IDS = ['speed_pendown', 'speed_penup', ...PEN_HEIGHTS,
             'penlift', 'accel', 'pen_rate_raise', 'pen_rate_lower', 'reordering'];

// Kept in localStorage, not in the server's settings: it describes the room the
// operator is sitting in, not the plot, and two browsers pointed at the same
// machine may want different answers. index.html applies the stored choice
// before the first paint; this only has to keep it in step afterwards.
const THEME_KEY = 'poiesis.studio.theme';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function readTheme() {
  try { return localStorage.getItem(THEME_KEY) || 'dark'; }
  catch { return 'dark'; }
}

function applyTheme(pref) {
  document.documentElement.dataset.theme =
    pref === 'system' ? (darkQuery.matches ? 'dark' : 'light') : pref;
}

function setTheme(pref) {
  try { localStorage.setItem(THEME_KEY, pref); } catch { /* private mode */ }
  applyTheme(pref);
}

export function initTheme() {
  const pref = readTheme();
  $('set-theme').value = pref;
  applyTheme(pref);
  $('set-theme').onchange = () => setTheme($('set-theme').value);
  // Follow the system live, typically at dusk - which is exactly when someone
  // is still standing at the plotter.
  darkQuery.addEventListener('change', () => {
    if (readTheme() === 'system') applyTheme('system');
  });
}

export function render() {
  const s = state.settings;
  if (!s) return;
  for (const k of IDS) {
    const node = $('set-' + k);
    if (node && document.activeElement !== node) node.value = k==='reordering' ? ([3,4].includes(s[k])?4:0) : s[k];
  }
  for (const key of PEN_HEIGHTS) {
    const field = $('plot-' + key);
    if (document.activeElement !== field) field.value = s[key];
    field.disabled = !!state.status?.busy;
  }
  const width=$('set-stroke_width_mm');
  if (document.activeElement!==width) width.value=s.stroke_width_mm ?? 0.3;
  $('preview').style.setProperty('--ink-width',String((s.stroke_width_mm ?? 0.3)/25.4));
  const model = $('set-model');
  if (model && document.activeElement !== model) model.value = s.model;
}

export async function refresh() {
  const s = await guard(() => api('/api/settings'));
  if (s) setState({ settings: s });
  return s;
}

export function refreshVersion() {
  return guard(async () => {
    const {version} = await api('/static/version.json');
    $('settings-version').textContent = 'Version ' + version;
  });
}

export function wire(opts = {}) {

  for (const [id,axis] of [['set-grid-x','gridX'],['set-grid-y','gridY']]) {
    const select=$(id), key='poiesis.studio.'+id;
    try {
      const saved=localStorage.getItem(key);
      if ([...select.options].some(option=>option.value===saved)) select.value=saved;
    } catch { /* optional preference */ }
    state.view[axis]=select.value;
    select.onchange=()=>{
      state.view[axis]=select.value;
      try { localStorage.setItem(key,select.value); } catch { /* optional preference */ }
      opts.onGridChanged();
    };
  }

  const scroll=$('set-scroll-input'), scrollKey='poiesis.studio.scroll-input';
  try {
    const saved=localStorage.getItem(scrollKey);
    if(saved==='mouse' || saved==='trackpad') scroll.value=saved;
  } catch { /* optional preference */ }
  setScrollInput(scroll.value);
  scroll.onchange=()=>{
    setScrollInput(scroll.value);
    try { localStorage.setItem(scrollKey,scroll.value); } catch { /* optional preference */ }
  };

  const openingView=$('set-opening-view');
  const key='poiesis.studio.opening-view';
  try { if(localStorage.getItem(key)==='bed') openingView.value='bed'; } catch { /* optional preference */ }
  openingView.onchange=()=>{
    try { localStorage.setItem(key,openingView.value); } catch { /* optional preference */ }
  };

  const width=$('set-stroke_width_mm');
  width.onchange=()=>guard(async()=>{
    if (!width.reportValidity()) return;
    const s=await api('/api/settings','PUT',{stroke_width_mm:width.valueAsNumber});
    setState({settings:s});
  });

  function wireSetting(field, key) {
    field.onchange = () => guard(async () => {
      if (!field.reportValidity() || field.value === '') return;
      const saved = await api('/api/settings', 'PUT', { [key]: Number(field.value) });
      setState({ settings: saved });
      opts.onChanged?.();
    });
  }
  for (const key of [...IDS, 'model']) wireSetting($('set-' + key), key);
  for (const key of PEN_HEIGHTS) wireSetting($('plot-' + key), key);
}

export async function loadFonts() {
  const data = await guard(() => api('/api/fonts'));
  if (!data) return;
  const sel = $('text-font');
  sel.replaceChildren();
  for (const f of data.fonts) {
    const o = text('option', null, f.label || f.name);
    o.value = f.name;
    sel.append(o);
  }
  sel.value = data.default;
}
