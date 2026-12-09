// Browser stock-preparation drives the vendor U-Boot "USB download gadget" over
// WebHID with a non-standard protocol: it sends reports on HID report IDs the
// device does not declare as outputs. Only Linux and ChromeOS pass those reports
// straight to the device's interrupt endpoint; macOS silently routes them to the
// control endpoint (the gadget never sees them) and Windows rejects them at the
// API. Verified on hardware (SteadyDigital, 2026-11-20). So the one-time
// stock->fpvOS step is Linux/ChromeOS-only; once a unit runs fpvOS, every update
// works on any OS over Web Serial.
export function browserPrepareSupport(userAgent = '') {
  const ua = String(userAgent);
  const chromeOS = /\bCrOS\b/.test(ua);
  const linux = /\bLinux\b/.test(ua) && !/\bAndroid\b/.test(ua);
  if (chromeOS || linux) return { supported: true, os: chromeOS ? 'ChromeOS' : 'Linux', message: '' };
  const os = /\bMac OS X\b|\bMacintosh\b/.test(ua) ? 'macOS'
    : /\bWindows\b/.test(ua) ? 'Windows'
      : /\bAndroid\b/.test(ua) ? 'Android'
        : 'this system';
  return {
    supported: false,
    os,
    message: `The one-time stock→fpvOS preparation works only on Linux or ChromeOS. `
      + `${os}'s USB stack cannot drive the stock bootloader's upload interface, so this first step would fail here. `
      + `Run it once from a Linux or ChromeOS machine (a live USB stick is enough) — after that, you can install updates from ${os} over USB like normal.`,
  };
}

// On macOS/Windows the browser can't drive the stock bootloader, but the native
// "fpvOS Flasher Companion" app can: it takes a stock unit to fpvOS on its own,
// with the firmware from this page's catalog. Pick the download for the user's
// OS, or null where the browser path already works (Linux/ChromeOS) or there is
// no build (other). The apps live in their own repo, fpvOS_flasher_companion,
// whose flasher-companion workflow publishes them as release assets; the file
// names below must match that workflow's output. Both names are fixed, so the
// latest release is the download, with nothing to change here per release -
// unless this commit names a release of its own (RECOVERY_APP_RELEASE): a page
// that needs an app the latest one is not (the preview page's app, a
// prerelease that never becomes latest, reads /preview/'s catalog and hands
// the unit back there). Back to null before this commit becomes `live`.
export const RECOVERY_APP_RELEASE = 'flasher-companion-v0.1.13-preview1';
// Where that release's two zips are when they are not a GitHub release's
// assets: a developer build in a gist, at a fixed revision (null: the release).
export const RECOVERY_APP_FILES =
  'https://gist.githubusercontent.com/gehee/361e04bf6094295b1f9e8cbc9207dfae/raw/bf70bce32f10654f9addee3d07e025c49784cca7';
// Served from localhost (e.g. local testing over an SSH tunnel), take the apps
// from ./recovery-app/ beside the page instead, so the download works without a
// published release.
const RECOVERY_APP_BASE =
  (typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|::1)$/.test(location.hostname))
    ? 'recovery-app'
    : RECOVERY_APP_FILES
      ? RECOVERY_APP_FILES
      : RECOVERY_APP_RELEASE
        ? `https://github.com/gehee/fpvOS_flasher_companion/releases/download/${RECOVERY_APP_RELEASE}`
        : 'https://github.com/gehee/fpvOS_flasher_companion/releases/latest/download';

export function recoveryAppUrl(file) {
  return `${RECOVERY_APP_BASE}/${file}`;
}

// The same, absolute (a command run in Terminal has no page to resolve against).
function absoluteRecoveryAppUrl(file) {
  const url = recoveryAppUrl(file);
  return typeof location !== 'undefined' ? new URL(url, location.href).href : url;
}

// macOS: a Terminal command that fetches the app with curl and opens it from a
// fresh temporary folder. Files curl downloads carry no quarantine flag, so
// Gatekeeper never stops the (not notarized) app: no "move to Trash" dialog,
// no trip to Privacy & Security. Nothing is installed, and no sudo: the app
// asks for the password itself. "fpvOS Flasher Companion.app" is the zip's top
// level (the flasher-companion workflow zips it with ditto --keepParent).
export function recoveryTerminalCommand(url) {
  return `D=$(mktemp -d) && curl -fsSL '${url}' -o "$D/app.zip" && ditto -xk "$D/app.zip" "$D" && open "$D/fpvOS Flasher Companion.app"`;
}

// note: what happens when Start is pressed. firstRun: getting an app that is
// not signed by a known developer to open the first time. Since macOS 15 a
// right-click Open no longer bypasses Gatekeeper; only System Settings does,
// which the Terminal command avoids altogether.
export function recoveryAppDownload(userAgent = '') {
  const ua = String(userAgent);
  if (/\bMac OS X\b|\bMacintosh\b/.test(ua)) {
    const file = 'fpvOS-Flasher-Companion-macOS.zip';
    return {
      os: 'macOS',
      label: 'Download the app instead',
      file,
      terminal: recoveryTerminalCommand(absoluteRecoveryAppUrl(file)),
      note: 'macOS then asks for your password once: only an administrator can take the USB device from the system.',
      firstRun: 'If you download the app instead, macOS may say the first time that it cannot verify it and offer to '
        + 'move it to the Trash. Choose Done, open System Settings › Privacy & Security, scroll down to Security, '
        + 'click Open Anyway next to fpvOS Flasher Companion and enter your password, then open the app again.',
    };
  }
  if (/\bWindows\b/.test(ua)) {
    return {
      os: 'Windows',
      label: 'Download for Windows',
      file: 'fpvOS-Flasher-Companion-win.zip',
      note: 'The first time, Windows asks once to let it install the USB driver for the bootloader: choose Yes.',
      firstRun: 'The first time, Windows SmartScreen may say it protected your PC. Choose More info, then Run anyway.',
    };
  }
  return null;
}
