// Password entries and the password generator.

export function makeEntry({ title = '', username = '', password = '', url = '', notes = '' } = {}) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    title: String(title).trim() || hostOf(url) || String(username).trim() || 'Untitled',
    username: String(username),
    password: String(password),
    url: String(url).trim(),
    notes: String(notes),
    createdAt: now,
    updatedAt: now,
  };
}

export function hostOf(url) {
  if (!url) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Only http(s) links are ever opened. */
export function safeHref(url) {
  if (!url) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

const SETS = {
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  symbols: '!@#$%^&*()-_=+[]{};:,.?/~',
};

function randomIndex(n) {
  // Rejection sampling: no modulo bias.
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

export function generatePassword({ length = 20, lower = true, upper = true, digits = true, symbols = true } = {}) {
  const chosen = Object.entries({ lower, upper, digits, symbols }).filter(([, on]) => on).map(([k]) => SETS[k]);
  if (!chosen.length) chosen.push(SETS.lower);
  const len = Math.max(Math.min(length, 128), chosen.length);
  const all = chosen.join('');
  for (;;) {
    let pw = '';
    for (let i = 0; i < len; i++) pw += all[randomIndex(all.length)];
    if (chosen.every(set => [...pw].some(ch => set.includes(ch)))) return pw;
  }
}
