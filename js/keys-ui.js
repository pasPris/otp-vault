// The Keys tab: own key pairs, contacts, encrypting, signing, opening messages.

import * as K from './keys.js';
import * as vault from './vault.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { scanImage, startCameraScan, cameraAvailable, loadQrLib, drawQr } from './qr.js';
import { $, h, iconButton, field, busy, toast, openDialog, confirmDialog, messageDialog, askPassword, download } from './dom.js';

const MAX_FILE = 200 * 1024 * 1024; // encrypted in memory, in one piece
const QR_PART_MS = 500;

let ctx = null; // {copy, confirmIdentity, sendWithClipIt}

export function initKeys(context) {
  ctx = context;
  $('#keys-encrypt').addEventListener('click', () => composeDialog('encrypt'));
  $('#keys-sign').addEventListener('click', () => composeDialog('sign'));
  $('#keys-open').addEventListener('click', openMessageDialog);
}

const identities = () => vault.data().identities;
const contacts = () => vault.data().contacts;
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
const typeLabel = type => t(`keys.type.${type}`);

function errorText(e) {
  if (e instanceof K.KeyError) return t(`keys.err.${e.code}`);
  console.error(e);
  return t('common.unexpected', { msg: e?.message || String(e) });
}

// ---------- list ----------

export function renderKeys() {
  const list = $('#keys-content');
  if (!vault.isUnlocked()) { list.replaceChildren(); return; }
  const hasKey = identities().length > 0;
  for (const id of ['#keys-encrypt', '#keys-sign', '#keys-open']) $(id).disabled = !hasKey && id !== '#keys-open';
  list.replaceChildren(
    group(t('keys.mine'), t('keys.create'), () => createDialog(),
      [...identities()].sort(byName).map(k => card(k, () => identityDialog(k), typeLabel(k.type),
        iconButton('qr', t('keys.share'), () => identityDialog(k)))),
      t('keys.mineEmpty')),
    group(t('keys.contacts'), t('keys.addContact'), () => addContactDialog(),
      [...contacts()].sort(byName).map(k => card(k, () => contactDialog(k), `${typeLabel(k.type)} · ${k.verified ? t('keys.verified') : t('keys.notVerified')}`,
        k.verified ? h('span', { class: 'key-ok', title: t('keys.verified') }, icon('shield')) : null,
        hasKey ? iconButton('send', t('keys.writeTo', { name: k.name }), () => composeDialog('encrypt', k)) : null)),
      t('keys.contactsEmpty')));
}

function group(title, addLabel, onAdd, cards, emptyText) {
  return h('section', { class: 'key-group' },
    h('div', { class: 'key-group-head' }, h('h2', {}, title), h('button', { type: 'button', class: 'btn small', onclick: onAdd }, addLabel)),
    h('div', { class: 'list' }, cards.length ? cards : h('p', { class: 'muted' }, emptyText)));
}

function card(k, onclick, sub, ...extra) {
  return h('article', { class: 'card pw-card' },
    h('button', { type: 'button', class: 'pw-main', onclick },
      h('span', { class: 'key-icon' }, icon('key')),
      h('span', { class: 'pw-text' }, h('span', { class: 'pw-title' }, k.name), h('span', { class: 'pw-sub' }, sub))),
    ...extra);
}

const fingerprintBox = fp => h('div', { class: 'secret-box' },
  h('div', { class: 'field-label' }, t('keys.fingerprint')),
  h('code', { class: 'mono key-fp' }, fp));

// ---------- own keys ----------

function createDialog() {
  const name = h('input', { type: 'text', required: true, maxlength: 60, autocomplete: 'off', placeholder: t('keys.namePh') });
  const options = ['hybrid', 'classical', 'pq'].map(type => h('label', { class: 'key-type' },
    h('input', { type: 'radio', name: 'key-type', value: type, checked: type === 'hybrid' }),
    h('span', {},
      h('strong', {}, typeLabel(type)), type === 'hybrid' ? h('span', { class: 'clip-tag' }, t('keys.recommended')) : null,
      h('span', { class: 'muted small key-type-hint' }, t(`keys.typeHint.${type}`)))));
  const err = h('p', { class: 'error', role: 'alert' });
  const ok = h('button', { type: 'submit', class: 'btn primary' }, t('keys.createOk'));
  let d;
  const form = h('form', {
    class: 'stack',
    onsubmit: async e => {
      e.preventDefault();
      if (!name.value.trim()) return;
      busy(ok, true);
      try {
        const id = await K.createIdentity(name.value, form.querySelector('input[name=key-type]:checked').value);
        identities().push(id);
        await vault.save();
        d.close();
        renderKeys();
        identityDialog(id);
      } catch (ex) {
        err.textContent = errorText(ex);
      } finally {
        busy(ok, false);
      }
    },
  },
  field(t('keys.name'), name, h('span', { class: 'muted small' }, t('keys.nameHint'))),
  h('fieldset', { class: 'key-types' }, h('legend', { class: 'field-label' }, t('keys.type')), options),
  err,
  h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')), ok));
  d = openDialog(t('keys.create'), form);
  name.focus();
}

/** The public key as a QR code; larger keys are shown in parts, one after the other. */
function qrView(key) {
  const canvas = h('canvas', { class: 'clip-qr', role: 'img', 'aria-label': t('keys.qrLabel') });
  const caption = h('p', { class: 'muted small' });
  let timer = null;
  let stopped = false;
  Promise.all([K.publicKeyQrParts(key), loadQrLib()]).then(([parts]) => {
    let i = 0;
    const options = { mode: 'Alphanumeric', level: 'L' };
    const paint = () => {
      const version = drawQr(canvas, parts[i], options);
      options.version = version; // same size for every part
      caption.textContent = parts.length > 1 ? t('keys.qrParts', { i: i + 1, n: parts.length }) : t('keys.qrOne');
      i = (i + 1) % parts.length;
    };
    paint();
    if (parts.length > 1 && !stopped) timer = setInterval(paint, QR_PART_MS);
  }).catch(e => { caption.textContent = errorText(e); });
  return {
    el: h('div', { class: 'clip-center key-qr' }, h('div', { class: 'qr-frame' }, canvas), caption),
    stop: () => { stopped = true; clearInterval(timer); },
  };
}

const fileName = name => name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'file';

function shareButtons(key, close) {
  return h('div', { class: 'actions center' },
    h('button', { type: 'button', class: 'btn primary', onclick: async () => {
      const item = await publicKeyItem(key);
      close();
      ctx.sendWithClipIt(item);
    } }, icon('transfer'), ' ', t('keys.sendClipIt')),
    h('button', { type: 'button', class: 'btn', onclick: async () => ctx.copy(await K.publicKeyText(key), t('keys.publicKey')) }, icon('copy'), ' ', t('clip.copy')),
    h('button', { type: 'button', class: 'btn', onclick: async () => download(`${fileName(key.name)}.publickey.txt`, `${await K.publicKeyText(key)}\n`, 'text/plain') }, icon('download'), ' ', t('keys.file')));
}

/** The public key as an item ClipIt can send. */
export async function publicKeyItem(key) {
  return { kind: 'pubkey', data: { name: key.name, key: await K.publicKeyText(key) } };
}

function nameField(key) {
  const input = h('input', { type: 'text', value: key.name, maxlength: 60, autocomplete: 'off', onchange: async () => {
    const v = input.value.trim();
    if (!v) { input.value = key.name; return; }
    key.name = v;
    await vault.save();
    renderKeys();
    toast(t('toast.saved'));
  } });
  return field(t('keys.name'), input);
}

function identityDialog(id) {
  const qr = qrView(id);
  let d;
  const exportPrivate = async () => {
    if (!(await ctx.confirmIdentity(t('keys.exportConfirm', { name: id.name })))) return;
    const pw = await askPassword(t('keys.export'), { confirm: true, hint: t('keys.exportHint'), okLabel: t('settings.export') });
    if (pw === undefined) return;
    const file = await vault.exportBackup(pw, { version: 1, identities: [id] });
    download(`${fileName(id.name)}-PRIVATE-key.json`, JSON.stringify(file, null, 2));
  };
  const remove = async () => {
    if (!(await confirmDialog(t('keys.deleteConfirm', { name: id.name }), { okLabel: t('common.delete'), danger: true }))) return;
    identities().splice(identities().indexOf(id), 1);
    await vault.save();
    d.close();
    renderKeys();
    toast(t('toast.deleted'));
  };
  d = openDialog(id.name, h('div', { class: 'stack' },
    h('p', { class: 'muted small' }, `${typeLabel(id.type)}. ${t('keys.shareHint')}`),
    qr.el,
    shareButtons(id, () => d.close()),
    fingerprintBox(id.fingerprint),
    h('details', {}, h('summary', {}, t('keys.manage')),
      nameField(id),
      h('p', { class: 'muted small' }, t('keys.privateHint')),
      h('div', { class: 'actions start' },
        h('button', { type: 'button', class: 'btn', onclick: exportPrivate }, t('keys.export')),
        h('button', { type: 'button', class: 'btn danger-outline', onclick: remove }, t('common.delete'))))),
  { onClose: qr.stop });
}

// ---------- contacts ----------

/** Saves a decoded public key as a contact. Resolves true when it is (or already was) there. */
export async function addContact(pub) {
  if (identities().some(k => k.fingerprint === pub.fingerprint)) {
    toast(t('keys.isMine'));
    return true;
  }
  const known = contacts().find(k => k.fingerprint === pub.fingerprint);
  if (known) {
    toast(t('keys.alreadyContact', { name: known.name }));
    return true;
  }
  // Same name, different key: either a new key, or somebody pretending.
  const same = contacts().find(k => k.name.toLowerCase() === pub.name.toLowerCase());
  if (same && !(await confirmDialog(t('keys.nameTaken', { name: same.name }), { okLabel: t('keys.addAnyway') }))) return false;
  if (!vault.isUnlocked()) return false;
  contacts().push({ id: crypto.randomUUID(), name: pub.name, type: pub.type, pub: pub.pub, fingerprint: pub.fingerprint, verified: false, addedAt: Date.now() });
  await vault.save();
  renderKeys();
  toast(t('keys.contactAdded', { name: pub.name }));
  return true;
}

function contactDialog(c) {
  let d;
  const verified = h('input', { type: 'checkbox', checked: c.verified, onchange: async () => {
    c.verified = verified.checked;
    await vault.save();
    renderKeys();
  } });
  const remove = async () => {
    if (!(await confirmDialog(t('keys.deleteContact', { name: c.name }), { okLabel: t('common.delete'), danger: true }))) return;
    contacts().splice(contacts().indexOf(c), 1);
    await vault.save();
    d.close();
    renderKeys();
    toast(t('toast.deleted'));
  };
  d = openDialog(c.name, h('div', { class: 'stack' },
    nameField(c),
    h('p', { class: 'muted small' }, `${typeLabel(c.type)}. ${t(`keys.typeHint.${c.type}`)}`),
    fingerprintBox(c.fingerprint),
    h('label', { class: 'inline' }, verified, t('keys.compared')),
    h('p', { class: 'muted small' }, t('keys.compareHint')),
    h('div', { class: 'actions spread' },
      h('button', { type: 'button', class: 'btn danger-outline', onclick: remove }, t('common.delete')),
      h('span', { class: 'actions' },
        h('button', { type: 'button', class: 'btn', onclick: async () => ctx.copy(await K.publicKeyText(c), t('keys.publicKey')) }, t('keys.copyKey')),
        identities().length ? h('button', { type: 'button', class: 'btn primary', onclick: () => { d.close(); composeDialog('encrypt', c); } }, t('keys.write')) : null))));
}

function addContactDialog() {
  const err = h('p', { class: 'error', role: 'alert' });
  const progress = h('p', { class: 'clip-status', role: 'status' });
  const paste = h('textarea', { rows: 3, class: 'mono small', placeholder: 'otpvault-key:…', spellcheck: 'false', autocapitalize: 'off' });
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true });
  const box = h('div', { class: 'scan-box' }, video);
  const collector = new K.QrCollector();
  let stop = null;
  let closed = false;
  let d;

  const finish = async pub => {
    stop?.();
    stop = null;
    d.close();
    if (await addContact(pub)) {
      const c = contacts().find(k => k.fingerprint === pub.fingerprint);
      if (c && !c.verified) contactDialog(c);
    }
  };
  const fromText = async text => {
    err.textContent = '';
    try {
      const pub = await K.parsePublicKeyText(text);
      if (pub) await finish(pub); else err.textContent = t('keys.err.bad-key');
    } catch (e) {
      err.textContent = errorText(e);
    }
  };
  /** Takes one QR code; true when the whole key is there. */
  const takeQr = text => {
    try {
      if (!collector.add(text)) {
        err.textContent = t('keys.notKeyQr');
        return false;
      }
    } catch (e) {
      err.textContent = errorText(e);
      return false;
    }
    err.textContent = '';
    if (collector.total > 1) progress.textContent = t('keys.partsRead', { i: collector.parts.size, n: collector.total });
    return collector.complete;
  };
  const complete = () => collector.result().then(finish).catch(e => { err.textContent = errorText(e); });

  const file = h('input', { type: 'file', accept: 'image/*,.txt,text/plain', multiple: true, class: 'offscreen', onchange: async e => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      try {
        if (!f.type.startsWith('image/')) { await fromText(await f.text()); return; }
        const text = await scanImage(f);
        if (!text) err.textContent = t('scan.noCode');
        else if (takeQr(text)) { await complete(); return; }
      } catch {
        err.textContent = t('scan.imageError');
      }
    }
  } });

  d = openDialog(t('keys.addContact'), h('div', { class: 'stack' },
    h('p', { class: 'muted small' }, t('keys.addContactHint')),
    cameraAvailable() ? box : null,
    progress,
    h('form', { onsubmit: e => { e.preventDefault(); fromText(paste.value); } },
      field(t('keys.pasteKey'), paste),
      err,
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'btn', onclick: () => file.click() }, icon('file'), ' ', t('keys.fromFile')),
        h('button', { type: 'submit', class: 'btn primary' }, t('codes.add')))),
    file), { onClose: () => { closed = true; stop?.(); } });

  if (cameraAvailable()) {
    startCameraScan(video, complete, takeQr)
      .then(s => { if (closed) s(); else stop = s; })
      .catch(e => {
        box.hidden = true;
        if (!closed) err.textContent = e?.name === 'NotAllowedError' ? t('scan.cameraDenied') : t('scan.cameraError');
      });
  }
}

// ---------- encrypt / sign ----------

function composeDialog(mode, preselected = null) {
  const encrypt = mode === 'encrypt';
  const from = h('select', {}, [...identities()].sort(byName).map(k => h('option', { value: k.id }, `${k.name} (${typeLabel(k.type)})`)));
  const text = h('textarea', { rows: 5, placeholder: encrypt ? t('keys.messagePh') : t('keys.signPh') });
  const err = h('p', { class: 'error', role: 'alert' });
  const note = h('p', { class: 'warning small', hidden: true });
  const ok = h('button', { type: 'submit', class: 'btn primary' }, encrypt ? t('keys.encrypt') : t('keys.sign'));
  const boxes = encrypt ? [...contacts()].sort(byName).map(c => ({
    c, input: h('input', { type: 'checkbox', checked: c === preselected, onchange: () => refresh() }),
  })) : [];
  const toMe = h('input', { type: 'checkbox', checked: true, onchange: () => refresh() });
  let chosen = null;
  const fileLabel = h('span', { class: 'muted small wrap' });
  const file = h('input', { type: 'file', class: 'offscreen', onchange: e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > MAX_FILE) { err.textContent = t('keys.tooBig', { n: MAX_FILE / 1024 / 1024 }); return; }
    chosen = f;
    fileLabel.textContent = f.name;
    text.disabled = true;
    unpick.hidden = false;
  } });
  const unpick = iconButton('x', t('keys.removeFile'), () => { chosen = null; fileLabel.textContent = ''; text.disabled = false; unpick.hidden = true; });
  unpick.hidden = true;

  const me = () => identities().find(k => k.id === from.value);
  const recipients = () => {
    const list = boxes.filter(b => b.input.checked).map(b => b.c);
    return toMe.checked && !list.includes(me()) ? [...list, me()] : list;
  };
  // Every recipient can open the message, so the weakest key sets its protection.
  const refresh = () => {
    if (!encrypt) return;
    const weak = recipients().filter(r => r.type === 'classical').map(r => (r === me() ? t('keys.meShort', { name: r.name }) : r.name));
    note.hidden = !weak.length;
    note.textContent = t('keys.notQuantum', { names: weak.join(', ') });
  };
  from.addEventListener('change', refresh);

  let d;
  const form = h('form', {
    class: 'stack',
    onsubmit: async e => {
      e.preventDefault();
      err.textContent = '';
      if (!chosen && !text.value.trim()) { err.textContent = t('keys.nothing'); return; }
      busy(ok, true);
      try {
        const sender = me();
        const content = chosen ? new Uint8Array(await chosen.arrayBuffer()) : new TextEncoder().encode(text.value);
        const name = chosen?.name;
        if (encrypt) {
          const bytes = await K.encryptMessage({ sender, recipients: recipients(), content, meta: chosen ? { kind: 'file', name, mime: chosen.type } : { kind: 'text' } });
          d.close();
          if (chosen) {
            download(`${fileName(name)}.ovault`, bytes, 'application/octet-stream');
            messageDialog(t('keys.encrypted'), t('keys.fileEncrypted', { name: `${fileName(name)}.ovault` }));
          } else {
            resultDialog(t('keys.encrypted'), t('keys.encryptedHint'), K.armor(bytes), 'message.ovault.txt');
          }
        } else if (chosen) {
          const sig = await K.signFile(sender, content, name);
          d.close();
          download(`${fileName(name)}.sig`, `${sig}\n`, 'text/plain');
          messageDialog(t('keys.signed'), t('keys.fileSigned', { name: `${fileName(name)}.sig` }));
        } else {
          const out = await K.signText(sender, text.value);
          d.close();
          resultDialog(t('keys.signed'), t('keys.signedHint'), out, 'signed.txt');
        }
      } catch (ex) {
        err.textContent = errorText(ex);
      } finally {
        busy(ok, false);
      }
    },
  },
  field(encrypt ? t('keys.from') : t('keys.signWith'), from),
  encrypt ? h('fieldset', { class: 'key-types' }, h('legend', { class: 'field-label' }, t('keys.to')),
    boxes.length ? boxes.map(({ c, input }) => h('label', { class: 'key-to' }, input, h('span', {}, c.name),
      h('span', { class: 'muted small' }, `${typeLabel(c.type)}${c.verified ? '' : ` · ${t('keys.notVerified')}`}`)))
      : h('p', { class: 'muted small' }, t('keys.noContacts')),
    h('label', { class: 'key-to' }, toMe, h('span', {}, t('keys.toMe')))) : null,
  note,
  field(encrypt ? t('keys.message') : t('keys.textToSign'), text),
  h('div', { class: 'actions start' },
    h('button', { type: 'button', class: 'btn small', onclick: () => file.click() }, icon('file'), ' ', t('keys.orFile')), fileLabel, unpick, file),
  err,
  h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.cancel')), ok));
  d = openDialog(encrypt ? t('keys.encryptTitle') : t('keys.signTitle'), form);
  refresh();
  text.focus();
}

function resultDialog(title, hint, text, filename) {
  let d;
  d = openDialog(title, h('div', { class: 'stack' },
    h('p', { class: 'muted small' }, hint),
    h('textarea', { rows: 9, class: 'mono small key-result', readonly: true }, text),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => download(filename, text, 'text/plain') }, icon('download'), ' ', t('keys.file')),
      h('button', { type: 'button', class: 'btn primary', onclick: () => ctx.copy(text, t('keys.message')) }, icon('copy'), ' ', t('clip.copy')),
      h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.close')))));
}

// ---------- decrypt / verify ----------

function openMessageDialog() {
  const text = h('textarea', { rows: 7, class: 'mono small', placeholder: '-----BEGIN OTP VAULT …', spellcheck: 'false' });
  const err = h('p', { class: 'error', role: 'alert' });
  const ok = h('button', { type: 'submit', class: 'btn primary' }, t('keys.open'));
  let d;
  const run = async work => {
    err.textContent = '';
    busy(ok, true);
    try {
      const next = await work();
      d.close();
      next();
    } catch (e) {
      err.textContent = errorText(e);
    } finally {
      busy(ok, false);
    }
  };
  const file = h('input', { type: 'file', class: 'offscreen', onchange: e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    run(async () => {
      if (f.size > MAX_FILE + 1024 * 1024) throw new K.KeyError('not-message');
      const bytes = new Uint8Array(await f.arrayBuffer());
      return K.isEncrypted(bytes) ? decrypt(bytes) : fromText(new TextDecoder().decode(bytes));
    });
  } });
  d = openDialog(t('keys.openTitle'), h('form', { class: 'stack', onsubmit: e => { e.preventDefault(); run(() => fromText(text.value)); } },
    h('p', { class: 'muted small' }, t('keys.openHint')),
    text,
    err,
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => file.click() }, icon('file'), ' ', t('keys.chooseFile')),
      ok),
    file));
  text.focus();
}

/** Each of these resolves with a function that shows the result. */
async function fromText(text) {
  const signed = K.parseSigned(text);
  if (signed) return () => verifyDialog(signed);
  const bytes = K.dearmor(text);
  if (bytes) return decrypt(bytes);
  const pub = await K.parsePublicKeyText(text);
  if (pub) return () => addContact(pub);
  throw new K.KeyError('not-message');
}

async function decrypt(bytes) {
  const { content, meta, sender } = await K.decryptMessage(bytes, identities());
  return () => {
    let d;
    const who = signerBox(sender.fingerprint, meta.at, sender);
    const body = meta.kind === 'file'
      ? h('div', { class: 'actions start' }, icon('file'), h('strong', { class: 'wrap' }, fileName(meta.name)),
        h('button', { type: 'button', class: 'btn primary', onclick: () => download(fileName(meta.name), content, 'application/octet-stream') }, t('common.save')))
      : textBox(new TextDecoder().decode(content));
    d = openDialog(t('keys.decrypted'), h('div', { class: 'stack' }, who, body,
      h('div', { class: 'actions' },
        !known(sender.fingerprint) ? h('button', { type: 'button', class: 'btn', onclick: () => { d.close(); addContact(sender); } }, t('keys.addSender')) : null,
        h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, t('common.close')))));
  };
}

const textBox = text => h('div', { class: 'secret-box' },
  h('div', { class: 'key-text' }, text),
  h('button', { type: 'button', class: 'btn small', onclick: () => ctx.copy(text, t('clip.text')) }, t('clip.copy')));

function known(fp) {
  const mine = identities().find(k => k.fingerprint === fp);
  if (mine) return { key: mine, mine: true };
  const contact = contacts().find(k => k.fingerprint === fp);
  return contact ? { key: contact, mine: false } : null;
}

/** Who signed, and how far that can be trusted. */
function signerBox(fp, at, claimed = null) {
  const k = known(fp);
  let level = 'warn';
  let line;
  if (k?.mine) { level = 'ok'; line = t('keys.byYou', { name: k.key.name }); }
  else if (k?.key.verified) { level = 'ok'; line = t('keys.byVerified', { name: k.key.name }); }
  else if (k) line = t('keys.byUnverified', { name: k.key.name });
  else line = t('keys.byUnknown', { name: claimed?.name || '?' });
  return h('div', { class: `key-signer ${level}` }, icon('shield'), h('div', {},
    h('strong', {}, line),
    at ? h('div', { class: 'small' }, t('keys.signedAt', { date: new Date(at).toLocaleString() })) : null,
    k ? null : h('div', { class: 'small mono' }, fp)));
}

function verifyDialog(signed) {
  const signer = known(signed.by)?.key;
  const out = h('div', { class: 'stack' });
  const invalid = () => h('div', { class: 'key-signer bad', role: 'alert' }, icon('x'), h('strong', {}, t('keys.invalid')));
  const check = async (content = null) => {
    try {
      const good = await K.verifySigned(signed, signer, content);
      out.replaceChildren(good ? signerBox(signed.by, signed.at) : invalid(),
        ...(good && signed.kind === 'text' ? [textBox(signed.text ?? '')] : []));
    } catch (e) {
      out.replaceChildren(h('p', { class: 'error' }, errorText(e)));
    }
  };
  if (!signer) {
    out.append(h('div', { class: 'key-signer warn' }, icon('shield'), h('div', {},
      h('strong', {}, t('keys.unknownSigner')), h('div', { class: 'small mono' }, signed.by))));
  } else if (signed.kind === 'file') {
    const input = h('input', { type: 'file', class: 'offscreen', onchange: async e => {
      const f = e.target.files[0];
      e.target.value = '';
      if (f) await check(new Uint8Array(await f.arrayBuffer()));
    } });
    out.append(h('p', {}, t('keys.needFile', { name: signed.name || '?' })),
      h('button', { type: 'button', class: 'btn primary', onclick: () => input.click() }, t('keys.chooseFile')), input);
  } else {
    check();
  }
  openDialog(t('keys.verifyTitle'), out);
}
