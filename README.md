# OTP Vault

An offline authenticator (TOTP/HOTP 2FA codes) and password vault in one
installable web app. Everything is encrypted on your device; nothing is ever
sent anywhere. No build step, no CDN, no third-party code except the bundled
QR decoder ([jsQR](https://github.com/cozmo/jsQR), Apache-2.0).

## Run it locally

```
node scripts/serve.mjs
```

Then open <http://localhost:8787/>. Run the tests with `node --test tests/`.

## Put it on your phone

Browsers only allow the crypto, camera, passkeys and offline mode on **HTTPS**
(or `localhost`). Host this folder on any static HTTPS host and open it on
your phone:

- **GitHub Pages**: push the folder to a repository, then Settings → Pages →
  deploy from branch.
- **Cloudflare Pages / Netlify**: drag and drop the folder.

Then use **Add to Home Screen** (iOS Safari) or **Install app** (Chrome/Edge).
The app works fully offline after the first visit. The data stays in the
browser of that device: each device has its own vault. Use the encrypted
backup to copy it to another device.

> **iPhone/iPad:** Safari may delete website data that hasn't been used for
> 7 days *unless the app is added to the Home Screen*. Install it, and keep a
> recent encrypted backup anyway.

## Moving in from other apps

| From | How |
| --- | --- |
| Google Authenticator | ⋮ → Transfer accounts → Export. Scan the QR code (or a screenshot of it) in **Codes → Add**. |
| Aegis | Settings → Import & Export → Export, **unencrypted** JSON, then **Settings → Import** here. Delete the file afterwards. |
| 2FAS | Settings → 2FAS Backup → Export, **without** a password, then **Settings → Import**. |
| Any app that shows `otpauth://` links or QR codes | Scan, paste the link, or type the setup key. |
| Chrome / Edge / Firefox / Bitwarden / 1Password passwords | Export to CSV, then **Settings → Import**. Bitwarden's `login_totp` column becomes 2FA accounts too. |

## Security model

```
master password ──PBKDF2-SHA256, 600 000 rounds, random salt──► KEK ─┐
                                                                     ├─ AES-GCM wrap ─► data key (random 256-bit)
passkey PRF secret ──HKDF-SHA256────────────────────────────────► KEK'┘
data key ──AES-256-GCM──► the whole vault (2FA secrets, passwords, settings)
```

- Only ciphertext and the wrapped data key are stored (IndexedDB). A wrong
  password fails AES-GCM authentication; there is no password hash to attack
  separately.
- **Passkey / biometric unlock** uses the WebAuthn PRF extension. Windows Hello,
  Touch ID/Face ID, Android screen lock or a security key returns a secret only
  after verifying you, and that secret unwraps the data key. No face or
  fingerprint data is ever stored by the app. Supported by recent Chrome, Edge
  and Safari (iOS/macOS 18+). The master password always keeps working.
- Locks after inactivity (configurable). On lock, keys and decrypted data are
  dropped from memory.
- Clipboard is cleared after copying (configurable, best-effort: browsers only
  allow it while the app is focused).
- Strict Content-Security-Policy: only the app's own files can run; no inline
  scripts, no network access other than its own origin.
- **There is no recovery.** Forget the master password and the data is gone.
  Keep an encrypted backup (Settings → Encrypted backup) somewhere off the
  device.

## Files

| Path | Role |
| --- | --- |
| `index.html`, `css/app.css` | Page shell and styles |
| `js/app.js` | UI: screens, codes, passwords, settings, dialogs |
| `js/vault.js` | Create/unlock/lock/save, passkeys, backups |
| `js/crypto.js` | WebCrypto key derivation, wrapping, encryption |
| `js/store.js` | IndexedDB key/value storage |
| `js/otp.js` | HOTP/TOTP, `otpauth://` and Google Authenticator export parsing |
| `js/importers.js` | Aegis, 2FAS, CSV import and CSV export |
| `js/model.js` | Password entries and the password generator |
| `js/qr.js` | QR scanning from camera or image |
| `js/i18n.js` | English and French text |
| `sw.js`, `manifest.webmanifest`, `icons/` | Offline support and installability (bump `VERSION` in `sw.js` when you change files) |
| `scripts/` | Local server and icon generator |
| `tests/` | RFC 4226/6238 test vectors, import formats, crypto |
