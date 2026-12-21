import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../js/clipit/protocol.js';

test('pairing links round trip and reject junk', () => {
  const pairing = P.newPairing();
  const link = P.buildLink('https://example.github.io/otp-vault/#old', pairing);
  assert.match(link, /^https:\/\/example\.github\.io\/otp-vault\/#clipit=1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
  const back = P.parseLink(link);
  assert.equal(back.id, pairing.id);
  assert.deepEqual([...back.secret], [...pairing.secret]);
  assert.ok(P.parseLink(`#clipit=1.${pairing.id}.${P.b64url(pairing.secret)}`));
  assert.equal(P.parseLink('otpauth://totp/x?secret=JBSWY3DP'), null);
  assert.equal(P.parseLink('https://example.com/#clipit=1.not-a-uuid.xxx'), null);
  assert.equal(P.parseLink(''), null);
  assert.throws(() => P.parseLink(`#clipit=9.${pairing.id}.${P.b64url(pairing.secret)}`), /version/);
  assert.ok(link.length < 160, 'short enough for a quick-to-scan QR code');
});

test('rendezvous: same QR gives same topics and keys; relay messages are authenticated', async () => {
  const pairing = P.newPairing();
  const a = await P.deriveRendezvous(pairing);
  const b = await P.deriveRendezvous(P.parseLink(P.buildLink('https://x/', pairing)));
  assert.equal(a.offerTopic, b.offerTopic);
  assert.notEqual(a.offerTopic, a.answerTopic);
  assert.ok(!a.offerTopic.includes(pairing.id), 'topic does not reveal the pairing id');
  const box = await P.seal(a.offerKey, { t: 'offer', sdp: 'v=0' }, a.aad);
  assert.deepEqual(await P.unseal(b.offerKey, box, b.aad), { t: 'offer', sdp: 'v=0' });
  // Wrong key (answer instead of offer), another QR code, or tampering: rejected.
  assert.equal(await P.unseal(b.answerKey, box, b.aad), null);
  const other = await P.deriveRendezvous(P.newPairing());
  assert.equal(await P.unseal(other.offerKey, box, other.aad), null);
  const tampered = box.slice();
  tampered[tampered.length - 5] ^= 1;
  assert.equal(await P.unseal(b.offerKey, tampered, b.aad), null);
  assert.equal(await P.unseal(b.offerKey, new TextEncoder().encode('garbage'), b.aad), null);
});

async function handshake(pairingForSender, pairingForReceiver) {
  const s = await P.generateEcdh();
  const r = await P.generateEcdh();
  const sender = await P.deriveSession({ privateKey: s.privateKey, offerPub: s.pub, answerPub: r.pub, ...pairingForSender, role: 'sender' });
  const receiver = await P.deriveSession({ privateKey: r.privateKey, offerPub: s.pub, answerPub: r.pub, ...pairingForReceiver, role: 'receiver' });
  return { sender, receiver };
}

test('session keys match in both directions and the safety codes agree', async () => {
  const pairing = P.newPairing();
  const { sender, receiver } = await handshake(pairing, pairing);
  assert.equal(sender.safetyCode, receiver.safetyCode);
  assert.match(sender.safetyCode, /^\d{3} \d{3}$/);
  const s = new P.SecureCodec(sender.sendKey, sender.recvKey);
  const r = new P.SecureCodec(receiver.sendKey, receiver.recvKey);
  const msg = P.encodeJson({ t: 'text', text: 'hunter2', secret: true });
  assert.deepEqual(P.decodeFrame(await r.decrypt(await s.encrypt(msg))).value, { t: 'text', text: 'hunter2', secret: true });
  const reply = P.encodeChunk(7, new Uint8Array([1, 2, 3]));
  const f = P.decodeFrame(await s.decrypt(await r.encrypt(reply)));
  assert.deepEqual([f.kind, f.fileId, [...f.data]], ['chunk', 7, [1, 2, 3]]);
});

test('a different QR secret gives unrelated keys (no connection without the QR code)', async () => {
  const pairing = P.newPairing();
  const { sender, receiver } = await handshake(pairing, { ...pairing, secret: P.newPairing().secret });
  assert.notEqual(sender.safetyCode, receiver.safetyCode);
  const s = new P.SecureCodec(sender.sendKey, sender.recvKey);
  const r = new P.SecureCodec(receiver.sendKey, receiver.recvKey);
  await assert.rejects(r.decrypt(await s.encrypt(P.encodeJson({ t: 'hello' }))));
});

test('data channel rejects replayed, reordered and tampered frames', async () => {
  const pairing = P.newPairing();
  const { sender, receiver } = await handshake(pairing, pairing);
  const s = new P.SecureCodec(sender.sendKey, sender.recvKey);
  const r = new P.SecureCodec(receiver.sendKey, receiver.recvKey);
  const f0 = await s.encrypt(P.encodeJson({ n: 0 }));
  const f1 = await s.encrypt(P.encodeJson({ n: 1 }));
  const f2 = await s.encrypt(P.encodeJson({ n: 2 }));
  await assert.rejects(r.decrypt(f1), /replay/); // out of order
  assert.equal(P.decodeFrame(await r.decrypt(f0)).value.n, 0);
  await assert.rejects(r.decrypt(f0), /replay/); // replayed
  assert.equal(P.decodeFrame(await r.decrypt(f1)).value.n, 1);
  const bad = f2.slice();
  bad[bad.length - 1] ^= 1;
  await assert.rejects(r.decrypt(bad)); // tampered
  // A frame encrypted in one direction cannot be reflected back.
  const r2 = new P.SecureCodec(receiver.sendKey, receiver.recvKey);
  const s2 = new P.SecureCodec(sender.sendKey, sender.recvKey);
  const fromSender = await s2.encrypt(P.encodeJson({ x: 1 }));
  await assert.rejects(s2.decrypt(fromSender));
  assert.ok(r2);
});

test('frames: large chunk survives', async () => {
  const pairing = P.newPairing();
  const { sender, receiver } = await handshake(pairing, pairing);
  const s = new P.SecureCodec(sender.sendKey, sender.recvKey);
  const r = new P.SecureCodec(receiver.sendKey, receiver.recvKey);
  const data = crypto.getRandomValues(new Uint8Array(P.CHUNK_SIZE));
  const frame = await s.encrypt(P.encodeChunk(1, data));
  assert.ok(frame.length <= P.CHUNK_SIZE + 64, 'fits a 16 KiB data channel message plus overhead');
  assert.deepEqual(P.decodeFrame(await r.decrypt(frame)).data, data);
});

test('retry codes: both devices derive the same new one-time code, never the old one', async () => {
  const first = P.newPairing();
  const a = await P.nextPairing(first);
  const b = await P.nextPairing(P.parseLink(P.buildLink('https://x/', first)));
  assert.equal(a.id, b.id);
  assert.deepEqual([...a.secret], [...b.secret]);
  assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a.secret.length, P.SECRET_BYTES);
  assert.notEqual(a.id, first.id);
  const c = await P.nextPairing(a);
  assert.notEqual(c.id, a.id);
  const ra = await P.deriveRendezvous(first);
  const rb = await P.deriveRendezvous(a);
  assert.notEqual(ra.offerTopic, rb.offerTopic);
  // A message sealed for one attempt is useless in the next.
  const box = await P.seal(ra.offerKey, { t: 'offer' }, ra.aad);
  assert.equal(await P.unseal(rb.offerKey, box, rb.aad), null);
  assert.ok(P.parseLink(P.buildLink('https://x/', a)), 'a retry code is a valid code');
});
