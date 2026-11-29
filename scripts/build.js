// Builds the injected script from src/core.js + src/ui.js for every shell.
//   npm run build
// Writes:
//   dist/userscript/yeghadam.user.js        userscript for Safari on iOS (Userscripts app) and other userscript managers
//   dist/extension/                         unpacked browser extension (load it as is, or zip it)
//   android/app/src/main/assets/yeghadam.js the script the Android app injects
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const at = (...p) => path.join(root, ...p);
const { version } = require(at('package.json'));

const banner = (shell) => `/*
 * Yeghadam ${version} (${shell}). Generated from src/core.js and src/ui.js by scripts/build.js.
 * Only asks Snapp or Tapsi for price quotes (and reads public map tiles). It never requests a ride.
 */
`;
// The panel's face (Vazirmatn, SIL OFL 1.1, Persian subset) goes into the script itself, so every shell has it.
const font = fs.readFileSync(at('android', 'app', 'src', 'main', 'assets', 'Vazirmatn.woff2')).toString('base64');
const ui = fs.readFileSync(at('src', 'ui.js'), 'utf8');
if (!ui.includes("'__YEGHADAM_FONT__'")) throw new Error('src/ui.js has no font placeholder');
const body = fs.readFileSync(at('src', 'core.js'), 'utf8') + '\n' + ui.replace("'__YEGHADAM_FONT__'", () => `'${font}'`);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  console.log('wrote', path.relative(root, file));
}

// browser extension
const ext = at('dist', 'extension');
fs.rmSync(ext, { recursive: true, force: true });
const manifest = JSON.parse(fs.readFileSync(at('extension', 'manifest.json'), 'utf8'));
manifest.version = version;
write(path.join(ext, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
write(path.join(ext, 'content.js'), banner('browser extension') + body);
for (const file of ['relay.js', 'background.js']) {
  write(path.join(ext, file), fs.readFileSync(at('extension', file), 'utf8'));
}
for (const icon of fs.readdirSync(at('extension', 'icons'))) {
  fs.mkdirSync(path.join(ext, 'icons'), { recursive: true });
  fs.copyFileSync(at('extension', 'icons', icon), path.join(ext, 'icons', icon));
}

// Firefox has no extension service workers: the same files, with the background as an event page.
const ff = at('dist', 'extension-firefox');
fs.rmSync(ff, { recursive: true, force: true });
fs.cpSync(ext, ff, { recursive: true });
const ffManifest = Object.assign({}, manifest, { background: { scripts: ['background.js'] } });
write(path.join(ff, 'manifest.json'), JSON.stringify(ffManifest, null, 2) + '\n');

// Android
write(at('android', 'app', 'src', 'main', 'assets', 'yeghadam.js'), banner('Android') + body);

// Userscript: one file for both services, run in the page itself like the extension's page-world content script.
// A single page cannot reach the other service's tab, so the price comparison is switched off.
const userscript = `// ==UserScript==
// @name         Yeghadam (یه‌قدم)
// @description  Finds a cheaper pickup or drop-off point a few steps away in the Snapp and Tapsi web apps. Unofficial; it only asks for price quotes.
// @version      ${version}
// @match        https://app.snapp.taxi/*
// @match        https://app.tapsi.cab/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// @license      MIT
// ==/UserScript==
`;
write(at('dist', 'userscript', 'yeghadam.user.js'), userscript + banner('userscript') + 'window.YeghadamNoPeer = true;\n' + body);
