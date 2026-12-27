import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import * as K from '../js/keys.js';
import { b64ToBytes } from '../js/crypto.js';
import { ml_kem768, ml_dsa65, ml_kem768_x25519 } from '../vendor/noble-pq.js';

const te = new TextEncoder();
const td = new TextDecoder();
const TYPES = ['classical', 'hybrid', 'pq'];
const people = {};
for (const type of TYPES) people[type] = { me: await K.createIdentity(`Alice ${type}`, type), other: await K.createIdentity(`Bob ${type}`, type) };
const code = c => e => e.code === c;

test('public keys: text and QR round trip, no private part, damage detected', async () => {
  for (const type of TYPES) {
    const id = { ...people[type].me, name: 'Zoé 🔑' };
    const text = await K.publicKeyText(id);
    const back = await K.parsePublicKeyText(`Here is my key:\n${text}\nThanks`);
    assert.deepEqual(back, { type, name: 'Zoé 🔑', pub: id.pub, fingerprint: id.fingerprint });
    // Wrapped by a mail program, followed by more text.
    const wrapped = text.replace(/.{76}/g, '$&\n');
    assert.equal((await K.parsePublicKeyText(`${wrapped}\nThanks`)).fingerprint, id.fingerprint);
    const i = text.length - 20;
    const bad = text.slice(0, i) + (text[i] === 'A' ? 'B' : 'A') + text.slice(i + 1);
    await assert.rejects(K.parsePublicKeyText(bad), code('bad-key'));

    const bytes = Buffer.from(await K.encodePublic(id));
    for (const s of Object.values(id.secret)) assert.equal(bytes.includes(Buffer.from(s, 'base64')), false);

    const parts = await K.publicKeyQrParts(id);
    assert.equal(parts.length, { classical: 1, hybrid: 4, pq: 8 }[type]);
    const col = new K.QrCollector();
    assert.equal(col.add('otpauth://totp/x'), false);
    for (const p of [...parts].reverse()) {
      assert.match(p, /^[0-9A-Z $%*+\-./:]+$/); // compact QR alphabet
      assert.equal(col.complete, false);
      assert.ok(col.add(p) && col.add(p));
    }
    assert.ok(col.complete);
    assert.deepEqual(await col.result(), back);
  }
  assert.equal(await K.parsePublicKeyText('hello'), null);
});

test('base45 matches the RFC 9285 examples', () => {
  assert.equal(K.base45(te.encode('Hello!!')), '%69 VD92EX0');
  assert.equal(K.base45(te.encode('ietf!')), 'QED8WEX0');
  assert.equal(td.decode(K.fromBase45('QED8WEX0')), 'ietf!');
  assert.throws(() => K.fromBase45(':::'), code('bad-key'));
});

test('encrypt to several people with different key types; only they can read it', async () => {
  const content = te.encode('Rendez-vous à 18 h 🔐');
  for (const type of TYPES) {
    const sender = people[type].me;
    const recipients = TYPES.map(x => people[x].other);
    const msg = await K.encryptMessage({ sender, recipients, content, meta: { kind: 'text' } });
    for (const r of recipients) {
      const out = await K.decryptMessage(msg, [people.hybrid.me, people.classical.me, people.pq.me, r]);
      assert.equal(td.decode(out.content), 'Rendez-vous à 18 h 🔐');
      assert.equal(out.sender.fingerprint, sender.fingerprint);
      assert.equal(out.meta.kind, 'text');
    }
    await assert.rejects(K.decryptMessage(msg, TYPES.map(x => people[x].me)), code('not-for-me'));
    assert.deepEqual(K.dearmor(`> hi\n${K.armor(msg)}\nbye`), msg);
    assert.equal(Buffer.from(msg).includes('Alice'), false); // sender hidden
  }
});

test('altered encrypted messages are refused', async () => {
  const { me, other } = people.hybrid;
  const msg = await K.encryptMessage({ sender: me, recipients: [other], content: te.encode('pay 10'), meta: { kind: 'text' } });
  for (const at of [msg.length - 1, msg.length - 40, 200, 30]) {
    const bad = msg.slice();
    bad[at] ^= 1;
    await assert.rejects(K.decryptMessage(bad, [other]), e => e instanceof K.KeyError);
  }
  await assert.rejects(K.decryptMessage(msg.subarray(0, 100), [other]), code('corrupt'));
  await assert.rejects(K.decryptMessage(te.encode('hello world'), [other]), code('not-message'));
});

test('files: any bytes, name kept, also empty', async () => {
  const { me, other } = people.pq;
  for (const n of [0, 300_000]) {
    const content = nodeCrypto.randomBytes(n);
    const out = await K.decryptMessage(await K.encryptMessage({ sender: me, recipients: [other], content: new Uint8Array(content), meta: { kind: 'file', name: 'a.bin', mime: 'x/y' } }), [other]);
    assert.ok(Buffer.from(out.content).equals(content));
    assert.equal(out.meta.name, 'a.bin');
  }
});

test('signed text survives chat apps but not changes; wrong signer refused', async () => {
  for (const type of TYPES) {
    const { me, other } = people[type];
    const signed = await K.signText(me, 'I agree.  \nSecond line é');
    const p = K.parseSigned(`Fwd:\r\n${signed.replace(/\n/g, '\r\n')}  `);
    assert.equal(p.by, me.fingerprint);
    assert.equal(await K.verifySigned(p, me), true);
    assert.equal(await K.verifySigned(p, other), false);
    assert.equal(await K.verifySigned(K.parseSigned(signed.replace('agree', 'refuse')), me), false);
  }
  assert.equal(K.parseSigned('nothing here'), null);
});

test('signed files: detached signature', async () => {
  const { me } = people.classical;
  const file = te.encode('contract');
  const p = K.parseSigned(await K.signFile(me, file, 'contract.pdf'));
  assert.deepEqual([p.kind, p.name, p.text], ['file', 'contract.pdf', null]);
  assert.equal(await K.verifySigned(p, me, file), true);
  assert.equal(await K.verifySigned(p, me, te.encode('contracT')), false);
});

// ---------- independent implementation: Node's OpenSSL ----------

test('ML-KEM-768 and ML-DSA-65 agree with OpenSSL', async () => {
  const kem = nodeCrypto.generateKeyPairSync('ml-kem-768');
  const kemPub = Buffer.from(await crypto.subtle.exportKey('raw-public', await crypto.subtle.importKey('spki', kem.publicKey.export({ type: 'spki', format: 'der' }), { name: 'ML-KEM-768' }, true, ['encapsulateBits'])));
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(new Uint8Array(kemPub));
  assert.ok(nodeCrypto.decapsulate(kem.privateKey, cipherText).equals(sharedSecret));

  const seed = b64ToBytes(people.pq.me.secret.kem);
  const mine = ml_kem768.keygen(seed);
  const imported = await crypto.subtle.importKey('raw-public', mine.publicKey, { name: 'ML-KEM-768' }, false, ['encapsulateBits']);
  const enc = await crypto.subtle.encapsulateBits({ name: 'ML-KEM-768' }, imported);
  assert.deepEqual(ml_kem768.decapsulate(new Uint8Array(enc.ciphertext), mine.secretKey), new Uint8Array(enc.sharedKey));

  const data = te.encode('hello');
  const pair = ml_dsa65.keygen(b64ToBytes(people.pq.me.secret.sign));
  const pub = await crypto.subtle.importKey('raw-public', pair.publicKey, { name: 'ML-DSA-65' }, false, ['verify']);
  assert.equal(await crypto.subtle.verify({ name: 'ML-DSA-65' }, pub, ml_dsa65.sign(data, pair.secretKey), data), true);
  const theirs = await crypto.subtle.generateKey({ name: 'ML-DSA-65' }, true, ['sign', 'verify']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ML-DSA-65' }, theirs.privateKey, data));
  assert.equal(ml_dsa65.verify(sig, data, new Uint8Array(await crypto.subtle.exportKey('raw-public', theirs.publicKey))), true);
});

test('hybrid is X-Wing: both parts recomputed with OpenSSL', async () => {
  // draft-connolly-cfrg-xwing-kem: SHAKE256(seed) -> ML-KEM seed (64) | X25519 key (32)
  const seed = b64ToBytes(people.hybrid.me.secret.kem);
  const pk = b64ToBytes(people.hybrid.me.pub.kem);
  const { cipherText: ct, sharedSecret } = ml_kem768_x25519.encapsulate(pk);
  const exp = nodeCrypto.createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const kemKey = await crypto.subtle.importKey('raw-seed', exp.subarray(0, 64), { name: 'ML-KEM-768' }, false, ['decapsulateBits']);
  const ssM = Buffer.from(await crypto.subtle.decapsulateBits({ name: 'ML-KEM-768' }, kemKey, ct.subarray(0, 1088)));
  const xPriv = nodeCrypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), exp.subarray(64)]), format: 'der', type: 'pkcs8' });
  const xPub = nodeCrypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), ct.subarray(1088)]), format: 'der', type: 'spki' });
  const ssX = nodeCrypto.diffieHellman({ privateKey: xPriv, publicKey: xPub });
  const expected = nodeCrypto.createHash('sha3-256').update(Buffer.concat([ssM, ssX, ct.subarray(1088), pk.subarray(1184), Buffer.from('5c2e2f2f5e5c', 'hex')])).digest();
  assert.ok(expected.equals(sharedSecret));
});
