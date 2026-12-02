# Real Android device run — LeadJin UI checks

Proven on this host 2026-11-30: Android 14 emulator, Chrome 113, app measured at **393 CSS px, DPR 2.75**, 12 cells (6 views × light/dark), 0 errors, 0 horizontal overflow, axe contrast 0.

## One-time setup

```bash
sudo apt-get install -y openjdk-17-jdk-headless          # sdkmanager needs Java 17 (host default was 8)
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
export ANDROID_HOME=/home/euphoria/android-sdk           # SDK already present: platform-tools 37, android-34

yes | $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager --sdk_root=$ANDROID_HOME \
  "emulator" "system-images;android-34;google_apis;x86_64"   # ~4.2 GB of system image

echo no | $ANDROID_HOME/cmdline-tools/latest/bin/avdmanager create avd \
  -n lj -k "system-images;android-34;google_apis;x86_64" -d pixel_5 --force
```

## KVM access (the reason the first boot failed with `KVM = off`)

`/dev/kvm` is `root:kvm 660` and the account was not in `kvm`. Either:

```bash
sudo usermod -aG kvm euphoria      # permanent, but only after a new login
sudo chmod 666 /dev/kvm            # immediate, resets on reboot
```

## Boot headless

```bash
$ANDROID_HOME/emulator/emulator -avd lj -no-window -no-audio -no-boot-anim \
  -gpu swiftshader_indirect -no-snapshot -memory 3072 -cores 4 -accel on
# boot completes in ~20 s
adb shell getprop sys.boot_completed   # 1
adb shell wm size                      # 1080x2340
adb shell wm density                   # 440
```

## Drive the device's real Chrome (CDP)

```bash
adb root
adb shell "echo 'chrome --remote-debugging-port=9222 --disable-fre' > /data/local/tmp/chrome-command-line"
adb shell am force-stop com.android.chrome
adb shell am start -n com.android.chrome/com.google.android.apps.chrome.Main -d "http://10.0.2.2:3463/"
adb forward tcp:9222 localabstract:chrome_devtools_remote
curl -s http://127.0.0.1:9222/json/version     # Browser: Chrome/113.0.5672.136
```

Then Playwright attaches with `chromium.connectOverCDP('http://127.0.0.1:9222')` — the same API as desktop, so the existing checks run unchanged on the device.

Note: `10.0.2.2` is the host loopback as seen from the emulator; the audit server must be listening on `0.0.0.0:3463`.

## Run the device check

```bash
node audit/checks/device.mjs        # writes audit/device-results.json + audit/device/*.png
```

## Pitfalls met here

- Chrome logs in with a first-run flow; `--disable-fre` avoids it.
- The drawer is closed at 393 px, so any script must open it before clicking nav items (menu button has no aria-label — that is the remaining `button-name` axe finding on device).
- Comparing only the first 60 characters of page text marks every view "unchanged"; hash ~600 characters instead.
