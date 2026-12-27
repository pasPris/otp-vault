// Run with:  node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

import * as otp from '../js/otp.js';
import * as c from '../js/crypto.js';
import { parseAccountsText, parseCsv, parsePasswordCsv, looksLikePasswordCsv, toPasswordCsv } from '../js/importers.js';
import { generatePassword, safeHref, hostOf, makeEntry } from '../js/model.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ascii = s => otp.base32Encode(new TextEncoder().encode(s));

test('base32 round trip and RFC 4648 vectors', () => {
  assert.equal(otp.base32Encode(new TextEncoder().encode('foobar')), 'MZXW6YTBOI');
  assert.equal(new TextDecoder().decode(otp.base32Decode('mzxw 6ytb oi======')), 'foobar');
  assert.throws(() => otp.base32Decode('MZXW1'), /bad-secret/);
  assert.throws(() => otp.base32Decode(''), /bad-secret/);
});

test('HOTP matches RFC 4226 appendix D', async () => {
  const secret = ascii('12345678901234567890');
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  for (let i = 0; i < expected.length; i++) assert.equal(await otp.hotp(secret, i), expected[i]);
});

test('TOTP matches RFC 6238 appendix B (SHA1, SHA256, SHA512)', async () => {
  const seeds = {
    SHA1: '12345678901234567890',
    SHA256: '12345678901234567890123456789012',
    SHA512: '1234567890123456789012345678901234567890123456789012345678901234',
  };
  const table = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [time, ...codes] of table) {
    for (const [i, algorithm] of ['SHA1', 'SHA256', 'SHA512'].entries()) {
      const account = otp.makeAccount({ secret: ascii(seeds[algorithm]), algorithm, digits: 8, period: 30 });
      assert.equal(await otp.totp(account, time * 1000), codes[i], `${algorithm} @ ${time}`);
    }
  }
});

test('TOTP remaining seconds', () => {
  const a = { period: 30 };
  assert.equal(otp.totpRemaining(a, 0), 30);
  assert.equal(otp.totpRemaining(a, 29_000), 1);
  assert.equal(otp.totpRemaining(a, 30_000), 30);
});

test('parses otpauth URIs', () => {
  const a = otp.parseOtpauthUri('otpauth://totp/ACME%20Co:john.doe@email.com?secret=HXDMVJECJJWSRB3HWIZR4IFUGFTMXBOZ&issuer=ACME%20Co&algorithm=SHA1&digits=6&period=30');
  assert.equal(a.issuer, 'ACME Co');
  assert.equal(a.name, 'john.doe@email.com');
  assert.equal(a.type, 'totp');
  assert.equal(a.digits, 6);
  const b = otp.parseOtpauthUri('otpauth://hotp/Example:alice?secret=jbswy3dpehpk3pxp&counter=7&digits=8&algorithm=sha256');
  assert.deepEqual([b.type, b.issuer, b.name, b.secret, b.counter, b.digits, b.algorithm], ['hotp', 'Example', 'alice', 'JBSWY3DPEHPK3PXP', 7, 8, 'SHA256']);
  const c2 = otp.parseOtpauthUri('otpauth://totp/bob?secret=JBSWY3DPEHPK3PXP');
  assert.deepEqual([c2.issuer, c2.name, c2.period], ['', 'bob', 30]);
  assert.throws(() => otp.parseOtpauthUri('https://example.com'), /not-otpauth/);
  assert.throws(() => otp.parseOtpauthUri('otpauth://totp/x?secret=1111'), /bad-secret/);
  assert.throws(() => otp.parseOtpauthUri('otpauth://totp/x?secret=JBSWY3DP&algorithm=MD5'), /bad-algorithm/);
});

test('otpauth URI round trip', () => {
  const a = otp.parseOtpauthUri('otpauth://totp/My%20Bank:me%40x.com?secret=JBSWY3DPEHPK3PXP&issuer=My%20Bank&digits=8&period=60');
  const b = otp.parseOtpauthUri(otp.buildOtpauthUri(a));
  for (const k of ['type', 'issuer', 'name', 'secret', 'algorithm', 'digits', 'period']) assert.equal(b[k], a[k], k);
});

// Minimal protobuf encoder for building a Google Authenticator export.
function varint(n) { const out = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); } out.push(n); return out; }
function fieldBytes(no, bytes) { return [...varint(no * 8 + 2), ...varint(bytes.length), ...bytes]; }
function fieldVarint(no, n) { return [...varint(no * 8), ...varint(n)]; }
const utf8 = s => [...new TextEncoder().encode(s)];

test('parses Google Authenticator otpauth-migration export', async () => {
  const p1 = [...fieldBytes(1, utf8('12345678901234567890')), ...fieldBytes(2, utf8('alice@example.com')), ...fieldBytes(3, utf8('Example')),
    ...fieldVarint(4, 1), ...fieldVarint(5, 1), ...fieldVarint(6, 2)];
  const p2 = [...fieldBytes(1, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), ...fieldBytes(2, utf8('Bank:bob')), ...fieldBytes(3, utf8('Bank')),
    ...fieldVarint(4, 2), ...fieldVarint(5, 2), ...fieldVarint(6, 1), ...fieldVarint(7, 42)];
  const payload = new Uint8Array([...fieldBytes(1, p1), ...fieldBytes(1, p2), ...fieldVarint(2, 1), ...fieldVarint(3, 1), ...fieldVarint(4, 0), ...fieldVarint(5, 123456)]);
  const uri = `otpauth-migration://offline?data=${encodeURIComponent(c.bytesToB64(payload))}`;
  const [a, b] = otp.parseMigrationUri(uri);
  assert.deepEqual([a.type, a.issuer, a.name, a.algorithm, a.digits], ['totp', 'Example', 'alice@example.com', 'SHA1', 6]);
  assert.equal(a.secret, ascii('12345678901234567890'));
  assert.equal(await otp.hotp(a.secret, 1), '287082');
  assert.deepEqual([b.type, b.issuer, b.name, b.algorithm, b.digits, b.counter], ['hotp', 'Bank', 'bob', 'SHA256', 8, 42]);
  // Unescaped '+' in the data parameter (common when the QR text is pasted) still works.
  const raw = `otpauth-migration://offline?data=${c.bytesToB64(payload)}`;
  assert.equal(otp.parseMigrationUri(raw).length, 2);
  // And via the generic text importer.
  assert.equal(parseAccountsText(`${uri}\notpauth://totp/x?secret=JBSWY3DP\nrubbish`).accounts.length, 3);
});

test('imports Aegis and 2FAS JSON, rejects encrypted exports', () => {
  const aegis = { version: 1, header: { slots: null, params: null }, db: { version: 2, entries: [
    { type: 'totp', name: 'me', issuer: 'GitHub', info: { secret: 'JBSWY3DPEHPK3PXP', algo: 'SHA1', digits: 6, period: 30 } },
    { type: 'steam', name: 's', issuer: 'Steam', info: { secret: 'JBSWY3DPEHPK3PXP' } },
  ] } };
  const r = parseAccountsText(JSON.stringify(aegis));
  assert.equal(r.accounts.length, 1);
  assert.equal(r.errors, 1);
  assert.equal(r.accounts[0].issuer, 'GitHub');
  assert.throws(() => parseAccountsText(JSON.stringify({ ...aegis, db: 'ciphertext' })), /aegis-encrypted/);
  const twofas = { schemaVersion: 4, services: [{ name: 'Google', secret: 'JBSWY3DPEHPK3PXP', otp: { account: 'me@gmail.com', digits: 6, period: 30, algorithm: 'SHA1', tokenType: 'TOTP' } }] };
  const r2 = parseAccountsText(JSON.stringify(twofas));
  assert.deepEqual([r2.accounts[0].issuer, r2.accounts[0].name], ['Google', 'me@gmail.com']);
  assert.throws(() => parseAccountsText(JSON.stringify({ services: [], servicesEncrypted: 'x' })), /2fas-encrypted/);
  assert.throws(() => parseAccountsText('{"hello":1}'), /unknown-format/);
});

test('CSV parsing handles quotes, commas and newlines', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","he said ""hi""\nbye"\n'), [['a', 'b'], ['x, y', 'he said "hi"\nbye']]);
});

test('imports Chrome and Bitwarden password CSV', () => {
  const chrome = 'name,url,username,password,note\nexample.com,https://example.com/login,alice,"p,ss""word",\n';
  assert.ok(looksLikePasswordCsv(chrome));
  const r = parsePasswordCsv(chrome);
  assert.deepEqual([r.entries[0].title, r.entries[0].username, r.entries[0].password], ['example.com', 'alice', 'p,ss"word']);
  const bw = 'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n,,login,Mail,,,,https://mail.x,bob,secret,otpauth://totp/Mail:bob?secret=JBSWY3DPEHPK3PXP\n,,login,Bank,,,,,carol,pw,JBSWY3DPEHPK3PXP\n';
  const r2 = parsePasswordCsv(bw);
  assert.equal(r2.entries.length, 2);
  assert.equal(r2.accounts.length, 2);
  assert.equal(r2.accounts[1].issuer, 'Bank');
  const back = parsePasswordCsv(toPasswordCsv(r.entries));
  assert.equal(back.entries[0].password, 'p,ss"word');
  assert.ok(!looksLikePasswordCsv('otpauth://totp/x?secret=JBSWY3DP'));
});

test('password generator honours options and uses every class', () => {
  for (let i = 0; i < 50; i++) {
    const pw = generatePassword({ length: 12 });
    assert.equal(pw.length, 12);
    assert.match(pw, /[a-z]/);
    assert.match(pw, /[A-Z]/);
    assert.match(pw, /[0-9]/);
    assert.match(pw, /[^a-zA-Z0-9]/);
  }
  assert.match(generatePassword({ length: 30, symbols: false, digits: false }), /^[a-zA-Z]{30}$/);
});

test('links: only http(s) are opened', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('example.com'), 'https://example.com/');
  assert.equal(hostOf('https://www.github.com/login'), 'github.com');
  assert.equal(makeEntry({ url: 'https://mail.example.com' }).title, 'mail.example.com');
});

test('key wrapping: right password unwraps, wrong password fails', async () => {
  const salt = c.randomBytes(16);
  const dek = await c.generateDataKey();
  const wrapped = await c.wrapDataKey(dek, await c.deriveKeyFromPassword('correct horse', salt, 1000));
  const box = await c.encryptJson(dek, { hello: 'world' });
  const again = await c.unwrapDataKey(wrapped, await c.deriveKeyFromPassword('correct horse', salt, 1000));
  assert.deepEqual(await c.decryptJson(again, box), { hello: 'world' });
  await assert.rejects(c.unwrapDataKey(wrapped, await c.deriveKeyFromPassword('wrong', salt, 1000)));
  // Ciphertext from one context cannot be replayed in another (AAD).
  await assert.rejects(c.decryptJson(again, box, c.AAD.backup));
  // Tampering is detected.
  const bytes = c.b64ToBytes(box.ct);
  bytes[0] ^= 1;
  await assert.rejects(c.decryptJson(again, { iv: box.iv, ct: c.bytesToB64(bytes) }));
});

test('PRF-derived wrapping key works', async () => {
  const salt = c.randomBytes(32);
  const prf = c.randomBytes(32);
  const dek = await c.generateDataKey();
  const w = await c.wrapDataKey(dek, await c.deriveKeyFromSecret(prf, salt, 'info'));
  await c.unwrapDataKey(w, await c.deriveKeyFromSecret(prf, salt, 'info'));
  await assert.rejects(c.unwrapDataKey(w, await c.deriveKeyFromSecret(c.randomBytes(32), salt, 'info')));
});

test('every translation key used exists in English and French', async () => {
  const src = ['js/app.js', 'js/dom.js', 'js/keys-ui.js', 'js/clipit/ui.js'].map(f => readFileSync(join(root, f), 'utf8')).join('\n')
    + readFileSync(join(root, 'index.html'), 'utf8');
  const used = new Set();
  for (const m of src.matchAll(/\bt\('([\w.-]+)'/g)) used.add(m[1]);
  for (const m of src.matchAll(/data-i18n(?:-placeholder|-title)?="([\w.-]+)"/g)) used.add(m[1]);
  for (const code of ['relay-unreachable', 'p2p-failed', 'timeout', 'handshake', 'protocol', 'bad-link', 'version', 'generic', 'lost']) used.add(`clip.err.${code}`);
  for (const code of ['relay-unreachable', 'p2p-failed', 'timeout', 'handshake', 'peer']) used.add(`clip.why.${code}`);
  for (const type of ['hybrid', 'classical', 'pq']) used.add(`keys.type.${type}`).add(`keys.typeHint.${type}`);
  for (const code of ['unsupported', 'bad-key', 'version', 'corrupt', 'not-for-me', 'not-message', 'no-recipient']) used.add(`keys.err.${code}`);
  for (const code of ['aegis-encrypted', '2fas-encrypted', 'unknown-format', 'csv-no-password', 'bad-migration', 'bad-algorithm', 'bad-secret']) used.add(`import.${code}`);
  const i18n = readFileSync(join(root, 'js/i18n.js'), 'utf8');
  const block = name => i18n.slice(i18n.indexOf(`const ${name} = {`), i18n.indexOf('};', i18n.indexOf(`const ${name} = {`)));
  for (const lang of ['en', 'fr']) {
    const keys = new Set([...block(lang).matchAll(/^\s*'([\w.-]+)':/gm)].map(m => m[1]));
    const missing = [...used].filter(k => !keys.has(k));
    assert.deepEqual(missing, [], `missing in ${lang}`);
  }
});

test('every precached asset exists', () => {
  const sw = readFileSync(join(root, 'sw.js'), 'utf8');
  const list = sw.slice(sw.indexOf('const ASSETS = ['), sw.indexOf('];'));
  const assets = [...list.matchAll(/'([^']+)'/g)].map(m => m[1]).filter(a => a !== './');
  assert.ok(assets.length > 10);
  for (const a of assets) assert.ok(existsSync(join(root, a)), `${a} is missing`);
  // Every JS module is precached, so the app works offline.
  const walk = d => readdirSync(join(root, d), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]));
  for (const f of [...walk('js'), ...walk('vendor')]) assert.ok(assets.includes(f), `${f} is not precached`);
});
