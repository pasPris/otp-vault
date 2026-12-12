// ClipIt screen: pair two devices with a QR code, then exchange text,
// passwords, vault items and files over an end-to-end encrypted P2P channel.

import { $, h, iconButton, field, toast, openDialog, confirmDialog } from '../dom.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { ClipSession } from './session.js';
import { parseLink, ClipError } from './protocol.js';
import { loadSettings, saveSettings, guessDeviceName, DEFAULTS } from './settings.js';
import { startCameraScan, scanImage, cameraAvailable } from '../qr.js';

const BIG_FILE = 100 * 1024 * 1024;

let ctx = null;
let session = null;
let settings = loadSettings();
let stopScan = null;
let countdown = null;
let wakeLock = null;
let objectUrls = [];

const root = () => $('#clipit-root');

export function initClipIt(context) {
  ctx = context;
  $('#clipit-back').addEventListener('click', exit);
  $('#clipit-settings').addEventListener('click', settingsDialog);
  addEventListener('pagehide', () => session?.close());
}

export const isOpen = () => !$('#screen-clipit').hidden;

export function open({ link } = {}) {
  settings = loadSettings();
  ctx.showScreen('clipit');
  if (link) startSender(link);
  else renderHome();
}

async function exit() {
  if (session && (session.state === 'ready' || session.state === 'connecting')) {
    if (!(await confirmDialog(t('clip.leaveConfirm'), { okLabel: t('clip.disconnect') }))) return;
  }
  reset();
  ctx.onExit();
}

/** Called by the app when the vault locks or unlocks. */
export function onVaultChange() {
  const send = $('#clip-send-vault');
  if (send) send.hidden = !ctx.vault.isUnlocked();
}

function deviceName() {
  return settings.deviceName.trim() || guessDeviceName();
}

function reset() {
  stopScan?.();
  stopScan = null;
  clearInterval(countdown);
  countdown = null;
  if (session) {
    const s = session;
    session = null;
    s.close();
  }
  releaseWakeLock();
  for (const u of objectUrls) URL.revokeObjectURL(u);
  objectUrls = [];
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request('screen');
  } catch { /* not allowed: fine */ }
}

function releaseWakeLock() {
  wakeLock?.release?.().catch?.(() => {});
  wakeLock = null;
}

function show(...children) {
  root().replaceChildren(...children);
}

function errorText(code) {
  const known = ['relay-unreachable', 'p2p-failed', 'timeout', 'handshake', 'protocol', 'bad-link', 'version'];
  return t(`clip.err.${known.includes(code) ? code : 'generic'}`);
}

function newSession() {
  reset();
  const s = new ClipSession({ brokers: settings.brokers, iceServers: settings.iceServers, deviceName: deviceName() });
  session = s;
  const live = handler => e => { if (session === s) handler(e.detail); };
  s.addEventListener('state', live(d => {
    if (d.state === 'connecting') renderConnecting();
    if (d.state === 'closed') {
      releaseWakeLock();
      if (d.wasReady) renderEnded(t('clip.ended'));
    }
  }));
  s.addEventListener('error', live(d => renderEnded(errorText(d.code), true)));
  s.addEventListener('ready', live(renderConnected));
  return s;
}

// ---------- home ----------

function renderHome() {
  reset();
  show(h('div', { class: 'clip-home' },
    h('p', { class: 'muted' }, t('clip.intro')),
    h('div', { class: 'choice-grid clip-modes' },
      h('button', { type: 'button', class: 'choice', onclick: startReceiver },
        icon('qr'), h('span', {}, t('clip.receive')), h('small', { class: 'muted' }, t('clip.receiveHint'))),
      h('button', { type: 'button', class: 'choice', onclick: () => renderScanner() },
        icon('camera'), h('span', {}, t('clip.send')), h('small', { class: 'muted' }, t('clip.sendHint')))),
    h('p', { class: 'muted small clip-security' }, icon('shield'), h('span', {}, t('clip.securityNote')))));
}

// ---------- receiver ----------

let qrLibPromise = null;
function loadQrLib() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  if (!qrLibPromise) {
    qrLibPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/qrcode.js';
      s.onload = () => resolve(window.qrcode);
      s.onerror = () => { qrLibPromise = null; reject(new Error('qr lib')); };
      document.head.append(s);
    });
  }
  return qrLibPromise;
}

function drawQr(canvas, text) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const scale = Math.max(4, Math.floor(600 / (n + 2 * quiet)));
  const size = (n + 2 * quiet) * scale;
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
  }
}

async function startReceiver() {
  const s = newSession();
  const canvas = h('canvas', { class: 'clip-qr', role: 'img', 'aria-label': t('clip.qrLabel') });
  const fill = h('span', { class: 'bar-fill' });
  const timerText = h('span', { class: 'muted small' });
  const status = h('p', { class: 'clip-status' }, t('clip.preparing'));
  let link = '';
  show(h('div', { class: 'clip-center' },
    status,
    h('div', { class: 'qr-frame' }, canvas),
    h('div', { class: 'qr-timer' }, h('span', { class: 'bar' }, fill), timerText),
    h('p', { class: 'muted small' }, t('clip.qrHint')),
    h('div', { class: 'actions center' },
      h('button', { type: 'button', class: 'btn', onclick: () => link && ctx.copy(link, t('clip.link')) }, t('clip.copyLink')),
      h('button', { type: 'button', class: 'btn', onclick: renderHome }, t('common.cancel')))));

  let shownAt = 0;
  let period = settings.refreshSeconds;
  s.addEventListener('qr', e => {
    if (session !== s) return;
    link = e.detail.link;
    shownAt = e.detail.at;
    period = e.detail.refreshSeconds;
    drawQr(canvas, link);
    status.textContent = t('clip.waiting');
  });
  countdown = setInterval(() => {
    if (!shownAt) return;
    const left = Math.max(0, period - (Date.now() - shownAt) / 1000);
    fill.style.setProperty('--p', String(left / period));
    timerText.textContent = t('clip.refreshIn', { n: Math.ceil(left) });
  }, 200);
  keepAwake();
  try {
    await loadQrLib();
    await s.startReceiver({ baseUrl: location.href, refreshSeconds: settings.refreshSeconds });
  } catch (e) {
    console.error(e);
    if (session === s) renderEnded(errorText(e.message === 'relay-unreachable' ? 'relay-unreachable' : 'generic'), true);
  }
}

// ---------- sender ----------

function renderScanner(message = '') {
  reset();
  const status = h('p', { class: 'error', role: 'alert' }, message);
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true });
  const linkInput = h('input', { type: 'text', placeholder: t('clip.pastePh'), autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
  const fileInput = h('input', {
    type: 'file', accept: 'image/*', class: 'offscreen',
    onchange: async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const text = await scanImage(f);
        if (text) handleScanned(text, status); else status.textContent = t('scan.noCode');
      } catch {
        status.textContent = t('scan.imageError');
      }
    },
  });
  const scanBox = h('div', { class: 'scan-box' }, video);
  show(h('div', { class: 'clip-center' },
    h('p', { class: 'clip-status' }, t('clip.scanPrompt')),
    cameraAvailable() ? scanBox : null,
    status,
    h('div', { class: 'actions center' },
      h('button', { type: 'button', class: 'btn', onclick: () => fileInput.click() }, icon('image'), ' ', t('scan.image')),
      fileInput),
    h('form', {
      class: 'input-group clip-paste',
      onsubmit: e => { e.preventDefault(); if (linkInput.value.trim()) handleScanned(linkInput.value, status); },
    }, linkInput, h('button', { type: 'submit', class: 'btn primary' }, t('clip.connect'))),
    h('div', { class: 'actions center' }, h('button', { type: 'button', class: 'btn', onclick: renderHome }, t('common.cancel')))));

  if (!cameraAvailable()) return;
  const begin = async () => {
    try {
      stopScan = await startCameraScan(video, text => { stopScan = null; handleScanned(text, status, begin); });
    } catch (e) {
      scanBox.hidden = true;
      status.textContent = e?.name === 'NotAllowedError' ? t('scan.cameraDenied') : t('scan.cameraError');
    }
  };
  begin();
}

function handleScanned(text, status, rescan) {
  let pairing = null;
  try {
    pairing = parseLink(text);
  } catch (e) {
    status.textContent = errorText(e instanceof ClipError ? e.code : 'bad-link');
  }
  if (!pairing) {
    if (!status.textContent) status.textContent = /^otpauth/i.test(text) ? t('clip.isOtp') : t('clip.notClipit');
    rescan?.();
    return;
  }
  startSender(pairing);
}

async function startSender(link) {
  let pairing = link;
  if (typeof link === 'string') {
    try { pairing = parseLink(link); } catch { pairing = null; }
    if (!pairing) { renderScanner(t('clip.notClipit')); return; }
  }
  const s = newSession();
  renderConnecting();
  try {
    await s.startSender(pairing);
  } catch (e) {
    console.error(e);
    if (session === s) renderEnded(errorText(e?.code || 'generic'), true);
  }
}

// ---------- connecting / ended ----------

function renderConnecting() {
  show(h('div', { class: 'clip-center' },
    h('div', { class: 'spinner', 'aria-hidden': 'true' }),
    h('p', { class: 'clip-status' }, t('clip.connecting')),
    h('p', { class: 'muted small' }, t('clip.connectingHint')),
    h('div', { class: 'actions center' }, h('button', { type: 'button', class: 'btn', onclick: renderHome }, t('common.cancel')))));
}

function renderEnded(message, isError = false) {
  stopScan?.();
  clearInterval(countdown);
  releaseWakeLock();
  // Drop received files that were kept in memory for saving.
  for (const u of objectUrls) URL.revokeObjectURL(u);
  objectUrls = [];
  show(h('div', { class: 'clip-center' },
    h('p', { class: isError ? 'clip-status error' : 'clip-status' }, message),
    h('div', { class: 'actions center' },
      h('button', { type: 'button', class: 'btn primary', onclick: renderHome }, t('clip.again')),
      h('button', { type: 'button', class: 'btn', onclick: exit }, t('common.close')))));
}

// ---------- connected ----------

const fmtSize = n => {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
};

function renderConnected({ safetyCode, peerName }) {
  clearInterval(countdown);
  stopScan?.();
  keepAwake();
  const s = session;
  const peer = peerName || t('clip.otherDevice');
  const timeline = h('div', { class: 'clip-timeline', 'aria-live': 'polite' });
  const empty = h('p', { class: 'muted small clip-empty' }, t('clip.emptyTimeline'));
  timeline.append(empty);
  const add = el => {
    empty.remove();
    timeline.append(el);
    el.scrollIntoView({ block: 'end', behavior: 'smooth' });
  };

  const text = h('textarea', { rows: 2, placeholder: t('clip.textPh') });
  const secret = h('input', { type: 'checkbox' });
  const files = h('input', { type: 'file', multiple: true, class: 'offscreen', onchange: e => { sendFiles([...e.target.files]); e.target.value = ''; } });
  const sendText = async () => {
    const value = text.value;
    if (!value.trim()) return;
    try {
      await s.sendText(value, { secret: secret.checked });
      add(textBubble({ text: value, secret: secret.checked }, true, peer));
      text.value = '';
      secret.checked = false;
    } catch {
      toast(t('clip.err.generic'), { error: true });
    }
  };
  text.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendText(); } });

  const transfers = new Map();
  const sendFiles = list => {
    for (const f of list) {
      const tr = s.sendFile(f);
      const card = fileCard(tr, true, peer);
      transfers.set(`out${tr.fid}`, card);
      add(card.el);
    }
  };

  const sendVaultBtn = h('button', { type: 'button', class: 'btn', id: 'clip-send-vault', hidden: !ctx.vault.isUnlocked(), onclick: () => vaultPicker(item => {
    s.sendItem(item).then(() => add(itemCard(item, true, peer))).catch(() => toast(t('clip.err.generic'), { error: true }));
  }) }, icon('key'), ' ', t('clip.fromVault'));

  const view = h('div', { class: 'clip-connected' },
    h('div', { class: 'card clip-peer' },
      icon('shield'),
      h('div', { class: 'clip-peer-text' },
        h('div', { class: 'setting-label' }, t('clip.connectedTo', { name: peer })),
        h('div', { class: 'muted small' }, t('clip.safety'), ' ', h('strong', { class: 'mono' }, safetyCode))),
      h('button', { type: 'button', class: 'btn', onclick: () => { s.close(); } }, t('clip.disconnect'))),
    timeline,
    h('div', { class: 'card clip-composer' },
      text,
      h('div', { class: 'clip-composer-row' },
        h('label', { class: 'inline small' }, secret, t('clip.hideOnOther')),
        h('span', { class: 'actions' },
          h('button', { type: 'button', class: 'btn', onclick: () => files.click() }, icon('file'), ' ', t('clip.files')),
          sendVaultBtn,
          h('button', { type: 'button', class: 'btn primary', onclick: sendText }, icon('send'), ' ', t('clip.sendText')))),
      files));

  view.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); view.classList.add('dragging'); } });
  view.addEventListener('dragleave', e => { if (e.target === view) view.classList.remove('dragging'); });
  view.addEventListener('drop', e => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    view.classList.remove('dragging');
    sendFiles([...e.dataTransfer.files]);
  });
  show(view);

  s.addEventListener('text', e => { if (session === s) add(textBubble(e.detail, false, peer)); });
  s.addEventListener('item', e => { if (session === s) add(itemCard(e.detail.item, false, peer)); });
  s.addEventListener('file-offer', e => {
    if (session !== s) return;
    const card = fileCard(e.detail, false, peer);
    transfers.set(`in${e.detail.fid}`, card);
    add(card.el);
  });
  s.addEventListener('transfer', e => {
    const f = e.detail;
    transfers.get(`${f.direction}${f.fid}`)?.update();
  });
  toast(t('clip.connectedToast', { name: peer }));
}

function who(outgoing, peer) {
  return h('span', { class: 'clip-who' }, outgoing ? t('clip.you') : peer);
}

function textBubble({ text, secret }, outgoing, peer) {
  const body = h('div', { class: 'clip-text' });
  let hidden = secret;
  const paint = () => { body.textContent = hidden ? '•'.repeat(Math.min(16, Math.max(8, text.length))) : text; body.classList.toggle('mono', secret); };
  paint();
  const eye = secret ? iconButton('eye', t('common.show'), () => {
    hidden = !hidden;
    paint();
    eye.replaceChildren(icon(hidden ? 'eye' : 'eye-off'));
  }) : null;
  return h('div', { class: `clip-msg ${outgoing ? 'out' : 'in'}` },
    h('div', { class: 'clip-msg-head' }, who(outgoing, peer), secret ? h('span', { class: 'clip-tag' }, t('clip.hidden')) : null),
    h('div', { class: 'clip-msg-body' }, body,
      eye,
      iconButton('copy', t('clip.copy'), () => ctx.copy(text, secret ? t('pw.password') : t('clip.text')))));
}

function itemLabel(item) {
  const d = item?.data || {};
  if (item?.kind === 'account') return { kind: t('clip.kindAccount'), title: d.issuer || d.name || '?', sub: d.issuer ? d.name : '' };
  return { kind: t('clip.kindEntry'), title: d.title || d.url || '?', sub: d.username || '' };
}

function itemCard(item, outgoing, peer) {
  const { kind, title, sub } = itemLabel(item);
  let saveBtn = null;
  if (!outgoing) {
    saveBtn = h('button', {
      type: 'button',
      class: 'btn primary small',
      onclick: async () => {
        saveBtn.disabled = true;
        try {
          if (await ctx.saveItem(item)) {
            saveBtn.textContent = t('clip.saved');
            return;
          }
        } catch (e) {
          console.error(e);
          toast(t('clip.badItem'), { error: true });
        }
        saveBtn.disabled = false;
      },
    }, t('clip.saveToVault'));
  }
  return h('div', { class: `clip-msg ${outgoing ? 'out' : 'in'}` },
    h('div', { class: 'clip-msg-head' }, who(outgoing, peer), h('span', { class: 'clip-tag' }, kind)),
    h('div', { class: 'clip-msg-body' },
      h('div', { class: 'clip-text' }, h('strong', {}, title), sub ? h('div', { class: 'muted small' }, sub) : null),
      saveBtn));
}

function fileCard(f, outgoing, peer) {
  const fill = h('span', { class: 'bar-fill' });
  const status = h('span', { class: 'muted small' });
  const buttons = h('span', { class: 'actions' });
  const el = h('div', { class: `clip-msg ${outgoing ? 'out' : 'in'}` },
    h('div', { class: 'clip-msg-head' }, who(outgoing, peer), h('span', { class: 'clip-tag' }, t('clip.file'))),
    h('div', { class: 'clip-file' },
      icon('file'),
      h('div', { class: 'clip-file-text' }, h('strong', { class: 'clip-file-name' }, f.name), h('div', {}, status)),
      buttons),
    h('span', { class: 'bar clip-progress' }, fill));

  const accept = async () => {
    let writable = null;
    if (f.size > BIG_FILE && 'showSaveFilePicker' in window) {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: f.name });
        writable = await handle.createWritable();
      } catch (e) {
        if (e?.name === 'AbortError') return;
      }
    }
    session?.acceptFile(f.fid, writable);
  };
  const saveBlob = () => {
    const url = URL.createObjectURL(f.blob);
    objectUrls.push(url);
    const a = h('a', { href: url, download: f.name });
    document.body.append(a);
    a.click();
    a.remove();
  };

  const update = () => {
    const done = outgoing ? f.sent : f.received;
    const pct = f.size ? done / f.size : 1;
    fill.style.setProperty('--p', String(f.state === 'done' ? 1 : pct));
    const size = fmtSize(f.size);
    const states = {
      offered: t('clip.fOffered', { size }),
      pending: t('clip.fPending', { size }),
      sending: t('clip.fProgress', { done: fmtSize(done), size }),
      receiving: t('clip.fProgress', { done: fmtSize(done), size }),
      saving: t('clip.fSaving'),
      done: outgoing ? t('clip.fSent', { size }) : (f.writable ? t('clip.fSavedDisk', { size }) : t('clip.fReceived', { size })),
      declined: t('clip.fDeclined'),
      cancelled: t('clip.fCancelled'),
      failed: t('clip.fFailed'),
    };
    status.textContent = states[f.state] || '';
    el.classList.toggle('finished', ['done', 'declined', 'cancelled', 'failed'].includes(f.state));
    const b = [];
    if (!outgoing && f.state === 'pending') {
      b.push(h('button', { type: 'button', class: 'btn small', onclick: () => session?.declineFile(f.fid) }, t('clip.decline')));
      b.push(h('button', { type: 'button', class: 'btn primary small', onclick: accept }, t('clip.accept')));
    } else if (['offered', 'sending', 'receiving'].includes(f.state)) {
      b.push(h('button', { type: 'button', class: 'btn small', onclick: () => session?.cancelFile(f.fid) }, t('common.cancel')));
    } else if (!outgoing && f.state === 'done' && f.blob) {
      b.push(h('button', { type: 'button', class: 'btn primary small', onclick: saveBlob }, icon('download'), ' ', t('clip.save')));
    }
    buttons.replaceChildren(...b);
  };
  update();
  return { el, update };
}

// ---------- vault picker ----------

function vaultPicker(onPick) {
  const search = h('input', { type: 'search', placeholder: t('common.search'), autocomplete: 'off' });
  const list = h('div', { class: 'list clip-picker' });
  const { entries, accounts } = ctx.vault.items();
  const all = [
    ...entries.map(e => ({ item: { kind: 'entry', data: { title: e.title, username: e.username, password: e.password, url: e.url, notes: e.notes } } })),
    ...accounts.map(a => ({ item: { kind: 'account', data: { type: a.type, issuer: a.issuer, name: a.name, secret: a.secret, algorithm: a.algorithm, digits: a.digits, period: a.period, counter: a.counter } } })),
  ];
  let d;
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    list.replaceChildren(...all
      .map(x => ({ ...x, label: itemLabel(x.item) }))
      .filter(x => !q || `${x.label.title} ${x.label.sub}`.toLowerCase().includes(q))
      .map(x => h('button', { type: 'button', class: 'card clip-pick', onclick: () => { d.close(); onPick(x.item); } },
        icon(x.item.kind === 'account' ? 'qr' : 'key'),
        h('span', { class: 'pw-text' }, h('span', { class: 'pw-title' }, x.label.title), h('span', { class: 'pw-sub' }, `${x.label.kind}${x.label.sub ? ` · ${x.label.sub}` : ''}`)))));
    if (!list.children.length) list.append(h('p', { class: 'muted' }, all.length ? t('common.noMatch') : t('clip.vaultEmpty')));
  };
  search.addEventListener('input', paint);
  paint();
  d = openDialog(t('clip.fromVault'), [h('p', { class: 'muted small' }, t('clip.pickHint')), search, list]);
  search.focus();
}

// ---------- settings ----------

function settingsDialog() {
  const s = loadSettings();
  const name = h('input', { type: 'text', value: s.deviceName, placeholder: guessDeviceName(), maxlength: 60 });
  const refresh = h('input', { type: 'number', min: 5, max: 300, value: String(s.refreshSeconds) });
  const brokers = h('textarea', { rows: 3, class: 'mono small', spellcheck: 'false' }, s.brokers.join('\n'));
  const ice = h('textarea', { rows: 5, class: 'mono small', spellcheck: 'false' }, JSON.stringify(s.iceServers, null, 2));
  const err = h('p', { class: 'error', role: 'alert' });
  let d;
  const form = h('form', {
    class: 'stack',
    onsubmit: e => {
      e.preventDefault();
      const seconds = Number(refresh.value);
      if (!(seconds >= 5 && seconds <= 300)) { err.textContent = t('clip.badRefresh'); return; }
      const urls = brokers.value.split(/\s+/).filter(Boolean);
      if (!urls.length || urls.some(u => !/^wss:\/\//i.test(u))) { err.textContent = t('clip.badBrokers'); return; }
      let iceServers;
      try {
        iceServers = JSON.parse(ice.value || '[]');
        if (!Array.isArray(iceServers)) throw new Error('not array');
      } catch {
        err.textContent = t('clip.badIce');
        return;
      }
      settings = { ...s, deviceName: name.value.trim(), refreshSeconds: Math.round(seconds), brokers: urls, iceServers };
      saveSettings(settings);
      d.close();
      toast(t('toast.saved'));
    },
  },
  field(t('clip.deviceName'), name),
  field(t('clip.refresh'), refresh, h('span', { class: 'muted small' }, t('clip.refreshHint'))),
  h('details', {}, h('summary', {}, t('codes.advanced')),
    field(t('clip.brokers'), brokers, h('span', { class: 'muted small' }, t('clip.brokersHint'))),
    field(t('clip.ice'), ice, h('span', { class: 'muted small' }, t('clip.iceHint')))),
  err,
  h('div', { class: 'actions spread' },
    h('button', {
      type: 'button',
      class: 'btn',
      onclick: () => {
        refresh.value = String(DEFAULTS.refreshSeconds);
        brokers.value = DEFAULTS.brokers.join('\n');
        ice.value = JSON.stringify(DEFAULTS.iceServers, null, 2);
      },
    }, t('clip.defaults')),
    h('span', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')),
      h('button', { type: 'submit', class: 'btn primary' }, t('common.save')))));
  d = openDialog(t('clip.settings'), [h('p', { class: 'muted small' }, t('clip.settingsHint')), form]);
}
