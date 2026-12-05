import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { packager } from '@electron/packager';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const assetsDir = path.join(rootDir, 'assets');

// Usage: node scripts/package.mjs [--platform=win32|darwin|linux] [--arch=x64|arm64|universal]
// Defaults to the machine you are building on.
function readArg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const platform = readArg('platform', process.platform);
const arch = readArg('arch', process.arch);

if (!['win32', 'darwin', 'linux'].includes(platform)) {
  console.error(`Unsupported platform: ${platform}`);
  process.exit(1);
}

if (platform === 'darwin' && process.platform !== 'darwin') {
  console.warn(
    'Warning: macOS apps should be packaged on a Mac. Cross-packaging from ' +
      'another OS cannot sign the app and may break framework symlinks.'
  );
}

/**
 * Builds assets/icon.icns from assets/icon.png (512x512) if it is missing.
 * An .icns file may embed PNG data directly ("ic09" = 512x512).
 */
function ensureIcns() {
  const icnsPath = path.join(assetsDir, 'icon.icns');
  if (fs.existsSync(icnsPath)) return icnsPath;
  const png = fs.readFileSync(path.join(assetsDir, 'icon.png'));
  const entryHeader = Buffer.alloc(8);
  entryHeader.write('ic09', 0, 'ascii');
  entryHeader.writeUInt32BE(8 + png.length, 4);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 'ascii');
  fileHeader.writeUInt32BE(8 + 8 + png.length, 4);
  fs.writeFileSync(icnsPath, Buffer.concat([fileHeader, entryHeader, png]));
  console.log('Generated', icnsPath);
  return icnsPath;
}

function iconFor(target) {
  if (target === 'win32') return path.join(assetsDir, 'icon.ico');
  if (target === 'darwin') return ensureIcns();
  return path.join(assetsDir, 'icon.png');
}

/**
 * Optional macOS signing/notarization, enabled only when the environment
 * provides credentials:
 *   MACOS_SIGN_IDENTITY         e.g. "Developer ID Application: Name (TEAMID)"
 *   APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID   (for notarization)
 */
function macSigningOptions() {
  const opts = {};
  if (process.env.MACOS_SIGN_IDENTITY) {
    opts.osxSign = { identity: process.env.MACOS_SIGN_IDENTITY };
    if (
      process.env.APPLE_ID &&
      process.env.APPLE_APP_SPECIFIC_PASSWORD &&
      process.env.APPLE_TEAM_ID
    ) {
      opts.osxNotarize = {
        appleId: process.env.APPLE_ID,
        appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD,
        teamId: process.env.APPLE_TEAM_ID
      };
    }
  }
  return opts;
}

async function main() {
  const appPaths = await packager({
    dir: rootDir,
    name: 'GitSangam',
    platform,
    arch,
    out: path.join(rootDir, 'release'),
    overwrite: true,
    prune: false,
    icon: iconFor(platform),
    appBundleId: 'com.venkat.gitsangam',
    appCategoryType: 'public.app-category.developer-tools',
    // Lets users drop a folder on the Dock icon / use "Open With".
    extendInfo: {
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: 'Folder',
          CFBundleTypeRole: 'Viewer',
          LSHandlerRank: 'Alternate',
          LSItemContentTypes: ['public.folder']
        }
      ]
    },
    ...(platform === 'darwin' ? macSigningOptions() : {}),
    win32metadata: {
      CompanyName: 'GitSangam',
      FileDescription: 'GitSangam — Cross-Repository Git Workbench',
      ProductName: 'GitSangam',
      InternalName: 'GitSangam',
      OriginalFilename: 'GitSangam.exe'
    },
    ignore: [
      /^\/src($|\/)/,
      /^\/electron($|\/)/,
      /^\/shared($|\/)/,
      /^\/scripts($|\/)/,
      /^\/\.git($|\/)/,
      /^\/node_modules($|\/)/,
      /^\/release($|\/)/,
      /^\/tsconfig.*\.json$/,
      /^\/vite\.config\.ts$/,
      /^\/index\.html$/,
      /^\/README\.md$/,
      /^\/\.gitignore$/
    ]
  });

  console.log('Packaged app to:', appPaths.join(', '));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
