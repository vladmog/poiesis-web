// Segmented controls: a row of buttons that behaves like a <select>.
//
// Fit, align, shape and jog step are all "pick exactly one of a handful", and
// all four read better as pictures than as a dropdown. Rather than teach every
// panel a new idiom, the container keeps the chosen value in `data-value` and
// fires a real `change` event on itself - so `$('fit-mode').onchange = ...`
// goes on working exactly as it did when it was a select.

/** What is chosen. */
export const value = (el) => el.dataset.value || '';

/** Choose one, silently: the panel is showing what the server already has. */
export function set(el, v) {
  el.dataset.value = v == null ? '' : String(v);
  for (const b of el.querySelectorAll('[data-value]')) {
    b.classList.toggle('on', b.dataset.value === el.dataset.value);
    b.setAttribute('aria-pressed', b.dataset.value === el.dataset.value);
  }
}

/** Choose one as if it had been clicked. */
export function pick(el, v) {
  if (value(el) === String(v)) return;
  set(el, v);
  el.dispatchEvent(new Event('change'));
}

/** Whole control on or off, since a container has no `disabled` of its own. */
export function disable(el, off) {
  el.classList.toggle('off', !!off);
  for (const b of el.querySelectorAll('button')) b.disabled = !!off;
}

/** Make every button in the container pick its own value. */
export function wire(el) {
  el.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-value]');
    if (!b || b.disabled || !el.contains(b)) return;
    pick(el, b.dataset.value);
  });
}
