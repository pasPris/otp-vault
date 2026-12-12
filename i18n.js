let translations = {};
let currentLang = 'en';

export async function loadLanguage(lang = 'en') {
  try {
    const response = await fetch(`strings.${lang}.json`);
    translations = await response.json();
    currentLang = lang;
    localStorage.setItem('language', lang);
  } catch (e) {
    console.error(`Failed to load language file for "${lang}"`, e);
  }
}

export function switchLanguage(lang) {
  return loadLanguage(lang);
}

export function t(key) {
  return translations[key] || key;
}
