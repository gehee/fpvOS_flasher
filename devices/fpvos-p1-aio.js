// BETAFPV P1 AIO: the P1 Air's board on a 32 MiB SPI NOR, running fpvOS from
// the NOR's bank 1 with stock on bank 0 (fpvOS board/p1-aio). Its updater
// (USB 1d6b:0104, hardware "P1_AIO", serial "fpvos-p1-aio") rewrites bank 1 in
// place, fpvOS running from RAM, and its "stock" request selects bank 0 again.
//
// Updates and the return to stock here. A stock AIO reaches fpvOS through the
// Flasher Companion: on its stock firmware it is a stock P1 over USB (the
// Sirius serial port, 1d6b:0101), so Connect offers it with the other stock
// P1s, and choosing it hands it to the app (companion: no browser
// preparation). The app installs from stock over the AIO's own USB network,
// with this page's firmware (its catalog's fpvos-p1-aio .fwu).
//
// An update erases the boot record that selects bank 1 first, so a power cut
// at any point boots stock; stock's bank, U-Boot and the factory partition are
// never written. Not run on hardware.
import { ASCENT_TRANSPORT, ASCENT_PROTOCOL } from '../transports/ascent.js';
import { defineDevice, fpvosVersion } from './common.js';
import { FPVOS_PREPARE, FPVOS_TRANSFER, FPVOS_INSTALL, FPVOS_REBOOT_VERIFY } from '../stages/fpvos.js';
import { parseFpvosBundle, bundleForBoard } from './fpvos-bundle.js';
import { P1_STOCK_USB } from '../transports/p1-hid.js';

const BOARD = 1345405257;   // 0x50314149 "P1AI", fpvOS's backends/p1-aio/profile.json

// limits: the bank-1 partitions (kernel1, dtb1, userapp1)
export const parseP1AioBundle = (bytes) => parseFpvosBundle(bytes, {
  board: BOARD, boardName: 'BETAFPV P1 AIO / P1_AIO', maxSize: 16777216,
  names: ['kernel.img', 'betafpv-p1-aio.dtb', 'rootfs.squashfs'],
  limits: [0x3a0000, 0x40000, 0x830000],
});

export const matchesFpvosP1Aio = (info) => info.name === 'fpvOS updater'
  && info.hardware === 'P1_AIO' && info.serial === 'fpvos-p1-aio' && info.status === 0;

export const FPVOS_P1_AIO = defineDevice({
  meta: {
    // fpvOS answers SSH here (root/root): fpvos-diag's report
    diagnostics: Object.freeze({ host: '192.168.2.1' }),
    id: 'fpvos-p1-aio', name: 'BETAFPV P1 AIO · fpvOS', models: ['BETAFPV P1 AIO · fpvOS'],
    usb: [{ usbVendorId: 0x1d6b, usbProductId: 0x0104 }],
    deviceVersion: () => null,
    describe: (info) => ({ model: 'BETAFPV P1 AIO', fpvos: true, firmware: fpvosVersion(info) }),
    // stock stays on bank 0: the updater's "stock" request selects it and
    // restarts (fpvos-update nand stock)
    stockReturn: 'bank',
    preparation: Object.freeze({ companion: true, serialFilter: P1_STOCK_USB,
      ui: Object.freeze({ name: 'BETAFPV P1 AIO', title: 'Stock BETAFPV P1 AIO',
        confirm: 'This is a P1 AIO (the all-in-one board) on stock firmware 2.1.2.',
        // there is no Flasher Companion for this system (Linux, ChromeOS)
        noCompanion: 'fpvOS goes onto a stock P1 AIO with the fpvOS Flasher Companion app, which has builds for macOS '
          + 'and Windows only: there is no way to do it from this browser. Run the app on a Mac or a Windows PC once; '
          + 'after that, updates work from this page on any computer.',
        // why the app, in the Companion panel; then what it asks for, after its first step
        appWhy: 'fpvOS goes onto a stock P1 AIO over the AIO\'s own USB network, which a browser cannot reach',
        appNote: 'When it asks which unit this is, choose BETAFPV P1 AIO. It asks for the AIO\'s stock root password '
          + '(BETAFPV\'s), installs fpvOS on the AIO\'s spare flash bank and then switches to it; stock stays on its own bank.' }) }),
    identity: { matches: matchesFpvosP1Aio, normalMatches: (a, b) => matchesFpvosP1Aio(a) && matchesFpvosP1Aio(b) },
    image: { pattern: /\.fwu$/i, detect: (b) => bundleForBoard(b, BOARD), parse: parseP1AioBundle,
      columns: ['Component', 'Size', 'Offset', 'Update flag'],
      checks: (p) => [['Bundle SHA-256', p.sha256 ?? ''], ['Operation', 'Install fpvOS']] },
    notices: { flash: 'Keep external power connected throughout the update. Updates a P1 AIO already running fpvOS; a stock AIO is installed with the fpvOS Flasher Companion. fpvOS is rewritten on its own bank of the NOR, and stock is selected while it is written, so a power cut boots stock; stock, U-Boot and factory calibration are never written. Unsigned development firmware.' },
  },
  transport: Object.freeze({ ...ASCENT_TRANSPORT, strictReplies: true,
    protocol: Object.freeze({ createSession: ASCENT_PROTOCOL.createSession, deviceMode: ASCENT_PROTOCOL.deviceMode }),
    // a NOR erases slowly: about 14 MiB of bank 1 at 4 KiB sectors
    timeouts: Object.freeze({ ...ASCENT_TRANSPORT.timeouts, connect: 30000, install: 15 * 60000 }) }),
  stages: { preflash: [FPVOS_PREPARE], flash: [FPVOS_TRANSFER, FPVOS_INSTALL], postflash: [FPVOS_REBOOT_VERIFY] },
});
