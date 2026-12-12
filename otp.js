import { addEntry, getEntries } from './db.js';
import { authenticator } from 'https://cdn.skypack.dev/otplib';

const otpContainer = document.getElementById('otp-content');
const addOtpBtn = document.getElementById('add-otp-btn');

export async function renderOtpTokens() {
  const tokens = await getEntries();
  const otpTokens = tokens.filter(t => t.type === 'otp');

  otpContainer.innerHTML = '';
  otpTokens.forEach(token => {
    const timeLeft = 30 - Math.floor(Date.now() / 1000) % 30;
    const code = authenticator.generate(token.secret);

    const el = document.createElement('div');
    el.className = 'bg-white dark:bg-gray-700 p-4 rounded shadow mb-4 flex justify-between items-center';
    el.innerHTML = `
      <div>
        <h3 class="text-lg font-bold">${token.label}</h3>
        <p class="text-xl font-mono">${code}</p>
        <p class="text-sm text-gray-500">${timeLeft}s left</p>
      </div>
    `;
    otpContainer.appendChild(el);
  });
}

// Refresh OTP codes every 1s
setInterval(renderOtpTokens, 1000);

// Example manual token addition
addOtpBtn.addEventListener('click', async () => {
  const label = prompt('Label (e.g. GitHub)');
  const secret = prompt('Secret Key (Base32)');
  if (!label || !secret) return;

  const entry = {
    type: 'otp',
    label,
    secret,
    createdAt: Date.now()
  };
  await addEntry(entry);
  await renderOtpTokens();
});

window.addEventListener('load', () => {
  renderOtpTokens();
});
