# Privacy Policy — LuthierLabs Suite

**Effective Date:** December 21, 2026  
**Publisher:** LuthierLabs (`luthierlabsllc@gmail.com`)  
**Official Privacy URL:** https://luthierlabs-suite.fly.dev/privacy  
**Support URL:** https://luthierlabs-suite.fly.dev/support

## 1. Covered Applications ("LuthierLabs Suite")
This Privacy Policy applies across all six standalone and companion applications published by LuthierLabs on Google Play Store, Apple App Store, Windows, macOS, and Web PWA:
- **Precision Strobe Tuner** (`io.precisionstrobe.tuner`)
- **GuitarForge: Tone Studio CAD** (`com.luthierlab.wiring`)
- **FretForge: Guitar Coach** (`com.luthierlab.guitartutor`, including the built-in Ear Gym)
- **ToneForge: Neural Amp & Rig Studio** (`com.luthierlab.toneforge`)
- **LLabsSTUDIO** (`com.luthierlab.studio`)
- **LuthierEQ: Adaptive Studio EQ** (`com.luthierlab.luthiereq`)

## 2. 100% On-Device Audio, Microphone & Neural DSP Processing
All microphone input, USB audio interface capture, sub-cent pitch detection (Quadrature I/Q & YIN), intonation and fret-buzz diagnostics, acoustic wood tap-tone analysis, Neural Amp Modeler (`.nam` / `.namb`) inference, cabinet impulse-response convolution, multi-track studio recordings, 10–15 band parametric EQ, anti-clipping auto-preamp calculation, 48-device AutoEQ monitor compensation, Bluetooth loudness overdrive limiting, and offline voice morphing/timbre matching are processed **100% locally on your device**.

- **Zero Audio Uploaded:** No microphone streams, guitar DI takes, or audio recordings are transmitted or uploaded to any LuthierLabs server.
- **No Account Required & Zero Tracking:** LuthierLabs Suite apps do not require an account, do not include third-party advertising SDKs, and do not track you across apps or websites.
- **Local Vault & Same-Device Suite Sync:** Custom tunings, wiring looms, Guitar Build Passports, setup diagnostics, `.nam` rigs, and sessions remain stored locally on your device (`localStorage`, `IndexedDB`, and Android signature-protected local preferences `SuiteSharedPrefsProvider` shared only between LuthierLabs apps installed on the same device) unless you explicitly export or share a file.

## 3. In-App Purchases, Direct Desktop Licenses & Offline Universal Claim Keys
- **Store Billing:** Optional one-time Pro upgrades inside mobile app store builds (such as `io.precisionstrobe.tuner.pro_unlock`) are processed directly by **Google Play Billing** (Google LLC) or **Apple StoreKit 2** (Apple Inc.). LuthierLabs never receives or stores your payment card or billing details.
- **Direct Desktop / Web Purchases & License Keys (Polar):** Optional one-time direct purchases on Windows PC or Web are processed by **Polar (Polar Software Inc.)** as Merchant of Record. When you explicitly enter a Polar License Key to activate or release one of your 5 device seats, the app sends only the license key, LuthierLabs' public organization ID, and a generic app/OS device label (no personal data or audio) to `https://api.polar.sh/v1/customer-portal/license-keys/{activate,validate,deactivate}`. Once activated, Pro features work 100% offline on that device.
- **Universal Claim Keys (`LLPRO-...`):** Purchased mobile upgrades generate a deterministic, offline-verifiable claim key so you can unlock the companion Windows, macOS, or Web Desktop editions without creating an account or uploading personal data.

## 4. Optional User-Initiated Network Features
All core functionality works offline. Network connections occur **only** when you explicitly choose one of the optional features below:
- **Second-Screen & Session Relay (`StudioMesh` / `JamLink`):** If you opt into remote second-screen control or teacher/student sync, signaling messages pass ephemerally through `wss://luthierlabs-suite.fly.dev/{studiomesh-ws,jamlink-ws}` keyed by your room PIN. Messages are held only in memory for live relay and are never logged or stored.
- **Optional Encrypted Phone ↔ PC Project Handoff (`Send to PC` / `Pull from Phone`):** If you explicitly choose to beam a project between your phone, tablet, or Windows PC, your device encrypts the project locally using **AES-256-GCM** (derived via 120,000-iteration PBKDF2-SHA256 from a random 8-character pickup code that never leaves your device) before uploading the ciphertext to `https://luthierlabs-suite.fly.dev/api/handoff`. LuthierLabs cannot read the contents, collects no account or personal info, and automatically deletes each encrypted drop after 24 hours (or immediately when you tap **Delete From Relay Now**).
- **TONE3000 & External Plugins (ToneForge / FretForge / LLabsSTUDIO):** If you choose to browse TONE3000 captures or sign in via OAuth 2.0 PKCE (`https://www.tone3000.com`), or load an external WAM 2.0 plugin URL, your device communicates directly with that third-party service under its own terms and privacy policy.
- **Consent-Gated Voice Lab & Local PC GPU Sidecar / Optional BYO-API (LuthierEQ):** Before offline timbre matching, profile saving, or neural voice conversion/synthesis is enabled, you must affirmatively attest that the voice is your own or that you have explicit speaker consent and that it will not be used for deceptive impersonation. Synthesized neural voice output embeds a studio audio watermark (`SFVW` RIFF metadata) by default. LuthierEQ connects to a local PC GPU sidecar (`127.0.0.1:8788`) or a user-supplied BYO-API endpoint **only** when you manually configure and trigger it; BYO-API credentials remain strictly in local device storage (`localStorage`) and are never shared with LuthierLabs.

## 5. Device Permissions
- **Microphone (`RECORD_AUDIO`):** Used solely for live strobe tuning, guitar coaching, setup/acoustic diagnostics, local DI recording, and LuthierEQ's Live Mic Monitor, 10-second room/headphone auto-calibration wizard, offline voice morph recording, and consent-gated voice reference analysis on-device.
- **System Audio Control (`MODIFY_AUDIO_SETTINGS` — LuthierEQ):** Used solely to apply your chosen 10–15 band EQ, anti-clipping auto-preamp, AutoEQ monitor compensation, and brickwall limiter settings via Android `DynamicsProcessing` and `LoudnessEnhancer`. When system audio is idle, LuthierEQ places native HAL effects into low-power standby automatically to conserve battery.
- **Optional Notification Access (`BIND_NOTIFICATION_LISTENER_SERVICE` — LuthierEQ):** Used exclusively on-device to detect the active media app package name (for example, Spotify, YouTube, Audible, Netflix, or Discord) so LuthierEQ can automatically apply your chosen per-app listening profile. Notification content is never logged, persisted to servers, or transmitted off-device.
- **Connected Audio Outputs & Battery Optimization Helper (LuthierEQ):** Connected audio output names and types (Bluetooth A2DP, USB DAC, Wired Headset, Car Audio, Phone Speaker) are read locally solely to auto-switch and recall your saved per-device EQ and AutoEQ profiles in local storage. The battery optimization helper only checks Android's standard optimization status and opens Android's system settings screen when tapped — LuthierEQ never requests restricted `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` permissions.
- **Bluetooth (`BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT`):** Used solely for optional Bluetooth MIDI footswitches and DIY ESP32 pickup winder control (`neverForLocation`; never used to collect location data).
- **Camera (Optional — GuitarForge / FretForge):** Used solely for GuitarForge's on-screen 1:1 AR wood-alignment overlay and FretForge's optional 100% RAM-only optical picking biomechanics mirror without recording or uploading video.
- **File Picker:** Used solely when you explicitly import or export `.nam`, `.wav`, `.tab`, `.gp`, `.mid`, `.llbundle`, `.json`, `.stl`, `.dxf`, or `.gcode` files.

## 6. Data Retention, Deletion & Children's Privacy
Because LuthierLabs does not collect personal user data or operate user-account databases, all app data lives strictly on your device. Uninstalling the app or clearing app storage permanently deletes all locally saved preferences and projects. Our apps do not knowingly collect personal information from children under 13.

## 7. Contact & Support
For Google Play Store, Apple App Store, purchase-restore, or privacy questions, email **luthierlabsllc@gmail.com** or visit **https://luthierlabs-suite.fly.dev/support**.
