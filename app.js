// fpvOS Flasher: Web Serial transport and UI over hardware profiles. Connected,
// the page shows the unit and one button that installs the fpvOS image published
// for it (firmware/catalog.json); a file of your own is under More options.
// Served from a build computer, it also offers the test builds in test-firmware/.
import { LinkLostError, deviceModeOf, deviceModeRequest } from './transports/ascent.js';
import { WebSerialLink } from './transports/web-serial.js';
import {
  USB_FILTERS, CONNECT_FILTERS, getProfile, profileForUsb, profileForDevice, preparationsForUsb, leftInUpdateMode,
} from './devices/index.js';
import { prepareFirmware, evaluateSelection, flashFirmware, installResult } from './flasher.js';
import { formatBytes } from './devices/common.js';
import { SEND_LOCATION, syncClock } from './stages/location.js';
import { hostLocation } from './location.js';
import { vrxStockRestore, unitStockRoot, VRX_STOCK_ROOTS } from './stages/vrx-stock-restore.js';
import { browserPrepareSupport, recoveryAppDownload, recoveryAppUrl } from './prepare-support.js';

const isOurs = (port) => !!profileForUsb(port.getInfo());
const hex4 = (n) => (n ?? 0).toString(16).padStart(4, '0');
const usbId = (port) => `${hex4(port.getInfo().usbVendorId)}:${hex4(port.getInfo().usbProductId)}`;

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ state --

const state = {
  link: null,
  session: null,
  info: null,
  profile: null,     // positively identified connected hardware, never a UI override
  stranded: null,    // the profile of a unit an earlier attempt left in update mode (a power cycle restarts it)
  unlockOverride: null, // null = version-based automatic selection; boolean = manual choice
  prepAssets: null,  // the recovery set being fetched for step 2 (a promise)
  prepChoice: null,  // the stock unit being prepared: { profile, unit, ui } (devices/index.js preparationsForUsb)
  p1Stage: null,     // stock P1 preparation: null | 'restart' (step 1 next) | 'recovery' (step 2 next) | 'done'
  recoveryApp: null, // macOS/Windows: the recovery-app download to offer, or null
  connecting: false,
  image: null,       // { file, bytes, parsed, md5 }
  operation: null,
  preparing: false,
  downloading: false,
  catalog: undefined, // published releases, newest first; undefined while loading, null when none
  catalogUrl: null,   // where that list was read from: its files are resolved against it
  pick: '',          // what the main button flashes: a release tag, 'file', 'test:<path>', or '' for nothing
  localFile: null,   // the file the user chose, kept to go back to it from a release
  tests: [],         // test builds in test-firmware/: [{ path, url }], newest folder first
  testDir: false,    // whether the server has test-firmware/ (a build computer, not the published site)
  testFile: null,    // the test build last downloaded: { path, file }
  notice: null,      // shown above Connect after a device mode switch let go of the unit
  expectMode: null,  // the device mode just asked for: the unit can come back before it is in it
  get busy() { return this.operation !== null || this.preparing || this.downloading; },
  flashed: null,     // result line after a flash
};

// -------------------------------------------------------------------- log --

const logLines = [];

function log(msg, level = 'info') {
  const l = { t: new Date().toISOString().slice(11, 23), level, msg };
  logLines.push(l);
  showLogLine(l);
}

function showLogLine(l) {
  if (l.level === 'debug' && !$('verbose').checked) return;
  const box = $('log');
  const line = document.createElement('div');
  line.className = `log-${l.level}`;
  line.textContent = `${l.t}  ${l.msg}`;
  box.append(line);
  box.scrollTop = box.scrollHeight;
}

// The deployed page's commit (its module URLs carry it), once per log.
let pageLogged = false;
function logPage() {
  if (pageLogged) return;
  pageLogged = true;
  const rev = /\/releases\/([0-9a-f]{40})\//.exec(import.meta.url)?.[1];
  log(`page ${location.origin}${location.pathname}${rev ? ` at ${rev.slice(0, 12)}` : ' (unversioned)'}; ${navigator.userAgent}`, 'debug');
}

// Everything FIND_DEVICE said, for a bug report.
function logUnit(info) {
  log(`unit: name "${info.name}", firmware "${info.firmware}", sdk "${info.sdk}", hw "${info.hardware}", `
    + `sn "${info.serial}", status ${info.status}, detail "${info.detail}", chunk ${info.maxChunk}, temp ${info.cpuTemp}`, 'debug');
}

function logText() {
  return logLines.map((l) => `${l.t} ${l.level.padEnd(5)} ${l.msg}`).join('\n');
}

// -------------------------------------------------------------- other tabs --

// Every tab of this site may open a unit it was allowed before, and a serial
// port opens in one place at a time. So a tab at work on a unit (installing,
// preparing) holds UNIT_LOCK, and no other tab opens a unit on its own while
// it is held; a tab that cannot open a port asks the others to let go of it.
const UNIT_LOCK = 'fpvos-flasher-unit';
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('fpvos-flasher') : null;

// Takes the lock for the work about to start and returns its release. Never
// waits: a second tab at work on another unit goes ahead without it.
async function holdUnitLock() {
  if (!navigator.locks) return () => {};
  let release = () => {};
  await new Promise((held) => {
    navigator.locks.request(UNIT_LOCK, { ifAvailable: true }, (lock) => {
      if (!lock) { held(); return null; }
      return new Promise((r) => { release = r; held(); });
    });
  });
  return release;
}

async function anotherTabAtWork() {
  if (state.busy || !navigator.locks?.query) return false;
  const { held = [] } = await navigator.locks.query().catch(() => ({}));
  return held.some((l) => l.name === UNIT_LOCK);
}

// Asks the other tabs to close this kind of port if they have it open and are
// idle; at most every few seconds, as a reconnect retries.
let releaseAsked = 0;
function askTabsToRelease(id) {
  if (!tabs || Date.now() - releaseAsked < 3000) return;
  releaseAsked = Date.now();
  tabs.postMessage({ type: 'release', usb: id });
}
tabs?.addEventListener('message', async (e) => {
  if (e.data?.type !== 'release' || !state.link || state.busy || state.connecting) return;
  if (usbId(state.link.port) !== e.data.usb) return;
  log('another flasher tab needs this unit: let go of it here', 'warn');
  await disconnect();
  state.notice = 'Another tab of this page is working with the unit. Use that tab, or close it and press Connect here.';
  render();
});

// Plugged in, or this tab shown again: open a unit this page was allowed
// before, unless this tab is in the background or another one is at work -
// or the Flasher Companion app has the unit: its installer comes up on
// fpvOS's USB id, and a port this page held would shut the app out of it.
// Connect, pressed by hand, still opens it.
async function autoConnect(port) {
  if (state.busy || state.link || state.connecting || document.visibilityState !== 'visible') return;
  if (state.recoveryApp) return;
  if (await anotherTabAtWork()) return;
  const ports = port ? [port] : await navigator.serial.getPorts().catch(() => []);
  const p = ports.find(isOurs);
  if (p) openPort(p);
}

// ------------------------------------------------------------------ unit --

async function connect() {
  let port;
  try {
    port = await navigator.serial.requestPort({ filters: CONNECT_FILTERS });
  } catch {
    return;   // chooser closed
  }
  // A stock unit that must be prepared first (a P1 or SteadyDigital on its
  // Sirius port) is not yet an fpvOS device, so it cannot just be opened: hand
  // it to preparation, which works from the profile the port belongs to.
  state.recoveryApp = null;
  const stock = isOurs(port) ? [] : preparationsForUsb(port.getInfo());
  if (stock.length) {
    // Several units share that stock port (every stock P1): the user says which.
    const choice = stock.length === 1 ? stock[0] : stock[await chooseOne('Which unit is this?',
      'These units look the same over USB on their stock firmware. Choose the one that is connected: '
      + 'it decides which recovery is loaded.', stock.map((c) => c.ui.name))];
    if (choice) await beginPreparation(port, choice);
    return;
  }
  await openPort(port);
}

async function openPort(port) {
  if (state.link || state.busy || state.connecting || !isOurs(port)) return;
  state.connecting = true;
  const usbProfile = profileForUsb(port.getInfo());
  const link = new WebSerialLink(port, {
    // fpvOS boards share USB IDs and the same strict transport. Resolve the
    // board from FIND_DEVICE; each stage supplies its reconnect policy.
    acceptPort: (info) => profileForUsb(info) === usbProfile,
    serial: usbProfile.transport.serial,
    filters: usbProfile.meta.usb,
    log,
    onNeedPort: askForPort,
    onPortBack: () => { $('reselect').hidden = true; portRequest = null; },
    onOpenFailed: (p) => askTabsToRelease(usbId(p)),
  });
  setUnitStatus('connecting', 'Connecting…');
  render();
  try {
    await link.open();
  } catch (first) {
    // another tab of this page may have it: ask, then try once more
    log(`open: ${first.message}`, 'warn');
    askTabsToRelease(usbId(port));
    await new Promise((r) => setTimeout(r, 1500));
    try {
      await link.open();
    } catch (e) {
      setUnitStatus('error', 'Could not open the port. Close any other tab of this page, and any program that '
        + "may use it (the vendor's PC tool, a configurator, a serial terminal), then press Connect again.");
      log(`open: ${e.message}`, 'error');
      state.connecting = false;
      render();
      return;
    }
  }
  state.link = link;
  state.session = usbProfile.transport.protocol.createSession(link, log, usbProfile.transport);
  watchLink(link);
  // which device this is, and whether another one with the same id is
  // allowed too (the browser does not tell their serial numbers)
  const same = (await navigator.serial.getPorts().catch(() => [])).filter((p) => usbId(p) === usbId(port)).length;
  logPage();
  log(`opened the port of USB device ${usbId(port)}${same > 1 ? ` (${same} such devices allowed on this page)` : ''}`);
  try {
    state.info = await state.session.deviceInfo({ timeoutMs: usbProfile.transport.timeouts.connect ?? 6000 });
    // Left in update mode by an earlier attempt: no install from there (its
    // identity cannot be checked); a power cycle starts it normally again.
    state.stranded = leftInUpdateMode(state.info, port.getInfo());
    state.profile = state.stranded ? null : profileForDevice(state.info, port.getInfo());
    state.unlockOverride = null;
    log(`connected: ${state.info.firmware || state.info.name} (hw ${state.info.hardware}, sn ${state.info.serial})`);
    logUnit(state.info);
    // Back from bridge mode, the unit is on USB again before it has reloaded
    // its radio, and says bridge until then: ask until it says the mode asked for.
    const want = state.expectMode;
    state.expectMode = null;
    for (let i = 0; want && state.profile && deviceModeOf(state.info) && deviceModeOf(state.info) !== want && i < 15; i++) {
      setUnitStatus('connecting', `Waiting for ${want} mode…`);
      await new Promise((r) => setTimeout(r, 1000));
      state.info = await state.session.deviceInfo({ timeoutMs: 3000 });
    }
    if (want) log(`the unit says ${deviceModeOf(state.info) ?? state.info.detail}`);
    if (state.stranded) log(`this ${state.stranded.meta.updateModeModel} is still in update mode from an earlier attempt: `
      + 'unplug it and its power, plug it back in, then press Connect again', 'warn');
    setUnitStatus(state.profile ? 'ok' : 'error', state.profile ? 'Connected'
      : state.stranded ? 'Still in update mode from an earlier attempt.' : 'Connected device has no supported hardware profile.');
  } catch (e) {
    log(`no answer to FIND_DEVICE: ${e.message}`, 'error');
    setUnitStatus('error', 'The port opened but the device does not answer. Wait for it to finish booting, then reconnect. '
      + 'If other USB devices are plugged in (a flight controller, an ESP32 board), unplug them and plug the unit straight into the computer.');
    await link.close();
    state.link = state.session = state.info = state.profile = state.stranded = null;
  }
  state.connecting = false;
  // a downloaded image belongs to the unit it was fetched for; a chosen file is
  // checked again against whatever is connected now
  if (state.image?.catalog) { state.image = null; state.flashed = null; }
  if (!releasesFor(state.profile).some((e) => e.key === state.pick) && state.pick !== 'file'
    && !state.tests.some((t) => `test:${t.path}` === state.pick)) state.pick = '';
  render();
  if (state.profile && state.image?.file) loadFile(state.image.file);
  loadTests();
}

// closed is a new promise after every reopen, and a flash reopens on its own
function watchLink(link) {
  link.closed.then(() => {
    if (state.link === link && !state.busy) disconnected();
  });
}

function disconnected() {
  state.link = state.session = state.info = state.profile = state.stranded = null;
  state.unlockOverride = null;
  setUnitStatus('idle', 'Not connected');
  log('device disconnected');
  render();
}

async function disconnect() {
  const link = state.link;
  if (!link || state.busy) return;
  state.link = null;
  await link.close();
  disconnected();
}

let portRequest = null;

function askForPort() {
  $('reselect').hidden = false;
  $('stage-text').textContent = 'Click “Select the device again” and pick the unit';
  log('The unit restarted, and the browser needs it picked again: click “Select the device again” and choose it. '
    + 'If it is not in the list, wait a few seconds and click again.', 'warn');
  return new Promise((resolve) => { portRequest = resolve; });
}

async function reselect() {
  try {
    const port = await navigator.serial.requestPort({ filters: state.link?.filters ?? USB_FILTERS });
    $('reselect').hidden = true;
    portRequest?.(port);
    portRequest = null;
  } catch { /* chooser closed; keep the button */ }
}

function setUnitStatus(kind, text) {
  const s = $('unit-status');
  s.dataset.kind = kind;
  s.querySelector('span').textContent = text;
}

// Reached only from a Connect click where the chosen port is a stock board's
// Sirius serial id (profile.meta.preparation.serialFilter), never from
// auto-open on plug. Confirm, then run the first step with the port we already
// have, so the restart needs no second chooser.
function showPreparationUi(choice) {
  const { ui } = choice;
  state.prepChoice = choice;
  $('prep-summary').textContent = `Prepare a ${ui.title.replace(/^Stock /, 'stock ')}`;
  for (const el of document.querySelectorAll('.prep-name')) el.textContent = ui.name;
  $('prep-confirm').textContent = ui.confirm;
  $('p1-enter-bootloader').textContent = ui.restart;
  $('p1-load-recovery').textContent = ui.load;
}

// macOS/Windows hand-off: show the Flasher Companion panel with the
// OS-specific download and the steps to run it. The native app does the
// bootloader work the browser can't, and the install; Connect afterwards for
// updates and Tools.
let recoveryWhy = null;   // the panel's own reason, kept while a unit shows its own
async function showRecoveryAppUi(choice, dl, port) {
  const { ui } = choice;
  // The app takes the unit from here: let go of every port this page holds -
  // a unit it was connected to, and the stock port just picked - so the app
  // can open them, and autoConnect leaves fpvOS's installer to the app
  // (marked first, so nothing opens them again in between).
  state.recoveryApp = dl;
  if (state.link) await disconnect();
  if (port?.readable || port?.writable) await port.close().catch(() => {});
  log(`the Flasher Companion app takes it from here (${dl.os}): this page holds no port of the unit`);
  state.prepChoice = choice;
  state.p1Stage = null;
  state.recoveryApp = dl;
  $('recovery-summary').textContent = `Install fpvOS on your ${ui.name} with the Flasher Companion app`;
  // why the app: the browser and the stock bootloader, or the unit's own reason
  recoveryWhy ??= $('recovery-why').innerHTML;
  if (ui.appWhy) $('recovery-why').textContent = ui.appWhy;
  else { $('recovery-why').innerHTML = recoveryWhy; $('recovery-os').textContent = dl.os; }
  $('recovery-os-note').textContent = [ui.appNote, dl.note].filter(Boolean).join(' ');
  $('recovery-first-run').textContent = dl.firstRun;
  $('recovery-download').textContent = dl.label;
  $('recovery-download').onclick = () => { window.location.href = recoveryAppUrl(dl.file); };
  // macOS: the Terminal command is the main path (no Gatekeeper prompts); the
  // plain download stays as a quieter alternative.
  $('recovery-terminal').hidden = !dl.terminal;
  $('recovery-download').classList.toggle('quiet-alt', Boolean(dl.terminal));
  if (dl.terminal) {
    $('recovery-command').textContent = dl.terminal;
    $('recovery-copy').textContent = 'Copy';
    $('recovery-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(dl.terminal);
        $('recovery-copy').textContent = 'Copied';
      } catch {
        // No clipboard permission: select the command so Cmd-C copies it.
        getSelection().selectAllChildren($('recovery-command'));
        $('recovery-copy').textContent = 'Press ⌘C';
      }
    };
  }
  $('recovery-app').open = true;
  render();
}
async function beginPreparation(port, choice) {
  if (state.busy || state.connecting || state.link) return;
  const { ui } = choice;
  // A unit only the Flasher Companion installs from stock (the P1 AIO, over
  // its own USB network): the app on every system it is built for, else why not.
  if (choice.profile.meta.preparation.companion) {
    const dl = recoveryAppDownload(navigator.userAgent);
    if (dl) { await showRecoveryAppUi(choice, dl, port); return; }
    await ask('Use the Flasher Companion app', ui.noCompanion);
    return;
  }
  // The stock preparation step only works on Linux/ChromeOS (see prepare-support.js).
  // On macOS/Windows, explain why rather than dropping the user into a flow that
  // cannot talk to the bootloader; keep a deliberate opt-out for edge cases.
  const osSupport = browserPrepareSupport(navigator.userAgent);
  if (!osSupport.supported) {
    // macOS/Windows: the browser can't drive the bootloader. Offer the native
    // recovery app, which boots the unit into fpvOS recovery mode; the user
    // then returns here and Connects to the recovery serial to install.
    const dl = recoveryAppDownload(navigator.userAgent);
    if (dl) { await showRecoveryAppUi(choice, dl, port); return; }
    // No build for this OS (e.g. Android): explain the Linux/ChromeOS path.
    await ask('Use Linux or ChromeOS for this step', osSupport.message);
    return;
  }
  const ok = await ask(ui.title, ui.ask, 'Prepare');
  if (!ok) return;
  showPreparationUi(choice);
  $('p1-preparation').open = true;
  $('p1-stock-confirm').checked = true;
  state.p1Stage = 'restart';
  render();
  await prepareStock(false, port);
}

// A stock unit uses Web Serial to enter U-Boot, then WebHID for RAM recovery.
// Each chooser must run directly from its own user gesture after re-enumeration;
// the restart can reuse the port Connect already picked (presetPort).
let preparationAbort = null;
async function prepareStock(loadRecovery, presetPort = null) {
  if (state.busy || state.connecting || state.link || !$('p1-stock-confirm').checked) return;
  const p1Air = getProfile('fpvos-p1-air');
  const { profile, unit, ui } = state.prepChoice ?? { profile: p1Air, unit: null, ui: p1Air.meta.preparation.ui };
  const preparation = profile.meta.preparation;
  state.preparing = true;
  preparationAbort = new AbortController();
  const signal = preparationAbort.signal;
  const progress = (text) => { $('p1-preparation-status').textContent = text; };
  const releaseLock = await holdUnitLock();
  render();
  try {
    if (loadRecovery) {
      // The recovery images were fetched and checked while step 1 ran, so the
      // bootloader is spoken to the moment its device is chosen: it is only
      // up for a limited while, and the working order is assets first, chooser, I/O.
      const assets = await (state.prepAssets ?? preparation.loadAssets({ signal, unit })).catch(() => null) ?? undefined;
      const [device] = await navigator.hid.requestDevice({ filters: [preparation.hidFilter] });
      if (!device) { progress(`No bootloader selected. Select the same ${ui.serialName} when it appears as USB download gadget.`); return; }
      await preparation.loadRecovery(device, { stockVersion: preparation.stockVersion, unit, assets, signal, progress, log });
      state.prepAssets = null;
      state.p1Stage = 'done';
      progress(`Recovery boot requested. Wait for USB to reconnect, then click Connect above and select the ${ui.serialName} serial port. Choose your ${ui.name} .fwu file and click Flash.`);
      log(`${ui.name} recovery loaded through WebHID; connect its new serial port to install firmware.`);
    } else {
      const port = presetPort ?? await navigator.serial.requestPort({ filters: [preparation.serialFilter] });
      // The recovery files are fetched and checked before the unit restarts:
      // a page updated since it was opened finds them gone while the unit is
      // still on stock, and step 2 then has them at hand (its click is still
      // fresh when the bootloader chooser opens).
      progress('Fetching and checking the recovery files…');
      const assets = preparation.loadAssets({ signal, unit });
      await assets;
      state.prepAssets = assets;
      await preparation.enterBootloader(port, { signal });
      state.p1Stage = 'recovery';
      progress(`Restart requested. Wait for USB download gadget, then select it with “${ui.load.replace(/^\d+\. /, '')}”. If it stays as Sirius, allow stock firmware to finish starting and retry “${ui.restart.replace(/^\d+\. /, '')}”.`);
      log(`Requested stock ${ui.name} USB bootloader through Web Serial.`);
    }
  } catch (e) {
    const message = e.name === 'NotFoundError' ? 'No device selected. You can try again.'
      : pageWasUpdated(e) ? `${STALE}${loadRecovery ? ' The unit is in USB download mode: power-cycle it first, so it starts its installed firmware again.' : ' Nothing was done to the unit.'}`
      : `${e.message} If the unit is still in USB download mode, retry “${ui.load.replace(/^\d+\. /, '')}”; power-cycle it to return to its installed firmware.`;
    progress(message); log(`${ui.name} preparation: ${message}`, 'warn');
  } finally { releaseLock?.(); state.preparing = false; preparationAbort = null; render(); }
}

// --------------------------------------------------------------- firmware --

// An image as is, or the one inside a .zip / .xz / .gz / .tar. catalog is the
// published entry it was downloaded for, null for a file the user chose.
async function loadFile(file, catalog = null) {
  if (!file || state.busy) return;
  state.unlockOverride = null;
  state.flashed = null;
  const current = { file, catalog, loading: 'Opening' };
  state.image = current;
  render();
  let opened;
  try {
    opened = await prepareFirmware(file, {
      profile: state.profile,
      onProgress: (text) => {
        if (state.image !== current) return;
        current.loading = text;
        $('file-status').textContent = `${text}…`;
      },
    });
  } catch (e) {
    if (state.image !== current) return;
    state.image = { file, catalog, error: e.message };
    log(`file ${file.name}: ${e.message}`, 'error');
    render();
    return;
  }
  if (state.image !== current) return;   // another file was dropped meanwhile
  // Caddx's VRX image on a VRX running fpvOS: back to stock, with its kernel
  // and device tree, when they go with the stock system the VRX keeps
  if (state.profile?.meta.id === 'fpvos-ar9311' && opened.parsed.profileId === 'ascent-vrx') {
    current.loading = 'Checking the stock system this VRX keeps';
    render();
    const restore = await caddxRestore(opened);
    if (state.image !== current) return;
    if (restore.error) {
      state.image = { file, catalog, error: restore.error };
      log(`file ${file.name}: ${restore.error}`, 'error');
      render();
      return;
    }
    opened = restore;
  }
  const { bytes, name, trail, parsed, md5 } = opened;
  state.image = { file, catalog, ...opened };
  if (catalog && opened.md5 && opened.md5 !== catalog.md5) {
    state.image = { file, catalog, error: 'The downloaded firmware is not the published one (MD5 differs). Reload the page and try again.' };
  }
  log(`file ${[...trail, name].join(' > ')}: ${bytes.length} bytes, ${parsed.boardName ?? 'not an image'} `
    + `${parsed.versionText ?? ''}${md5 ? `, md5 ${md5}` : ''}`);
  render();
}

// A Caddx VRX image for a VRX on fpvOS: the restoration bundle of its stock
// kernel and device tree, or why not. The VRX keeps the stock system it ran
// before fpvOS; only that version's kernel goes with it, so the image's stock
// system must be the one the VRX reports (STOCK_ROOT).
async function caddxRestore(opened) {
  if (opened.parsed.errors.length) return { error: opened.parsed.errors[0] };
  let unit;
  try {
    unit = await unitStockRoot(state.session);
  } catch (e) {
    log(`stock system: ${e.message}`, 'warn');
    return { error: /does not know/.test(e.message)
      ? 'This VRX\'s fpvOS cannot tell which stock image goes with it: install the latest fpvOS first, then choose the stock image again.'
      : `This VRX's stock system could not be read: ${e.message}` };
  }
  let r;
  try {
    r = await vrxStockRestore(opened.bytes, opened.parsed);
  } catch (e) {
    return { error: e.message };
  }
  const keeps = VRX_STOCK_ROOTS[unit];
  const named = (k) => `${k.version} (built ${k.built})`;
  log(`stock system: the VRX keeps ${keeps ? named(keeps) : `one this page does not know (${unit.slice(0, 12)})`}; `
    + `${opened.name} holds ${r.version} (${r.fingerprint.slice(0, 12)})`);
  if (r.fingerprint !== unit) {
    return { error: !keeps
      ? `This VRX keeps a stock version this page does not know, not this ${r.version}: choose Caddx's image of the version it ran before fpvOS.`
      : keeps.version === r.version
        ? `This VRX keeps another build of stock ${keeps.version} than this file: Caddx published ${keeps.version} more than once. Choose the Ascent_G_Gnd_${keeps.version.replaceAll('.', '_')}.img built ${keeps.built}.`
        : `This VRX keeps stock ${named(keeps)}, not ${r.version}: choose Ascent_G_Gnd_${keeps.version.replaceAll('.', '_')}.img to go back to stock. Once it runs stock, any Caddx version installs from here.` };
  }
  const image = await prepareFirmware(new File([r.bundle], `caddx-stock-${r.version}.fwu`));
  image.trail = [...opened.trail, opened.name];
  image.view.facts.unshift(['Back to stock', `Caddx ${r.version}: its kernel and device tree, from ${opened.name}`]);
  return image;
}

// ---------------------------------------------------------------- catalog --

// The images this page offers, published next to it from the fpvOS releases:
// firmware/catalog.json = { releases: [{ release, images: [{ devices: [profile id], file, name, size, md5 }] }] },
// newest release first; file relative to the catalog (or a URL of its own),
// name the one it is sent as. A device with a bundle per unit has one image
// per unit (unit, unitName). A test page's firmware/catalog.json may instead
// point at a catalog elsewhere, { catalog: URL } (a gist's, whose files are
// links pinned to a revision), followed once - as the Flasher Companion app does.
async function loadCatalog() {
  let catalog = null;
  let url = new URL('firmware/catalog.json', location.href);
  const read = async (u) => {
    const r = await fetch(u, { cache: 'no-cache' });
    return r.ok ? r.json() : null;
  };
  try {
    catalog = await read(url);
    if (typeof catalog?.catalog === 'string' && !catalog.releases) {
      url = new URL(catalog.catalog, url);
      log(`firmware list: ${url.href}`);
      catalog = await read(url);
    }
  } catch { catalog = null; }
  state.catalogUrl = url;
  state.catalog = Array.isArray(catalog?.releases)
    ? catalog.releases.filter((r) => r.release && Array.isArray(r.images)) : null;
  if (state.catalog) log(`firmware releases: ${state.catalog.map((r) => r.release).join(', ')}`);
  showCards(url);
  render();
}

// A unit that installs from an SD card (the VRX Pro): the page links the card
// image of the newest release that lists one ({ cards: [{ device, file, name,
// size, sha256 }] }, file resolved against the catalog), instead of the one
// index.html names.
function showCards(catalogUrl) {
  const card = (state.catalog ?? []).flatMap((r) => (Array.isArray(r.cards) ? r.cards : [])
    .map((c) => ({ ...c, release: r.release }))).find((c) => c.device === 'fpvos-vrx-pro' && c.file);
  if (!card) return;
  for (const a of document.querySelectorAll('a.vrxpro-card')) {
    a.href = new URL(card.file, catalogUrl).href;
    a.textContent = `its microSD image, fpvOS ${card.release} ↗`;
    a.title = `${card.name}, ${formatBytes(card.size)}, sha256 ${card.sha256}`;
  }
  log(`VRX Pro card: fpvOS ${card.release}, ${card.name}`);
}

// The published images for a device, newest first: [{ release, key, ...image }],
// one per release, or one per unit of it where the device has a bundle per
// unit (key: what the firmware choice holds, the release or release/unit).
const releasesFor = (profile) => ((profile && state.catalog) || []).flatMap((r) => {
  const images = r.images.filter((i) => i.devices?.includes(profile.meta.id));
  return (images.some((i) => i.unit) ? images.filter((i) => i.unit) : images.slice(0, 1))
    .map((image) => ({ ...image, release: r.release, key: image.unit ? `${r.release}/${image.unit}` : r.release }));
});
const pickedRelease = () => releasesFor(state.profile).find((e) => e.key === state.pick) ?? null;
// a file of your own or a test build: flashed as it is, with all its checks shown
const pickedIsFile = () => state.pick === 'file' || state.pick.startsWith('test:');
const pickedFile = () => state.pick === 'file' ? state.localFile
  : state.testFile && state.pick === `test:${state.testFile.path}` ? state.testFile.file : null;

async function download(url, name, size, onProgress) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`the server answered ${r.status}`);
  const total = size || Number(r.headers.get('content-length')) || 0;
  const reader = r.body.getReader();
  const parts = [];
  for (let got = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) onProgress(Math.min(got / total, 1));
  }
  return new File(parts, name);
}

// ------------------------------------------------------------ test builds --

// Images just built, before any release: on the build computer, test-firmware/
// next to index.html (a folder, or a link to the build output) served with a
// directory listing (python3 -m http.server). Every firmware file in it and in
// the folders in it is offered as a test build, whichever unit is connected:
// picking one shows its checks, which say whether this unit can take it. The
// published site has no such folder.
const TEST_DIR = new URL('test-firmware/', location.href);
const TEST_FILE = /\.(img|fwu|zip|xz|gz|tgz|tar)$/i;

// the links of a directory listing to what is inside it, null for no listing
async function listDir(dir) {
  const r = await fetch(dir, { cache: 'no-cache' });
  if (!r.ok || !/html/.test(r.headers.get('content-type') ?? '')) return null;
  const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  const urls = [...doc.querySelectorAll('a[href]')].map((a) => new URL(a.getAttribute('href'), dir))
    .filter((u) => !u.search && !u.hash && u.href.startsWith(dir.href) && u.href !== dir.href);
  return [...new Map(urls.map((u) => [u.href, u])).values()];
}

// Read when the page opens and again on Connect, when the firmware list opens
// and when the page comes back to the front, so a build copied in after the page
// was opened shows up without a reload. One read at a time.
let testScan = null;
function loadTests() {
  if (state.busy) return Promise.resolve();
  testScan ??= scanTests().finally(() => { testScan = null; });
  return testScan;
}

async function scanTests() {
  const found = [];
  let top = null;
  try {
    top = await listDir(TEST_DIR);
    for (const u of top ?? []) {
      found.push(...((u.pathname.endsWith('/') ? await listDir(u) : [u]) ?? []).filter((f) => !f.pathname.endsWith('/')));
    }
  } catch { /* none */ }
  const tests = found.map((url) => ({ url, path: decodeURIComponent(url.href.slice(TEST_DIR.href.length)) }))
    .filter((t) => TEST_FILE.test(t.path))
    .sort((a, b) => (a.path < b.path ? 1 : -1));
  const names = (list) => list.map((t) => t.path).join(', ');
  const listed = names(tests) !== names(state.tests);
  const changed = listed || state.testDir !== !!top;
  state.testDir = !!top;
  state.tests = tests;
  if (listed && tests.length) log(`test builds in ${TEST_DIR.pathname}: ${names(tests)}`);
  // a test build picked before it was taken away
  if (state.pick.startsWith('test:') && !tests.some((t) => `test:${t.path}` === state.pick)) state.pick = '';
  if (changed) render();
}

// Fetched again on every pick, so a rebuilt image under the same name is the new one.
async function loadTest(path) {
  const test = state.tests.find((t) => t.path === path);
  if (!test || state.busy) return;
  const text = `Fetching ${path}`;
  state.downloading = true;
  render();
  setProgress({ stage: 'download', frac: 0, text });
  try {
    const file = await download(test.url, path.split('/').pop(), 0, (frac) => setProgress({ stage: 'download', frac, text }));
    state.testFile = { path, file };
    log(`fetched test build ${path}: ${formatBytes(file.size)}`);
  } catch (e) {
    state.flashed = { ok: false, text: `Could not fetch ${path} (${e.message}).` };
    log(`test build ${path}: ${e.message}`, 'error');
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
    return;
  } finally {
    state.downloading = false;
    render();
  }
  if (state.pick === `test:${path}`) loadFile(state.testFile.file);
}

// A file of your own: it becomes the selection, checked against the unit.
function chooseLocal(file) {
  if (!file || state.busy) return;
  state.localFile = file;
  state.pick = 'file';
  loadFile(file);
}

function pick(value) {
  if (state.busy) return;
  state.pick = value;
  state.flashed = null;
  state.unlockOverride = null;
  if (value.startsWith('test:')) loadTest(value.slice(5));
  else if (value === 'file' && state.localFile && state.image?.file !== state.localFile) loadFile(state.localFile);
  else render();
}

// The main button: the chosen file as it is, or the chosen release downloaded,
// checked against the published MD5, then the same flash.
async function go() {
  if (pickedIsFile()) { await flash(); return; }
  const entry = pickedRelease();
  if (!entry || !state.session || state.busy || state.connecting) return;
  const text = `Downloading fpvOS ${entry.release}`;
  state.downloading = true;
  state.flashed = null;
  render();
  setProgress({ stage: 'download', frac: 0, text });
  let file;
  try {
    file = await download(new URL(entry.file, state.catalogUrl ?? new URL('firmware/catalog.json', location.href)), entry.name, entry.size,
      (frac) => setProgress({ stage: 'download', frac, text }));
    log(`downloaded ${entry.file}: ${formatBytes(file.size)}`);
  } catch (e) {
    state.flashed = { ok: false, text: `The download failed (${e.message}). Check the internet connection and try again.` };
    log(`download ${entry.file}: ${e.message}`, 'error');
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
    return;
  } finally {
    state.downloading = false;
    render();
  }
  await loadFile(file, entry);
  if (state.image?.catalog === entry && state.pick === entry.key && canFlash()) await flash();
}

// A file of this page's own version is gone: the page was updated while open.
const STALE = 'This page was updated since you opened it, and the files this step needs went with the old version. '
  + 'Reload the page (Ctrl+F5, or ⌘⇧R on a Mac), then start again.';
const pageWasUpdated = (e) => /HTTP 404\b/.test(e?.message ?? '');

// Problems from the image and the unit together: [{level, text}]
// ?dev: the Developer tools, and installs the page would refuse from the unit's version
function developerPage() { return new URLSearchParams(location.search).has('dev'); }

function selection() {
  return state.operation?.plan ?? evaluateSelection({ info: state.info, profile: state.profile, image: state.image,
    unlockOverride: state.unlockOverride, developer: developerPage() });
}

// ------------------------------------------------------------------ flash --

const STAGES = ['download', 'unlock', 'clean', 'upload', 'install', 'restart'];
let abort = null;

async function flash() {
  const img = state.image;
  if (!canFlash()) return;
  const profile = state.profile;
  const session = state.session, info = state.info, plan = selection();
  const unlock = plan.unlockSelected;
  const model = profile.meta.describe(info).model;
  const title = img.catalog ? `Install fpvOS ${img.catalog.release} on your ${model}?`
    : `${unlock ? 'Unlock and flash' : 'Flash'} ${img.parsed.remoteName}?`;
  const ok = await ask(title,
    `${plan.bootstrapSelected ? 'Upload the experimental RAM updater, then select this VRX’s new USB port. Disconnect other VRXs. No backup export is performed. ' : ''}${unlock ? profile.meta.unlock.notice + ' ' : ''}${plan.executionProfile.meta.notices.flash} This flasher is experimental: use it at your own risk.`,
    img.catalog ? 'Install' : unlock ? 'Unlock and flash' : 'Flash');
  if (!ok || !canFlash() || state.image !== img || state.profile !== profile || state.session !== session
    || state.info !== info || selection().unlockSelected !== unlock) return;

  state.operation = Object.freeze({ plan, session, info, image: img });
  state.flashed = null;
  abort = new AbortController();
  render();
  setProgress({ stage: 'clean', frac: 0, text: 'Starting' });
  const t0 = Date.now();
  // each stage as it starts, in the log, and the last one reached if it fails
  let stage = null;
  const releaseLock = await holdUnitLock();
  const progress = (p) => {
    if (p.stage !== stage) { stage = p.stage; log(`step ${p.stage}: ${p.text ?? ''}`, 'debug'); }
    setProgress(p);
  };
  try {
    const after = await flashFirmware(session, profile, img, {
      info, usbInfo: state.link.port.getInfo(),
      unlock, developer: developerPage(),
      progress, log, signal: abort.signal,
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    // An fpvOS release: said to run only once the unit, back, says it does.
    const meta = after ? profileForDevice(after, state.link.port.getInfo())?.meta ?? profile.meta : null;
    state.flashed = img.catalog
      ? installResult({ model, release: img.catalog.release, secs, now: after ? meta.describe(after) : null,
        answers: profile.meta.releaseAnswers })
      : { ok: true, text: after ? `Flashed in ${secs} s. The device now reports ${after.firmware || after.name}.`
        : `Flashed in ${secs} s. The device is restarting; reconnect to check it.` };
    if (after) { state.info = after; state.profile = profileForDevice(after, state.link.port.getInfo()); state.unlockOverride = null; }
    log(state.flashed.text);
  } catch (e) {
    state.flashed = { ok: false, text: e.message };
    log(`flash failed${stage ? ` at ${stage}` : ''}: ${e.message}`, 'error');
    if (pageWasUpdated(e)) { state.flashed = { ok: false, text: STALE }; log(STALE, 'warn'); }
    // stock's updater stays in update mode until it is power-cycled
    if (profile.meta.leftInUpdateMode && ['unlock', 'clean', 'upload'].includes(stage))
      log('The unit may still be in update mode: unplug it and its power, plug it back in, then press Connect again.', 'warn');
    const host = profile.meta.diagnostics?.host;
    if (host && profile.meta.describe(info).fpvos)
      log(`For the full picture, while the unit is still in fpvOS or its recovery: ssh root@${host} fpvos-diag --dump > fpvos-diag.txt `
        + '(password root), and send that file with this log.', 'warn');
    setProgress({ stage: 'failed', frac: null, text: 'Failed' });
  } finally {
    releaseLock?.();
    state.operation = null;
    abort = null;
    $('reselect').hidden = true;
    if (state.link?.writer) watchLink(state.link);
    else if (state.link) disconnected();
    render();
  }
}

function canFlash() {
  return !!state.session && !state.busy && !state.connecting && selection().canFlash;
}

let currentStage = null;

function setProgress({ stage, frac, text }) {
  currentStage = stage;
  if (frac != null) $('bar').style.width = `${(frac * 100).toFixed(1)}%`;
  $('bar').dataset.state = stage === 'failed' ? 'failed' : stage === 'done' ? 'done' : 'run';
  $('stage-text').textContent = text;
  $('cancel').hidden = !state.busy || !['unlock', 'clean', 'upload'].includes(stage);
  const idx = STAGES.indexOf(stage);
  document.querySelectorAll('#stages li').forEach((li, i) => {
    li.dataset.state = stage === 'done' || i < idx ? 'done' : i === idx ? 'active' : '';
  });
}

async function networkMode() {
  if (!state.session || !state.profile?.transport.protocol.networkMode || state.busy) return;
  if (!await ask('Enable USB network mode?', state.profile.meta.notices.network, 'Enable')) return;
  try {
    await state.profile.transport.protocol.networkMode(state.session);
  } catch (e) {
    if (!(e instanceof LinkLostError)) log(`network mode: ${e.message}`, 'warn');
  }
  log('asked the device to switch to network mode');
}

// What each mode is, under the switch, and what to expect after switching.
// Bridge mode is kept across power cycles where the unit saves it (the Lite's,
// fpvOS_usb SAVED_MODE); a unit without (the P1, meta.bridgeKept false) starts
// in normal mode again.
const bridgeKept = () => state.profile?.meta.bridgeKept !== false;
const DEVICE_MODE_ABOUT = Object.freeze({
  normal: () => 'Normal: the unit uses its own radio',
  bridge: () => `Bridge: its radio is on USB for another device, until ${bridgeKept() ? 'you switch it back here' : 'it restarts'}`,
});
const DEVICE_MODE_ASK = Object.freeze({
  normal: () => 'The unit stops being a USB radio and flies with its own radio again.',
  bridge: () => 'The unit stops its own radio and video, and its AR8030 shows up on USB for the device it is '
    + `plugged into. It stays that way${bridgeKept() ? ', also after a power cycle,' : ''} until you switch it back to normal here`
    + (bridgeKept() ? '.' : ' or it restarts.'),
});
// back in normal mode the page shows the unit again by itself: nothing to say
const DEVICE_MODE_DONE = Object.freeze({
  normal: () => null,
  bridge: () => (bridgeKept()
    ? 'The unit is in bridge mode: plug it into the device that uses its radio. To switch it back, connect it here again.'
    : 'The unit is in bridge mode until it restarts: keep it powered if you move its USB cable to the device that '
      + 'uses its radio. To switch it back, connect it here again, or power it off and on.'),
});

async function switchDeviceMode(to) {
  const from = deviceModeOf(state.info), name = deviceModeRequest(from, to);
  const session = state.session;
  if (!session || !name || state.busy || !state.profile?.transport.protocol.deviceMode) return;
  const restart = from === 'update';
  if (!restart && !await ask(`Switch to ${to} mode?`, DEVICE_MODE_ASK[to](), 'Switch')) return;
  if (state.session !== session || state.busy) return;
  try {
    const r = await state.profile.transport.protocol.deviceMode(session, name);
    if (r.status !== 0) {
      state.flashed = { ok: false, text: `The unit refused ${to} mode: ${r.detail || `status ${r.status}`}.` };
      log(`${to} mode refused: ${r.detail || `status ${r.status}`}`, 'error');
      render();
      return;
    }
    log(`the unit is switching to ${to} mode${r.detail ? ` (${r.detail})` : ''}`);
  } catch (e) {
    if (!(e instanceof LinkLostError)) {
      state.flashed = { ok: false, text: `Switching to ${to} mode failed: ${e.message}` };
      log(`${to} mode: ${e.message}`, 'error');
      render();
      return;
    }
    log(`the unit went away while switching to ${to} mode`, 'warn');
  }
  // The unit re-enumerates (bridge mode under other USB IDs): this port is done.
  state.notice = restart ? 'The unit is restarting normally. Connect it again in a few seconds.' : DEVICE_MODE_DONE[to]();
  state.expectMode = to;
  await state.link?.close().catch(() => {});
  render();
}

// Sync time: the time zone and clock an install sends by itself (an fpvOS
// goggle's), now. The note says what the unit did with the time: kept by its
// battery clock, or only until it is switched off.
const clockNote = () => `From this computer: ${hostLocation().zone || 'its time zone'}`;
const syncsClock = (profile) => !!profile?.meta.clock || !!profile?.stages?.postflash?.includes(SEND_LOCATION);
async function syncTime() {
  const session = state.session;
  if (!session || state.busy || state.syncing) return;
  state.syncing = true; state.clockNote = 'Setting the time…';
  render();
  try {
    const r = await syncClock(session, { log });
    const at = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const zone = r.location ? ` · ${r.location.zone || r.location.tz}` : '';
    state.clockNote = !r.time ? (r.location ? 'Time zone set; this fpvOS cannot set the clock yet' : 'Not set: see the log')
      : `Set ${at} from this computer${zone} · ${/power-off/.test(r.time) ? 'until it is switched off' : 'kept by the battery clock'}`;
  } catch (e) {
    state.clockNote = `Sync failed: ${e.message}`;
  } finally {
    state.syncing = false;
    if (state.session === session) render();
  }
}

// Back to stock where the unit keeps it on its other bank (P1 Air,
// SteadyDigital, and the Lite when fpvOS went on over stock): the updater's
// "stock" request selects that bank and restarts. fpvOS stays on its own
// bank, but only an install from this page starts it again. Units without a
// stock copy are told how to get stock back.
const CADDX_AIR_UPDATE = 'download Caddx\'s Ascent air unit update and install it here with Choose a local file: '
  + 'it replaces fpvOS.';
// One line under Stock firmware; the rest (STOCK_RETURN_MORE) in the switch's
// confirmation, or behind How where there is no switch.
const STOCK_RETURN_SHORT = Object.freeze({
  bank: 'Kept on the other bank: switching restarts into it',
  'bank-if-kept': 'Kept on the other bank: switching restarts into it',
  flash: 'Not available: flash a stock image instead',
  restore: 'Not available: flash a stock image instead',
  // the VRX Pro: fpvOS runs from its SD card, stock stays on its flash
  card: 'Take out the fpvOS SD card: it starts stock',
});
const STOCK_RETURN_MORE = Object.freeze({
  // the Lite: stock stays on the other bank after fpvOS went on over it, until an fpvOS update
  'bank-if-kept': 'An fpvOS update writes over that bank, and the unit then refuses; to go back to stock after one, '
    + CADDX_AIR_UPDATE,
});
const STOCK_SWITCH = new Set(['bank', 'bank-if-kept']);
// A profile's stockReturn: a kind, or a function of what the unit reports.
const stockReturnOf = (profile, info) => {
  const r = profile?.meta.stockReturn;
  return (typeof r === 'function' ? r(info ?? {}) : r) ?? null;
};

async function switchToStock() {
  const session = state.session;
  if (!session || state.busy || !STOCK_SWITCH.has(stockReturnOf(state.profile, state.info))) return;
  const which = stockReturnOf(state.profile, state.info);
  if (!await ask('Switch to stock firmware?', 'The unit restarts into the stock firmware kept on its other bank. '
    + 'fpvOS stays installed but does not start again until you install it from this page.'
    + (STOCK_RETURN_MORE[which] ? ' ' + STOCK_RETURN_MORE[which] : ''), 'Switch to stock')) return;
  if (state.session !== session || state.busy) return;
  try {
    const r = await state.profile.transport.protocol.deviceMode(session, 'stock');
    if (r.status !== 0) {
      const why = r.detail || `status ${r.status}`;
      // the Lite says when its other bank holds no stock (an fpvOS update wrote over it)
      const hint = /unsupported/.test(why) ? 'Its fpvOS is too old for this; install a newer fpvOS first.'
        : /no (intact )?stock firmware/.test(why) ? 'To go back to stock, ' + CADDX_AIR_UPDATE : '';
      state.flashed = { ok: false, text: `The unit refused to switch to stock: ${why}. ${hint}`.trim() };
      log(`stock refused: ${why}`, 'error');
      render();
      return;
    }
    log(`the unit is switching to stock${r.detail ? ` (${r.detail})` : ''}`);
  } catch (e) {
    if (!(e instanceof LinkLostError)) {
      state.flashed = { ok: false, text: `Switching to stock failed: ${e.message}` };
      log(`stock: ${e.message}`, 'error');
      render();
      return;
    }
    log('the unit went away while switching to stock', 'warn');
  }
  state.notice = 'The unit is restarting into its stock firmware. To use fpvOS again, connect it and install fpvOS.';
  await state.link?.close().catch(() => {});
  render();
}

function ask(title, text, okLabel) {
  const d = $('ask');
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-ok').textContent = okLabel ?? 'OK';
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => {
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
  });
}

// One of several, each a button: resolves to its index, or -1 when cancelled.
function chooseOne(title, text, options) {
  const d = $('unit-choice');
  $('unit-choice-title').textContent = title;
  $('unit-choice-text').textContent = text;
  $('unit-choice-options').replaceChildren(...options.map((label, i) => {
    const b = el('button', label); b.value = String(i); return b;
  }));
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => {
    d.addEventListener('close', () => resolve(/^\d+$/.test(d.returnValue) ? Number(d.returnValue) : -1), { once: true });
  });
}

// ----------------------------------------------------------------- render --

function render() {
  const plan = selection();
  const supported = 'serial' in navigator;
  $('unsupported').hidden = supported;
  if (!supported && !window.isSecureContext) {
    $('unsupported').textContent = `Chrome only allows USB serial on https:// pages and on localhost, and this page `
      + `was opened from ${location.origin}. Open it as http://localhost on the computer that serves it, or in `
      + `chrome://flags enable "Insecure origins treated as secure" for ${location.origin}, then relaunch Chrome.`;
  }

  // nothing connected: Connect and its help; connected: the unit
  const info = state.info;
  $('start').hidden = !!state.link;
  $('device').hidden = !state.link;
  $('connect').disabled = !supported || state.busy || state.connecting;
  $('disconnect').disabled = state.busy || state.connecting;
  $('developer').hidden = !developerPage();
  if (state.link) state.notice = null;
  $('start-note').hidden = !state.notice;
  $('start-note').textContent = state.notice ?? '';

  // fpvOS's device modes: the switch, or the way out of update mode. In bridge
  // mode the radio is another device's: nothing to install until it is back.
  const deviceMode = state.session && state.profile?.transport.protocol.deviceMode ? deviceModeOf(state.info) : null;
  // the switch, under Tools, on firmware that keeps bridge mode, and always
  // for a unit already in it: then the only way back, so Tools opens
  // installed fpvOS (normal mode): the way back to stock, also under Tools;
  // a unit whose fpvOS service has no device modes (the VRX) is always fpvOS
  const onFpvos = deviceMode === 'normal' || !!state.session && !!info && !!state.profile
    && !state.profile.transport.protocol.deviceMode && state.profile.meta.describe(info).fpvos;
  const stockReturn = onFpvos ? stockReturnOf(state.profile, info) : null;
  const clock = onFpvos && info?.name === 'fpvOS updater' && syncsClock(state.profile);
  $('tools').hidden = !(deviceMode === 'bridge' || deviceMode === 'normal' && state.profile.meta.deviceModes?.(state.info) || stockReturn || clock);
  if (deviceMode === 'bridge' && $('tools').dataset.mode !== 'bridge') $('tools').open = true;
  $('tools').dataset.mode = deviceMode ?? '';
  // a unit this page only has Tools for (the VRX Pro): open them once
  if (state.profile?.meta.installs === false && !$('tools').hidden && $('tools').dataset.unit !== state.profile.meta.id) $('tools').open = true;
  $('tools').dataset.unit = $('tools').hidden ? '' : state.profile?.meta.id ?? '';
  for (const to of ['normal', 'bridge']) {
    $(`mode-${to}`).setAttribute('aria-checked', String(deviceMode === to));
    $(`mode-${to}`).disabled = state.busy || state.connecting || !deviceModeRequest(deviceMode, to) && deviceMode !== to;
  }
  $('device-mode-note').textContent = DEVICE_MODE_ABOUT[deviceMode]?.() ?? '';
  $('device-mode').hidden = !(deviceMode === 'bridge' || deviceMode === 'normal' && state.profile.meta.deviceModes?.(state.info));
  $('stock-return').hidden = !stockReturn;
  $('stock-return-note').textContent = STOCK_RETURN_SHORT[stockReturn] ?? '';
  $('stock-switch').hidden = !STOCK_SWITCH.has(stockReturn);
  $('stock-switch').disabled = state.busy || state.connecting;
  $('update-mode').hidden = deviceMode !== 'update';
  // the goggle's clock: on installed fpvOS whose installs send it (not air units)
  $('clock').hidden = !clock || deviceMode === 'bridge';
  if ($('clock').hidden) state.clockNote = null;
  $('sync-time').disabled = state.busy || state.connecting || !!state.syncing;
  $('clock-note').textContent = state.clockNote ?? clockNote();
  $('mode-restart').disabled = state.busy || state.connecting;
  $('firmware').hidden = deviceMode === 'bridge' || !!state.stranded || state.profile?.meta.installs === false;
  $('installs-elsewhere').hidden = !(state.profile?.meta.installs === false && deviceMode !== 'bridge');
  const about = info && state.profile ? state.profile.meta.describe(info) : null;
  $('device-name').textContent = about?.model ?? (state.stranded ? `${state.stranded.meta.updateModeModel}, in update mode`
    : info ? 'Unsupported device' : 'Connecting…');
  // fpvOS's updater in RAM (a stock unit's recovery, or the updater an install
  // restarts into) reports the fpvOS version it was built from: it is not the
  // unit's firmware, and stays only until the next restart
  const updaterOnly = info?.detail === 'clean RAM mode';
  $('device-firmware').textContent = !about ? '' : updaterOnly ? 'Running the fpvOS updater temporarily' : `Runs ${about.firmware}`;

  // what to flash: the newest release for this unit unless something else was chosen
  const releases = releasesFor(state.profile);
  // a bundle per unit is never chosen for the user: the page cannot tell the units apart
  if (!state.pick && releases.length && !releases[0].unit) state.pick = releases[0].key;
  if (!state.pick && state.localFile) state.pick = 'file';
  const options = [...releases.map((e) => [e.key,
    `fpvOS ${e.release}${e.unitName ? ` · ${e.unitName}` : ''}${e.release === releases[0].release ? ' · latest' : ''}`]),
    // a test build's folder (one per build) is a line under its name in the list
    ...state.tests.map((t) => [`test:${t.path}`, `${t.path.split('/').pop()} · test`,
      t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : '']),
    ...(state.localFile ? [['file', `Local file: ${state.localFile.name}`]] : [])];
  // only test builds: none is fetched before it is chosen
  if (!state.pick && options.length) options.unshift(['', releases.length ? 'Choose the firmware for your unit' : 'Choose a test build']);
  if (!options.length) options.push(['', state.catalog === undefined ? 'Looking for fpvOS releases…' : 'No fpvOS release for this device']);
  const key = JSON.stringify(options);
  if ($('release').dataset.key !== key) {
    $('release').dataset.key = key;
    $('release').replaceChildren(...options.map(([value, text, sub]) => {
      const o = el('option', text);
      o.value = value;
      if (sub) o.dataset.sub = sub;
      return o;
    }));
  }
  $('release').value = state.pick;
  $('release').disabled = state.busy || state.connecting || options.length < 2;
  renderPicker();
  $('choose-file').disabled = state.busy;
  $('netmode').disabled = !state.session || !state.profile?.transport.protocol.networkMode || state.busy || state.connecting;
  const p1Available = supported && 'hid' in navigator;
  $('p1-preparation').hidden = state.p1Stage == null;
  $('recovery-app').hidden = state.recoveryApp == null;
  $('p1-browser-support').hidden = p1Available;
  $('p1-stock-confirm').disabled = state.busy;
  // Walk the two steps: exactly one is the lit, clickable action; the finished
  // step is greyed and ticked, and the later step stays blocked until its turn.
  const p1Ready = p1Available && $('p1-stock-confirm').checked && !state.busy && !state.connecting && !state.link;
  setP1Step($('p1-enter-bootloader'), p1Ready && state.p1Stage === 'restart', state.p1Stage === 'recovery' || state.p1Stage === 'done');
  setP1Step($('p1-load-recovery'), p1Ready && state.p1Stage === 'recovery', state.p1Stage === 'done');
  $('p1-preparation-cancel').hidden = !state.preparing;
  const unlockFeature = state.profile?.meta.unlock;
  $('unlock-options').hidden = !unlockFeature || !pickedIsFile();
  $('unlock-before-flash').disabled = state.busy || !plan.unlockAvailable;
  $('unlock-before-flash').checked = plan.unlockSelected;
  $('unlock-label').textContent = unlockFeature?.label ?? '';
  $('unlock-hint').textContent = !plan.unlockAvailable ? 'Connect a healthy normal-mode standard VRX with a valid reported firmware version to use preflash unlock.'
    : state.unlockOverride != null ? `Manually ${plan.unlockSelected ? 'enabled' : 'disabled'} for this selection. Signed firmware validation remains enabled.`
    : plan.automaticUnlock ? `Automatically selected for downgrade: ${state.image.parsed.versionText} < ${plan.currentVersion.join('.')}. One-shot RAM overlay; signed firmware validation remains enabled.`
    : !state.image?.md5 || state.image.parsed.profileId !== state.profile.meta.id ? 'Choose a valid matching image to compare with the connected firmware. You can also select unlock manually.'
    : 'Automatically off for equal/newer images. You can enable it manually; signed firmware validation remains enabled.';
  $('stage-unlock').hidden = !plan.unlockSelected;
  $('profile-hint').textContent = state.profile ? `Detected: ${state.profile.meta.name}.`
    : 'Connect a device to select its image from an archive.';
  $('unit-info').hidden = !info;
  if (info) {
    const rows = [
      ['Profile', state.profile?.meta.name ?? 'unsupported'],
      // an fpvOS unit reports a stock firmware name for the vendor's tools
      ['Firmware', about?.fpvos ? about.firmware : info.firmware],
      // fpvOS's own updater (VRX, P1) reports the bundle it installed
      [/^[0-9a-f]{64}$/.test(info.firmware) ? 'Installed bundle' : 'Reported as', about?.fpvos ? info.firmware : ''],
      ['Device', info.name],
      ['Hardware', info.hardware],
      ['Serial', info.serial],
      ['SDK', about?.fpvos ? '' : info.sdk],
      // 0: an updater that does not measure it
      ['CPU temperature', info.cpuTemp ? `${info.cpuTemp} °C` : ''],
      ['Max chunk', info.maxChunk ? formatBytes(info.maxChunk) : ''],
    ].filter(([, v]) => v);
    $('unit-info').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', k), el('dd', v)]));
  }

  // the chosen file's details; a downloaded release is shown only by its checks
  const image = state.image;
  const fromCatalog = !!image?.catalog;
  const img = fromCatalog ? null : image;
  const current = pickedIsFile() ? !!img && img.file === pickedFile() : fromCatalog && image.catalog.key === state.pick;
  $('image-details').hidden = !pickedIsFile() || !current;
  $('file').disabled = state.busy;
  $('file-info').hidden = !img;
  $('file-status').hidden = !img?.loading;
  $('file-status').textContent = img?.loading ? `${img.loading}…` : '';
  const p = img?.parsed;
  $('file-meta').hidden = !p;
  $('sections').hidden = !p?.sections.length;
  if (img) $('file-name').textContent = img.name ?? img.file.name;
  if (p) {
    const headings = $('sections').querySelectorAll('th');
    img.view.columns.forEach((text, i) => { headings[i].textContent = text; });
    $('file-meta').replaceChildren(...img.view.facts.flatMap(([k, v, cls]) => [el('dt', k), el('dd', v, cls)]));
    $('sections').querySelector('tbody').replaceChildren(...img.view.rows.map((row) => {
      const tr = document.createElement('tr');
      row.forEach((text, i) => tr.append(el('td', text, i === 1 || i === 2 ? 'num' : '')));
      return tr;
    }));
  }

  // checks of what is selected: all of them for a file, only what needs
  // attention for a published release
  const cs = current ? plan.issues : [];
  const shown = fromCatalog ? cs.filter((c) => c.level !== 'info') : cs;
  $('checks').replaceChildren(...shown.map((c) => {
    const li = el('li', c.text);
    li.dataset.level = c.level;
    return li;
  }));
  $('checks').hidden = !shown.length;

  // the main button
  const entry = pickedRelease();
  const installed = !!state.flashed?.ok && current;
  const errors = cs.some((c) => c.level === 'error');
  $('flash').hidden = installed;
  $('flash').disabled = state.busy || state.connecting || !state.session
    || (pickedIsFile() ? !current || !canFlash() : !entry);
  $('flash').textContent = state.downloading ? 'Downloading…'
    : state.operation ? (fromCatalog ? 'Installing…' : 'Flashing…')
    : pickedIsFile() ? (plan.unlockSelected ? 'Unlock and flash' : 'Flash this file')
    : entry ? `Install fpvOS ${entry.release}${entry.unitName ? ` · ${entry.unitName}` : ''}` : 'Install';
  $('cancel').hidden = !state.operation || !['unlock', 'clean', 'upload'].includes(currentStage);
  $('progress').hidden = !state.operation && !state.downloading && !state.flashed;
  $('keep-plugged').hidden = !state.operation;
  $('stage-download').hidden = !fromCatalog && !state.downloading;
  $('result').hidden = !state.flashed;
  $('result-log').hidden = !state.flashed || state.flashed.ok;
  if (state.flashed) {
    $('result').dataset.ok = state.flashed.ok;
    $('result').textContent = state.flashed.text;
  }
  $('hint').textContent = !state.link ? 'Connect a device first.'
    : state.stranded ? 'An earlier attempt left it in update mode, where it cannot be checked. Unplug it and its power, '
      + 'wait a few seconds, plug it back in, then press Connect again: it starts normally, and the install can start over.'
    : state.busy || state.connecting ? ''
    : installed ? 'Done. You can unplug the device.'
    : !state.pick ? (state.catalog === undefined ? 'Looking for fpvOS releases…'
      : releases.length ? 'Choose the firmware for your unit. The wrong one leaves it with no picture.'
      : state.tests.length ? 'Choose a test build, or a local file.'
      : state.testDir ? 'No fpvOS release for this device, and no test build in test-firmware/. Choose a local file.'
      : 'This page has no fpvOS release for this device yet. Choose a local file.')
    : pickedIsFile() ? (!current ? 'Choose a firmware image.' : img.loading ? 'Unpacking the firmware.'
      : errors ? 'Fix the problems above first.' : '')
    : errors ? 'This release cannot be installed on this device.'
    : info?.detail === 'clean RAM mode' ? 'It is running the fpvOS updater temporarily: this installs the chosen release.'
    : about?.fpvos ? 'It already runs fpvOS: this installs the chosen release over it.' : '';
}

// The firmware list, drawn by the page over the hidden select: a button that
// shows the choice, and a list that opens under it (mouse or arrow keys).
// A long name is cut short in the button and wraps in the list; tags stay whole.
function pickerItem(option, i) {
  const [name, ...tags] = option.textContent.split(' · ');
  const li = document.createElement('li');
  const label = el('span', name, 'name');
  if (option.dataset.sub && i >= 0) label.append(el('small', option.dataset.sub));
  li.append(label);
  li.id = `release-option-${i}`;
  li.setAttribute('role', 'option');
  li.dataset.value = option.value;
  li.setAttribute('aria-selected', String(option.value === $('release').value));
  for (const t of tags) li.append(el('span', t, 'tag'));
  return li;
}

function renderPicker() {
  const select = $('release'), button = $('release-button'), list = $('release-list');
  const options = [...select.options];
  const chosen = options.find((o) => o.value === select.value) ?? options[0];
  button.replaceChildren(...(chosen ? [...pickerItem(chosen, -1).childNodes] : []));
  button.disabled = select.disabled;
  if (select.disabled) closePicker();
  list.replaceChildren(...options.map(pickerItem));
}

let pickerActive = -1;
function openPicker() {
  if ($('release-button').disabled) return;
  loadTests();
  const items = [...$('release-list').children];
  $('release-list').hidden = false;
  $('release-button').setAttribute('aria-expanded', 'true');
  setPickerActive(Math.max(0, items.findIndex((li) => li.getAttribute('aria-selected') === 'true')));
}
function closePicker() {
  $('release-list').hidden = true;
  $('release-button').setAttribute('aria-expanded', 'false');
}
function setPickerActive(i) {
  const items = [...$('release-list').children];
  pickerActive = Math.min(Math.max(i, 0), items.length - 1);
  items.forEach((li, n) => li.classList.toggle('active', n === pickerActive));
  items[pickerActive]?.scrollIntoView({ block: 'nearest' });
  $('release-button').setAttribute('aria-activedescendant', items[pickerActive]?.id ?? '');
}
function choosePicked(value) {
  closePicker();
  if (value == null) return;
  $('release-button').focus();
  if (value !== $('release').value) { $('release').value = value; $('release').dispatchEvent(new Event('change')); }
}

function el(tag, text, cls) {
  const e = document.createElement(tag);
  e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

// A preparation step is either the lit next action (enabled, lemon green),
// finished (greyed and ticked), or still blocked (plain greyed, not yet).
function setP1Step(btn, active, done) {
  btn.disabled = !active;
  btn.classList.toggle('step-active', active);
  btn.classList.toggle('step-done', !active && done);
}

// ------------------------------------------------------------------ wiring --

function init() {
  render();
  loadCatalog();
  loadTests();
  // a build copied into test-firmware/ while the page was open
  window.addEventListener('focus', () => loadTests());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadTests(); });
  if (!('serial' in navigator)) return;

  $('connect').onclick = connect;
  $('p1-stock-confirm').onchange = () => {
    state.p1Stage = $('p1-stock-confirm').checked ? (state.p1Stage ?? 'restart') : null;
    render();
  };
  $('p1-enter-bootloader').onclick = () => prepareStock(false);
  $('p1-load-recovery').onclick = () => prepareStock(true);
  $('p1-preparation-cancel').onclick = () => preparationAbort?.abort();
  $('disconnect').onclick = disconnect;
  $('netmode').onclick = networkMode;
  for (const to of ['normal', 'bridge']) $(`mode-${to}`).onclick = () => { if (deviceModeOf(state.info) !== to) switchDeviceMode(to); };
  $('mode-restart').onclick = () => switchDeviceMode('normal');
  $('stock-switch').onclick = () => switchToStock();
  $('sync-time').onclick = syncTime;
  $('reselect').onclick = reselect;
  $('flash').onclick = go;
  $('release').onchange = () => pick($('release').value);
  $('release-button').onclick = () => ($('release-list').hidden ? openPicker() : closePicker());
  $('release-list').onclick = (e) => { const li = e.target.closest('li'); if (li) choosePicked(li.dataset.value); };
  $('release-list').onmousemove = (e) => {
    const li = e.target.closest('li');
    if (li) setPickerActive([...$('release-list').children].indexOf(li));
  };
  $('release-button').onkeydown = (e) => {
    const open = !$('release-list').hidden;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) openPicker();
      else setPickerActive(pickerActive + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (open && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      choosePicked($('release-list').children[pickerActive]?.dataset.value);
    } else if (open && (e.key === 'Escape' || e.key === 'Tab')) closePicker();
  };
  document.addEventListener('click', (e) => { if (!e.target.closest('.picker')) closePicker(); });
  $('choose-file').onclick = () => $('file').click();
  $('result-log').onclick = () => navigator.clipboard.writeText(logText());
  $('unlock-before-flash').onchange = () => { state.unlockOverride = $('unlock-before-flash').checked; render(); };
  $('cancel').onclick = () => { abort?.abort(); log('cancelling after the current step', 'warn'); };
  // cleared after each pick: choosing the same file again fires no change
  // event otherwise, and the pick would be silently ignored
  $('file').onchange = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    chooseLocal(f);
  };
  $('verbose').onchange = () => {
    $('log').replaceChildren();
    logLines.forEach(showLogLine);
  };
  $('copy-log').onclick = () => navigator.clipboard.writeText(logText());
  $('save-log').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([logText()], { type: 'text/plain' }));
    a.download = `fpvos-flasher-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  window.addEventListener('beforeunload', (e) => { if (state.busy) e.preventDefault(); });
  // a file dropped anywhere on the page is a local file; the browser would
  // otherwise open it and leave the page
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); chooseLocal(e.dataTransfer.files[0]); });

  // plug in = connect, for a unit this page was allowed before
  navigator.serial.addEventListener('connect', (e) => { if (isOurs(e.target)) autoConnect(e.target); });
  document.addEventListener('visibilitychange', () => autoConnect());
  autoConnect();
}

init();
