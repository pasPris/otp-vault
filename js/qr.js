// QR code reading from the camera or from an image (file, screenshot, paste).
// Uses the native BarcodeDetector where it exists, otherwise the bundled jsQR.

let jsQrPromise = null;
function loadJsQr() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  if (!jsQrPromise) {
    jsQrPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/jsQR.js';
      s.onload = () => resolve(window.jsQR);
      s.onerror = () => { jsQrPromise = null; reject(new Error('Could not load the QR decoder')); };
      document.head.append(s);
    });
  }
  return jsQrPromise;
}

let detectorPromise = null;
function nativeDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      if (!('BarcodeDetector' in window)) return null;
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        return formats.includes('qr_code') ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
      } catch {
        return null;
      }
    })();
  }
  return detectorPromise;
}

export const cameraAvailable = () => !!navigator.mediaDevices?.getUserMedia;

export async function scanImage(blob) {
  const bmp = await createImageBitmap(blob);
  try {
    const detector = await nativeDetector();
    if (detector) {
      try {
        const codes = await detector.detect(bmp);
        if (codes.length) return codes[0].rawValue;
      } catch { /* fall through to jsQR */ }
    }
    const jsQR = await loadJsQr();
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    // A white margin helps with screenshots cropped tight around the code.
    const m = Math.round(Math.max(w, h) * 0.08);
    const canvas = document.createElement('canvas');
    canvas.width = w + 2 * m;
    canvas.height = h + 2 * m;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, m, m, w, h);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })?.data || null;
  } finally {
    bmp.close?.();
  }
}

/**
 * Starts scanning; calls onResult(text) once. Returns a stop() function.
 * accept(text) may return false to keep scanning (a key in several codes).
 */
export async function startCameraScan(video, onResult, accept = () => true) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
  let stopped = false;
  let timer = null;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    stream.getTracks().forEach(tr => tr.stop());
    video.srcObject = null;
  };
  try {
    video.muted = true;
    video.setAttribute('playsinline', '');
    video.srcObject = stream;
    await video.play();
  } catch (e) {
    stop();
    throw e;
  }
  const detector = await nativeDetector();
  const jsQR = detector ? null : await loadJsQr();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const tick = async () => {
    if (stopped) return;
    let text = null;
    if (video.readyState >= 2 && video.videoWidth) {
      try {
        if (detector) {
          const codes = await detector.detect(video);
          text = codes[0]?.rawValue || null;
        } else {
          const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          text = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data || null;
        }
      } catch { /* keep scanning */ }
    }
    if (stopped) return;
    if (text && accept(text)) {
      stop();
      onResult(text);
      return;
    }
    timer = setTimeout(tick, 150);
  };
  tick();
  return stop;
}

// ---------- drawing ----------

let qrLibPromise = null;
export function loadQrLib() {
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

/** Draws a QR code (after loadQrLib) and returns its version. version 0 = smallest that fits. */
export function drawQr(canvas, text, { mode = 'Byte', level = 'M', version = 0 } = {}) {
  const qr = window.qrcode(version, level);
  qr.addData(text, mode);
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
  return (n - 17) / 4;
}
