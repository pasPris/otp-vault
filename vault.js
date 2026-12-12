import { addEntry, getEntries } from './db.js';

const vaultList = document.getElementById('vault-list');
const addVaultBtn = document.getElementById('add-vault-btn');
const vaultSearch = document.getElementById('vault-search');

let allVaultEntries = [];

async function renderVault(filter = '') {
  vaultList.innerHTML = '';
  const filtered = allVaultEntries.filter(entry =>
    entry.title.toLowerCase().includes(filter.toLowerCase())
  );

  filtered.forEach(entry => {
    const el = document.createElement('div');
    el.className = 'bg-white dark:bg-gray-700 p-4 rounded shadow';

    el.innerHTML = `
      <h3 class="text-lg font-bold">${entry.title}</h3>
      <p class="text-sm">${entry.username}</p>
      <p class="text-sm font-mono">${entry.password}</p>
    `;
    vaultList.appendChild(el);
  });
}

async function loadVaultEntries() {
  const entries = await getEntries();
  allVaultEntries = entries.filter(e => e.type === 'vault');
  renderVault();
}

// Add entry via prompt (can be upgraded to modal later)
addVaultBtn.addEventListener('click', async () => {
  const title = prompt('Title');
  const username = prompt('Username');
  const password = prompt('Password');
  if (!title || !username || !password) return;

  const entry = {
    type: 'vault',
    title,
    username,
    password,
    createdAt: Date.now()
  };
  await addEntry(entry);
  await loadVaultEntries();
});

vaultSearch.addEventListener('input', e => {
  renderVault(e.target.value);
});

window.addEventListener('load', () => {
  loadVaultEntries();
});
