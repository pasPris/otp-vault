// Rendezvous relay: a minimal MQTT 3.1.1 client over WebSocket, connected to
// several public brokers at once for redundancy. It is only used for the few
// encrypted handshake messages; no data goes through it once devices connect.

const te = new TextEncoder();

export const DEFAULT_BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];

function remainingLength(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n) b |= 128;
    out.push(b);
  } while (n);
  return out;
}

function str(s) {
  const b = te.encode(s);
  return [b.length >> 8, b.length & 255, ...b];
}

function packet(header, body) {
  const len = remainingLength(body.length);
  const out = new Uint8Array(1 + len.length + body.length);
  out[0] = header;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}

class Broker {
  constructor(url, onMessage) {
    this.url = url;
    this.onMessage = onMessage;
    this.topics = new Set();
    this.packetId = 1;
    this.closed = false;
    this.ready = false;
    this.buffer = new Uint8Array(0);
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(this.url, 'mqtt');
      } catch (e) {
        reject(e);
        return;
      }
      this.ws = ws;
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => { reject(new Error(`timeout ${this.url}`)); this.close(); }, timeoutMs);
      ws.onopen = () => {
        const clientId = `clipit-${crypto.randomUUID().slice(0, 18)}`;
        ws.send(packet(0x10, [...str('MQTT'), 4, 0x02, 0, 60, ...str(clientId)]));
      };
      ws.onmessage = e => {
        this.feed(new Uint8Array(e.data), () => {
          clearTimeout(timer);
          this.ready = true;
          this.ping = setInterval(() => this.send(new Uint8Array([0xc0, 0])), 30000);
          for (const tpc of this.topics) this.sendSubscribe(tpc);
          resolve(this);
        });
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error(`error ${this.url}`)); };
      ws.onclose = () => { this.ready = false; clearInterval(this.ping); };
    });
  }

  /** WebSocket frames may hold several MQTT packets, or part of one. */
  feed(bytes, onConnack) {
    const b = new Uint8Array(this.buffer.length + bytes.length);
    b.set(this.buffer);
    b.set(bytes, this.buffer.length);
    let pos = 0;
    while (pos < b.length) {
      let i = pos + 1;
      let len = 0;
      let mul = 1;
      let d;
      do {
        if (i >= b.length) { this.buffer = b.slice(pos); return; }
        d = b[i++];
        len += (d & 127) * mul;
        mul *= 128;
      } while (d & 128);
      if (i + len > b.length) { this.buffer = b.slice(pos); return; }
      const type = b[pos] >> 4;
      const body = b.subarray(i, i + len);
      if (type === 2) {
        if (body[1] === 0) onConnack();
      } else if (type === 3) {
        const qos = (b[pos] >> 1) & 3;
        const tl = (body[0] << 8) | body[1];
        const topic = new TextDecoder().decode(body.subarray(2, 2 + tl));
        const payload = body.slice(2 + tl + (qos ? 2 : 0));
        if (this.topics.has(topic)) this.onMessage(topic, payload);
      }
      pos = i + len;
    }
    this.buffer = new Uint8Array(0);
  }

  send(bytes) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(bytes);
  }

  sendSubscribe(topic) {
    const id = this.packetId++ & 0xffff || 1;
    this.send(packet(0x82, [id >> 8, id & 255, ...str(topic), 0]));
  }

  subscribe(topic) {
    this.topics.add(topic);
    if (this.ready) this.sendSubscribe(topic);
  }

  unsubscribe(topic) {
    if (!this.topics.delete(topic) || !this.ready) return;
    const id = this.packetId++ & 0xffff || 1;
    this.send(packet(0xa2, [id >> 8, id & 255, ...str(topic)]));
  }

  publish(topic, payload) {
    this.send(packet(0x30, [...str(topic), ...payload]));
  }

  close() {
    this.closed = true;
    clearInterval(this.ping);
    try {
      this.send(new Uint8Array([0xe0, 0]));
      this.ws?.close();
    } catch { /* already closed */ }
  }
}

/** Connects to all brokers; resolves as soon as one is ready, the others join when they can. */
export class Relay {
  constructor(urls = DEFAULT_BROKERS) {
    this.urls = urls;
    this.handlers = new Map();
    this.seen = new Set();
    this.brokers = [];
  }

  async connect() {
    const onMessage = (topic, payload) => {
      // The same message arrives once per broker: keep the first copy.
      const key = `${topic}|${payload.length}|${payload.subarray(0, 64).join(',')}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
      if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-200));
      this.handlers.get(topic)?.(payload);
    };
    this.brokers = this.urls.map(u => new Broker(u, onMessage));
    const attempts = this.brokers.map(b => b.connect());
    try {
      await Promise.any(attempts);
    } catch {
      this.close();
      throw new Error('relay-unreachable');
    }
    attempts.forEach(p => p.catch(() => {}));
    return this;
  }

  subscribe(topic, handler) {
    this.handlers.set(topic, handler);
    for (const b of this.brokers) b.subscribe(topic);
  }

  unsubscribe(topic) {
    this.handlers.delete(topic);
    for (const b of this.brokers) b.unsubscribe(topic);
  }

  publish(topic, payload) {
    for (const b of this.brokers) if (b.ready) b.publish(topic, payload);
  }

  close() {
    for (const b of this.brokers) b.close();
    this.handlers.clear();
  }
}
