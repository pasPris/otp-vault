# OTP Vault

An offline authenticator (TOTP/HOTP 2FA codes) and password vault in one
installable web app. Everything is encrypted on your device; nothing is ever
sent anywhere unless you send it. No build step, no CDN; the few third-party
libraries are bundled in `vendor/`.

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

## ClipIt: send between two devices

ClipIt sends text, passwords, 2FA accounts and files of any size between two
devices, directly and end-to-end encrypted. Open it from the ⇄ button in the
header, or from the lock or setup screen (it works without unlocking).

1. **Receive mode** (*Show QR code*): the device shows a QR code. It changes
   every 10 seconds (configurable in ClipIt settings, 5–300 s) and is only good
   for one connection.
2. **Send mode** (*Scan QR code*): the other device scans it with ClipIt's
   camera, a photo of it, or a pasted link. A phone's own camera app works too:
   the code is a link that opens the app straight into ClipIt.
   If a connection attempt fails (network, timeout), both devices try again on
   their own, each time with a new one-time code that both derive from the
   previous one, so nobody has to scan again. This continues until they connect
   or you press Cancel.
3. Both screens show the same **6-digit safety code**. After that, both sides can
   send in both directions: text (optionally hidden on the other screen),
   items from the vault (the other side can *Save to vault*), and files
   (the receiver accepts or declines each one; very large files are written
   straight to disk where the browser allows it).

Protections against prying eyes and a borrowed unlocked device:

- Text is sent **hidden** by default (untick to send plain text). A hidden text
  is revealed for 5 seconds at a time, then hides again.
- Passwords and 2FA accounts sent from the vault are **never displayed** on the
  other device: they can only be saved into its vault.
- Sending a vault item asks for the **master password** (or passkey) first.
- Exchanged texts, items and received files kept in memory **disappear after
  2 minutes** on both screens (ClipIt settings: 1, 2, 5, 15 min or at
  disconnect). What you saved to the vault or to disk is kept.

How it is secured:

```
QR code = app link + one-time id + 256-bit secret (never leaves the two devices)
secret ──HKDF──► relay topics + keys that seal the WebRTC offer/answer (AES-GCM)
offer/answer carry ephemeral ECDH P-256 keys and the DTLS fingerprints
ECDH ──HKDF (salted with the QR secret)──► per-direction AES-256-GCM keys
data channel: DTLS (WebRTC) + AES-GCM with counters (replay/reorder rejected)
```

- Data goes **peer-to-peer** over a WebRTC data channel. Nothing is stored on a
  server.
- To find each other, the two devices exchange two small **sealed** messages
  through public MQTT relays (`broker.emqx.io`, `broker.hivemq.com`, both used
  at once; changeable in ClipIt settings). The relays only ever see ciphertext
  they cannot open or forge, so they cannot read anything or slip in between.
  Someone who did not scan the QR code cannot connect.
- STUN servers (Google, Cloudflare) only tell each device its public address.
  There is **no TURN relay by default**, so two devices behind strict NATs
  (some mobile carriers, corporate networks) may fail to connect. Being on the
  same Wi-Fi always works. You can add your own TURN server in ClipIt settings.

## Keys: encrypt and sign

The **Keys** tab creates public/private key pairs, keeps other people's public
keys as contacts, and uses them to encrypt and sign text or files (up to
200 MB). You choose the type of each key:

| Type | Encryption | Signature | Public key QR |
| --- | --- | --- | --- |
| **Hybrid** (default) | X25519 + ML-KEM-768 (X-Wing) | Ed25519 | 4 parts |
| **Classical** | X25519 | Ed25519 | 1 code |
| **Post-quantum** | ML-KEM-768 | ML-DSA-65 | 8 parts |

- **Private keys** live in the vault, encrypted like everything else, and are
  part of its backups. They are never displayed. Exporting one asks for the
  master password and gives a password-protected file (restore it with
  *Settings → Import*).
- **Public keys** can be shared by ClipIt, QR code, copy or file. Larger keys are
  shown as several QR codes in turn; the other device collects them all
  (*Keys → Add contact*), in any order.
- **Compare the fingerprint** with the other person, in person or on a call, then
  tick the box on the contact. Until then, messages are marked as not verified.
- Every encrypted message is also signed. If any recipient (yourself included)
  has a classical key, the app says the message is not quantum-resistant.

How a message is built: a random AES-256-GCM key encrypts the signed content;
that key is wrapped for each recipient through their key type. The message
shows the number of recipients and their key types, not who they are. The
signer's name is inside the encryption.

Limits to know about:

- The post-quantum code is
  [noble-post-quantum](https://github.com/paulmillr/noble-post-quantum). It has
  had **no independent security audit**, and JavaScript cannot guarantee
  constant-time execution. Classical keys use the browser's own crypto only.
- Hybrid keys protect the *secrecy* of messages against quantum computers; their
  signatures are classical.
- No forward secrecy: whoever gets a private key can read old messages sent to it.
- The format is this app's own; it does not work with PGP, age or SSH.

## Master password from a QR code

The master password can be read from a QR code whose text is the password:
on the setup screen (*Read password from a QR code* fills both fields), on the
lock screen (QR button next to the field) and in every password prompt. Use
the camera or an image. The password is used directly and never displayed.

Treat that QR code exactly like the password itself: anyone who photographs it
can open your vault. Keep it printed in a safe place, never as a photo in a
synced gallery.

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
  scripts. Network access is limited to its own origin, plus secure WebSockets
  (`wss:`) for ClipIt's rendezvous relays, used only while ClipIt is connecting.
- **There is no recovery.** Forget the master password and the data is gone.
  Keep an encrypted backup (Settings → Encrypted backup) somewhere off the
  device.

## Files

| Path | Role |
| --- | --- |
| `index.html`, `css/app.css` | Page shell and styles |
| `js/app.js` | UI: screens, codes, passwords, settings |
| `js/dom.js` | Shared DOM helpers and dialogs |
| `js/clipit/` | ClipIt: `protocol.js` (keys, sealing, framing), `relay.js` (MQTT over WebSocket), `session.js` (WebRTC, transfers), `ui.js`, `settings.js` |
| `js/keys.js` | Key pairs, public key and message formats, signatures |
| `js/keys-ui.js` | The Keys tab |
| `js/vault.js` | Create/unlock/lock/save, passkeys, backups |
| `js/crypto.js` | WebCrypto key derivation, wrapping, encryption |
| `js/store.js` | IndexedDB key/value storage |
| `js/otp.js` | HOTP/TOTP, `otpauth://` and Google Authenticator export parsing |
| `js/importers.js` | Aegis, 2FAS, CSV import and CSV export |
| `js/model.js` | Password entries and the password generator |
| `js/qr.js` | QR scanning from camera or image, and drawing |
| `vendor/` | [jsQR](https://github.com/cozmo/jsQR) (decoding, Apache-2.0), qrcode-generator (drawing, MIT), `noble-pq.js` (post-quantum, MIT; an esbuild bundle of `@noble/post-quantum` 0.8.1 exporting `ml_kem768`, `ml_dsa65`, `ml_kem768_x25519`) |
| `js/i18n.js` | English and French text |
| `sw.js`, `manifest.webmanifest`, `icons/` | Offline support and installability (bump `VERSION` in `sw.js` when you change files) |
| `scripts/` | Local server and icon generator |
| `tests/` | RFC 4226/6238 test vectors, import formats, crypto, ClipIt protocol, keys and messages (cross-checked with OpenSSL) |
