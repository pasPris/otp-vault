// ClipIt preferences. Not secret, and ClipIt works while the vault is locked,
// so they live in localStorage rather than in the encrypted vault.

import { DEFAULT_BROKERS } from './relay.js';

const KEY = 'otp-vault.clipit';

export const DEFAULT_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export const DEFAULTS = Object.freeze({
  refreshSeconds: 10,
  expireMinutes: 2, // exchanged texts, items and in-memory files disappear after this; 0 = at disconnect
  deviceName: '',
  brokers: DEFAULT_BROKERS,
  iceServers: DEFAULT_ICE,
});

export function guessDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux PC';
  return 'Device';
}

export function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { /* ignore */ }
  const s = { ...DEFAULTS, ...saved };
  s.refreshSeconds = Math.min(300, Math.max(5, Number(s.refreshSeconds) || DEFAULTS.refreshSeconds));
  if (!Array.isArray(s.brokers) || !s.brokers.length) s.brokers = DEFAULT_BROKERS;
  if (!Array.isArray(s.iceServers)) s.iceServers = DEFAULT_ICE;
  return s;
}

export function saveSettings(s) {
  localStorage.setItem(KEY, JSON.stringify({
    refreshSeconds: s.refreshSeconds,
    deviceName: s.deviceName,
    brokers: s.brokers,
    iceServers: s.iceServers,
  }));
}
