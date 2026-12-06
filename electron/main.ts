import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  screen,
  shell
} from 'electron';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';

/**
 * Apps launched from Finder/Dock (macOS) or a desktop launcher (Linux) do not
 * inherit the login shell's PATH, so Homebrew/MacPorts git would be invisible.
 * Merge in the login-shell PATH plus the usual install locations.
 */
function ensureUnixPath(): void {
  if (process.platform === 'win32') return;
  const current = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  // Launched from a terminal (incl. npm run dev): the inherited PATH is already
  // the user's, possibly with deliberate overrides; keep it first.
  const fromTerminal = Boolean(process.env.TERM || process.env.SHLVL);
  const loginPaths: string[] = [];
  if (!fromTerminal) {
    try {
      const shell = process.env.SHELL || '/bin/zsh';
      // Login (not interactive) shell: reads the profile files that set PATH
      // without running prompt/plugin setup that may hang or print noise.
      const out = execFileSync(shell, ['-lc', 'printf "__PATH__%s__PATH__" "$PATH"'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const match = out.match(/__PATH__(.*)__PATH__/);
      if (match) loginPaths.push(...match[1].split(path.delimiter).filter(Boolean));
    } catch {
      // fall back to well-known locations below
    }
  }
  const wellKnown = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/bin'];
  // The GUI-launch PATH is the bare system default (/usr/bin first, where macOS
  // has only the xcode-select git shim), so the user's own entries go first.
  const ordered = fromTerminal
    ? [...current, ...wellKnown]
    : [...loginPaths, ...wellKnown, ...current];
  process.env.PATH = [...new Set(ordered)].join(path.delimiter);
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Finds a workspace folder passed on the command line. Chromium/macOS flags
 * (e.g. -psn_..., --inspect) are skipped, as is the app path in dev runs
 * ("electron . <folder>").
 */
function findRootArg(argv: string[], cwd: string): string | null {
  const positional = argv.filter((a) => !a.startsWith('-'));
  const candidates = positional.slice(app.isPackaged ? 1 : 2);
  for (const arg of candidates) {
    if (!arg || arg === '.') continue;
    const resolved = path.resolve(cwd, arg);
    if (isDirectory(resolved)) return resolved;
  }
  return null;
}

function isLocalPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    const done = (result: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(350);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}
import {
  checkGitAvailable,
  checkoutBranchAcrossRepos,
  checkoutBranchInRepo,
  checkoutFileFromRef,
  checkoutFilesFromRef,
  cherryPickCommits,
  commitAcrossRepos,
  commitStagedAcrossRepos,
  compareBranches,
  deleteLocalBranch,
  discardFiles,
  fetchAllRepos,
  getCommitFiles,
  getDiffContent,
  getRepoBranches,
  getRepoDetails,
  getRepoCommits,
  getRepoRefs,
  getSkipWorktreeFiles,
  ignorePatternInRepo,
  listRepoFiles,
  pushCommits,
  readFileContent,
  runGitRemoteAction,
  scanWorkspace,
  setSkipWorktree,
  stageAllInRepo,
  stageFiles,
  syncRepositories,
  unstageAllInRepo,
  unstageFiles
} from './gitService';
import {
  amendCommit,
  createTag,
  deleteRemoteTag,
  deleteTag,
  getAmendInfo,
  getFileBlame,
  getFileHistory,
  getResetPreview,
  getRevertPreview,
  listRemoteTags,
  listStashes,
  listTags,
  pushTag,
  resetBranch,
  revertCommit,
  stashApply,
  stashDrop,
  stashPop,
  stashPush,
  stashShow
} from './gitAdvanced';
import {
  CommitActionTarget,
  CompareSource,
  IgnoreTarget,
  PushTarget,
  RepoBatchTarget,
  AmendRequest,
  CreateTagRequest,
  RepoSummary,
  ResetMode,
  StashPushOptions,
  StashRef,
  MessageBoxRequest,
  SaveFileRequest,
  SaveFileResult,
  SyncRepoOptions,
  TextEncodingKind,
  WorkingFileMeta
} from '../shared/types';
import {
  RepoFileError,
  applyEol,
  encodeText,
  hashBytes,
  resolveRepoFile,
  writeInPlace
} from './textFile';

const windowInitialRootMap = new Map<number, string>();

// ---------------------------------------------------------------------------
// Inline editor: per-window unsaved-edit state, prompts and file saving.
// Everything is keyed by BrowserWindow id (from the IPC sender), never global,
// so several windows/workspaces in one process stay independent.
// ---------------------------------------------------------------------------

const MAX_EDIT_FILE_BYTES = 2 * 1024 * 1024;
const IS_E2E = process.env.GITSANGAM_E2E === '1';
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

interface EditorWinState {
  dirty: boolean;
  label?: string;
  allowClose: boolean;
  prompting: boolean;
  unresponsive: boolean;
}

const editorState = new Map<number, EditorWinState>();
/** Repo paths from this window's last workspace scan: the save allowlist. */
const windowRepoPaths = new Map<number, Set<string>>();
let quitApproved = false;
let quitPrompting = false;
/** Serialises native prompts raised by the main process across windows. */
let promptChain: Promise<unknown> = Promise.resolve();
let saveRequestSeq = 0;

function pathKey(p: string): string {
  const resolved = path.resolve(p);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

function getEditorState(winId: number): EditorWinState {
  let st = editorState.get(winId);
  if (!st) {
    st = { dirty: false, allowClose: false, prompting: false, unresponsive: false };
    editorState.set(winId, st);
  }
  return st;
}

function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = promptChain.then(fn, fn);
  promptChain = next.catch(() => undefined);
  return next;
}

interface AskOptions {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning';
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
}

type E2EGlobals = typeof globalThis & {
  __gsDialogQueue?: number[];
  __gsDialogLog?: { message: string; detail?: string; buttons: string[]; answer: number }[];
};

/** Test hook: answers come from a queue driven over the main-process inspector. */
function e2eAnswer(opts: AskOptions): number {
  const g = globalThis as E2EGlobals;
  const queued = g.__gsDialogQueue?.shift();
  const answer =
    typeof queued === 'number' ? queued : opts.cancelId ?? opts.buttons.length - 1;
  (g.__gsDialogLog ??= []).push({
    message: opts.message,
    detail: opts.detail,
    buttons: opts.buttons,
    answer
  });
  return answer;
}

function normaliseAsk(opts: AskOptions): Electron.MessageBoxOptions {
  return {
    type: opts.type ?? 'warning',
    message: opts.message,
    detail: opts.detail,
    buttons: opts.buttons,
    defaultId: opts.defaultId ?? 0,
    cancelId: opts.cancelId ?? opts.buttons.length - 1,
    noLink: true
  };
}

/** Every native prompt goes through here (window-modal when a window is given). */
async function askUser(win: BrowserWindow | null, opts: AskOptions): Promise<number> {
  if (IS_E2E) return e2eAnswer(opts);
  const box = normaliseAsk(opts);
  const res =
    win && !win.isDestroyed()
      ? await dialog.showMessageBox(win, box)
      : await dialog.showMessageBox(box);
  return res.response;
}

function askUserSync(win: BrowserWindow, opts: AskOptions): number {
  if (IS_E2E) return e2eAnswer(opts);
  return dialog.showMessageBoxSync(win, normaliseAsk(opts));
}

/**
 * Asks the renderer to save its buffer. Waits up to 3 s for an acknowledgement
 * (a hung renderer cannot answer), then for the save result without a timeout:
 * the save itself may show its own prompts (conflict, encoding).
 */
function requestRendererSave(win: BrowserWindow): Promise<boolean> {
  const st = getEditorState(win.id);
  const wc = win.webContents;
  const id = ++saveRequestSeq;
  return new Promise<boolean>((resolve) => {
    let acked = false;
    let done = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      ipcMain.removeListener('editor:saveAck', onAck);
      ipcMain.removeListener('editor:saveResult', onResult);
      if (!wc.isDestroyed()) wc.removeListener('render-process-gone', onGone);
      win.removeListener('closed', onGone);
      resolve(ok);
    };
    const onAck = (e: Electron.IpcMainEvent, ackId: unknown) => {
      if (e.sender !== wc || ackId !== id) return;
      acked = true;
      if (timer) clearTimeout(timer);
    };
    const onResult = (e: Electron.IpcMainEvent, payload: { id?: unknown; ok?: unknown }) => {
      if (e.sender !== wc || !payload || payload.id !== id) return;
      finish(payload.ok === true);
    };
    const onGone = () => finish(false);
    const notResponding = async () => {
      if (acked || done) return;
      const answer = await askUser(win, {
        type: 'warning',
        message: 'The window is not responding.',
        detail: 'Your unsaved edits cannot be saved while the window is not responding.',
        buttons: ['Close Without Saving', 'Cancel'],
        defaultId: 1,
        cancelId: 1
      });
      finish(answer === 0);
    };
    ipcMain.on('editor:saveAck', onAck);
    ipcMain.on('editor:saveResult', onResult);
    wc.once('render-process-gone', onGone);
    win.once('closed', onGone);
    if (st.unresponsive) {
      void notResponding();
      return;
    }
    timer = setTimeout(() => void notResponding(), 3000);
    wc.send('editor:saveRequest', id);
  });
}

/** Save / Don't Save / Cancel for one window. Resolves true when it may close. */
function resolveDirtyWindow(win: BrowserWindow): Promise<boolean> {
  const st = getEditorState(win.id);
  return runExclusive(async () => {
    if (win.isDestroyed()) return true;
    if (!st.dirty) return true;
    st.prompting = true;
    try {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      const answer = await askUser(win, {
        type: 'warning',
        message: `Save changes to ${st.label || 'the open file'}?`,
        detail: "Your changes will be lost if you don't save them.",
        buttons: ['Save', "Don't Save", 'Cancel'],
        defaultId: 0,
        cancelId: 2
      });
      if (answer === 1) return true;
      if (answer !== 0) return false;
      return await requestRendererSave(win);
    } finally {
      st.prompting = false;
    }
  });
}

/** One save at a time per file, across all windows. */
const pathLocks = new Map<string, Promise<unknown>>();
function withPathLock<T>(absPath: string, fn: () => Promise<T>): Promise<T> {
  const key = pathKey(absPath);
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  pathLocks.set(key, tail);
  void tail.then(() => {
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  });
  return next;
}

const ENCODINGS: TextEncodingKind[] = ['utf8', 'utf8bom', 'utf16le', 'utf16be', 'windows1252'];

function friendlySaveError(err: unknown): { message: string; code?: string } {
  if (err instanceof RepoFileError) {
    return { message: err.message, code: err.code };
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  switch (code) {
    case 'EPERM':
    case 'EACCES':
      return { message: 'The file is read-only or locked by another program.', code };
    case 'EBUSY':
      return { message: 'The file is locked by another program.', code };
    case 'ENOENT':
      return { message: 'File no longer exists.', code };
    default:
      return { message: err instanceof Error ? err.message : String(err), code };
  }
}

/**
 * Repository path from the renderer for the stash/tag/reset/amend/history
 * calls: must be a repo this window scanned (same allowlist as file saves).
 */
function repoFor(e: Electron.IpcMainInvokeEvent, repoPath: unknown): string {
  const winId = BrowserWindow.fromWebContents(e.sender)?.id;
  if (typeof repoPath !== 'string' || !senderAllowsRepo(winId, repoPath)) {
    throw new Error('This repository is not open in this window.');
  }
  return repoPath;
}

function senderAllowsRepo(winId: number | undefined, repoPath: string): boolean {
  if (winId === undefined || typeof repoPath !== 'string' || !repoPath) return false;
  return windowRepoPaths.get(winId)?.has(pathKey(repoPath)) ?? false;
}

async function saveWorkingFile(
  winId: number | undefined,
  req: SaveFileRequest
): Promise<SaveFileResult> {
  try {
    if (
      !req ||
      typeof req.content !== 'string' ||
      typeof req.expectedHash !== 'string' ||
      !ENCODINGS.includes(req.encoding) ||
      (req.eol !== 'LF' && req.eol !== 'CRLF')
    ) {
      return { status: 'error', message: 'Invalid save request.' };
    }
    if (!senderAllowsRepo(winId, req.repoPath)) {
      return { status: 'error', message: 'This repository is not open in this window.' };
    }
    const absPath = await resolveRepoFile(req.repoPath, req.filePath, { forWrite: true });
    const result = await withPathLock(absPath, async (): Promise<SaveFileResult> => {
      const cur = await fs.promises.readFile(absPath);
      if (cur.length > MAX_EDIT_FILE_BYTES) {
        return { status: 'error', message: 'The file is too large to edit.' };
      }
      const curHash = hashBytes(cur);
      if (!req.force && curHash !== req.expectedHash) {
        return { status: 'conflict', disk: { exists: true, hash: curHash } };
      }
      const text = applyEol(req.content, req.eol);
      const enc = encodeText(text, req.encoding);
      if (enc.encoding !== req.encoding && !req.allowEncodingChange) {
        return { status: 'unencodable' };
      }
      writeInPlace(absPath, enc.data);
      const st = await fs.promises.stat(absPath);
      const meta: WorkingFileMeta = {
        repoPath: req.repoPath,
        filePath: req.filePath,
        absPath,
        encoding: enc.encoding,
        eol: req.eol,
        hash: hashBytes(enc.data),
        mtimeMs: st.mtimeMs,
        size: st.size
      };
      return { status: 'saved', meta };
    });
    if (result.status === 'saved') {
      const payload = {
        absPath: result.meta.absPath,
        hash: result.meta.hash,
        mtimeMs: result.meta.mtimeMs,
        size: result.meta.size
      };
      for (const w of BrowserWindow.getAllWindows()) {
        if (w.isDestroyed() || w.id === winId) continue;
        w.webContents.send('file:changed', payload);
      }
    }
    return result;
  } catch (err) {
    if (err instanceof RepoFileError && err.code === 'missing') {
      return { status: 'conflict', disk: { exists: false } };
    }
    return { status: 'error', ...friendlySaveError(err) };
  }
}

/** Opening these with the default handler would run them, not edit them. */
/**
 * Extensions the OS would run rather than open for editing (shell.openPath
 * uses the default "open" verb). These are revealed in the file manager
 * instead, so a file in a cloned repo can never execute from this button.
 */
const BLOCKED_OPEN_EXTENSIONS = new Set([
  // Windows executables, scripts and shell links
  '.bat', '.cmd', '.exe', '.com', '.scr', '.pif', '.cpl', '.msc', '.msi', '.msp',
  '.mst', '.vb', '.vbs', '.vbe', '.js', '.jse', '.ws', '.wsf', '.wsh', '.hta',
  '.lnk', '.url', '.scf', '.reg', '.ps1', '.psm1', '.psd1', '.ps1xml', '.psc1',
  '.application', '.appref-ms', '.gadget', '.settingcontent-ms', '.library-ms',
  '.inf', '.ins', '.isp', '.jar', '.py', '.pyw', '.pyz', '.rb', '.pl', '.php',
  '.diagcab', '.xll', '.chm',
  // macOS
  '.command', '.app', '.tool', '.terminal', '.workflow', '.action', '.pkg',
  '.dmg', '.scpt', '.applescript', '.webloc', '.inetloc', '.fileloc'
]);

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

function getWindowStatePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState(): WindowState {
  const defaults: WindowState = { width: 1480, height: 920 };
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<WindowState>;
    const width =
      typeof parsed.width === 'number' && parsed.width >= 640
        ? Math.round(parsed.width)
        : defaults.width;
    const height =
      typeof parsed.height === 'number' && parsed.height >= 480
        ? Math.round(parsed.height)
        : defaults.height;
    const isMaximized = Boolean(parsed.isMaximized);

    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const displays = screen.getAllDisplays();
      const visible = displays.some((d) => {
        const wa = d.workArea;
        return (
          parsed.x! < wa.x + wa.width - 80 &&
          parsed.x! + width > wa.x + 80 &&
          parsed.y! < wa.y + wa.height - 60 &&
          parsed.y! + height > wa.y + 60
        );
      });
      if (visible) {
        return {
          width,
          height,
          x: Math.round(parsed.x),
          y: Math.round(parsed.y),
          isMaximized
        };
      }
    }

    return { width, height, isMaximized };
  } catch {
    return defaults;
  }
}

function saveWindowState(state: WindowState): void {
  try {
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(state, null, 2));
  } catch {
    // ignore disk errors on shutdown
  }
}

let cachedLastWorkspaceRoot: string | null = null;

function getWorkspaceStatePath(): string {
  return path.join(app.getPath('userData'), 'workspace-state.json');
}

function loadLastWorkspaceRoot(): string | null {
  try {
    const raw = fs.readFileSync(getWorkspaceStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as { lastRootPath?: unknown };
    const candidate =
      typeof parsed.lastRootPath === 'string' ? parsed.lastRootPath.trim() : '';
    if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      cachedLastWorkspaceRoot = candidate;
      return candidate;
    }
  } catch {
    // ignore missing or malformed workspace state
  }
  return null;
}

function saveLastWorkspaceRoot(rootPath: string): void {
  const clean = rootPath.trim();
  if (!clean || clean === cachedLastWorkspaceRoot) return;
  try {
    if (!fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) return;
    cachedLastWorkspaceRoot = clean;
    fs.writeFileSync(
      getWorkspaceStatePath(),
      JSON.stringify({ lastRootPath: clean }, null, 2),
      'utf8'
    );
  } catch {
    // non-fatal
  }
}

function getAppIconPath(): string | undefined {
  const file =
    process.platform === 'win32'
      ? path.join(__dirname, '../../assets/icon.ico')
      : path.join(__dirname, '../../assets/icon.png');
  return fs.existsSync(file) ? file : undefined;
}

function createWindow(initialRoot?: string): void {
  const icon = getAppIconPath();
  const state = loadWindowState();
  const existingCount = BrowserWindow.getAllWindows().length;
  const offset = existingCount > 0 ? Math.min(existingCount, 5) * 28 : 0;

  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x !== undefined ? state.x + offset : undefined,
    y: state.y !== undefined ? state.y + offset : undefined,
    minWidth: 640,
    minHeight: 480,
    icon,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f5f6f8',
    title: initialRoot
      ? `GitSangam — ${path.basename(initialRoot)}`
      : 'GitSangam',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.setMenuBarVisibility(false);

  if (state.isMaximized) {
    win.maximize();
  }

  let saveTimer: NodeJS.Timeout | null = null;
  const persistBounds = () => {
    if (win.isDestroyed() || win.isMinimized()) return;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    saveWindowState({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized
    });
  };
  const schedulePersist = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(persistBounds, 250);
  };

  win.on('resize', schedulePersist);
  win.on('move', schedulePersist);
  win.on('maximize', persistBounds);
  win.on('unmaximize', persistBounds);
  const winId = win.id;
  getEditorState(winId);
  windowRepoPaths.set(winId, new Set());

  win.on('close', (e) => {
    if (saveTimer) clearTimeout(saveTimer);
    persistBounds();
    const st = editorState.get(winId);
    if (!st?.dirty || st.allowClose || quitApproved) return;
    e.preventDefault();
    if (st.prompting) {
      win.focus();
      return;
    }
    void resolveDirtyWindow(win).then((ok) => {
      if (ok && !win.isDestroyed()) {
        st.allowClose = true;
        win.destroy();
      }
    });
  });

  win.on('unresponsive', () => {
    getEditorState(winId).unresponsive = true;
  });
  win.on('responsive', () => {
    getEditorState(winId).unresponsive = false;
  });
  const markClean = () => {
    const st = editorState.get(winId);
    if (!st) return;
    st.dirty = false;
    st.label = undefined;
    if (process.platform === 'darwin' && !win.isDestroyed()) win.setDocumentEdited(false);
  };
  win.webContents.on('did-navigate', markClean);
  win.webContents.on('render-process-gone', markClean);
  // Reload (Ctrl+R / Cmd+R from the default menu) or any unload while dirty:
  // the renderer's beforeunload vetoes it and we ask here.
  win.webContents.on('will-prevent-unload', (ev) => {
    const st = editorState.get(winId);
    if (quitApproved || st?.allowClose) {
      ev.preventDefault();
      return;
    }
    const answer = askUserSync(win, {
      type: 'warning',
      message: `Discard unsaved changes${st?.label ? ` to ${st.label}` : ''}?`,
      detail: 'Reloading the window will lose your unsaved edits.',
      buttons: ['Discard Changes', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    });
    if (answer === 0) ev.preventDefault();
  });

  const wcId = win.webContents.id;
  if (initialRoot) {
    windowInitialRootMap.set(wcId, initialRoot);
  }

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else if (!app.isPackaged && process.env.NODE_ENV === 'development') {
    void win.loadURL('http://localhost:5173');
  } else if (!app.isPackaged) {
    void isLocalPortOpen(5173).then((running) => {
      if (win.isDestroyed()) return;
      if (running) {
        void win.loadURL('http://localhost:5173');
      } else {
        void win.loadFile(path.join(__dirname, '../../dist/index.html'));
      }
    });
  } else {
    void win.loadFile(path.join(__dirname, '../../dist/index.html'));
  }

  win.on('closed', () => {
    windowInitialRootMap.delete(wcId);
    editorState.delete(winId);
    windowRepoPaths.delete(winId);
  });
}

app.setAppUserModelId('com.venkat.gitsangam');

// Test hook: a separate profile, so automated runs never touch (or collide via
// the single-instance lock with) the user's real app data.
if (process.env.GITSANGAM_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.GITSANGAM_USER_DATA));
}
if (IS_E2E) {
  (globalThis as Record<string, unknown>).__gsE2E = {
    app,
    BrowserWindow,
    editorState,
    windowRepoPaths
  };
}

// One process owns all windows, so they never race on window/workspace state
// files. A second launch opens its folder argument (or focuses) in this one.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let appReady = false;
const pendingOpenRoots: string[] = [];

app.on('second-instance', (_event, argv, workingDirectory) => {
  const root = findRootArg(argv, workingDirectory);
  if (!appReady) {
    // Startup is still running; the ready handler opens queued roots.
    if (root) pendingOpenRoots.push(root);
    return;
  }
  if (root) {
    createWindow(root);
    return;
  }
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  } else {
    createWindow();
  }
});

// macOS: a folder dropped on the Dock icon or opened via "Open With".
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  const dir = isDirectory(filePath) ? filePath : path.dirname(filePath);
  if (appReady) {
    createWindow(dir);
  } else {
    pendingOpenRoots.push(dir);
  }
});

// Keep every window on the app's own page: links open in the system browser,
// and the renderer can never navigate to or spawn arbitrary content.
app.on('web-contents-created', (_event, contents) => {
  const openExternally = (url: string) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  };
  contents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (url === contents.getURL()) return;
    event.preventDefault();
    openExternally(url);
  });
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  // Before any git call: GUI launches on macOS/Linux lack the shell PATH.
  ensureUnixPath();

  ipcMain.handle('workspace:pickFolder', async (e) => {
    const parentWin = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = parentWin
      ? await dialog.showOpenDialog(parentWin, {
          properties: ['openDirectory'],
          title: 'Select Workspace Root Folder'
        })
      : await dialog.showOpenDialog({
          properties: ['openDirectory'],
          title: 'Select Workspace Root Folder'
        });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle(
    'workspace:openRootInNewWindow',
    async (_e, targetRoot: string) => {
      if (targetRoot) {
        createWindow(targetRoot);
      }
    }
  );

  ipcMain.handle('workspace:getInitialRoot', async (e) => {
    const explicit = windowInitialRootMap.get(e.sender.id);
    if (explicit) {
      return { rootPath: explicit, isExplicit: true };
    }
    const cliArg = findRootArg(process.argv, process.cwd());
    if (cliArg) {
      return { rootPath: cliArg, isExplicit: true };
    }
    const lastRoot = loadLastWorkspaceRoot();
    if (lastRoot) {
      return { rootPath: lastRoot, isExplicit: true };
    }
    return { rootPath: app.getPath('home'), isExplicit: false };
  });

  ipcMain.handle('git:checkAvailable', async () => checkGitAvailable());

  ipcMain.handle('workspace:scan', async (e, rootPath: string) => {
    saveLastWorkspaceRoot(rootPath);
    const winId = BrowserWindow.fromWebContents(e.sender)?.id;
    const result = await scanWorkspace(rootPath, (partialRepos, totalCount) => {
      if (!e.sender.isDestroyed()) {
        e.sender.send('workspace:scan-progress', {
          rootPath,
          repos: partialRepos,
          totalCount
        });
      }
    });
    if (winId !== undefined && windowRepoPaths.has(winId)) {
      windowRepoPaths.set(winId, new Set(result.repos.map((r) => pathKey(r.path))));
    }
    return result;
  });

  ipcMain.handle('file:save', async (e, req: SaveFileRequest) => {
    const winId = BrowserWindow.fromWebContents(e.sender)?.id;
    return saveWorkingFile(winId, req);
  });

  ipcMain.handle('file:stat', async (_e, repoPath: string, filePath: string) => {
    try {
      const abs = await resolveRepoFile(repoPath, filePath, { forWrite: false });
      const st = await fs.promises.stat(abs);
      return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return { exists: false };
    }
  });

  ipcMain.handle(
    'shell:openFileExternal',
    async (e, repoPath: string, filePath: string) => {
      const winId = BrowserWindow.fromWebContents(e.sender)?.id;
      if (!senderAllowsRepo(winId, repoPath)) {
        return { ok: false, error: 'This repository is not open in this window.' };
      }
      try {
        const abs = await resolveRepoFile(repoPath, filePath, { forWrite: false });
        if (BLOCKED_OPEN_EXTENSIONS.has(path.extname(abs).toLowerCase())) {
          shell.showItemInFolder(abs);
          return { ok: true, revealed: true };
        }
        const error = await shell.openPath(abs);
        return error ? { ok: false, error } : { ok: true };
      } catch (err) {
        return { ok: false, error: friendlySaveError(err).message };
      }
    }
  );

  ipcMain.handle('dialog:showMessage', async (e, req: MessageBoxRequest) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!req || typeof req.message !== 'string' || !Array.isArray(req.buttons)) return -1;
    return askUser(win, {
      type: req.type ?? 'warning',
      message: req.message,
      detail: typeof req.detail === 'string' ? req.detail : undefined,
      buttons: req.buttons.map(String).slice(0, 4),
      defaultId: req.defaultId,
      cancelId: req.cancelId
    });
  });

  ipcMain.on('editor:dirtyState', (e, payload: { dirty?: unknown; label?: unknown }) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    const st = getEditorState(win.id);
    st.dirty = payload?.dirty === true;
    st.label = typeof payload?.label === 'string' ? payload.label : undefined;
    if (!st.dirty) st.allowClose = false;
    if (process.platform === 'darwin') win.setDocumentEdited(st.dirty);
  });

  ipcMain.handle('workspace:watch', async () => {
    // Periodic 15-second scan runs in renderer; kept as no-op for API compatibility.
  });

  ipcMain.handle(
    'repo:getCommits',
    async (
      _e,
      repo: Pick<RepoSummary, 'id' | 'name' | 'path'>,
      limit?: number,
      branchRef?: string
    ) => {
      return getRepoCommits(repo, limit, branchRef);
    }
  );

  ipcMain.handle(
    'repo:getCommitFiles',
    async (_e, repoPath: string, sha: string) => {
      return getCommitFiles(repoPath, sha);
    }
  );

  ipcMain.handle('repo:listFiles', async (_e, repoPath: string) => {
    return listRepoFiles(repoPath);
  });

  ipcMain.handle('repo:getRefs', async (_e, repoPath: string) => {
    return getRepoRefs(repoPath);
  });

  ipcMain.handle(
    'git:getDiff',
    async (_e, left: CompareSource, right: CompareSource) => {
      return getDiffContent(left, right);
    }
  );

  ipcMain.handle(
    'git:readFile',
    async (_e, repoPath: string, filePath: string) => {
      return readFileContent(repoPath, filePath);
    }
  );

  ipcMain.handle(
    'git:stage',
    async (_e, repoPath: string, paths: string[]) => {
      return stageFiles(repoPath, paths);
    }
  );

  ipcMain.handle(
    'git:unstage',
    async (_e, repoPath: string, paths: string[]) => {
      return unstageFiles(repoPath, paths);
    }
  );

  ipcMain.handle(
    'git:discard',
    async (
      _e,
      repoPath: string,
      paths: string[],
      untrackedPaths: string[]
    ) => {
      return discardFiles(repoPath, paths, untrackedPaths);
    }
  );

  ipcMain.handle(
    'git:commitAcrossRepos',
    async (
      _e,
      targets: CommitActionTarget[],
      message: string,
      newBranchName?: string
    ) => {
      return commitAcrossRepos(targets, message, newBranchName);
    }
  );

  ipcMain.handle(
    'git:commitStagedAcrossRepos',
    async (
      _e,
      targets: { repoPath: string; repoName: string }[],
      message: string,
      newBranchName?: string
    ) => {
      return commitStagedAcrossRepos(targets, message, newBranchName);
    }
  );

  ipcMain.handle('git:stageAll', async (_e, repoPath: string) => {
    return stageAllInRepo(repoPath);
  });

  ipcMain.handle('git:unstageAll', async (_e, repoPath: string) => {
    return unstageAllInRepo(repoPath);
  });

  ipcMain.handle(
    'git:ignorePattern',
    async (
      _e,
      repoPath: string,
      pattern: string,
      target: IgnoreTarget,
      untrackPaths?: string[]
    ) => {
      return ignorePatternInRepo(repoPath, pattern, target, untrackPaths);
    }
  );

  ipcMain.handle(
    'git:setSkipWorktree',
    async (_e, repoPath: string, paths: string[], skip: boolean) => {
      return setSkipWorktree(repoPath, paths, skip);
    }
  );

  ipcMain.handle('git:getSkipWorktreeFiles', async (_e, repoPath: string) => {
    return getSkipWorktreeFiles(repoPath);
  });

  ipcMain.handle(
    'git:remoteAction',
    async (_e, repoPath: string, action: 'fetch' | 'pull' | 'push') => {
      return runGitRemoteAction(repoPath, action);
    }
  );

  ipcMain.handle('git:pushCommits', async (_e, targets: PushTarget[]) => {
    return pushCommits(targets);
  });

  ipcMain.handle(
    'git:fetchAllRepos',
    async (_e, repos: RepoBatchTarget[]) => {
      return fetchAllRepos(repos);
    }
  );

  ipcMain.handle(
    'git:syncRepositories',
    async (
      _e,
      repos: RepoBatchTarget[],
      options: SyncRepoOptions
    ) => {
      return syncRepositories(repos, options);
    }
  );

  ipcMain.handle('git:getRepoBranches', async (_e, repoPath: string) => {
    return getRepoBranches(repoPath);
  });

  ipcMain.handle('git:getRepoDetails', async (_e, repoPath: string) => {
    if (typeof repoPath !== 'string' || !repoPath) throw new Error('Invalid repository path');
    return getRepoDetails(repoPath);
  });

  ipcMain.handle(
    'git:checkoutBranch',
    async (
      _e,
      repoPath: string,
      targetBranch: string,
      options?: { createNew?: boolean; isRemote?: boolean }
    ) => {
      return checkoutBranchInRepo(repoPath, targetBranch, options);
    }
  );

  ipcMain.handle(
    'git:checkoutBranchAcrossRepos',
    async (
      _e,
      repos: RepoBatchTarget[],
      targetBranch: string,
      createIfMissing: boolean
    ) => {
      return checkoutBranchAcrossRepos(repos, targetBranch, createIfMissing);
    }
  );

  ipcMain.handle(
    'git:deleteLocalBranch',
    async (_e, repoPath: string, branchName: string, force?: boolean) => {
      return deleteLocalBranch(repoPath, branchName, force);
    }
  );

  ipcMain.handle(
    'git:cherryPickCommits',
    async (_e, repoPath: string, shas: string[], noCommit?: boolean) => {
      return cherryPickCommits(repoPath, shas, noCommit);
    }
  );

  ipcMain.handle(
    'git:checkoutFileFromRef',
    async (_e, repoPath: string, ref: string, filePath: string) => {
      return checkoutFileFromRef(repoPath, ref, filePath);
    }
  );

  ipcMain.handle(
    'git:checkoutFilesFromRef',
    async (_e, repoPath: string, ref: string, filePaths: string[]) => {
      return checkoutFilesFromRef(repoPath, ref, filePaths);
    }
  );

  ipcMain.handle(
    'git:compareBranches',
    async (
      _e,
      repo: Pick<RepoSummary, 'id' | 'name' | 'path' | 'branch'>,
      targetBranch: string,
      mode?: 'direct' | 'target-only',
      baseBranch?: string
    ) => {
      return compareBranches(repo, targetBranch, mode, baseBranch);
    }
  );

  // --- file history / blame ---
  ipcMain.handle('git:fileHistory', async (e, repoPath: string, filePath: string, limit?: number) =>
    getFileHistory(repoFor(e, repoPath), filePath, limit)
  );
  ipcMain.handle('git:fileBlame', async (e, repoPath: string, filePath: string, rev?: string) =>
    getFileBlame(repoFor(e, repoPath), filePath, rev)
  );

  // --- amend ---
  ipcMain.handle('git:amendInfo', async (e, repoPath: string) => getAmendInfo(repoFor(e, repoPath)));
  ipcMain.handle('git:amend', async (e, repoPath: string, req: AmendRequest) =>
    amendCommit(repoFor(e, repoPath), req)
  );

  // --- reset / revert ---
  ipcMain.handle('git:resetPreview', async (e, repoPath: string, sha: string) =>
    getResetPreview(repoFor(e, repoPath), sha)
  );
  ipcMain.handle('git:reset', async (e, repoPath: string, sha: string, mode: ResetMode) =>
    resetBranch(repoFor(e, repoPath), sha, mode)
  );
  ipcMain.handle('git:revertPreview', async (e, repoPath: string, sha: string) =>
    getRevertPreview(repoFor(e, repoPath), sha)
  );
  ipcMain.handle('git:revert', async (e, repoPath: string, sha: string) =>
    revertCommit(repoFor(e, repoPath), sha)
  );

  // --- tags ---
  ipcMain.handle('tag:list', async (e, repoPath: string) => listTags(repoFor(e, repoPath)));
  ipcMain.handle('tag:remote', async (e, repoPath: string, remote: string) =>
    listRemoteTags(repoFor(e, repoPath), remote)
  );
  ipcMain.handle('tag:create', async (e, repoPath: string, req: CreateTagRequest) =>
    createTag(repoFor(e, repoPath), req)
  );
  ipcMain.handle('tag:delete', async (e, repoPath: string, name: string) =>
    deleteTag(repoFor(e, repoPath), name)
  );
  ipcMain.handle('tag:push', async (e, repoPath: string, remote: string, name: string) =>
    pushTag(repoFor(e, repoPath), remote, name)
  );
  ipcMain.handle('tag:deleteRemote', async (e, repoPath: string, remote: string, name: string) =>
    deleteRemoteTag(repoFor(e, repoPath), remote, name)
  );

  // --- stash ---
  ipcMain.handle('stash:list', async (e, repoPath: string) => listStashes(repoFor(e, repoPath)));
  ipcMain.handle('stash:push', async (e, repoPath: string, options?: StashPushOptions) =>
    stashPush(repoFor(e, repoPath), options)
  );
  ipcMain.handle('stash:apply', async (e, repoPath: string, stash: StashRef) =>
    stashApply(repoFor(e, repoPath), stash)
  );
  ipcMain.handle('stash:pop', async (e, repoPath: string, stash: StashRef) =>
    stashPop(repoFor(e, repoPath), stash)
  );
  ipcMain.handle('stash:drop', async (e, repoPath: string, stash: StashRef) =>
    stashDrop(repoFor(e, repoPath), stash)
  );
  ipcMain.handle('stash:show', async (e, repoPath: string, stash: StashRef) =>
    stashShow(repoFor(e, repoPath), stash)
  );

  ipcMain.handle(
    'theme:setSource',
    async (_e, source: 'system' | 'light' | 'dark') => {
      nativeTheme.themeSource = source;
      const bg = nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f5f6f8';
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.setBackgroundColor(bg);
        }
      }
    }
  );

  ipcMain.handle(
    'shell:showInExplorer',
    async (_e, targetPath: string, isFile = false) => {
      if (!targetPath) return;
      const resolved = path.resolve(targetPath);
      if (isFile) {
        if (fs.existsSync(resolved)) {
          shell.showItemInFolder(resolved);
        } else {
          await shell.openPath(path.dirname(resolved));
        }
      } else if (isDirectory(resolved)) {
        await shell.openPath(resolved);
      } else if (fs.existsSync(resolved)) {
        // Never "open" a file here: openPath would run executables.
        shell.showItemInFolder(resolved);
      }
    }
  );

  ipcMain.handle('shell:openTerminal', async (_e, targetPath: string) => {
    if (!targetPath) return;
    const resolvedInput = path.resolve(targetPath);
    const resolvedDir =
      fs.existsSync(resolvedInput) && fs.statSync(resolvedInput).isDirectory()
        ? resolvedInput
        : path.dirname(resolvedInput);

    if (process.platform === 'win32') {
      const child = spawn('wt.exe', ['-d', resolvedDir], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      });
      child.on('error', () => {
        // Windows Terminal not installed: open a classic console. Passing the
        // folder as cwd avoids cmd.exe quoting problems with spaces/quotes.
        const fallback = spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/K'], {
          cwd: resolvedDir,
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        fallback.on('error', () => undefined);
        fallback.unref();
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', ['-a', 'Terminal', resolvedDir], {
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', () => undefined);
      child.unref();
    } else {
      const child = spawn('x-terminal-emulator', [], {
        cwd: resolvedDir,
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', () => undefined);
      child.unref();
    }
  });

  nativeTheme.on('updated', () => {
    const bg = nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f5f6f8';
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.setBackgroundColor(bg);
      }
    }
  });

  appReady = true;
  if (pendingOpenRoots.length > 0) {
    for (const root of pendingOpenRoots.splice(0)) createWindow(root);
  } else {
    createWindow();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', (e) => {
  if (quitApproved) return;
  const dirty = BrowserWindow.getAllWindows().filter(
    (w) => !w.isDestroyed() && editorState.get(w.id)?.dirty
  );
  if (dirty.length === 0) {
    quitApproved = true;
    return;
  }
  e.preventDefault();
  if (quitPrompting) return;
  quitPrompting = true;
  void (async () => {
    try {
      for (const w of dirty) {
        if (!w.isDestroyed() && !(await resolveDirtyWindow(w))) return;
      }
      quitApproved = true;
      // Destroy the windows already answered for: a hung renderer could not
      // run its unload handlers anyway.
      for (const w of dirty) {
        if (!w.isDestroyed()) w.destroy();
      }
      app.quit();
    } finally {
      quitPrompting = false;
    }
  })();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
