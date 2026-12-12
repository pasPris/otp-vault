// auth.js

import { openDB } from './db.js';
import * as faceapi from 'face-api.js';

// Keys
const PIN_KEY = 'secureauth_pin';
const RETRIES_KEY = 'secureauth_retries';
const LIMIT_KEY = 'secureauth_limit';
const BIOMETRIC_ENABLED_KEY = 'biometric_enabled';

// Load face-api.js models (once)
let modelsLoaded = false;
export async function loadFaceModels() {
  if (modelsLoaded) return;
  await Promise.all([
    faceapi.nets.tinyFaceDetector.load('/models'),
    faceapi.nets.faceRecognitionNet.load('/models'),
    faceapi.nets.faceLandmark68Net.load('/models')
  ]);
  modelsLoaded = true;
}

// ========== PIN MANAGEMENT ==========

export async function setPin(pin) {
  const db = await openDB();
  const hash = await hashString(pin);
  await db.set(PIN_KEY, hash);
  await db.set(RETRIES_KEY, 0);
}

export async function validatePin(pin) {
  const db = await openDB();
  const hash = await db.get(PIN_KEY);
  if (!hash) return false;

  const limit = await getRetryLimit();
  const retries = (await db.get(RETRIES_KEY)) || 0;

  if (retries >= limit) {
    return 'locked';
  }

  const pinHash = await hashString(pin);
  if (pinHash === hash) {
    await db.set(RETRIES_KEY, 0);
    return true;
  } else {
    await db.set(RETRIES_KEY, retries + 1);
    return false;
  }
}

async function hashString(str) {
  const buffer = new TextEncoder().encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ========== RETRY LIMIT ==========

export async function setRetryLimit(limit) {
  const db = await openDB();
  await db.set(LIMIT_KEY, limit);
}

export async function getRetryLimit() {
  const db = await openDB();
  return (await db.get(LIMIT_KEY)) || 5; // Default to 5 retries
}

// ========== BIOMETRIC FACE UNLOCK ==========

export async function enableBiometric(imageData) {
  const db = await openDB();
  await db.set(BIOMETRIC_ENABLED_KEY, true);
  await db.set('face_template', imageData);
}

export async function disableBiometric() {
  const db = await openDB();
  await db.set(BIOMETRIC_ENABLED_KEY, false);
}

export async function isBiometricEnabled() {
  const db = await openDB();
  return (await db.get(BIOMETRIC_ENABLED_KEY)) === true;
}

export async function captureFaceTemplate(videoElement) {
  await loadFaceModels();
  const detection = await faceapi
    .detectSingleFace(videoElement, new faceapi.TinyFaceDetectorOptions())
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!detection) throw new Error('No face detected');
  return Array.from(detection.descriptor);
}

export async function verifyBiometric(videoElement) {
  await loadFaceModels();
  const db = await openDB();
  const storedTemplate = await db.get('face_template');
  if (!storedTemplate) throw new Error('No template saved');

  const current = await faceapi
    .detectSingleFace(videoElement, new faceapi.TinyFaceDetectorOptions())
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!current) return false;

  const distance = faceapi.euclideanDistance(
    current.descriptor,
    new Float32Array(storedTemplate)
  );

  // Threshold: lower = more strict
  return distance < 0.5;
}

// ========== WIPE FUNCTION ==========

export async function wipeAll() {
  const db = await openDB();
  await db.clear(); // Wipes all secureauth data (PIN, templates, entries)
  localStorage.clear();
  location.reload();
}
