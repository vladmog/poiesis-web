// Task sheets may open a related sheet without losing the current work.
// Ordinary opens replace the current sheet; a nested guide explicitly opts in
// to returning to its source, including focus and scroll position.

import { interactionTarget } from './api.js';

const OPEN = 'show';
let current = null;
const parents = [];
let wired = false;

export const isOpen = (id) => (id ? current?.id === id : current !== null);
const sheet = entry => entry && document.getElementById(entry.id);

function visible(node) {
  if (!node?.isConnected || !node.getClientRects().length
      || node.closest('[hidden],[inert]') || getComputedStyle(node).visibility === 'hidden') return false;
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.tagName === 'DETAILS' && !ancestor.open) {
      const summary = ancestor.querySelector(':scope > summary');
      if (!summary?.contains(node)) return false;
    }
  }
  return true;
}

function focusable(node) {
  return visible(node) && !node.matches(':disabled') && node.tabIndex >= 0;
}

function controls(node) {
  return [...node.querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex]')]
    .filter(focusable);
}

function focus(node) {
  if (visible(node)) node.focus({preventScroll:true});
}

function initialFocus(node) {
  const activeTab = [...node.querySelectorAll('[role="tab"][aria-selected="true"],.tabs button.active')]
    .find(focusable);
  if (activeTab) { focus(activeTab); return; }
  const heading = node.querySelector('h3') || node;
  heading.tabIndex = -1;
  focus(heading);
}

function remember(entry, opener) {
  const node = sheet(entry);
  entry.focused = node?.contains(opener) ? opener
    : node?.contains(document.activeElement) ? document.activeElement : null;
  entry.scroll = node ? [node, ...node.querySelectorAll('*')]
    .filter(el => el.matches('.sheet-body') || el.scrollTop || el.scrollLeft)
    .map(el => ({el,top:el.scrollTop,left:el.scrollLeft})) : [];
}

function hide(entry) {
  const node = sheet(entry);
  if (!node) return;
  node.classList.remove(OPEN);
  node.setAttribute('aria-hidden','true');
  node.removeAttribute('aria-modal');
}

function show(entry, restore = false) {
  const node = sheet(entry);
  if (!node) return;
  node.setAttribute('role','dialog');
  node.setAttribute('aria-modal','true');
  node.removeAttribute('aria-hidden');
  const title = node.querySelector('h3');
  if (title) { title.id ||= entry.id + '-title'; node.setAttribute('aria-labelledby',title.id); }
  node.classList.add(OPEN);
  if (restore) {
    for (const {el,top,left} of entry.scroll || []) { el.scrollTop = top; el.scrollLeft = left; }
    if (entry.focused && node.contains(entry.focused) && focusable(entry.focused) && !entry.focused.matches('select')) focus(entry.focused);
    else initialFocus(node);
  } else initialFocus(node);
}

export function open(id, {returnToCurrent = false, onClose} = {}) {
  if (!document.getElementById(id) || current?.id === id) return;
  const opener = interactionTarget();
  let returnFocus = opener;
  if (current && returnToCurrent) {
    remember(current,opener);
    hide(current);
    parents.push(current);
  } else {
    const prior = [...parents, ...(current ? [current] : [])];
    // A replacement opened inside a sheet returns to the original canvas
    // control, not a control in a sheet that is no longer on screen.
    if (prior.some(entry => sheet(entry)?.contains(opener))) returnFocus = prior[0].returnFocus;
    prior.forEach(entry => {hide(entry);entry.onClose?.();});
    parents.length = 0;
  }
  current = {id,returnFocus,onClose};
  show(current);
}

export function close({focusTarget} = {}) {
  if (!current) return;
  const closed = current;
  hide(closed);
  closed.onClose?.();
  current = parents.pop() || null;
  if (current) show(current,true);
  else focus(visible(focusTarget) ? focusTarget : closed.returnFocus);
}

export function toggle(id) {
  if (current?.id === id) close(); else open(id);
}

/** Scrim clicks, close buttons and Escape return one level at a time. */
export function wire() {
  if (wired) return;
  wired = true;
  for (const node of document.querySelectorAll('.sheet')) {
    node.addEventListener('click', ev => {
      if (current?.id !== node.id) return;
      if (ev.target === node || ev.target.closest('[data-close]')) {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      }
    });
  }
  window.addEventListener('keydown', ev => {
    if (!current || ev.isComposing || document.getElementById('modal')?.classList.contains('show')) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      close();
      return;
    }
    if (ev.key !== 'Tab') return;
    const node = sheet(current);
    const nodes = controls(node), first = nodes[0], last = nodes[nodes.length - 1];
    if (!nodes.length) { ev.preventDefault(); node.tabIndex = -1; focus(node); return; }
    const active = document.activeElement;
    if (!nodes.includes(active) || ev.shiftKey && active === first || !ev.shiftKey && active === last) {
      ev.preventDefault();
      focus(ev.shiftKey ? last : first);
    }
  },true);
}
