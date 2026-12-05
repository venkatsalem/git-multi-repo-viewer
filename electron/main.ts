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
  CommitActionTarget,
  CompareSource,
  IgnoreTarget,
  PushTarget,
  RepoBatchTarget,
  RepoSummary,
  SyncRepoOptions
} from '../shared/types';

const windowInitialRootMap = new Map<number, string>();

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
  win.on('close', () => {
    if (saveTimer) clearTimeout(saveTimer);
    persistBounds();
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
  });
}

app.setAppUserModelId('com.venkat.gitsangam');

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
    return scanWorkspace(rootPath, (partialRepos, totalCount) => {
      if (!e.sender.isDestroyed()) {
        e.sender.send('workspace:scan-progress', {
          rootPath,
          repos: partialRepos,
          totalCount
        });
      }
    });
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
      } else {
        await shell.openPath(resolved);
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

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
