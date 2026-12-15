// A form built from a generator's declared parameters.
//
// Every other form in this app is markup with fixed ids, because every other
// panel knows what it is editing. A generator's settings are whatever its .py
// file says they are, so this is the one place the fields have to be built.
//
// Two callbacks, and the difference between them is the whole live-update
// design: `onInput` fires while a value is being dragged or typed and goes to a
// route that draws without saving; `onChange` fires when the value is let go
// and goes to the route that commits. Nothing here knows about either route.

import { text } from './api.js';

const numeric = (t) => t === 'float' || t === 'int' || t === 'seed';

// Read one control back out. The schema says how, so the DOM does not have to.
function readOne(p, root) {
  const node = root.querySelector(`[data-key="${p.key}"][data-role="value"]`);
  if (!node) return p.default;
  if (p.type === 'bool') return node.checked;
  if (numeric(p.type)) {
    const v = parseFloat(node.value);
    return Number.isFinite(v) ? v : p.default;
  }
  return node.value;
}

export function read(params, root) {
  const out = {};
  for (const p of params || []) out[p.key] = readOne(p, root);
  return out;
}

export function updateVisibility(params, root) {
  const values = read(params, root);
  for (const p of params || []) {
    const field = root.querySelector(`[data-parameter-field="${p.key}"]`);
    if (field) field.hidden = Object.entries(p.visible_when || {})
      .some(([key, expected]) => values[key] !== expected);
  }
}

function field(p) {
  const wrap = text('div', 'field');
  wrap.dataset.parameterField = p.key;
  // A generator's labels come from a .py file the user wrote, so they are
  // user-typed names and go into the DOM as text.
  wrap.append(text('label', null, p.label || p.key));
  return wrap;
}

function numberBox(p, value) {
  const n = document.createElement('input');
  n.type = 'number';
  n.dataset.key = p.key;
  n.dataset.role = 'value';
  n.setAttribute('aria-label', p.label || p.key);
  if (p.step !== null && p.step !== undefined) n.step = p.step;
  if (p.min !== null && p.min !== undefined) n.min = p.min;
  if (p.max !== null && p.max !== undefined) n.max = p.max;
  n.value = value;
  return n;
}

export function build(params, values, { onInput, onChange } = {}) {
  const root = text('div', 'gen-form');
  const fire = (fn) => () => fn && fn();
  // Refresh before the field's own callback reads and commits the form.
  root.addEventListener('input', () => updateVisibility(params, root), true);
  root.addEventListener('change', () => updateVisibility(params, root), true);

  for (const p of params || []) {
    const value = values && p.key in values ? values[p.key] : p.default;

    if (p.type === 'bool') {
      // The checkbox idiom used everywhere else in the app.
      const row = text('div', 'row');
      row.dataset.parameterField = p.key;
      const label = text('label', 'sub');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.style.width = 'auto';
      box.dataset.key = p.key;
      box.dataset.role = 'value';
      box.checked = !!value;
      box.onchange = fire(onChange);
      label.append(box, text('span', null, ` ${p.label || p.key}`));
      row.append(label);
      if (p.hint) row.append(text('div', 'hint', p.hint));
      root.append(row);
      continue;
    }

    const wrap = field(p);
    wrap.classList.add('parameter-' + p.type);
    if (p.slider) wrap.classList.add('parameter-range');

    if (p.type === 'choice') {
      const sel = document.createElement('select');
      sel.dataset.key = p.key;
      sel.dataset.role = 'value';
      for (const [v, label] of p.choices || []) {
        const o = text('option', null, label);
        o.value = v;
        sel.append(o);
      }
      sel.value = value;
      sel.onchange = fire(onChange);
      wrap.append(sel);
    } else if (p.type === 'string') {
      const n = p.multiline
        ? document.createElement('textarea')
        : document.createElement('input');
      if (p.multiline) n.rows = 3;
      else n.type = 'text';
      n.dataset.key = p.key;
      n.dataset.role = 'value';
      n.setAttribute('aria-label', p.label || p.key);
      n.value = value;
      n.oninput = fire(onInput);
      n.onchange = fire(onChange);
      wrap.append(n);
    } else if (p.type === 'seed') {
      // A seed is a discrete choice, not something to feel your way to, so
      // rolling a new one commits straight away.
      const row = text('div', 'seed-row');
      const n = numberBox(p, value);
      n.onchange = fire(onChange);
      const roll = text('button', null, 'New');
      roll.type = 'button';
      roll.onclick = () => {
        n.value = Math.floor(Math.random() * 1e6);
        updateVisibility(params, root);
        if (onChange) onChange();
      };
      row.append(n, roll);
      wrap.append(row);
    } else {
      const n = numberBox(p, value);
      n.oninput = () => {
        const slider = root.querySelector(`[data-key="${p.key}"][data-role="slider"]`);
        if (slider) slider.value = n.value;
        if (onInput) onInput();
      };
      n.onchange = fire(onChange);
      if (p.slider) {
        // A bounded float is something you want to drag. The slider and the
        // box are two views of one value; dragging redraws, letting go saves.
        const s = document.createElement('input');
        s.type = 'range';
        s.dataset.key = p.key;
        s.dataset.role = 'slider';
        s.min = p.min;
        s.max = p.max;
        s.step = p.step || (p.max - p.min) / 200 || 0.01;
        s.value = value;
        s.oninput = () => {
          // WebKit can drag a range with focus still on the body. Mark the
          // slider as the active editor so a status refresh preserves its value.
          s.focus({preventScroll:true});
          n.value = s.value;
          if (onInput) onInput();
        };
        s.onchange = fire(onChange);
        wrap.append(s);
      }
      wrap.append(n);
    }

    if (p.hint) wrap.append(text('div', 'hint', p.hint));
    root.append(wrap);
  }
  root.querySelectorAll('input,select,textarea').forEach(node => {
    const p = params.find(p => p.key === node.dataset.key);
    if (p) node.setAttribute('aria-label', (p.label || p.key) + (node.dataset.role === 'slider' ? ' slider' : ''));
  });
  updateVisibility(params, root);
  return root;
}

// What the form is for, so a re-render can tell "same form" from "new form".
export function stamp(params) {
  return JSON.stringify(params || []);
}
