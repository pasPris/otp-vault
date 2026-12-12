// A ClipIt session between two devices: rendezvous through the relay, then a
// direct WebRTC data channel carrying end-to-end encrypted messages and files.

import * as P from './protocol.js';
import { Relay } from './relay.js';

const OFFER_RETRY_MS = 2000;
const CONNECT_TIMEOUT_MS = 45000;
const ICE_GATHER_MS = 4000;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const READ_SIZE = 1024 * 1024;

function waitIceGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, ICE_GATHER_MS);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

export class ClipSession extends EventTarget {
  /**
   * @param {{brokers: string[], iceServers: RTCIceServer[], deviceName: string}} options
   */
  constructor(options) {
    super();
    this.options = options;
    this.state = 'idle'; // idle | waiting | connecting | ready | closed
    this.outgoing = new Map();
    this.incoming = new Map();
    this.nextFileId = 1;
    this.rx = Promise.resolve();
    this.tx = Promise.resolve();
    this.timers = new Set();
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setState(state) {
    this.state = state;
    this.emit('state', { state });
  }

  fail(code, detail) {
    if (this.state === 'closed') return;
    console.warn('ClipIt:', code, detail || '');
    this.emit('error', { code });
    this.close(false);
  }

  later(fn, ms) {
    const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
    this.timers.add(id);
    return id;
  }

  createPeerConnection() {
    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers });
    this.pc = pc;
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') this.fail('p2p-failed');
      else if (pc.connectionState === 'closed' && this.state === 'ready') this.close(false);
    });
    return pc;
  }

  // ---------- receiver: shows rotating QR codes ----------

  async startReceiver({ baseUrl, refreshSeconds }) {
    this.role = 'receiver';
    this.setState('waiting');
    this.relay = await new Relay(this.options.brokers).connect();
    if (this.state !== 'waiting') { this.relay.close(); return; }
    this.pairings = [];
    const rotate = async () => {
      if (this.state !== 'waiting') return;
      const pairing = P.newPairing();
      const entry = { pairing, rz: await P.deriveRendezvous(pairing) };
      this.pairings.push(entry);
      // The previous code stays valid for one more period, for slow scans.
      while (this.pairings.length > 2) this.relay.unsubscribe(this.pairings.shift().rz.offerTopic);
      this.relay.subscribe(entry.rz.offerTopic, payload => this.onOffer(entry, payload));
      this.emit('qr', { link: P.buildLink(baseUrl, pairing), id: pairing.id, refreshSeconds, at: Date.now() });
    };
    await rotate();
    this.rotation = setInterval(rotate, refreshSeconds * 1000);
  }

  async onOffer(entry, payload) {
    const msg = await P.unseal(entry.rz.offerKey, payload, entry.rz.aad);
    if (!msg || msg.t !== 'offer' || typeof msg.sdp !== 'string' || typeof msg.pub !== 'string') return;
    if (this.handshake) {
      // The sender retries until it hears back: repeat our answer to it only.
      if (this.handshake.sid === msg.sid && this.handshake.answer) this.relay?.publish(entry.rz.answerTopic, this.handshake.answer);
      return;
    }
    if (this.state !== 'waiting') return;
    this.handshake = { sid: msg.sid };
    clearInterval(this.rotation);
    for (const other of this.pairings) if (other !== entry) this.relay.unsubscribe(other.rz.offerTopic);
    this.setState('connecting');
    this.later(() => { if (this.state === 'connecting') this.fail('timeout'); }, CONNECT_TIMEOUT_MS);
    try {
      const ecdh = await P.generateEcdh();
      const pc = this.createPeerConnection();
      pc.addEventListener('datachannel', e => this.attachChannel(e.channel));
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await waitIceGathering(pc);
      this.keys = await P.deriveSession({
        privateKey: ecdh.privateKey, offerPub: P.fromB64url(msg.pub), answerPub: ecdh.pub,
        secret: entry.pairing.secret, id: entry.pairing.id, role: 'receiver',
      });
      this.handshake.answer = await P.seal(entry.rz.answerKey, {
        t: 'answer', sid: msg.sid, sdp: pc.localDescription.sdp, pub: P.b64url(ecdh.pub),
      }, entry.rz.aad);
      this.relay.publish(entry.rz.answerTopic, this.handshake.answer);
    } catch (e) {
      this.fail('handshake', e);
    }
  }

  // ---------- sender: scanned the QR code ----------

  async startSender(link) {
    this.role = 'sender';
    const pairing = typeof link === 'string' ? P.parseLink(link) : link;
    if (!pairing) throw new P.ClipError('bad-link');
    this.setState('connecting');
    this.later(() => { if (this.state === 'connecting') this.fail('timeout'); }, CONNECT_TIMEOUT_MS);
    const rz = await P.deriveRendezvous(pairing);
    const ecdh = await P.generateEcdh();
    const pc = this.createPeerConnection();
    this.attachChannel(pc.createDataChannel('clipit', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    await waitIceGathering(pc);
    const sid = crypto.randomUUID();
    const offer = await P.seal(rz.offerKey, { t: 'offer', sid, sdp: pc.localDescription.sdp, pub: P.b64url(ecdh.pub) }, rz.aad);

    try {
      this.relay = await new Relay(this.options.brokers).connect();
    } catch {
      this.fail('relay-unreachable');
      return;
    }
    if (this.state !== 'connecting') return;
    let answered = false;
    this.relay.subscribe(rz.answerTopic, async payload => {
      const msg = await P.unseal(rz.answerKey, payload, rz.aad);
      if (answered || !msg || msg.t !== 'answer' || msg.sid !== sid || typeof msg.sdp !== 'string') return;
      answered = true;
      try {
        this.keys = await P.deriveSession({
          privateKey: ecdh.privateKey, offerPub: ecdh.pub, answerPub: P.fromB64url(msg.pub),
          secret: pairing.secret, id: pairing.id, role: 'sender',
        });
        await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      } catch (e) {
        this.fail('handshake', e);
      }
    });
    // MQTT delivery is best-effort; repeat until the receiver answers.
    const send = () => {
      if (answered || this.state !== 'connecting') return;
      this.relay.publish(rz.offerTopic, offer);
      this.later(send, OFFER_RETRY_MS);
    };
    this.later(send, 300); // let the subscription settle first
  }

  // ---------- encrypted data channel ----------

  attachChannel(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    const onOpen = () => {
      if (this.codec) return;
      if (!this.keys) { this.fail('handshake', 'no keys'); return; }
      this.codec = new P.SecureCodec(this.keys.sendKey, this.keys.recvKey);
      this.sendJson({ t: 'hello', name: this.options.deviceName });
    };
    dc.addEventListener('open', onOpen);
    // A channel announced by the other side can already be open when it arrives.
    if (dc.readyState === 'open') queueMicrotask(onOpen);
    dc.addEventListener('message', e => {
      this.rx = this.rx.then(() => this.onFrame(e.data)).catch(err => this.fail('protocol', err));
    });
    dc.addEventListener('close', () => { if (this.state !== 'closed') this.close(false); });
  }

  async onFrame(data) {
    if (this.state === 'closed') return;
    const frame = P.decodeFrame(await this.codec.decrypt(data));
    if (frame.kind === 'chunk') return this.onChunk(frame.fileId, frame.data);
    const m = frame.value;
    switch (m.t) {
      case 'hello':
        this.peerName = String(m.name || '').slice(0, 60);
        this.relay?.close();
        this.relay = null;
        this.setState('ready');
        this.emit('ready', { safetyCode: this.keys.safetyCode, peerName: this.peerName });
        break;
      case 'text':
        this.emit('text', { text: String(m.text), secret: !!m.secret });
        break;
      case 'item':
        this.emit('item', { item: m.item });
        break;
      case 'file': {
        const size = Number(m.size);
        if (!Number.isSafeInteger(size) || size < 0 || this.incoming.has(m.fid)) throw new P.ClipError('bad-file');
        const f = { fid: m.fid, name: String(m.name || 'file').slice(0, 255), size, type: String(m.type || ''), received: 0, state: 'pending', direction: 'in' };
        this.incoming.set(m.fid, f);
        this.emit('file-offer', f);
        break;
      }
      case 'file-accept': this.streamFile(m.fid); break;
      case 'file-decline': this.updateOutgoing(m.fid, 'declined'); break;
      case 'file-cancel': {
        if (this.incoming.has(m.fid)) this.finishIncoming(this.incoming.get(m.fid), 'cancelled');
        else this.updateOutgoing(m.fid, 'cancelled');
        break;
      }
      case 'file-end': {
        const f = this.incoming.get(m.fid);
        if (f && f.state === 'receiving') this.finishIncoming(f, f.received === f.size ? 'done' : 'failed');
        break;
      }
      case 'bye':
        this.close(false);
        break;
      default:
        break; // ignore unknown messages from newer versions
    }
  }

  send(plain) {
    // Encrypt and send in call order so counters stay in sequence.
    const job = this.tx.then(async () => {
      if (this.dc?.readyState !== 'open') throw new P.ClipError('closed');
      this.dc.send(await this.codec.encrypt(plain));
    });
    this.tx = job.catch(() => {});
    return job;
  }

  sendJson(obj) {
    return this.send(P.encodeJson(obj));
  }

  sendText(text, { secret = false } = {}) {
    return this.sendJson({ t: 'text', text, secret });
  }

  sendItem(item) {
    return this.sendJson({ t: 'item', item });
  }

  // ---------- files ----------

  sendFile(file) {
    const fid = this.nextFileId++;
    const f = { fid, file, name: file.name, size: file.size, type: file.type, sent: 0, state: 'offered', direction: 'out' };
    this.outgoing.set(fid, f);
    this.emit('transfer', f);
    this.sendJson({ t: 'file', fid, name: file.name, size: file.size, type: file.type });
    return f;
  }

  updateOutgoing(fid, state) {
    const f = this.outgoing.get(fid);
    if (!f || f.state === 'done') return;
    f.state = state;
    this.emit('transfer', f);
  }

  waitForBuffer() {
    const dc = this.dc;
    if (dc.bufferedAmount <= HIGH_WATER) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => { dc.removeEventListener('bufferedamountlow', low); dc.removeEventListener('close', closed); };
      const low = () => { cleanup(); resolve(); };
      const closed = () => { cleanup(); reject(new P.ClipError('closed')); };
      dc.addEventListener('bufferedamountlow', low);
      dc.addEventListener('close', closed);
    });
  }

  async streamFile(fid) {
    const f = this.outgoing.get(fid);
    if (!f || f.state !== 'offered') return;
    f.state = 'sending';
    this.emit('transfer', f);
    try {
      let lastEmit = 0;
      let inFlight = [];
      // Read 1 MiB at a time, send 16 KiB frames, and keep a few encryptions
      // in flight instead of waiting for each one.
      for (let offset = 0; offset < f.size; offset += READ_SIZE) {
        if (f.state !== 'sending') return;
        const block = new Uint8Array(await f.file.slice(offset, offset + READ_SIZE).arrayBuffer());
        for (let i = 0; i < block.length; i += P.CHUNK_SIZE) {
          if (f.state !== 'sending') return;
          await this.waitForBuffer();
          const piece = block.subarray(i, i + P.CHUNK_SIZE);
          inFlight.push(this.send(P.encodeChunk(fid, piece)).then(() => { f.sent += piece.length; }));
          if (inFlight.length >= 16) { await Promise.all(inFlight); inFlight = []; }
        }
        if (Date.now() - lastEmit > 150) { lastEmit = Date.now(); this.emit('transfer', f); }
      }
      await Promise.all(inFlight);
      await this.sendJson({ t: 'file-end', fid });
      f.state = 'done';
      this.emit('transfer', f);
    } catch (e) {
      if (this.state !== 'closed') console.warn('ClipIt send failed', e);
      this.updateOutgoing(fid, 'failed');
    }
  }

  cancelFile(fid) {
    const out = this.outgoing.get(fid);
    if (out && (out.state === 'sending' || out.state === 'offered')) {
      this.updateOutgoing(fid, 'cancelled');
      this.sendJson({ t: 'file-cancel', fid }).catch(() => {});
      return;
    }
    const f = this.incoming.get(fid);
    if (f && (f.state === 'receiving' || f.state === 'pending')) {
      this.finishIncoming(f, 'cancelled');
      this.sendJson({ t: 'file-cancel', fid }).catch(() => {});
    }
  }

  /**
   * Accepts an incoming file. With a writable stream (File System Access API)
   * the data goes straight to disk; otherwise it is kept in memory as a Blob.
   */
  acceptFile(fid, writable = null) {
    const f = this.incoming.get(fid);
    if (!f || f.state !== 'pending') return;
    f.state = 'receiving';
    f.writable = writable;
    f.parts = writable ? null : [];
    f.write = Promise.resolve();
    f.lastEmit = 0;
    this.emit('transfer', f);
    this.sendJson({ t: 'file-accept', fid });
  }

  declineFile(fid) {
    const f = this.incoming.get(fid);
    if (!f || f.state !== 'pending') return;
    f.state = 'declined';
    this.emit('transfer', f);
    this.sendJson({ t: 'file-decline', fid });
  }

  onChunk(fid, data) {
    const f = this.incoming.get(fid);
    if (!f || f.state !== 'receiving') return; // e.g. cancelled while chunks were in flight
    f.received += data.length;
    if (f.received > f.size) { this.finishIncoming(f, 'failed'); return; }
    if (f.writable) {
      const copy = data.slice();
      f.write = f.write.then(() => f.writable.write(copy));
    } else {
      f.parts.push(data);
    }
    if (Date.now() - f.lastEmit > 150) { f.lastEmit = Date.now(); this.emit('transfer', f); }
  }

  async finishIncoming(f, state) {
    if (f.state !== 'receiving' && f.state !== 'pending') return;
    f.state = state === 'done' ? 'saving' : state;
    try {
      if (f.writable) {
        await f.write;
        if (state === 'done') await f.writable.close(); else await f.writable.abort?.();
      } else if (state === 'done') {
        f.blob = new Blob(f.parts, { type: f.type || 'application/octet-stream' });
      }
      f.parts = null;
      f.state = state;
    } catch (e) {
      console.warn('ClipIt save failed', e);
      f.state = 'failed';
    }
    this.emit('transfer', f);
  }

  // ---------- teardown ----------

  close(notifyPeer = true) {
    if (this.state === 'closed') return;
    if (notifyPeer && this.state === 'ready') this.sendJson({ t: 'bye' }).catch(() => {});
    const wasReady = this.state === 'ready';
    this.state = 'closed';
    clearInterval(this.rotation);
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    for (const f of this.incoming.values()) {
      if (f.state === 'receiving' || f.state === 'pending') {
        f.state = 'cancelled';
        f.writable?.abort?.().catch?.(() => {});
        f.parts = null;
      }
    }
    for (const f of this.outgoing.values()) if (f.state === 'sending' || f.state === 'offered') f.state = 'cancelled';
    this.relay?.close();
    this.relay = null;
    // Give a pending "bye" a moment to leave before tearing the channel down.
    setTimeout(() => { try { this.dc?.close(); this.pc?.close(); } catch { /* already closed */ } }, notifyPeer ? 300 : 0);
    this.keys = null;
    this.codec = null;
    this.emit('state', { state: 'closed', wasReady });
  }
}
