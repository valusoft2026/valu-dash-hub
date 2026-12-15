# Valu Dash for Android, Fire TV and Fire tablets

A window onto your Valu Dash hub, like the Windows app. Android 7.1 / Fire OS 6 or newer. Free, installed from an APK:

https://github.com/valusoft2026/valu-dash-hub/releases/latest/download/Valu-Dash-Android.apk

## Install on a Fire TV

1. Install **Downloader** (by AFTVnews) from the Amazon Appstore.
2. Settings → My Fire TV → Developer options → Install unknown apps → **Downloader: On**. (No Developer options? My Fire TV →
   About → press OK on the device's name seven times.)
3. Open Downloader, type the address above, press Go, then Install.

## Install on a Fire or Android tablet

Open the address above in the tablet's browser, open the downloaded file, and allow the browser to install apps when asked.

## Use

- Type your hub's address once (for example `192.168.1.20`), then sign in. **Try the demo** needs no hub.
- Remote: the arrows move the orange ring, OK presses. On a slider, OK first, then the arrows, then OK. Back closes what is
  open, then goes to the page before. Menu (☰): reload, change hub, check for updates.
- The app looks for a newer version when it starts and offers to install it.
- Talking through a camera needs your hub's `https://` address: Android's web view gives no microphone to `http://` pages.

## Build

JDK 17 and the Android SDK (platform 35, build-tools 35.0.0): `./gradlew assembleDebug`. The releases are made with
`./build-apk.sh`, which needs the release key.
