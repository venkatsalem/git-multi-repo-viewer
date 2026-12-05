// Platform-aware labels and comparisons for the renderer.
const platform: string = window.gitViewer?.platform ?? 'win32';

export const isMac = platform === 'darwin';
export const isWindows = platform === 'win32';

/** "Ctrl+T" on Windows/Linux, "⌘T" on macOS. */
export function shortcutLabel(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

export const revealInFileManagerLabel = isMac
  ? 'Reveal in Finder'
  : isWindows
    ? 'Show in Explorer'
    : 'Show in File Manager';

/**
 * Compares workspace paths the way the OS does by default: case-insensitive on
 * Windows and macOS (APFS/HFS+ default), case-sensitive elsewhere.
 */
export function pathsEqual(a: string, b: string): boolean {
  return isWindows || isMac ? a.toLowerCase() === b.toLowerCase() : a === b;
}
