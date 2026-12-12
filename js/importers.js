// Importing from other apps:
//  - 2FA: otpauth:// links (one per line), Google Authenticator export QR,
//    Aegis (unencrypted JSON), 2FAS (unencrypted .2fas JSON)
//  - Passwords: CSV exported by Chrome, Edge, Firefox, Bitwarden, 1Password, etc.

import { parseOtpauthUri, parseMigrationUri, makeAccount, OtpError } from './otp.js';
import { makeEntry } from './model.js';

export function parseAccountsText(text) {
  const trimmed = String(text).trim();
  if (trimmed.startsWith('{')) return parseAccountsJson(JSON.parse(trimmed));
  const accounts = [];
  let errors = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    try {
      if (/^otpauth-migration:/i.test(l)) accounts.push(...parseMigrationUri(l));
      else accounts.push(parseOtpauthUri(l));
    } catch {
      errors++;
    }
  }
  return { accounts, errors };
}

function parseAccountsJson(obj) {
  const accounts = [];
  let errors = 0;
  const add = fields => {
    try { accounts.push(makeAccount(fields)); } catch { errors++; }
  };
  if (obj && 'db' in obj && obj.header) {
    // Aegis
    if (typeof obj.db === 'string') throw new OtpError('aegis-encrypted');
    for (const e of obj.db.entries || []) {
      if (e.type !== 'totp' && e.type !== 'hotp') { errors++; continue; }
      const i = e.info || {};
      add({ type: e.type, issuer: e.issuer, name: e.name, secret: i.secret, algorithm: i.algo, digits: i.digits, period: i.period, counter: i.counter });
    }
  } else if (obj && (Array.isArray(obj.services) || obj.servicesEncrypted)) {
    // 2FAS
    if (obj.servicesEncrypted && !obj.services?.length) throw new OtpError('2fas-encrypted');
    for (const s of obj.services) {
      const o = s.otp || {};
      const type = String(o.tokenType || 'TOTP').toLowerCase();
      if (type !== 'totp' && type !== 'hotp') { errors++; continue; }
      add({ type, issuer: o.issuer || s.name, name: o.account || o.label || '', secret: s.secret, algorithm: o.algorithm, digits: o.digits, period: o.period, counter: o.counter });
    }
  } else {
    throw new OtpError('unknown-format');
  }
  return { accounts, errors };
}

/** RFC 4180 CSV: quoted fields, escaped quotes, newlines inside quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(f => f !== ''));
}

export function looksLikePasswordCsv(text) {
  const first = String(text).replace(/^﻿/, '').split(/\r?\n/, 1)[0].toLowerCase();
  return first.includes(',') && /(^|,)"?(password|login_password)"?(,|$)/.test(first);
}

export function parsePasswordCsv(text) {
  const rows = parseCsv(text);
  const header = (rows.shift() || []).map(h => h.trim().toLowerCase());
  const col = (...names) => {
    for (const n of names) { const i = header.indexOf(n); if (i >= 0) return i; }
    return -1;
  };
  const idx = {
    title: col('name', 'title'),
    url: col('url', 'login_uri', 'website', 'uri'),
    username: col('username', 'login_username', 'user', 'email', 'login'),
    password: col('password', 'login_password'),
    notes: col('note', 'notes', 'extra', 'comments'),
    totp: col('login_totp', 'totp', 'otpauth', 'otp'),
  };
  if (idx.password < 0) throw new OtpError('csv-no-password');
  const entries = [];
  const accounts = [];
  let errors = 0;
  for (const r of rows) {
    const get = k => (idx[k] >= 0 ? (r[idx[k]] ?? '') : '');
    const entry = makeEntry({ title: get('title'), url: get('url'), username: get('username'), password: get('password'), notes: get('notes') });
    entries.push(entry);
    const otp = get('totp').trim();
    if (otp) {
      try {
        accounts.push(/^otpauth:/i.test(otp) ? parseOtpauthUri(otp) : makeAccount({ issuer: entry.title, name: entry.username, secret: otp }));
      } catch {
        errors++;
      }
    }
  }
  return { entries, accounts, errors };
}

function csvField(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Same columns as Chrome's export, which most password managers import. */
export function toPasswordCsv(entries) {
  const lines = [['name', 'url', 'username', 'password', 'note'].join(',')];
  for (const e of entries) lines.push([e.title, e.url, e.username, e.password, e.notes].map(csvField).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
