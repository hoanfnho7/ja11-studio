# 🎧 FiiO JA11 Studio — Live 5-Band PEQ, Ear Sweep & Native Android / WebHID Controller

[![Live Web App](https://img.shields.io/badge/Web_Studio-GitHub_Pages-00eefc?style=for-the-badge&logo=googlechrome&logoColor=white)](https://hoanfnho7.github.io/ja11-studio/)
[![Latest Android APK](https://img.shields.io/github/v/release/hoanfnho7/ja11-studio?label=Android%20APK&style=for-the-badge&color=ff9f0a&logo=android&logoColor=white)](https://github.com/hoanfnho7/ja11-studio/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-34d399?style=for-the-badge)](LICENSE)
[![Bilingual EN/VI](https://img.shields.io/badge/Language-English%20%7C%20Ti%E1%BA%BFng%20Vi%E1%BB%87t-6366f1?style=for-the-badge)](#)

An unofficial, open-source hardware controller for the **FiiO / JadeAudio JA11** (`KT02H20` USB-C DAC/DSP), built with an **Acoustic Precision Dark** interface. Available both as a **1920×1080 Desktop WebHID Studio** (zero installation) and a **100% Pure Native 120Hz Android App (`.APK`, zero WebView)** compiled transparently on GitHub Actions.

- 🌐 **Launch Web Studio (Chrome / Edge / Opera):** [https://hoanfnho7.github.io/ja11-studio/](https://hoanfnho7.github.io/ja11-studio/)
- 📱 **Download Pure Native Android App (`JA11-Studio-latest.apk`):** [Direct Download](https://github.com/hoanfnho7/ja11-studio/releases/latest/download/JA11-Studio-latest.apk) · [Release Notes & SHA-256](https://github.com/hoanfnho7/ja11-studio/releases/latest)
- 🌍 **Full Bilingual (`EN | VI`)**: Auto-detects English / Vietnamese with an instant **EN / VI** toggle in the top header on both Web and Android (switches cleanly without dropping your USB connection).

---

## 📸 Screenshots

<div align="center">

| 📊 Web Studio (Desktop WebHID) | ⚡ Android Native (120Hz) |
| :---: | :---: |
| <img width="590" alt="Web Studio" src="https://github.com/user-attachments/assets/70a895be-1880-4603-8cef-e5618e566e2f" /> | <img width="160" alt="Android Native App" src="https://github.com/user-attachments/assets/c3e88b57-858b-4674-9dae-610805f26673" /> |

</div>

---

## ✨ Key Features

1. **Real-Time RAM PEQ Dragging (100% Flash-Safe):**
   - Drag all 5 parametric bands (`B1–B5`) directly on the curve (or pinch with 2 fingers on Android / mouse wheel on PC to adjust `Q`) and hear the sound change immediately over RAM HID commands (`0x15`, `0x17`) **without overwriting your saved Flash memory**.
   - Supports **1-Click Revert** back to the original chip curve, and only writes permanently to SPI Flash (`0x19` 9-byte commit) when you explicitly click **Save Flash / Save Chip**.
2. **Cross-Device On-Chip Profile Detection (Phone ↔ PC):**
   - When plugging your JA11 into another device, the app automatically reads the live 5-band curve from the chip and matches it against your local Offline Vault — or offers a **1-click `+ Save Chip`** button to save an on-chip curve synced from another device.
3. **Full Hardware & Output Stage Control:**
   - **Hardware DAC Volume (`0–60`, reg `0x02`)** with quick **`32 (Min)`** and **`48 (Clean)`** presets, plus a built-in warning below `32/60` (on `KT02H20`, setting hardware DAC volume below `32/60` can introduce continuous quantization/Class-G crackle on sensitive IEMs).
   - **Master Preamp (`-12.0 .. +12.0 dB`)** with automatic Headroom calculation to prevent digital clipping.
   - Switch and read back all 5 hardware NVRAM modes (**`User 1`**, **`Vocal`**, **`Bass Boost`**, **`Classic`**, **`EQ Off / Bypass`**), toggle **Inline Mic (3.5mm CTIA)**, switch **UAC 2.0 (384kHz/32-bit)** / **UAC 1.0 (PS5 / Switch, requires FW v2.0+)**, and **Factory Reset**.
4. **Ear Canal Resonance Sweep (`20 Hz – 20 kHz`):**
   - Pure sine wave generator with **Auto Sweep (`2k → 10k`)**, **Left / Both / Right** channel routing, a built-in **Beginner's Guide**, and a 1-click **Set B4** button to notch out your exact ear-canal/pinna peak.
5. **Offline Vault, FiiO `.XML`, FiiO Hand-Picked Cloud & AutoEQ 5000+:**
   - Full import/export compatibility with official `<FiiO_DSP model="JadeAudio JA11">` `.xml` files as well as AutoEQ / Squig.link `.txt` files.
   - Direct browser & Android access to **FiiO Hand-Picked (`814+` JA11 presets + all FiiO DACs)** using zero-dependency RSA+AES-256-ECB encryption (works directly on GitHub Pages with no backend required), plus **5,000+ AutoEQ lab measurements** with intelligent 10-band → 5-band compression.
6. **100% Pure Native Android APK (`~115 KB`, Zero WebView):**
   - Hardware-accelerated **120Hz Skia Canvas** PEQ graph, **48kHz Float32 `AudioTrack`** sine engine, physical camera-cutout/Dynamic Island safe insets, and an independent **USB-C OTG HID worker** (`Report ID = 2`) with a built-in **USB Hex Packet Log**.

---

## 🔒 Privacy, Permissions & Verified Builds

- **Zero Tracking / Zero Telemetry:** Neither the Web app nor the Android APK collects analytics, crash dumps, or personal data. All saved profiles stay locally on your device (`localStorage` / `SharedPreferences`).
- **Transparent GitHub Actions CI Builds:** Every official release `.apk` (starting from `v3.3.0`) is compiled directly from this public repository on GitHub Actions (`ubuntu-latest`, JDK 17 + Android SDK) with a published **SHA-256** checksum in each release.
- **Why does the Android APK declare these permissions?**
  - `RECORD_AUDIO`: Required by Android's USB Host subsystem (`UsbManager.requestPermission`) when requesting access to composite USB audio devices that expose a 3.5mm CTIA Inline Mic interface. **The app never opens the microphone or records any audio** — you can verify this across every Java source file in [`android/app/src/main/java`](android/app/src/main/java).
  - `INTERNET`: Used solely when you explicitly browse/search **FiiO Hand-Picked** (`fiiocontrol.fiio.com`) or **AutoEQ** (`raw.githubusercontent.com/jaakkopasanen/AutoEq`). All USB DSP controls work 100% offline.
  - `VIBRATE`: Subtle haptic tick feedback when dragging PEQ nodes or tapping controls.

---

## 💡 Audio Tip: Why Keep JA11 Hardware Volume at `32–60 / 60`?

On the **KT02H20** chip inside the FiiO JA11, hardware register `0x02` (`0–60`) applies steep fixed-point digital attenuation and interacts with the internal Class-G power rail threshold. Below **`32 / 60`**, sensitive IEMs can exhibit continuous crackling/buzzing.
- **Recommended setup:** Keep JA11 Hardware Volume between **`32 / 60` and `60 / 60`** (e.g., **`32 (Min)`** or **`48 (Clean)`**), and fine-tune listening loudness using **Windows / Android system volume** or **Master Preamp (`-10` to `-12 dB`)**.

---

## 🚀 Build & Run Locally

### 1. Web Studio (Vite + React + TypeScript + WebHID)
```bash
npm install
npm test
npm run build
npm run preview
# Or run `node server.mjs` and open http://localhost:5178 in Chrome or Edge
```

### 2. Pure Native Android APK (`.apk`)
Requires JDK 17+ and Android SDK (`build-tools` + `android.jar`). Copy `android/keystore.local.example.ps1` to `android/keystore.local.ps1` (gitignored) with your own signing keystore, or enter your keystore password interactively:
```powershell
powershell -ExecutionPolicy Bypass -File .\build-apk.ps1
# Signed APK output: release\JA11-Studio-v<version>.apk
```

---

## 🙏 Credits & Disclaimer

- **Disclaimer:** This is an independent, unofficial open-source project and is **not affiliated with, endorsed by, or sponsored by FiiO / JadeAudio**. All trademarks belong to their respective owners.
- **Acknowledgements:** Thanks to **Jaakko Pasanen** and the [AutoEQ](https://github.com/jaakkopasanen/AutoEq) measurement community, as well as the open-source audio community for documenting the **FiiO JA11 / KT02H20** USB HID protocol.

---

## 🇻🇳 Giới thiệu nhanh (Tiếng Việt)

**FiiO JA11 Studio** là bộ điều khiển PEQ 5-Band thời gian thực, đo đỉnh chói ống tai (Ear Sweep) và quản lý phần cứng mã nguồn mở dành cho **FiiO / JadeAudio JA11** (`KT02H20`), hỗ trợ **song ngữ Anh / Việt (`EN | VI`)** trên cả:
- 💻 **Web Studio 1920×1080 (Chrome / Edge PC):** [https://hoanfnho7.github.io/ja11-studio/](https://hoanfnho7.github.io/ja11-studio/) — cắm USB là dùng ngay, truy cập trực tiếp kho **FiiO Hand-Picked** và **AutoEQ 5000+** ngay trên GitHub Pages.
- 📱 **App Android Pure Native 120Hz (`JA11-Studio-latest.apk`):** [Tải bản mới nhất tại Releases](https://github.com/hoanfnho7/ja11-studio/releases/latest) — viết thuần Java không dùng WebView, biên dịch & ký số minh bạch trên GitHub Actions kèm mã kiểm chứng SHA-256.
- 🔊 **Mẹo chống rè trên KT02H20:** Luôn giữ **Âm lượng DAC phần cứng từ `32–60/60`** (chọn nhanh **`32 (Min)`** hoặc **`48 (Sạch)`**) và giảm thêm bằng âm lượng Windows / điện thoại hoặc **Master Preamp**.
