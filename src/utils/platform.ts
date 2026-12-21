// Platform-aware labels and comparisons for the renderer.
function fallbackPlatform(): string {
  if (window.gitViewer?.platform) return window.gitViewer.platform;
  if (typeof navigator !== 'undefined') {
    const nav = navigator.platform.toLowerCase();
    if (nav.includes('mac')) return 'darwin';
    if (nav.includes('win')) return 'win32';
    return 'linux';
  }
  return 'win32';
}

function getRevealLabel(platform: string): string {
  if (platform === 'darwin') return 'Reveal in Finder';
  if (platform === 'win32') return 'Show in Explorer';
  return 'Show in File Manager';
}

let currentPlatform: string = fallbackPlatform();

export let isMac: boolean = currentPlatform === 'darwin';
export let isWindows: boolean = currentPlatform === 'win32';
export let revealInFileManagerLabel: string = getRevealLabel(currentPlatform);

/** Updates live platform exports once async bootstrap resolves `get_platform`. */
export function initPlatform(detected: string): void {
  currentPlatform = detected;
  isMac = detected === 'darwin';
  isWindows = detected === 'win32';
  revealInFileManagerLabel = getRevealLabel(detected);
}

/** "Ctrl+T" on Windows/Linux, "⌘T" on macOS. */
export function shortcutLabel(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

/**
 * Compares workspace paths the way the OS does by default: case-insensitive on
 * Windows and macOS (APFS/HFS+ default), case-sensitive elsewhere.
 */
export function pathsEqual(a: string, b: string): boolean {
  return isWindows || isMac ? a.toLowerCase() === b.toLowerCase() : a === b;
}
