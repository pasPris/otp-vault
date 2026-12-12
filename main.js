import { loadLanguage, t, switchLanguage } from './i18n.js';

document.addEventListener('DOMContentLoaded', async () => {
  // Load default or preferred language
  const lang = localStorage.getItem('language') || navigator.language.slice(0, 2);
  await loadLanguage(lang);
  applyTranslations();

  // Default section
  showSection('otp');
});

window.showSection = function (section) {
  const sections = ['otp', 'vault', 'settings'];
  sections.forEach(id => {
    const el = document.getElementById(`${id}-section`);
    if (el) el.classList.add('hidden');
  });
  const target = document.getElementById(`${section}-section`);
  if (target) target.classList.remove('hidden');
};

function applyTranslations() {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    el.textContent = t(key);
  });
}

// Language switch buttons
document.addEventListener('click', async e => {
  if (e.target.matches('[data-lang]')) {
    const lang = e.target.getAttribute('data-lang');
    await switchLanguage(lang);
    applyTranslations();
  }
});
