import { setRetryLimit, wipeAll } from './auth.js';
import { exportEncryptedQRBackup, importEncryptedQRBackup } from './backup.js';

document.addEventListener('DOMContentLoaded', () => {
  const retryInput = document.getElementById('pin-retry-limit');
  const wipeBtn = document.getElementById('wipe-data-btn');
  const exportBtn = document.getElementById('export-backup-btn');
  const importBtn = document.getElementById('import-backup-btn');

  retryInput.addEventListener('change', () => {
    const value = parseInt(retryInput.value);
    if (!isNaN(value) && value > 0) {
      setRetryLimit(value);
      alert(`Retry limit set to ${value}`);
    }
  });

  wipeBtn.addEventListener('click', () => {
    if (confirm("Are you sure you want to wipe all data? This cannot be undone.")) {
      wipeAll();
    }
  });

  exportBtn.addEventListener('click', () => {
    exportEncryptedQRBackup();
  });

  importBtn.addEventListener('click', () => {
    importEncryptedQRBackup();
  });

  // Language switch handled in main.js already
});
