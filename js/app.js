import * as vault from './vault.js';
import * as otp from './otp.js';
import { parseAccountsText, looksLikePasswordCsv, parsePasswordCsv, toPasswordCsv } from './importers.js';
import { makeEntry, generatePassword, hostOf, safeHref } from './model.js';
import { scanImage, startCameraScan, cameraAvailable } from './qr.js';
import { t, LANGUAGES, getLanguage, setLanguage, applyTranslations } from './i18n.js';
import { icon } from './icons.js';

export const APP_VERSION = '1.0.0';
const MIN_PASSWORD = 8;

// ---------- DOM helpers ----------

const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, props, ...children) {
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

function iconButton(name, label, onclick, extra = '') {
  return h('button', { type: 'button', class: `icon-btn ${extra}`, title: label, 'aria-label': label, onclick }, icon(name));
}

function field(label, control, extra) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, extra || null);
}

function busy(button, on) {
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
function toast(message, { action, onAction, error } = {}) {
  const el = $('#toast');
  el.replaceChildren(h('span', {}, message));
  if (action) el.append(h('button', { type: 'button', class: 'btn small', onclick: onAction }, action));
  el.classList.toggle('error', !!error);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 15000 : 3000);
}

/** Every dialog is a fresh <dialog>, so they stack and clean up after themselves. */
function openDialog(title, content, { onClose, className = '' } = {}) {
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

function closeAllDialogs() {
  document.querySelectorAll('dialog').forEach(d => d.close());
}

function confirmDialog(message, { okLabel = t('common.confirm'), danger = false, title = t('common.areYouSure') } = {}) {
  let d;
  d = openDialog(title, [
    h('p', {}, message),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => d.close(false) }, t('common.cancel')),
      h('button', { type: 'button', class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => d.close(true) }, okLabel)),
  ]);
  return d.result.then(v => v === true);
}

function messageDialog(title, message) {
  let d;
  d = openDialog(title, [
    h('p', {}, message),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => d.close() }, t('common.ok'))),
  ]);
  return d.result;
}

function passwordInput(attrs = {}) {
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
function askPassword(title, { confirm = false, hint = '', okLabel = t('common.continue'), check } = {}) {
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

function download(filename, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const today = () => new Date().toISOString().slice(0, 10);

function readFileText(file) {
  return file.text();
}

// ---------- Clipboard ----------

let clipTimer = null;
async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { class: 'offscreen', readonly: true }, text);
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  const secs = vault.isUnlocked() ? vault.data().settings.clipboardSeconds : 0;
  toast(secs ? t('toast.copiedClear', { what, n: secs }) : t('toast.copied', { what }));
  clearTimeout(clipTimer);
  if (secs > 0) {
    clipTimer = setTimeout(async () => {
      try { await navigator.clipboard.writeText(''); } catch { /* page not focused */ }
    }, secs * 1000);
  }
}

// ---------- Screens ----------

const screens = ['loading', 'setup', 'lock', 'app'];
function showScreen(name) {
  for (const s of screens) $(`#screen-${s}`).hidden = s !== name;
}

function showLock() {
  stopTicker();
  showScreen('lock');
  $('#unlock-error').textContent = '';
  const pk = $('#unlock-passkey');
  pk.hidden = !(vault.hasPasskey() && vault.passkeySupported());
  $('#unlock-pw').value = '';
  if (pk.hidden || !matchMedia('(pointer: coarse)').matches) $('#unlock-pw').focus();
}

function enterApp() {
  showScreen('app');
  lastActivity = Date.now();
  selectTab('codes');
  startTicker();
}

function lockApp() {
  if (!vault.isUnlocked()) return;
  closeAllDialogs();
  vault.lock();
  otp.clearKeyCache();
  codeCards.clear();
  for (const id of ['#codes-list', '#passwords-list', '#settings-content']) $(id).replaceChildren();
  $('#codes-search').value = '';
  $('#passwords-search').value = '';
  showLock();
}

// Setup
$('#setup-form').addEventListener('submit', async e => {
  e.preventDefault();
  const p1 = $('#setup-pw').value;
  const p2 = $('#setup-pw2').value;
  const err = $('#setup-error');
  if (p1.length < MIN_PASSWORD) { err.textContent = t('setup.tooShort', { n: MIN_PASSWORD }); return; }
  if (p1 !== p2) { err.textContent = t('setup.mismatch'); return; }
  err.textContent = '';
  const btn = $('#setup-submit');
  busy(btn, true);
  try {
    await vault.create(p1);
    e.target.reset();
    navigator.storage?.persist?.().catch(() => {});
    enterApp();
  } catch (ex) {
    console.error(ex);
    err.textContent = t('common.unexpected', { msg: ex.message });
  } finally {
    busy(btn, false);
  }
});

// Unlock
let failedUnlocks = 0;
$('#unlock-form').addEventListener('submit', async e => {
  e.preventDefault();
  const pw = $('#unlock-pw').value;
  if (!pw) return;
  const btn = $('#unlock-submit');
  const err = $('#unlock-error');
  err.textContent = '';
  busy(btn, true);
  try {
    if (failedUnlocks >= 3) await new Promise(r => setTimeout(r, Math.min(30, 2 ** (failedUnlocks - 2)) * 1000));
    if (await vault.unlockWithPassword(pw)) {
      failedUnlocks = 0;
      $('#unlock-pw').value = '';
      enterApp();
    } else {
      failedUnlocks++;
      err.textContent = t('lock.wrong');
      $('#unlock-pw').select();
    }
  } catch (ex) {
    console.error(ex);
    err.textContent = t('common.unexpected', { msg: ex.message });
  } finally {
    busy(btn, false);
  }
});

function passkeyErrorText(ex) {
  if (ex?.name === 'NotAllowedError' || ex?.code === 'cancelled') return t('passkey.cancelled');
  if (ex?.code === 'prf-unsupported') return t('passkey.unsupportedAuthenticator');
  if (ex?.code === 'mismatch') return t('passkey.mismatch');
  return t('common.unexpected', { msg: ex?.message || String(ex) });
}

$('#unlock-passkey').addEventListener('click', async () => {
  const err = $('#unlock-error');
  err.textContent = '';
  try {
    await vault.unlockWithPasskey();
    enterApp();
  } catch (ex) {
    console.error(ex);
    err.textContent = passkeyErrorText(ex);
  }
});

$('#lock-btn').addEventListener('click', lockApp);

// ---------- Auto-lock ----------

let lastActivity = Date.now();
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
  addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true });
}
function checkAutoLock() {
  if (!vault.isUnlocked()) return;
  const mins = vault.data().settings.autoLockMinutes;
  if (mins > 0 && Date.now() - lastActivity >= mins * 60000) lockApp();
}
setInterval(checkAutoLock, 5000);
document.addEventListener('visibilitychange', checkAutoLock);

// ---------- Tabs ----------

let currentTab = 'codes';
for (const b of document.querySelectorAll('[data-tab]')) {
  b.addEventListener('click', () => selectTab(b.dataset.tab));
}

function selectTab(name) {
  currentTab = name;
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const v of ['codes', 'passwords', 'settings']) $(`#view-${v}`).hidden = v !== name;
  renderCurrent();
}

function renderCurrent() {
  if (!vault.isUnlocked()) return;
  if (currentTab === 'codes') renderCodes();
  else if (currentTab === 'passwords') renderPasswords();
  else renderSettings();
}

function emptyState(title, hint) {
  return h('div', { class: 'empty' }, h('p', { class: 'empty-title' }, title), hint ? h('p', { class: 'muted' }, hint) : null);
}

const byLabel = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

// ---------- Codes ----------

const codeCards = new Map();

function formatCode(code) {
  const half = Math.floor(code.length / 2);
  return code.length >= 6 ? `${code.slice(0, half)} ${code.slice(half)}` : code;
}

function renderCodes() {
  const list = $('#codes-list');
  const q = $('#codes-search').value.trim().toLowerCase();
  const all = vault.data().accounts;
  const shown = all
    .filter(a => !q || `${a.issuer} ${a.name}`.toLowerCase().includes(q))
    .sort((a, b) => byLabel(a.issuer || a.name, b.issuer || b.name) || byLabel(a.name, b.name));
  codeCards.clear();
  list.replaceChildren();
  if (!all.length) list.append(emptyState(t('codes.empty'), t('codes.emptyHint')));
  else if (!shown.length) list.append(emptyState(t('common.noMatch')));
  for (const a of shown) list.append(codeCard(a));
  tick();
}

function codeCard(a) {
  const s = { account: a, counter: null, code: null };
  s.codeEl = h('span', { class: 'otp-code' }, '••• •••');
  s.remEl = h('span', { class: 'otp-rem' });
  s.fill = h('span', { class: 'bar-fill' });
  const title = a.issuer || a.name;
  s.card = h('article', { class: 'card otp-card' },
    h('button', { type: 'button', class: 'otp-main', title: t('codes.tapToCopy'), onclick: () => { if (s.code) copy(s.code, t('codes.code')); } },
      h('span', { class: 'otp-title' }, title),
      a.issuer && a.name ? h('span', { class: 'otp-sub' }, a.name) : null,
      s.codeEl),
    h('div', { class: 'otp-side' },
      a.type === 'totp' ? s.remEl : iconButton('refresh', t('codes.next'), () => nextHotp(a)),
      iconButton('more', t('common.edit'), () => editAccountDialog(a))),
    a.type === 'totp' ? h('span', { class: 'bar' }, s.fill) : null);
  codeCards.set(a.id, s);
  return s.card;
}

async function updateCode(s, counter) {
  try {
    const code = await otp.hotp(s.account.secret, counter, s.account);
    if (s.counter === counter) {
      s.code = code;
      s.codeEl.textContent = formatCode(code);
    }
  } catch (ex) {
    console.error(ex);
    s.codeEl.textContent = t('codes.error');
  }
}

function tick() {
  if (!vault.isUnlocked()) return;
  const now = Date.now();
  for (const s of codeCards.values()) {
    const a = s.account;
    if (a.type === 'totp') {
      const rem = otp.totpRemaining(a, now);
      s.remEl.textContent = `${rem}s`;
      s.fill.classList.toggle('reset', rem === a.period || s.counter === null);
      s.fill.style.setProperty('--p', String(rem / a.period));
      s.card.classList.toggle('expiring', rem <= 5);
      const counter = otp.totpCounter(a, now);
      if (counter !== s.counter) { s.counter = counter; updateCode(s, counter); }
    } else if (s.counter !== a.counter) {
      s.counter = a.counter;
      updateCode(s, a.counter);
    }
  }
}

let tickTimer = null;
function startTicker() {
  stopTicker();
  const loop = () => {
    tick();
    tickTimer = setTimeout(loop, 1000 - (Date.now() % 1000) + 10);
  };
  loop();
}
function stopTicker() { clearTimeout(tickTimer); }

async function nextHotp(a) {
  a.counter += 1;
  await vault.save();
  tick();
}

$('#codes-search').addEventListener('input', renderCodes);
$('#codes-add').addEventListener('click', addAccountDialog);

/** Adds accounts, skipping exact duplicates. Returns the number added. */
async function addAccounts(accounts) {
  const list = vault.data().accounts;
  const key = a => `${a.secret}|${a.issuer}|${a.name}`.toLowerCase();
  const existing = new Set(list.map(key));
  let added = 0;
  for (const a of accounts) {
    if (existing.has(key(a))) continue;
    existing.add(key(a));
    list.push(a);
    added++;
  }
  if (added) await vault.save();
  return added;
}

function importErrorText(ex) {
  const known = ['aegis-encrypted', '2fas-encrypted', 'unknown-format', 'csv-no-password', 'bad-migration', 'bad-algorithm', 'bad-secret'];
  if (ex?.code && known.includes(ex.code)) return t(`import.${ex.code}`);
  if (ex instanceof SyntaxError) return t('import.unknown-format');
  return t('common.unexpected', { msg: ex?.message || String(ex) });
}

function reportAccountsAdded(found, added, errors = 0) {
  if (!found) return toast(t('import.nothing'), { error: true });
  let msg = t('codes.added', { n: added });
  if (found > added) msg += ` ${t('import.duplicates', { n: found - added })}`;
  if (errors) msg += ` ${t('import.skipped', { n: errors })}`;
  toast(msg);
}

function addAccountDialog() {
  let stopScan = null;
  const status = h('p', { class: 'error', role: 'alert' });
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true });
  const scanBox = h('div', { class: 'scan-box', hidden: true }, video,
    h('button', { type: 'button', class: 'btn', onclick: () => { stopScan?.(); stopScan = null; scanBox.hidden = true; } }, t('scan.stop')));

  const handleText = async text => {
    status.textContent = '';
    let parsed;
    try {
      parsed = parseAccountsText(text);
    } catch (ex) {
      status.textContent = importErrorText(ex);
      return;
    }
    if (!parsed.accounts.length) {
      status.textContent = t('scan.notOtp');
      return;
    }
    const added = await addAccounts(parsed.accounts);
    d.close();
    renderCodes();
    reportAccountsAdded(parsed.accounts.length, added, parsed.errors);
  };

  const handleImage = async blob => {
    status.textContent = t('scan.reading');
    try {
      const text = await scanImage(blob);
      if (!text) { status.textContent = t('scan.noCode'); return; }
      await handleText(text);
    } catch (ex) {
      console.error(ex);
      status.textContent = t('scan.imageError');
    }
  };

  const fileInput = h('input', { type: 'file', accept: 'image/*', class: 'offscreen', onchange: e => { const f = e.target.files[0]; if (f) handleImage(f); e.target.value = ''; } });

  const startCamera = async () => {
    status.textContent = '';
    scanBox.hidden = false;
    try {
      stopScan = await startCameraScan(video, text => { scanBox.hidden = true; stopScan = null; handleText(text); });
    } catch (ex) {
      console.error(ex);
      scanBox.hidden = true;
      status.textContent = ex?.name === 'NotAllowedError' ? t('scan.cameraDenied') : t('scan.cameraError');
    }
  };

  const linkArea = h('textarea', { rows: 3, placeholder: 'otpauth://totp/…', spellcheck: 'false', autocapitalize: 'off' });

  // Manual entry
  const m = {
    issuer: h('input', { type: 'text', placeholder: t('codes.issuerPh'), autocomplete: 'off' }),
    name: h('input', { type: 'text', placeholder: t('codes.namePh'), autocomplete: 'off' }),
    secret: h('input', { type: 'text', required: true, placeholder: 'JBSW Y3DP EHPK 3PXP', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'characters', class: 'mono' }),
    type: h('select', {}, h('option', { value: 'totp' }, t('codes.typeTotp')), h('option', { value: 'hotp' }, t('codes.typeHotp'))),
    algorithm: h('select', {}, otp.ALGORITHMS.map(a => h('option', { value: a }, a))),
    digits: h('select', {}, [6, 7, 8].map(n => h('option', { value: String(n) }, String(n)))),
    period: h('input', { type: 'number', min: 1, max: 3600, value: '30' }),
    counter: h('input', { type: 'number', min: 0, value: '0' }),
  };
  const manualForm = h('form', {
    class: 'stack',
    onsubmit: async e => {
      e.preventDefault();
      status.textContent = '';
      let account;
      try {
        account = otp.makeAccount({
          type: m.type.value, issuer: m.issuer.value, name: m.name.value, secret: m.secret.value,
          algorithm: m.algorithm.value, digits: m.digits.value, period: m.period.value, counter: m.counter.value,
        });
      } catch (ex) {
        status.textContent = ex.code === 'bad-secret' ? t('import.bad-secret') : t('codes.invalid');
        return;
      }
      const added = await addAccounts([account]);
      d.close();
      renderCodes();
      reportAccountsAdded(1, added);
    },
  },
  h('div', { class: 'grid2' }, field(t('codes.issuer'), m.issuer), field(t('codes.name'), m.name)),
  field(t('codes.secret'), m.secret),
  h('details', {}, h('summary', {}, t('codes.advanced')),
    h('div', { class: 'grid2' },
      field(t('codes.type'), m.type), field(t('codes.algorithm'), m.algorithm),
      field(t('codes.digits'), m.digits), field(t('codes.period'), m.period),
      field(t('codes.counter'), m.counter))),
  h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'btn primary' }, t('codes.addAccount'))));

  const content = [
    h('div', { class: 'choice-grid' },
      cameraAvailable() ? h('button', { type: 'button', class: 'choice', onclick: startCamera }, icon('camera'), h('span', {}, t('scan.camera'))) : null,
      h('button', { type: 'button', class: 'choice', onclick: () => fileInput.click() }, icon('image'), h('span', {}, t('scan.image'))),
      fileInput),
    h('p', { class: 'muted small' }, t('scan.pasteHint')),
    scanBox,
    status,
    h('details', {}, h('summary', {}, t('scan.link')),
      h('div', { class: 'stack' }, linkArea,
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn primary', onclick: () => { if (linkArea.value.trim()) handleText(linkArea.value); } }, t('codes.addAccount'))))),
    h('details', { open: true }, h('summary', {}, t('codes.manual')), manualForm),
  ];

  const d = openDialog(t('codes.addTitle'), content, { onClose: () => stopScan?.() });
  d.dlg.addEventListener('paste', e => {
    const file = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
    if (file) { e.preventDefault(); handleImage(file); return; }
    const text = e.clipboardData?.getData('text') || '';
    if (/^\s*otpauth(-migration)?:/i.test(text) && e.target !== linkArea) { e.preventDefault(); handleText(text); }
  });
}

function editAccountDialog(a) {
  const issuer = h('input', { type: 'text', value: a.issuer, autocomplete: 'off' });
  const name = h('input', { type: 'text', value: a.name, autocomplete: 'off' });
  const secretBox = h('div', { class: 'secret-box', hidden: true },
    h('p', { class: 'muted small' }, t('codes.secretWarning')),
    h('code', { class: 'mono wrap' }, a.secret.replace(/(.{4})/g, '$1 ').trim()),
    h('div', { class: 'actions start' },
      h('button', { type: 'button', class: 'btn small', onclick: () => copy(a.secret, t('codes.secret')) }, t('codes.copySecret')),
      h('button', { type: 'button', class: 'btn small', onclick: () => copy(otp.buildOtpauthUri(a), t('codes.link')) }, t('codes.copyLink'))));
  const details = a.type === 'totp'
    ? `TOTP · ${a.algorithm} · ${t('codes.nDigits', { n: a.digits })} · ${a.period}s`
    : `HOTP · ${a.algorithm} · ${t('codes.nDigits', { n: a.digits })} · ${t('codes.counter')} ${a.counter}`;
  let d;
  const form = h('form', {
    class: 'stack',
    onsubmit: async e => {
      e.preventDefault();
      a.issuer = issuer.value.trim();
      a.name = name.value.trim() || (a.issuer ? '' : 'Account');
      await vault.save();
      d.close();
      renderCodes();
    },
  },
  h('div', { class: 'grid2' }, field(t('codes.issuer'), issuer), field(t('codes.name'), name)),
  h('p', { class: 'muted small' }, details),
  h('button', { type: 'button', class: 'linklike', onclick: e => { secretBox.hidden = !secretBox.hidden; e.target.textContent = secretBox.hidden ? t('codes.revealSecret') : t('codes.hideSecret'); } }, t('codes.revealSecret')),
  secretBox,
  h('div', { class: 'actions spread' },
    h('button', {
      type: 'button',
      class: 'btn danger-outline',
      onclick: async () => {
        if (!(await confirmDialog(t('codes.deleteConfirm', { name: a.issuer || a.name }), { okLabel: t('common.delete'), danger: true }))) return;
        const list = vault.data().accounts;
        list.splice(list.indexOf(a), 1);
        await vault.save();
        d.close();
        renderCodes();
        toast(t('toast.deleted'));
      },
    }, t('common.delete')),
    h('span', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')),
      h('button', { type: 'submit', class: 'btn primary' }, t('common.save')))));
  d = openDialog(t('codes.editTitle'), form);
}

// ---------- Passwords ----------

function avatar(text) {
  const s = (text || '?').trim();
  let hash = 0;
  for (const ch of s.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  const el = h('span', { class: 'avatar', 'aria-hidden': 'true' }, [...s][0]?.toUpperCase() || '?');
  el.style.setProperty('--hue', String(hash));
  return el;
}

function renderPasswords() {
  const list = $('#passwords-list');
  const q = $('#passwords-search').value.trim().toLowerCase();
  const all = vault.data().entries;
  const shown = all
    .filter(e => !q || `${e.title} ${e.username} ${e.url}`.toLowerCase().includes(q))
    .sort((a, b) => byLabel(a.title, b.title));
  list.replaceChildren();
  if (!all.length) list.append(emptyState(t('pw.empty'), t('pw.emptyHint')));
  else if (!shown.length) list.append(emptyState(t('common.noMatch')));
  for (const e of shown) {
    list.append(h('article', { class: 'card pw-card' },
      h('button', { type: 'button', class: 'pw-main', onclick: () => entryDialog(e) },
        avatar(e.title),
        h('span', { class: 'pw-text' },
          h('span', { class: 'pw-title' }, e.title),
          h('span', { class: 'pw-sub' }, e.username || hostOf(e.url) || ' '))),
      e.username ? iconButton('user', t('pw.copyUser'), () => copy(e.username, t('pw.username'))) : null,
      e.password ? iconButton('copy', t('pw.copyPassword'), () => copy(e.password, t('pw.password'))) : null));
  }
}

$('#passwords-search').addEventListener('input', renderPasswords);
$('#passwords-add').addEventListener('click', () => entryDialog(null));

function entryDialog(entry) {
  const isNew = !entry;
  const e = entry || { title: '', username: '', password: '', url: '', notes: '' };
  const title = h('input', { type: 'text', value: e.title, required: true, autocomplete: 'off' });
  const username = h('input', { type: 'text', value: e.username, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const pw = passwordInput({ value: e.password, class: 'mono' });
  const url = h('input', { type: 'text', value: e.url, inputmode: 'url', placeholder: 'https://', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const notes = h('textarea', { rows: 3 }, e.notes);

  const gen = {
    length: h('input', { type: 'range', min: 8, max: 64, value: '20' }),
    symbols: h('input', { type: 'checkbox', checked: true }),
    digits: h('input', { type: 'checkbox', checked: true }),
  };
  const lenLabel = h('span', { class: 'mono' }, '20');
  const fill = () => {
    pw.input.value = generatePassword({ length: Number(gen.length.value), symbols: gen.symbols.checked, digits: gen.digits.checked });
    pw.input.type = 'text';
    pw.toggle.replaceChildren(icon('eye-off'));
  };
  gen.length.addEventListener('input', () => { lenLabel.textContent = gen.length.value; fill(); });
  gen.symbols.addEventListener('change', fill);
  gen.digits.addEventListener('change', fill);

  const openBtn = iconButton('external', t('pw.open'), () => {
    const href = safeHref(url.value.trim());
    if (href) window.open(href, '_blank', 'noopener,noreferrer');
  });

  let d;
  const form = h('form', {
    class: 'stack',
    onsubmit: async ev => {
      ev.preventDefault();
      const values = { title: title.value, username: username.value, password: pw.input.value, url: url.value, notes: notes.value };
      if (isNew) {
        vault.data().entries.push(makeEntry(values));
      } else {
        Object.assign(entry, values, { title: values.title.trim() || entry.title, url: values.url.trim(), updatedAt: Date.now() });
      }
      await vault.save();
      d.close();
      renderPasswords();
      toast(t('toast.saved'));
    },
  },
  field(t('pw.title'), title),
  field(t('pw.username'), h('div', { class: 'input-group' }, username, iconButton('copy', t('pw.copyUser'), () => username.value && copy(username.value, t('pw.username'))))),
  field(t('pw.password'), h('div', { class: 'input-group' }, pw.input, pw.toggle,
    iconButton('copy', t('pw.copyPassword'), () => pw.input.value && copy(pw.input.value, t('pw.password'))),
    iconButton('dice', t('pw.generate'), fill))),
  h('details', {}, h('summary', {}, t('pw.generator')),
    h('div', { class: 'gen-row' },
      h('label', { class: 'inline' }, t('pw.length'), gen.length, lenLabel),
      h('label', { class: 'inline' }, gen.digits, t('pw.digits')),
      h('label', { class: 'inline' }, gen.symbols, t('pw.symbols')))),
  field(t('pw.url'), h('div', { class: 'input-group' }, url, openBtn)),
  field(t('pw.notes'), notes),
  h('div', { class: 'actions spread' },
    isNew ? h('span') : h('button', {
      type: 'button',
      class: 'btn danger-outline',
      onclick: async () => {
        if (!(await confirmDialog(t('pw.deleteConfirm', { name: entry.title }), { okLabel: t('common.delete'), danger: true }))) return;
        const list = vault.data().entries;
        list.splice(list.indexOf(entry), 1);
        await vault.save();
        d.close();
        renderPasswords();
        toast(t('toast.deleted'));
      },
    }, t('common.delete')),
    h('span', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')),
      h('button', { type: 'submit', class: 'btn primary' }, t('common.save')))));
  d = openDialog(isNew ? t('pw.addTitle') : t('pw.editTitle'), form);
  if (isNew) title.focus();
}

// ---------- Settings ----------

function section(title, ...rows) {
  return h('section', { class: 'card settings-section' }, h('h2', {}, title), ...rows);
}

function row(label, description, control) {
  return h('div', { class: 'setting-row' },
    h('div', { class: 'setting-text' }, h('div', { class: 'setting-label' }, label), description ? h('div', { class: 'muted small' }, description) : null),
    h('div', { class: 'setting-control' }, control));
}

function select(options, current, onchange) {
  return h('select', { onchange: e => onchange(e.target.value) },
    options.map(([value, label]) => h('option', { value: String(value), selected: String(value) === String(current) }, label)));
}

async function renderSettings() {
  const s = vault.data().settings;
  const container = $('#settings-content');
  const saveSetting = async (key, value) => {
    s[key] = Number(value);
    await vault.save();
    toast(t('toast.saved'));
  };

  let passkeyControl;
  if (!vault.passkeySupported()) {
    passkeyControl = h('span', { class: 'muted small' }, t('passkey.unsupportedBrowser'));
  } else if (vault.hasPasskey()) {
    passkeyControl = h('button', {
      type: 'button',
      class: 'btn',
      onclick: async () => {
        if (!(await confirmDialog(t('passkey.disableConfirm'), { okLabel: t('passkey.disable') }))) return;
        await vault.disablePasskey();
        renderSettings();
        toast(t('passkey.disabled'));
      },
    }, t('passkey.disable'));
  } else {
    passkeyControl = h('button', {
      type: 'button',
      class: 'btn primary',
      onclick: async e => {
        const btn = e.currentTarget;
        busy(btn, true);
        try {
          await vault.enablePasskey();
          renderSettings();
          toast(t('passkey.enabled'));
        } catch (ex) {
          console.error(ex);
          busy(btn, false);
          messageDialog(t('passkey.title'), passkeyErrorText(ex));
        }
      },
    }, t('passkey.enable'));
  }

  const persisted = await navigator.storage?.persisted?.().catch(() => false);
  const d = vault.data();

  container.replaceChildren(
    section(t('settings.security'),
      row(t('settings.autoLock'), t('settings.autoLockHint'),
        select([[1, t('settings.minutes', { n: 1 })], [2, t('settings.minutes', { n: 2 })], [5, t('settings.minutes', { n: 5 })], [10, t('settings.minutes', { n: 10 })], [30, t('settings.minutes', { n: 30 })], [0, t('settings.never')]], s.autoLockMinutes, v => saveSetting('autoLockMinutes', v))),
      row(t('settings.clipboard'), t('settings.clipboardHint'),
        select([[15, t('settings.seconds', { n: 15 })], [30, t('settings.seconds', { n: 30 })], [60, t('settings.seconds', { n: 60 })], [0, t('settings.never')]], s.clipboardSeconds, v => saveSetting('clipboardSeconds', v))),
      row(t('passkey.title'), vault.hasPasskey() ? t('passkey.onHint') : t('passkey.offHint'), passkeyControl),
      row(t('settings.changePassword'), t('settings.changePasswordHint'),
        h('button', { type: 'button', class: 'btn', onclick: changePasswordDialog }, t('settings.change')))),
    section(t('settings.backup'),
      row(t('settings.exportBackup'), t('settings.exportBackupHint'),
        h('button', { type: 'button', class: 'btn primary', onclick: exportBackup }, t('settings.export'))),
      row(t('settings.import'), t('settings.importHint'),
        h('button', { type: 'button', class: 'btn', onclick: importFile }, t('settings.chooseFile'))),
      row(t('settings.exportPlain'), t('settings.exportPlainHint'),
        h('span', { class: 'actions' },
          h('button', { type: 'button', class: 'btn', onclick: exportPlainAccounts, disabled: !d.accounts.length }, t('settings.exportCodes')),
          h('button', { type: 'button', class: 'btn', onclick: exportPlainPasswords, disabled: !d.entries.length }, t('settings.exportPasswords'))))),
    section(t('settings.general'),
      row(t('settings.language'), null,
        select(LANGUAGES.map(l => [l.code, l.label]), getLanguage(), v => { setLanguage(v); applyTranslations(); renderSettings(); }))),
    section(t('settings.danger'),
      row(t('settings.wipe'), t('settings.wipeHint'),
        h('button', { type: 'button', class: 'btn danger', onclick: wipeDialog }, t('settings.wipeButton')))),
    h('p', { class: 'muted small about' },
      `OTP Vault ${APP_VERSION} · ${t('settings.stats', { a: d.accounts.length, p: d.entries.length })} · ${persisted ? t('settings.persisted') : t('settings.notPersisted')}`),
  );
}

async function changePasswordDialog() {
  const current = await askPassword(t('settings.changePassword'), {
    hint: t('settings.currentPassword'),
    check: async v => ((await vault.verifyPassword(v)) ? null : t('lock.wrong')),
  });
  if (current === undefined) return;
  const next = await askPassword(t('settings.newPassword'), { confirm: true, hint: t('setup.warning'), okLabel: t('common.save') });
  if (next === undefined) return;
  if (await vault.changePassword(current, next)) toast(t('settings.passwordChanged'));
  else toast(t('lock.wrong'), { error: true });
}

async function exportBackup() {
  const pw = await askPassword(t('settings.exportBackup'), { confirm: true, hint: t('settings.backupPasswordHint'), okLabel: t('settings.export') });
  if (pw === undefined) return;
  const backup = await vault.exportBackup(pw);
  download(`otp-vault-backup-${today()}.json`, JSON.stringify(backup, null, 2));
  toast(t('settings.backupDone'));
}

async function exportPlainAccounts() {
  if (!(await confirmDialog(t('settings.plainWarning'), { okLabel: t('settings.export'), danger: true }))) return;
  const lines = vault.data().accounts.map(otp.buildOtpauthUri).join('\n');
  download(`otp-vault-2fa-UNENCRYPTED-${today()}.txt`, `${lines}\n`, 'text/plain');
}

async function exportPlainPasswords() {
  if (!(await confirmDialog(t('settings.plainWarning'), { okLabel: t('settings.export'), danger: true }))) return;
  download(`otp-vault-passwords-UNENCRYPTED-${today()}.csv`, toPasswordCsv(vault.data().entries), 'text/csv');
}

function importFile() {
  const input = h('input', { type: 'file', accept: '.json,.txt,.csv,.2fas,text/plain,application/json,text/csv', class: 'offscreen' });
  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.remove();
    if (file) await importText(await readFileText(file));
  });
  document.body.append(input);
  input.click();
}

async function importText(text) {
  try {
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      const obj = JSON.parse(trimmed);
      if (vault.isBackup(obj)) return await importBackup(obj);
    }
    if (looksLikePasswordCsv(trimmed)) {
      const { entries, accounts, errors } = parsePasswordCsv(trimmed);
      const added = addEntries(entries);
      const addedCodes = await addAccounts(accounts);
      await vault.save();
      toast(t('import.passwordsDone', { n: added, c: addedCodes }) + (errors ? ` ${t('import.skipped', { n: errors })}` : ''));
      renderCurrent();
      return;
    }
    const { accounts, errors } = parseAccountsText(trimmed);
    const added = await addAccounts(accounts);
    reportAccountsAdded(accounts.length, added, errors);
    renderCurrent();
  } catch (ex) {
    console.error(ex);
    messageDialog(t('settings.import'), importErrorText(ex));
  }
}

function addEntries(entries) {
  const list = vault.data().entries;
  const key = e => `${e.title}|${e.username}|${e.password}|${e.url}`;
  const ids = new Set(list.map(e => e.id));
  const keys = new Set(list.map(key));
  let added = 0;
  for (const e of entries) {
    if (ids.has(e.id) || keys.has(key(e))) continue;
    ids.add(e.id);
    keys.add(key(e));
    list.push(e);
    added++;
  }
  return added;
}

async function importBackup(obj) {
  let doc = null;
  const pw = await askPassword(t('import.backupTitle'), {
    hint: t('import.backupHint'),
    check: async v => {
      doc = await vault.readBackup(obj, v);
      return doc ? null : t('lock.wrong');
    },
  });
  if (pw === undefined || !doc) return;
  const ids = new Set(vault.data().accounts.map(a => a.id));
  const addedCodes = await addAccounts(doc.accounts.filter(a => !ids.has(a.id)));
  const addedPw = addEntries(doc.entries);
  await vault.save();
  renderCurrent();
  toast(t('import.backupDone', { c: addedCodes, n: addedPw }));
}

function wipeDialog() {
  const word = t('settings.wipeWord');
  const input = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'characters' });
  let d;
  const form = h('form', {
    class: 'stack',
    onsubmit: async e => {
      e.preventDefault();
      if (input.value.trim().toUpperCase() !== word.toUpperCase()) return;
      await vault.wipe();
      d.close();
      location.reload();
    },
  },
  h('p', {}, t('settings.wipeConfirm')),
  field(t('settings.typeToConfirm', { word }), input),
  h('div', { class: 'actions' },
    h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')),
    h('button', { type: 'submit', class: 'btn danger' }, t('settings.wipeButton'))));
  d = openDialog(t('settings.wipe'), form);
  input.focus();
}

// ---------- Service worker ----------

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'activated' && hadController) {
          toast(t('app.updated'), { action: t('app.reload'), onAction: () => location.reload() });
        }
      });
    });
  }).catch(ex => console.warn('Service worker registration failed', ex));
}

// ---------- Boot ----------

async function boot() {
  applyTranslations();
  registerServiceWorker();
  try {
    await vault.load();
  } catch (ex) {
    console.error(ex);
    $('#loading-text').textContent = t('app.storageError');
    return;
  }
  if (!vault.isSetUp()) {
    showScreen('setup');
    $('#setup-pw').focus();
  } else {
    showLock();
  }
}

boot();
