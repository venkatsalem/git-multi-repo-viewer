import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function hasNodeModule(pkgName) {
  return fs.existsSync(path.join(rootDir, 'node_modules', ...pkgName.split('/')));
}

const requiredBuildPkgs = [
  'typescript',
  'vite',
  '@vitejs/plugin-react',
  '@electron/packager'
];

if (requiredBuildPkgs.some((pkg) => !hasNodeModule(pkg))) {
  console.log(
    'Missing build devDependencies (run "npm install --include=dev"). Installing now...'
  );
  if (process.env.npm_execpath) {
    execFileSync(
      process.execPath,
      [process.env.npm_execpath, 'install', '--include=dev'],
      { cwd: rootDir, stdio: 'inherit' }
    );
  } else {
    execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', '--include=dev'],
      { cwd: rootDir, stdio: 'inherit', shell: process.platform === 'win32' }
    );
  }
}

const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');

function runNode(scriptPath, args) {
  execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: rootDir,
    stdio: 'inherit'
  });
}

runNode(tscBin, ['-p', 'tsconfig.json']);
runNode(viteBin, ['build']);
runNode(tscBin, ['-p', 'tsconfig.electron.json']);
