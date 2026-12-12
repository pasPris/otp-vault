// scanner.js
export function launchScanner(onResult) {
  const app = document.getElementById('modals');
  app.innerHTML = `
    <div class="fixed inset-0 z-50 bg-black bg-opacity-50 flex flex-col items-center justify-center p-4">
      <div id="qr-reader" class="w-full max-w-md bg-white dark:bg-gray-800 p-4 rounded-lg shadow"></div>
      <button id="cancel-scan" class="mt-4 bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded">Cancel</button>
    </div>
  `;

  const html5QrCode = new Html5Qrcode("qr-reader");
  const config = { fps: 10, qrbox: 250 };
  html5QrCode.start(
    { facingMode: "environment" },
    config,
    qrCodeMessage => {
      html5QrCode.stop().then(() => {
        onResult(qrCodeMessage);
      }).catch(err => {
        console.error("Error stopping QR scanner:", err);
      });
    },
    err => {
      // scanning error — you can ignore or display
      console.warn("QR scan error:", err);
    }
  ).catch(err => {
    console.error("QR start failure:", err);
  });

  document.getElementById('cancel-scan').onclick = () => {
    html5QrCode.stop().then(() => {
      clearModal();
      onResult(null);
    });
  };

  function clearModal() {
    app.innerHTML = "";
  }
}
