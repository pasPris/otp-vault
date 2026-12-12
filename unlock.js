// unlock.js

import {
  validatePin,
  isBiometricEnabled,
  verifyBiometric,
  captureFaceTemplate,
  enableBiometric,
  loadFaceModels
} from './auth.js';

const pinInput = document.getElementById('pin-input');
const pinSubmitBtn = document.getElementById('pin-submit-btn');
const unlockMessage = document.getElementById('unlock-message');

const biometricToggle = document.getElementById('biometric-toggle');
const biometricBtn = document.getElementById('biometric-btn');
const biometricVideo = document.getElementById('biometric-video');

const unlockScreen = document.getElementById('unlock-screen');
const mainApp = document.getElementById('main-app');

// Load face-api models early
loadFaceModels();

pinSubmitBtn.addEventListener('click', async () => {
  const pin = pinInput.value.trim();
  if (!pin) return;

  const result = await validatePin(pin);
  if (result === true) {
    proceedToApp();
  } else if (result === 'locked') {
    showMessage('Too many failed attempts. App locked.');
  } else {
    showMessage('Invalid PIN. Try again.');
  }
});

pinInput.addEventListener('keyup', e => {
  if (e.key === 'Enter') {
    pinSubmitBtn.click();
  }
});

biometricToggle.addEventListener('change', async e => {
  if (e.target.checked) {
    biometricVideo.classList.remove('hidden');
    await enableBiometricFromCamera();
  } else {
    biometricVideo.classList.add('hidden');
  }
});

async function enableBiometricFromCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    biometricVideo.srcObject = stream;

    biometricVideo.onloadedmetadata = async () => {
      biometricVideo.play();
      try {
        const template = await captureFaceTemplate(biometricVideo);
        await enableBiometric(template);
        showMessage('Biometric template saved.');
      } catch (err) {
        console.error(err);
        showMessage('Failed to save face template.');
      } finally {
        stopCamera();
      }
    };
  } catch (err) {
    showMessage('Camera access denied.');
  }
}

biometricBtn.addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    biometricVideo.srcObject = stream;
    biometricVideo.classList.remove('hidden');

    biometricVideo.onloadedmetadata = async () => {
      biometricVideo.play();
      try {
        const success = await verifyBiometric(biometricVideo);
        if (success) {
          showMessage('Face recognized!');
          proceedToApp();
        } else {
          showMessage('Face not recognized.');
        }
      } catch (err) {
        showMessage('Biometric verification failed.');
        console.error(err);
      } finally {
        stopCamera();
      }
    };
  } catch (err) {
    console.error(err);
    showMessage('Camera access denied.');
  }
});

function stopCamera() {
  const stream = biometricVideo.srcObject;
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
    biometricVideo.srcObject = null;
  }
  biometricVideo.classList.add('hidden');
}

function showMessage(text) {
  unlockMessage.textContent = text;
}

function proceedToApp() {
  unlockScreen.classList.add('hidden');
  mainApp.classList.remove('hidden');
}

// Check if biometric should be shown
window.addEventListener('DOMContentLoaded', async () => {
  if (await isBiometricEnabled()) {
    biometricBtn.classList.remove('hidden');
  }
});
