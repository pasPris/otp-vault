// Shared DOM helpers: element builder, dialogs, toasts, prompts.
import { t } from './i18n.js';
import { icon } from './icons.js';

export const MIN_PASSWORD = 8;

export const $ = (sel, root = document) => root.querySelector(sel);

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

export function iconButton(name, label, onclick, extra = '') {
  return h('button', { type: 'button', class: `icon-btn ${extra}`, title: label, 'aria-label': label, onclick }, icon(name));
}

export function field(label, control, extra) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, extra || null);
}

export function busy(button, on) {
  if (on) {
    button.dataset.label = button.textContent;
    button.textContent = t('common.working');
    button.disabled = true;
  } else {
    if (button.dataset.label) button.textContent = button.dataset.label;
    button.disabled = false;
  }
}

let toastTimer = null;
export function toast(message, { action, onAction, error } = {}) {
  const el = $('#toast');
  el.replaceChildren(h('span', {}, message));
  if (action) el.append(h('button', { type: 'button', class: 'btn small', onclick: onAction }, action));
  el.classList.toggle('error', !!error);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 15000 : 3000);
}

/** Every dialog is a fresh <dialog>, so they stack and clean up after themselves. */
export function openDialog(title, content, { onClose, className = '' } = {}) {
  let value;
  let resolve;
  const result = new Promise(r => { resolve = r; });
  const dlg = h('dialog', { class: `dlg ${className}` },
    h('div', { class: 'dlg-head' },
      h('h2', {}, title),
      iconButton('x', t('common.close'), () => dlg.close())),
    h('div', { class: 'dlg-body' }, content));
  dlg.addEventListener('close', () => {
    try { onClose?.(); } finally {
      dlg.remove();
      resolve(value);
    }
  });
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, result, close: v => { value = v; dlg.close(); } };
}

export function closeAllDialogs() {
  document.querySelectorAll('dialog').forEach(d => d.close());
}

export function confirmDialog(message, { okLabel = t('common.confirm'), danger = false, title = t('common.areYouSure') } = {}) {
  let d;
  d = openDialog(title, [
    h('p', {}, message),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => d.close(false) }, t('common.cancel')),
      h('button', { type: 'button', class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => d.close(true) }, okLabel)),
  ]);
  return d.result.then(v => v === true);
}

export function messageDialog(title, message) {
  let d;
  d = openDialog(title, [
    h('p', {}, message),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => d.close() }, t('common.ok'))),
  ]);
  return d.result;
}

export function passwordInput(attrs = {}) {
  const input = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', ...attrs });
  const toggle = iconButton('eye', t('common.show'), () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.replaceChildren(icon(show ? 'eye-off' : 'eye'));
    toggle.title = show ? t('common.hide') : t('common.show');
  });
  return { input, toggle, wrap: h('div', { class: 'input-group' }, input, toggle) };
}

/** Asks for a password; with confirm, asks twice. Resolves to the string or undefined. */
export function askPassword(title, { confirm = false, hint = '', okLabel = t('common.continue'), check } = {}) {
  const p1 = passwordInput({ required: true, autocomplete: confirm ? 'new-password' : 'current-password' });
  const p2 = confirm ? passwordInput({ required: true, autocomplete: 'new-password' }) : null;
  const err = h('p', { class: 'error', role: 'alert' });
  const ok = h('button', { type: 'submit', class: 'btn primary' }, okLabel);
  let d;
  const form = h('form', {
    onsubmit: async e => {
      e.preventDefault();
      const v = p1.input.value;
      if (confirm && v.length < MIN_PASSWORD) { err.textContent = t('setup.tooShort', { n: MIN_PASSWORD }); return; }
      if (confirm && v !== p2.input.value) { err.textContent = t('setup.mismatch'); return; }
      if (check) {
        busy(ok, true);
        const msg = await check(v);
        busy(ok, false);
        if (msg) { err.textContent = msg; p1.input.select(); return; }
      }
      d.close(v);
    },
  },
  hint ? h('p', { class: 'muted' }, hint) : null,
  field(t('common.password'), p1.wrap),
  p2 ? field(t('setup.confirm'), p2.wrap) : null,
  err,
  h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')), ok));
  d = openDialog(title, form);
  p1.input.focus();
  return d.result;
}

export function download(filename, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
