// Shared DOM helpers: element builder, dialogs, toasts, prompts.
import { t } from './i18n.js';
import { icon } from './icons.js';
import { scanImage, startCameraScan, cameraAvailable } from './qr.js';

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
/** Reads one QR code with the camera or from an image. Resolves with its text, or undefined if cancelled. */
export function scanQrDialog(title, hint = '') {
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true });
  const box = h('div', { class: 'scan-box' }, video);
  const err = h('p', { class: 'error', role: 'alert' });
  let stop = null;
  let closed = false;
  let d;
  const fileInput = h('input', {
    type: 'file', accept: 'image/*', class: 'offscreen',
    onchange: async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const text = await scanImage(f);
        if (text) d.close(text); else err.textContent = t('scan.noCode');
      } catch {
        err.textContent = t('scan.imageError');
      }
    },
  });
  const camera = cameraAvailable();
  d = openDialog(title, [
    hint ? h('p', { class: 'muted small' }, hint) : null,
    camera ? box : null,
    err,
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => fileInput.click() }, icon('image'), ' ', t('scan.image')),
      fileInput),
  ], { onClose: () => { closed = true; stop?.(); } });
  if (camera) {
    startCameraScan(video, text => { stop = null; d.close(text); })
      .then(s => { if (closed) s(); else stop = s; })
      .catch(e => {
        box.hidden = true;
        if (!closed) err.textContent = e?.name === 'NotAllowedError' ? t('scan.cameraDenied') : t('scan.cameraError');
      });
  }
  return d.result;
}

/**
 * Reads a password from a QR code (the code's text is the password).
 * Resolves with the password, or null if cancelled or not a password code.
 */
export async function scanPasswordQr() {
  const text = await scanQrDialog(t('pwqr.title'), t('pwqr.hint'));
  if (typeof text !== 'string' || !text) return null;
  if (/^otpauth(-migration)?:\/\//i.test(text) || text.includes('#clipit=') || text.startsWith('OVK:')) {
    toast(t('pwqr.notPassword'), { error: true });
    return null;
  }
  return text.replace(/\r?\n$/, '');
}

/** A button that scans a password QR code and passes the password on. */
export function passwordQrButton(onPassword) {
  return iconButton('qr', t('pwqr.scan'), async () => {
    const pw = await scanPasswordQr();
    if (pw) onPassword(pw);
  });
}

/**
 * Asks for a password. Without `confirm`, the password can also be read from a
 * QR code. `alt` adds another way to answer ({label, run}); when run() resolves
 * true the prompt resolves with true instead of a password.
 */
export function askPassword(title, { confirm = false, hint = '', okLabel = t('common.continue'), check, alt } = {}) {
  const p1 = passwordInput({ required: true, autocomplete: confirm ? 'new-password' : 'current-password' });
  const p2 = confirm ? passwordInput({ required: true, autocomplete: 'new-password' }) : null;
  const err = h('p', { class: 'error', role: 'alert' });
  const ok = h('button', { type: 'submit', class: 'btn primary' }, okLabel);
  let d;
  if (!confirm) {
    p1.wrap.append(passwordQrButton(pw => {
      p1.input.value = pw;
      form.requestSubmit();
    }));
  }
  const altButton = alt ? h('button', {
    type: 'button',
    class: 'btn wide',
    onclick: async () => {
      err.textContent = '';
      try {
        if (await alt.run()) d.close(true);
      } catch (e) {
        err.textContent = alt.errorText ? alt.errorText(e) : String(e?.message || e);
      }
    },
  }, alt.label) : null;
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
  altButton,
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
