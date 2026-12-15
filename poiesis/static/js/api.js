// Talking to the server, and telling the user when it says no.

export const $ = (id) => document.getElementById(id);
export const SVGNS = 'http://www.w3.org/2000/svg';

// Safari does not always focus a clicked button. Keep the current click's
// trigger until its handlers finish so dialogs can return to the actual opener.
let clickTrigger = null;
document.addEventListener('click', ev => {
  const target = ev.target instanceof Element
    ? ev.target.closest('button,a[href],input,select,textarea,[tabindex]') : null;
  clickTrigger = target;
  setTimeout(() => { if (clickTrigger === target) clickTrigger = null; },0);
},true);
export const interactionTarget = () => clickTrigger || document.activeElement;

export async function api(path, method = 'GET', body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(path, opts);
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!r.ok) {
    const detail = (data && data.detail) || text || `${r.status}`;
    const error = new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
    error.status = r.status;
    throw error;
  }
  return data;
}

export async function upload(path, file, fields = {}, signal) {
  const form = new FormData();
  form.append('file', file);
  for (const [key,value] of Object.entries(fields)) if (value != null) form.append(key, value);
  const r = await fetch(path, { method: 'POST', body: form, signal });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!r.ok) {
    const detail = data?.detail;
    const error = new Error(detail?.message || detail || text || `${r.status}`);
    error.detail = detail;
    error.status = r.status;
    throw error;
  }
  return data;
}

let toastTimer = null;

export function toast(msg, isError = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), isError ? 6000 : 2500);
}

// Every call the user made goes through here: a refusal is something to read,
// not something to hunt for in the console.
export async function guard(fn) {
  try {
    return await fn();
  } catch (e) {
    toast(e.message || String(e), true);
    return null;
  }
}

let cancelModal = null;

// The iOS keyboard can cover part of a fixed backdrop without resizing it.
// Keep the whole backdrop tappable and center its contents in the visible part.
function trackPromptViewport(modal) {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () => {
    const {offsetTop, offsetLeft, width, height} = viewport;
    if (width <= 0 || height <= 0) return;
    const covered = {
      top: offsetTop, right: modal.clientWidth - offsetLeft - width,
      bottom: modal.clientHeight - offsetTop - height, left: offsetLeft,
    };
    modal.style.padding = Object.entries(covered)
      .map(([side, pixels]) => `max(var(--safe-${side}), ${Math.max(0, pixels)}px)`).join(' ');
    const padding = getComputedStyle(modal);
    const usableHeight = modal.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom);
    const usableWidth = modal.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight);
    modal.classList.toggle('compact-prompt', usableHeight < 195 && usableWidth >= 350);
  };
  update();
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  window.addEventListener('resize', update);
  return () => {
    viewport.removeEventListener('resize', update);
    viewport.removeEventListener('scroll', update);
    window.removeEventListener('resize', update);
    modal.style.removeProperty('padding');
    modal.classList.remove('compact-prompt');
  };
}

function modalBox(title, body, initialName, choices) {
  cancelModal?.();
  const opener = interactionTarget();
  const naming = initialName !== undefined;
  return new Promise((resolve) => {
    $('modal-title').textContent = title;
    $('modal-body').textContent = body;
    $('modal-body').hidden = naming;
    const field = $('modal-name');
    field.hidden = !naming;
    field.value = initialName ?? '';
    $('modal-ok').textContent = choices?.ok ?? (naming ? 'OK' : 'Confirm');
    const alternative = $('modal-alternative');
    alternative.hidden = !choices;
    if (choices) alternative.textContent = choices.alternative;
    const modal = $('modal');
    modal.setAttribute('role',naming ? 'dialog' : 'alertdialog');
    modal.setAttribute('aria-modal','true');
    modal.setAttribute('aria-labelledby','modal-title');
    if (naming) modal.removeAttribute('aria-describedby');
    else modal.setAttribute('aria-describedby','modal-body');
    modal.removeAttribute('aria-hidden');
    modal.classList.add('show');
    const stopTracking = naming ? trackPromptViewport(modal) : null;
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', keydown, true);
      modal.removeEventListener('click', backdrop);
      modal.classList.remove('show');
      stopTracking?.();
      modal.removeAttribute('aria-modal');
      modal.setAttribute('aria-hidden','true');
      $('modal-ok').onclick = null;
      $('modal-cancel').onclick = null;
      alternative.onclick = null;
      cancelModal = null;
      const name = field.value.trim();
      // A command in an inspector menu closes the menu as it opens the dialog.
      const target = opener?.closest('details:not([open])')?.querySelector('summary') || opener;
      if (target?.isConnected && target.getClientRects().length) target.focus({preventScroll:true});
      if (naming) resolve(ok ? name : null);
      else resolve(ok);
    };
    const keydown = (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter' && naming && ev.target === field) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        done(true);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        done(false);
        return;
      }
      if (ev.key !== 'Tab') return;
      const buttons = [...modal.querySelectorAll('button,input,select,textarea,a[href],[tabindex]')]
        .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
      const first = buttons[0], last = buttons[buttons.length - 1];
      const active = document.activeElement;
      if (!buttons.includes(active) || ev.shiftKey && active === first || !ev.shiftKey && active === last) {
        ev.preventDefault();
        (ev.shiftKey ? last : first)?.focus({preventScroll:true});
      }
    };
    const backdrop = ev => {
      if (ev.target === modal) { ev.preventDefault(); ev.stopPropagation(); done(false); }
    };
    alternative.onclick = () => done('alternative');
    cancelModal = () => done(false);
    $('modal-ok').onclick = () => done(true);
    $('modal-cancel').onclick = () => done(false);
    modal.addEventListener('click',backdrop);
    window.addEventListener('keydown',keydown,true);
    if (naming) {
      field.focus({preventScroll:true});
      field.select();
    } else {
      // Enter after opening a destructive or machine action must not accept it.
      $('modal-cancel').focus({preventScroll:true});
    }
  });
}

export function confirmBox(title, body, choices) {
  return modalBox(title, body, undefined, choices);
}

export function promptBox(title, value = '') {
  return modalBox(title, '', value);
}

export const fmt = (n, p = 3) =>
  (n === null || n === undefined ? '—' : Number(n).toFixed(p));

export function el(name, attrs) {
  const n = document.createElementNS(SVGNS, name);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  return n;
}

// User-typed names go through here on their way into the DOM. Everything in a
// project is named by hand now, so a name containing < or & has to be text.
export function text(tag, className, content) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (content !== undefined) n.textContent = content;
  return n;
}
