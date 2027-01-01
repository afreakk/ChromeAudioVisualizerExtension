import { readFile, rm, writeFile } from 'node:fs/promises';
import { defineConfig } from 'wxt';

// wxt 0.21 zips with @aklinker1/zero-zip, which writes the invalid MS-DOS date 0 ("1980-00-00")
// on every entry (aklinker1/zero-zip#3). Stamp a real date: SOURCE_DATE_EPOCH if set, else now.
// Only the header date/time fields change; file data and CRCs stay as written.
async function fixZipDates(zipPath: string): Promise<void> {
    const zip = await readFile(zipPath);
    const epoch = process.env.SOURCE_DATE_EPOCH;
    const d = epoch ? new Date(Number(epoch) * 1000) : new Date();
    const year = d.getUTCFullYear();
    if (!(year >= 1980 && year <= 2107)) throw new Error(`Zip date out of MS-DOS range: ${epoch}`);
    const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
    const date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
    const layoutError = new Error(`${zipPath}: unexpected zip layout, zip dates not fixed`);
    const eocd = zip.length - 22; // zero-zip writes no archive comment
    if (zip.readUInt32LE(eocd) !== 0x06054b50) throw layoutError;
    let entry = zip.readUInt32LE(eocd + 16);
    for (let i = zip.readUInt16LE(eocd + 10); i > 0; i--) {
        const local = zip.readUInt32LE(entry + 42);
        if (zip.readUInt32LE(entry) !== 0x02014b50 || zip.readUInt32LE(local) !== 0x04034b50) throw layoutError;
        zip.writeUInt16LE(time, entry + 12);
        zip.writeUInt16LE(date, entry + 14);
        zip.writeUInt16LE(time, local + 10);
        zip.writeUInt16LE(date, local + 12);
        entry += 46 + zip.readUInt16LE(entry + 28) + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32);
    }
    if (entry !== eocd) throw layoutError;
    await writeFile(zipPath, zip);
}

// On failure delete the zip, so a zero-dated one can't be uploaded by hand.
function fixZipDatesOrDelete(zipPath: string): Promise<void> {
    return fixZipDates(zipPath).catch(async (error) => {
        await rm(zipPath, { force: true });
        throw error;
    });
}

export default defineConfig({
    hooks: {
        'zip:extension:done': (_wxt, zipPath) => fixZipDatesOrDelete(zipPath),
        'zip:sources:done': (_wxt, zipPath) => fixZipDatesOrDelete(zipPath),
    },
    webExt: {
        startUrls: ['https://hearthis.at/popular/'],
        chromiumArgs: ['--remote-debugging-port=9333'],
    },
    manifest: {
        permissions: ['tabCapture', 'offscreen'],
        action: {
            default_icon: 'icon/icon256.png',
        },
        // Shortcut for the toolbar action (fires action.onClicked). Users can rebind it at
        // chrome://extensions/shortcuts. On macOS plain Ctrl becomes ⌘, and ⌘Q quits the browser.
        commands: {
            _execute_action: {
                suggested_key: { default: 'Ctrl+Q', mac: 'MacCtrl+Q' },
            },
        },
    },
    vite: () => ({
        server: {
            cors: true,
        },
    }),
});
