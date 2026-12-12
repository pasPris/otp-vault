// backup.js
import { encrypt, decrypt } from './crypto.js';
import { deriveKey } from './crypto.js';
import { launchScanner } from './scanner.js';
import { addEntry } from './db.js';

export async function exportEncryptedQRBackup() {
  const password = prompt("Enter backup password:");
  if (!password) return alert("Cancelled");
  const key = await deriveKey(password);

  const entries = await (await import('./db.js')).getEntries();
  const plain = JSON.stringify(entries);
  const encrypted = await encrypt(plain, key);
  const payload = btoa(JSON.stringify(encrypted));

  // Generate QR code from payload
  const qrUrl = await QRCode.toDataURL(payload);

  const modal = document.getElementById('modals');
  modal.innerHTML = `
    <div class="fixed inset-0 z-50 bg-black bg-opacity-50 flex flex-col items-center justify-center p-4">
      <div class="bg-white dark:bg-gray-800 p-6 rounded-lg shadow-lg">
        <h2 class="text-xl mb-4">Backup QR</h2>
        <img src="${qrUrl}" alt="Encrypted QR Backup" class="max-w-xs" />
        <button id="close-backup" class="mt-4 bg-gray-700 hover:bg-gray-800 text-white px-4 py-2 rounded">Close</button>
      </div>
    </div>
  `;

  document.getElementById('close-backup').onclick = () => {
    modal.innerHTML = "";
  };
}

export async function importEncryptedQRBackup() {
  launchScanner(async qrString => {
    if (!qrString) {
      alert("No QR code scanned");
      return;
    }
    try {
      const encrypted = JSON.parse(atob(qrString));
      const password = prompt("Enter backup password:");
      if (!password) throw new Error("No password");
      const key = await deriveKey(password);
      const plain = await decrypt(encrypted, key);
      const entries = JSON.parse(plain);

      for (let e of entries) {
        await addEntry(e);
      }
      alert("Backup imported.");
      window.location.reload();
    } catch (err) {
      console.error("Backup import error:", err);
      alert("Failed to import: " + err.message);
    }
  });
}
