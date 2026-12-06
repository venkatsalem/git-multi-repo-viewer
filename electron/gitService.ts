import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  BranchCompareResult,
  BranchEntry,
  BranchListResult,
  ChangedFile,
  CommitActionTarget,
  CommitFileChange,
  CommitInfo,
  CommitResultItem,
  CompareSource,
  DiffContentResult,
  FileContentResult,
  FileEntry,
  FileStatusCode,
  GitAvailability,
  GitRemoteActionResult,
  IgnoreFileResult,
  IgnoreTarget,
  PushResultItem,
  PushTarget,
  RepoBatchResultItem,
  RepoBatchTarget,
  RepoConfigEntry,
  RepoDetails,
  RepoRefs,
  RepoRemoteInfo,
  RepoSummary,
  SyncRepoOptions,
  ReadOnlyReason,
  WorkingFileMeta,
  WorkspaceScanResult
} from '../shared/types';
import { detectLanguage } from './language';
import {
  RepoFileError,
  decodeText,
  detectEol,
  hashBytes,
  resolveRepoFile
} from './textFile';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  'dist',
  'dist-electron',
  'release',
  'build',
  'target',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  'bin',
  'obj',
  '.idea',
  '.vs'
]);

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const GIT_MAX_BUFFER = 25 * 1024 * 1024;
export const GIT_READ_TIMEOUT_MS = 2 * 60 * 1000;
/**
 * Only read-only queries get a timeout. Commands that change the repository or
 * talk to a remote (commit with hooks, checkout with LFS, pull, push, ...) are
 * never killed part-way: that would leave .git/index.lock, a half-done merge or
 * a pending autostash behind, and hook/remote-helper processes running.
 */
const READ_ONLY_SUBCOMMANDS = new Set([
  '--version',
  'status',
  'log',
  'show',
  'diff',
  'diff-tree',
  'rev-parse',
  'rev-list',
  'ls-files',
  'for-each-ref',
  'show-ref',
  'merge-base',
  'check-ref-format',
  'config',
  'remote',
  'blame',
  'ls-remote'
  // Not here: `tag` (creating/deleting tags also uses it), `stash`, `reset`,
  // `revert`, `commit`, `push`. Their read-only forms pass an explicit timeout.
]);
const SCAN_CONCURRENCY = 8;
// Windows caps a whole command line at ~32K chars; keep path lists well below.
const MAX_PATH_ARGS_CHARS = 24000;

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Decodes file bytes for display (BOMs, UTF-16, strict UTF-8, CP1252 fallback). */
function decodeTextBuffer(buf: Buffer): { text: string; isBinary: boolean } {
  const decoded = decodeText(buf);
  return { text: decoded.text, isBinary: decoded.isBinary };
}

/**
 * Environment for every git child process:
 * - LC_ALL=C keeps parsed output (ahead/behind, "gone", error text) in English.
 * - GIT_TERMINAL_PROMPT=0 makes git fail fast instead of waiting for a
 *   credential prompt that a GUI app can never answer.
 * Built lazily so PATH fixes applied at startup are picked up.
 */
function gitEnv(): NodeJS.ProcessEnv {
  // Only git's *messages* are forced to English (LC_MESSAGES=C). The character
  // locale is left alone, because hooks, credential helpers and filters inherit
  // this environment and may need UTF-8 to handle non-ASCII paths/messages.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_MESSAGES: 'C',
    LANGUAGE: '',
    GIT_TERMINAL_PROMPT: '0'
  };
  if (env.LC_ALL) {
    // LC_ALL would override LC_MESSAGES; keep its character settings instead.
    env.LC_CTYPE = env.LC_CTYPE || env.LC_ALL;
    delete env.LC_ALL;
  }
  return env;
}

interface GitRunOptions {
  timeout?: number;
  input?: string;
}

function describeGitError(
  err: unknown,
  args: string[],
  timeout: number,
  repoPath: string
): Error {
  const e = err as NodeJS.ErrnoException & { killed?: boolean };
  if (e?.code === 'ENOENT') {
    // Node also reports "spawn git ENOENT" when the working folder is missing.
    if (!existsSync(repoPath)) {
      return new Error(`Repository folder no longer exists: ${repoPath}`);
    }
    return new Error(
      'Git executable not found. Install Git and make sure it is on your PATH.'
    );
  }
  if (e?.killed) {
    return new Error(
      `git ${args[0] ?? ''} timed out after ${Math.round(timeout / 1000)}s.`
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function execGit<T extends string | Buffer>(
  repoPath: string,
  args: string[],
  encoding: T extends Buffer ? 'buffer' : 'utf8',
  opts: GitRunOptions = {}
): Promise<{ stdout: T; stderr: string }> {
  const timeout =
    opts.timeout ?? (READ_ONLY_SUBCOMMANDS.has(args[0] ?? '') ? GIT_READ_TIMEOUT_MS : 0);
  const promise = execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: repoPath,
    encoding: encoding as BufferEncoding,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    timeout,
    env: gitEnv()
  });
  const stdin = promise.child.stdin;
  if (stdin) {
    stdin.on('error', () => undefined);
    stdin.end(opts.input);
  }
  try {
    const { stdout, stderr } = await promise;
    return { stdout: stdout as unknown as T, stderr: String(stderr ?? '') };
  } catch (err) {
    throw describeGitError(err, args, timeout, repoPath);
  }
}

export async function runGitFull(
  repoPath: string,
  args: string[],
  opts: GitRunOptions = {}
): Promise<{ stdout: string; stderr: string }> {
  return execGit<string>(repoPath, args, 'utf8', opts);
}

export async function runGit(
  repoPath: string,
  args: string[],
  opts: GitRunOptions = {}
): Promise<string> {
  return (await runGitFull(repoPath, args, opts)).stdout;
}

async function runGitBuffer(repoPath: string, args: string[]): Promise<Buffer> {
  return (await execGit<Buffer>(repoPath, args, 'buffer')).stdout;
}

/** Splits a path list so each git invocation stays under the OS command-line limit. */
function chunkPaths(paths: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const p of paths) {
    const cost = p.length + 3; // quotes + separator
    if (current.length > 0 && size + cost > MAX_PATH_ARGS_CHARS) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(p);
    size += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function totalPathChars(paths: string[]): number {
  return paths.reduce((sum, p) => sum + p.length + 3, 0);
}

/** Runs `git <args> -- <paths>` in batches small enough for the OS command line. */
async function runGitForPaths(
  repoPath: string,
  args: string[],
  paths: string[]
): Promise<void> {
  for (const chunk of chunkPaths(paths)) {
    await runGit(repoPath, [...args, '--', ...chunk]);
  }
}

/**
 * Rejects refs that git would parse as an option (e.g. "--output=x") or that
 * contain control characters.
 */
export function assertSafeRef(ref: string | undefined, label = 'ref'): string {
  const clean = (ref ?? '').trim();
  // eslint-disable-next-line no-control-regex
  if (!clean || clean.startsWith('-') || /[\x00-\x1f\x7f]/.test(clean)) {
    throw new Error(`Invalid ${label}: "${ref ?? ''}"`);
  }
  return clean;
}

export async function checkGitAvailable(): Promise<GitAvailability> {
  try {
    const out = await runGit(os.homedir(), ['--version'], { timeout: 15000 });
    return { ok: true, version: out.trim() };
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    if (
      process.platform === 'darwin' &&
      /xcrun|xcode-select|developer (path|tools)/i.test(message)
    ) {
      message =
        'Git is not installed. Run "xcode-select --install" in Terminal, or install Git with Homebrew ("brew install git").';
    }
    return { ok: false, error: message };
  }
}

export async function discoverGitRepos(
  rootPath: string,
  maxDepth = 5
): Promise<string[]> {
  const repos: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const hasGit = entries.some((e) => e.name === '.git');
    if (hasGit) {
      repos.push(dir);
    }

    const subdirs = entries.filter(
      (e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')
    );

    await Promise.all(
      subdirs.map((sub) => walk(path.join(dir, sub.name), depth + 1))
    );
  }

  await walk(rootPath, 0);
  repos.sort((a, b) => a.localeCompare(b));
  return repos;
}

function mapStatusCode(code: string): FileStatusCode {
  if (code === '?') return '?';
  if (code === 'A') return 'A';
  if (code === 'D') return 'D';
  if (code === 'R') return 'R';
  if (code === 'C') return 'C';
  if (code === 'U') return 'U';
  return 'M';
}

function parseBranchHeader(header: string): {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
} {
  const raw = header.startsWith('## ') ? header.slice(3) : header;
  if (raw.startsWith('No commits yet on ')) {
    return {
      branch: raw.slice('No commits yet on '.length).trim(),
      ahead: 0,
      behind: 0
    };
  }
  if (raw.startsWith('HEAD (no branch)')) {
    return { branch: 'HEAD (detached)', ahead: 0, behind: 0 };
  }

  let ahead = 0;
  let behind = 0;
  let mainPart = raw;

  const bracketMatch = raw.match(/\[(.+?)\]\s*$/);
  if (bracketMatch) {
    mainPart = raw.slice(0, bracketMatch.index).trim();
    const info = bracketMatch[1];
    const aheadMatch = info.match(/ahead (\d+)/);
    const behindMatch = info.match(/behind (\d+)/);
    if (aheadMatch) ahead = Number(aheadMatch[1]);
    if (behindMatch) behind = Number(behindMatch[1]);
  }

  const dotsIdx = mainPart.indexOf('...');
  if (dotsIdx >= 0) {
    return {
      branch: mainPart.slice(0, dotsIdx).trim(),
      upstream: mainPart.slice(dotsIdx + 3).trim(),
      ahead,
      behind
    };
  }

  return { branch: mainPart.trim() || 'HEAD', ahead, behind };
}

function parsePorcelainZ(repoId: string, raw: string): {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  changes: ChangedFile[];
} {
  const tokens = raw.split('\0');
  let branchInfo = { branch: 'HEAD', ahead: 0, behind: 0 } as {
    branch: string;
    upstream?: string;
    ahead: number;
    behind: number;
  };
  const changes: ChangedFile[] = [];

  let i = 0;
  if (tokens[0]?.startsWith('## ')) {
    branchInfo = parseBranchHeader(tokens[0]);
    i = 1;
  }

  while (i < tokens.length) {
    const entry = tokens[i];
    i += 1;
    if (!entry) continue;

    const indexStatus = entry[0] ?? ' ';
    const worktreeStatus = entry[1] ?? ' ';
    const filePath = toPosixPath(entry.slice(3));

    let oldPath: string | undefined;
    if (
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'R' ||
      worktreeStatus === 'C'
    ) {
      if (i < tokens.length && tokens[i]) {
        oldPath = toPosixPath(tokens[i]);
        i += 1;
      }
    }

    const untracked = indexStatus === '?' && worktreeStatus === '?';
    const staged = !untracked && indexStatus !== ' ';
    const unstaged = !untracked && worktreeStatus !== ' ';

    const primaryChar = untracked
      ? '?'
      : worktreeStatus !== ' ' && indexStatus === ' '
        ? worktreeStatus
        : indexStatus !== ' '
          ? indexStatus
          : worktreeStatus;

    changes.push({
      repoId,
      path: filePath,
      oldPath,
      status: mapStatusCode(primaryChar),
      indexStatus,
      worktreeStatus,
      staged,
      unstaged,
      untracked
    });
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  return { ...branchInfo, changes };
}

export async function getRepoSummary(
  rootPath: string,
  repoPath: string
): Promise<RepoSummary> {
  const relative = path.relative(rootPath, repoPath) || '.';
  const name = relative === '.' ? path.basename(repoPath) : relative;
  const id = toPosixPath(repoPath);

  try {
    const [statusRaw, headSha] = await Promise.all([
      runGit(repoPath, ['status', '--porcelain=v1', '-b', '-uall', '-z']),
      runGit(repoPath, ['rev-parse', 'HEAD']).then(
        (s) => s.trim(),
        () => ''
      )
    ]);

    const parsed = parsePorcelainZ(id, statusRaw);

    return {
      id,
      name: toPosixPath(name),
      path: repoPath,
      relativePath: toPosixPath(relative),
      branch: parsed.branch,
      headSha,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      changes: parsed.changes
    };
  } catch (err) {
    return {
      id,
      name: toPosixPath(name),
      path: repoPath,
      relativePath: toPosixPath(relative),
      branch: 'unknown',
      headSha: '',
      ahead: 0,
      behind: 0,
      changes: [],
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function scanWorkspace(
  rootPath: string,
  onProgress?: (partialRepos: RepoSummary[], totalCount: number) => void
): Promise<WorkspaceScanResult> {
  const repoPaths = await discoverGitRepos(rootPath, 5);
  const completed: RepoSummary[] = [];
  let lastEmitAt = 0;

  const sortRepos = (list: RepoSummary[]) => {
    list.sort((a, b) => {
      const aActive = a.changes.length > 0 || a.ahead > 0 ? 0 : 1;
      const bActive = b.changes.length > 0 || b.ahead > 0 ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return a.name.localeCompare(b.name);
    });
  };

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 80) return;
    lastEmitAt = now;
    const snapshot = [...completed];
    sortRepos(snapshot);
    onProgress(snapshot, repoPaths.length);
  };

  // Bounded concurrency: spawning one git per repo at once is slow on Windows
  // and can exhaust the open-file limit on macOS for large workspaces.
  await mapWithConcurrency(repoPaths, SCAN_CONCURRENCY, async (rp) => {
    const summary = await getRepoSummary(rootPath, rp);
    completed.push(summary);
    emitProgress(false);
  });

  sortRepos(completed);

  return {
    rootPath,
    repos: completed,
    scannedAt: Date.now()
  };
}

export async function getRepoCommits(
  repo: Pick<RepoSummary, 'id' | 'name' | 'path'>,
  limit = 60,
  branchRef?: string
): Promise<CommitInfo[]> {
  const RECORD_SEP = '\x1e';
  const FIELD_SEP = '\x1f';
  const format = [
    '%H',
    '%h',
    '%P',
    '%an',
    '%ae',
    '%aI',
    '%at',
    '%D',
    '%s',
    '%b'
  ].join(FIELD_SEP) + RECORD_SEP;

  let logOut = '';
  try {
    const args = ['log', `-n`, String(limit), '--date-order', `--format=${format}`];
    const ref = branchRef?.trim();
    if (ref === '--all') {
      args.push('--all');
    } else if (ref) {
      args.push(assertSafeRef(ref, 'branch ref'));
    }
    // Stop option parsing so a ref can never be mistaken for a path.
    args.push('--');
    logOut = await runGit(repo.path, args);
  } catch {
    return [];
  }

  const unpushedSet = new Set<string>();
  try {
    const unpushedRaw = await runGit(repo.path, ['rev-list', '@{u}..HEAD']);
    for (const line of unpushedRaw.split(/\r?\n/)) {
      const sha = line.trim();
      if (sha) unpushedSet.add(sha);
    }
  } catch {
    // No upstream configured; leave unpushedSet empty
  }

  const commits: CommitInfo[] = [];
  for (const record of logOut.split(RECORD_SEP)) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(FIELD_SEP);
    if (fields.length < 9) continue;

    const [
      sha,
      shortSha,
      parentsRaw,
      author,
      email,
      dateIso,
      tsRaw,
      refsRaw,
      subject,
      ...bodyParts
    ] = fields;

    const refs = refsRaw
      ? refsRaw
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
      : [];

    commits.push({
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      sha: sha.trim(),
      shortSha: shortSha.trim(),
      parentShas: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
      author,
      email,
      dateIso,
      timestamp: Number(tsRaw) || 0,
      subject,
      body: bodyParts.join(FIELD_SEP).trim(),
      refs,
      unpushed: unpushedSet.has(sha.trim())
    });
  }

  return commits;
}

export async function getCommitFiles(
  repoPath: string,
  sha: string
): Promise<CommitFileChange[]> {
  sha = assertSafeRef(sha, 'commit');
  const [nameStatusRaw, numstatRaw] = await Promise.all([
    runGit(repoPath, [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--name-status',
      '-r',
      '-M',
      '-z',
      sha
    ]),
    runGit(repoPath, [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--numstat',
      '-r',
      '-M',
      '-z',
      sha
    ])
  ]);

  const statMap = new Map<
    string,
    { additions: number | null; deletions: number | null }
  >();
  const numTokens = numstatRaw.split('\0');
  let ni = 0;
  while (ni < numTokens.length) {
    const tok = numTokens[ni++];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0];
    const delRaw = parts[1];
    let filePath = parts.slice(2).join('\t');
    if (filePath === '' && ni + 1 < numTokens.length) {
      // Rename in -z numstat: "\t\0old\0new\0"
      ni++; // skip old
      filePath = numTokens[ni++] ?? '';
    }
    statMap.set(toPosixPath(filePath), {
      additions: addRaw === '-' ? null : Number(addRaw),
      deletions: delRaw === '-' ? null : Number(delRaw)
    });
  }

  const results: CommitFileChange[] = [];
  const nsTokens = nameStatusRaw.split('\0');
  let i = 0;
  while (i < nsTokens.length) {
    const statusTok = nsTokens[i++];
    if (!statusTok) continue;
    const code = statusTok[0];
    if (code === 'R' || code === 'C') {
      const oldPath = toPosixPath(nsTokens[i++] ?? '');
      const newPath = toPosixPath(nsTokens[i++] ?? '');
      const stats = statMap.get(newPath) ?? {
        additions: null,
        deletions: null
      };
      results.push({
        path: newPath,
        oldPath,
        status: mapStatusCode(code),
        ...stats
      });
    } else {
      const filePath = toPosixPath(nsTokens[i++] ?? '');
      const stats = statMap.get(filePath) ?? {
        additions: null,
        deletions: null
      };
      results.push({
        path: filePath,
        status: mapStatusCode(code),
        ...stats
      });
    }
  }

  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

export async function listRepoFiles(repoPath: string): Promise<FileEntry[]> {
  try {
    const out = await runGit(repoPath, [
      'ls-files',
      '-co',
      '--exclude-standard',
      '-z'
    ]);
    const files: FileEntry[] = [];
    for (const raw of out.split('\0')) {
      if (!raw) continue;
      const normalized = toPosixPath(raw);
      files.push({
        path: normalized,
        name: path.posix.basename(normalized)
      });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  } catch {
    return [];
  }
}

export async function getRepoRefs(repoPath: string): Promise<RepoRefs> {
  try {
    const [branchesRaw, tagsRaw] = await Promise.all([
      runGit(repoPath, [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname:short)',
        'refs/heads',
        'refs/remotes'
      ]),
      runGit(repoPath, ['tag', '--sort=-creatordate'], { timeout: GIT_READ_TIMEOUT_MS })
    ]);
    return {
      branches: branchesRaw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !s.endsWith('/HEAD')),
      tags: tagsRaw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 50)
    };
  } catch {
    return { branches: [], tags: [] };
  }
}

interface SourceReadResult {
  content: string;
  label: string;
  filePath: string;
  isBinary: boolean;
  /** Working-tree sources only: present when the file can be edited. */
  meta?: WorkingFileMeta;
  readOnlyReason?: ReadOnlyReason;
}

/**
 * Reads a working-tree file for display and, when it can be edited safely,
 * returns the metadata needed to save it back byte-exactly. The hash is taken
 * from the very buffer that was decoded, so a later save detects any change.
 */
async function readWorkingSource(
  repoPath: string,
  filePath: string
): Promise<SourceReadResult> {
  const label = `Working Tree (${filePath})`;
  const missing = (): SourceReadResult => ({
    content: '',
    label: `Working Tree (${filePath} — deleted/missing)`,
    filePath,
    isBinary: false,
    readOnlyReason: 'missing'
  });

  let absPath: string;
  let containedReason: ReadOnlyReason | undefined;
  try {
    absPath = await resolveRepoFile(repoPath, filePath, { forWrite: true });
  } catch (err) {
    const code = err instanceof RepoFileError ? err.code : undefined;
    if (code === 'outside' || code === 'git-dir') {
      // Shown read-only, as before; never editable.
      absPath = path.resolve(repoPath, filePath);
      containedReason = code === 'outside' ? 'symlink-outside' : 'not-working-tree';
    } else {
      return missing();
    }
  }

  try {
    const pre = await fs.stat(absPath);
    if (!pre.isFile()) return missing();
    if (pre.size > MAX_FILE_BYTES) {
      return {
        content: `[File too large to display (${(pre.size / 1024 / 1024).toFixed(2)} MB)]`,
        label,
        filePath,
        isBinary: true,
        readOnlyReason: 'too-large'
      };
    }
    const buf = await fs.readFile(absPath);
    const hash = hashBytes(buf);
    const stat = await fs.stat(absPath);
    if (buf.length > MAX_FILE_BYTES) {
      return {
        content: `[File too large to display (${(buf.length / 1024 / 1024).toFixed(2)} MB)]`,
        label,
        filePath,
        isBinary: true,
        readOnlyReason: 'too-large'
      };
    }
    const decoded = decodeText(buf);
    if (decoded.isBinary) {
      return {
        content: '[Binary file]',
        label,
        filePath,
        isBinary: true,
        readOnlyReason: 'binary'
      };
    }
    const eol = detectEol(decoded.text);
    const readOnlyReason: ReadOnlyReason | undefined = eol.mixed
      ? 'mixed-eol'
      : containedReason;
    return {
      content: decoded.text,
      label,
      filePath,
      isBinary: false,
      readOnlyReason,
      meta: readOnlyReason
        ? undefined
        : {
            repoPath,
            filePath,
            absPath,
            encoding: decoded.encoding,
            eol: eol.eol,
            hash,
            mtimeMs: stat.mtimeMs,
            size: stat.size
          }
    };
  } catch {
    return missing();
  }
}

async function readCompareSource(
  source: CompareSource
): Promise<SourceReadResult> {
  if (source.kind === 'empty') {
    return {
      content: '',
      label: source.label ?? '(empty)',
      filePath: '',
      isBinary: false
    };
  }

  if (source.kind === 'working') {
    return readWorkingSource(source.repoPath, source.filePath);
  }

  if (source.kind === 'staged') {
    try {
      const buf = await runGitBuffer(source.repoPath, [
        'show',
        `:${source.filePath}`
      ]);
      const decoded =
        buf.length > MAX_FILE_BYTES ? null : decodeTextBuffer(buf);
      if (!decoded || decoded.isBinary) {
        return {
          content: '[Binary or oversized file]',
          label: `Staged (${source.filePath})`,
          filePath: source.filePath,
          isBinary: true
        };
      }
      return {
        content: decoded.text,
        label: `Staged (${source.filePath})`,
        filePath: source.filePath,
        isBinary: false
      };
    } catch {
      return {
        content: '',
        label: `Staged (${source.filePath} — not in index)`,
        filePath: source.filePath,
        isBinary: false
      };
    }
  }

  // rev
  try {
    const buf = await runGitBuffer(source.repoPath, [
      'show',
      `${assertSafeRef(source.ref)}:${source.filePath}`
    ]);
    const decoded = buf.length > MAX_FILE_BYTES ? null : decodeTextBuffer(buf);
    if (!decoded || decoded.isBinary) {
      return {
        content: '[Binary or oversized file]',
        label: `${source.ref} (${source.filePath})`,
        filePath: source.filePath,
        isBinary: true
      };
    }
    return {
      content: decoded.text,
      label: `${source.ref} (${source.filePath})`,
      filePath: source.filePath,
      isBinary: false
    };
  } catch {
    return {
      content: '',
      label: `${source.ref} (${source.filePath} — absent)`,
      filePath: source.filePath,
      isBinary: false
    };
  }
}

export async function getDiffContent(
  left: CompareSource,
  right: CompareSource
): Promise<DiffContentResult> {
  try {
    const [l, r] = await Promise.all([
      readCompareSource(left),
      readCompareSource(right)
    ]);
    const refPath = r.filePath || l.filePath;
    return {
      leftContent: l.content,
      rightContent: r.content,
      leftLabel: l.label,
      rightLabel: r.label,
      language: detectLanguage(refPath),
      isBinary: l.isBinary || r.isBinary,
      rightEditable: right.kind === 'working' && !l.isBinary ? r.meta : undefined,
      rightReadOnlyReason:
        right.kind !== 'working'
          ? 'not-working-tree'
          : l.isBinary && !r.readOnlyReason
            ? 'binary'
            : r.readOnlyReason
    };
  } catch (err) {
    return {
      leftContent: '',
      rightContent: '',
      leftLabel: 'Left',
      rightLabel: 'Right',
      language: 'plaintext',
      isBinary: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function readFileContent(
  repoPath: string,
  filePath: string
): Promise<FileContentResult> {
  const res = await readCompareSource({
    kind: 'working',
    repoPath,
    filePath
  });
  return {
    content: res.content,
    language: detectLanguage(filePath),
    isBinary: res.isBinary,
    editable: res.meta,
    readOnlyReason: res.readOnlyReason
  };
}

export async function stageFiles(
  repoPath: string,
  paths: string[]
): Promise<void> {
  if (paths.length === 0) return;
  await runGitForPaths(repoPath, ['add', '-A'], paths);
}

export async function unstageFiles(
  repoPath: string,
  paths: string[]
): Promise<void> {
  for (const chunk of chunkPaths(paths)) {
    try {
      await runGit(repoPath, ['reset', 'HEAD', '--', ...chunk]);
    } catch {
      // Repo with no commits yet: fall back to git rm --cached
      await runGit(repoPath, ['rm', '--cached', '-r', '--', ...chunk]);
    }
  }
}

export async function discardFiles(
  repoPath: string,
  paths: string[],
  untrackedPaths: string[]
): Promise<void> {
  for (const chunk of chunkPaths(paths)) {
    await runGit(repoPath, ['checkout', 'HEAD', '--', ...chunk]).catch(
      async () => {
        // Handle staged-only new files in repos without HEAD or newly added
        await runGit(repoPath, [
          'restore',
          '--staged',
          '--worktree',
          '--',
          ...chunk
        ]);
      }
    );
  }
  if (untrackedPaths.length > 0) {
    await runGitForPaths(repoPath, ['clean', '-fd'], untrackedPaths);
  }
}

async function validateNewBranchName(
  repoPath: string,
  newBranchName?: string
): Promise<string | undefined> {
  const clean = newBranchName?.trim();
  if (!clean) return undefined;
  try {
    await runGit(repoPath, ['check-ref-format', '--branch', clean]);
  } catch {
    throw new Error(`Invalid branch name: "${clean}"`);
  }
  return clean;
}

export async function commitAcrossRepos(
  targets: CommitActionTarget[],
  message: string,
  newBranchName?: string
): Promise<CommitResultItem[]> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Commit message cannot be empty.');
  }
  const activeTargets = targets.filter((t) => t.paths.length > 0);
  if (activeTargets.length === 0) return [];

  const cleanNewBranch = await validateNewBranchName(
    activeTargets[0].repoPath,
    newBranchName
  );

  const results: CommitResultItem[] = [];
  for (const target of activeTargets) {
    try {
      if (cleanNewBranch) {
        await checkoutBranchInRepo(target.repoPath, cleanNewBranch, {
          createNew: true
        });
      }
      await runGitForPaths(target.repoPath, ['add', '-A'], target.paths);
      if (totalPathChars(target.paths) > MAX_PATH_ARGS_CHARS) {
        // A commit cannot be split into batches: feed the paths on stdin.
        await runGit(
          target.repoPath,
          [
            'commit',
            '-m',
            trimmed,
            '--pathspec-from-file=-',
            '--pathspec-file-nul'
          ],
          { input: target.paths.join('\0') }
        );
      } else {
        await runGit(target.repoPath, [
          'commit',
          '-m',
          trimmed,
          '--',
          ...target.paths
        ]);
      }
      const sha = (await runGit(target.repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
      const branch = (
        await runGit(target.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
      ).trim();
      results.push({
        repoPath: target.repoPath,
        repoName: target.repoName,
        ok: true,
        sha,
        branch
      });
    } catch (err) {
      results.push({
        repoPath: target.repoPath,
        repoName: target.repoName,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return results;
}

export async function commitStagedAcrossRepos(
  targets: { repoPath: string; repoName: string }[],
  message: string,
  newBranchName?: string
): Promise<CommitResultItem[]> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Commit message cannot be empty.');
  }
  if (targets.length === 0) return [];

  const cleanNewBranch = await validateNewBranchName(
    targets[0].repoPath,
    newBranchName
  );

  const results: CommitResultItem[] = [];
  for (const target of targets) {
    try {
      if (cleanNewBranch) {
        await checkoutBranchInRepo(target.repoPath, cleanNewBranch, {
          createNew: true
        });
      }
      await runGit(target.repoPath, ['commit', '-m', trimmed]);
      const sha = (
        await runGit(target.repoPath, ['rev-parse', '--short', 'HEAD'])
      ).trim();
      const branch = (
        await runGit(target.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
      ).trim();
      results.push({
        repoPath: target.repoPath,
        repoName: target.repoName,
        ok: true,
        sha,
        branch
      });
    } catch (err) {
      results.push({
        repoPath: target.repoPath,
        repoName: target.repoName,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return results;
}

export async function stageAllInRepo(repoPath: string): Promise<void> {
  await runGit(repoPath, ['add', '-A']);
}

export async function unstageAllInRepo(repoPath: string): Promise<void> {
  try {
    await runGit(repoPath, ['reset', 'HEAD']);
  } catch {
    await runGit(repoPath, ['rm', '--cached', '-r', '.']);
  }
}

export async function ignorePatternInRepo(
  repoPath: string,
  rawPattern: string,
  target: IgnoreTarget,
  untrackPaths: string[] = []
): Promise<IgnoreFileResult> {
  const cleaned = toPosixPath(rawPattern).replace(/^\/+/, '').trim();
  if (!cleaned) {
    throw new Error('Ignore pattern cannot be empty.');
  }
  const entry = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;

  let targetFilePath: string;
  if (target === 'gitignore') {
    targetFilePath = path.join(repoPath, '.gitignore');
  } else {
    const resolvedExclude = (
      await runGit(repoPath, ['rev-parse', '--git-path', 'info/exclude'])
    ).trim();
    targetFilePath = path.isAbsolute(resolvedExclude)
      ? resolvedExclude
      : path.join(repoPath, resolvedExclude);
  }

  await fs.mkdir(path.dirname(targetFilePath), { recursive: true });

  let existing = '';
  try {
    existing = await fs.readFile(targetFilePath, 'utf8');
  } catch {
    existing = '';
  }

  const existingLines = existing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  const alreadyPresent =
    existingLines.includes(entry) || existingLines.includes(cleaned);

  if (!alreadyPresent) {
    const eol = existing.includes('\r\n') ? '\r\n' : '\n';
    const needsLeadingNewline =
      existing.length > 0 && !existing.endsWith('\n') && !existing.endsWith('\r');
    const addition = `${needsLeadingNewline ? eol : ''}${entry}${eol}`;
    await fs.appendFile(targetFilePath, addition, 'utf8');
  }

  if (untrackPaths.length > 0) {
    await runGitForPaths(repoPath, ['rm', '--cached', '-r'], untrackPaths).catch(
      () => undefined
    );
  }

  return {
    alreadyPresent,
    pattern: entry,
    targetFile: toPosixPath(path.relative(repoPath, targetFilePath) || targetFilePath)
  };
}

export async function setSkipWorktree(
  repoPath: string,
  paths: string[],
  skip: boolean
): Promise<void> {
  if (paths.length === 0) return;
  await runGitForPaths(
    repoPath,
    ['update-index', skip ? '--skip-worktree' : '--no-skip-worktree'],
    paths
  );
}

export async function getSkipWorktreeFiles(repoPath: string): Promise<string[]> {
  const raw = await runGit(repoPath, ['ls-files', '-v']);
  const result: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length > 2 && line[0] === 'S' && line[1] === ' ') {
      result.push(toPosixPath(line.slice(2)));
    }
  }
  return result;
}

export async function runGitRemoteAction(
  repoPath: string,
  action: 'fetch' | 'pull' | 'push'
): Promise<GitRemoteActionResult> {
  const args =
    action === 'fetch'
      ? ['fetch', '--prune']
      : action === 'pull'
        ? ['pull', '--no-edit']
        : ['push'];
  try {
    const { stdout, stderr } = await runGitFull(repoPath, args);
    const combined = `${stdout}\n${stderr}`.trim();
    return {
      ok: true,
      output: combined || `git ${action} completed.`
    };
  } catch (err) {
    return {
      ok: false,
      output: '',
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

async function resolveUpstreamForPush(
  repoPath: string
): Promise<{ remote: string; mergeRef: string; displayTarget: string }> {
  const branch = (await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (!branch || branch === 'HEAD') {
    throw new Error('Cannot push: repository is in detached HEAD state.');
  }

  let remote = '';
  let merge = '';
  try {
    remote = (await runGit(repoPath, ['config', '--get', `branch.${branch}.remote`])).trim();
  } catch {
    remote = '';
  }
  try {
    merge = (await runGit(repoPath, ['config', '--get', `branch.${branch}.merge`])).trim();
  } catch {
    merge = '';
  }

  if (remote && merge) {
    const mergeRef = merge.startsWith('refs/') ? merge : `refs/heads/${merge}`;
    const shortBranch = mergeRef.replace(/^refs\/heads\//, '');
    return {
      remote,
      mergeRef,
      displayTarget: `${remote}/${shortBranch}`
    };
  }

  let upstream = '';
  try {
    upstream = (
      await runGit(repoPath, [
        'rev-parse',
        '--abbrev-ref',
        '--symbolic-full-name',
        '@{u}'
      ])
    ).trim();
  } catch {
    upstream = '';
  }

  if (upstream) {
    const slashIdx = upstream.indexOf('/');
    if (slashIdx > 0 && slashIdx < upstream.length - 1) {
      const fallbackRemote = upstream.slice(0, slashIdx);
      const remoteBranch = upstream.slice(slashIdx + 1);
      return {
        remote: fallbackRemote,
        mergeRef: `refs/heads/${remoteBranch}`,
        displayTarget: `${fallbackRemote}/${remoteBranch}`
      };
    }
  }

  throw new Error(`No upstream branch configured for '${branch}'.`);
}

export async function pushCommits(
  targets: PushTarget[]
): Promise<PushResultItem[]> {
  return mapWithConcurrency(targets, 4, async (target): Promise<PushResultItem> => {
    try {
      const headSha = (
        await runGit(target.repoPath, ['rev-parse', 'HEAD'])
      ).trim();

      if (!target.commitSha || target.commitSha === headSha) {
        await runGit(target.repoPath, ['push']);
        return {
          repoId: target.repoId,
          repoName: target.repoName,
          repoPath: target.repoPath,
          ok: true,
          summary: 'Pushed branch'
        };
      }

      const commitSha = assertSafeRef(target.commitSha, 'commit');
      try {
        await runGit(target.repoPath, [
          'merge-base',
          '--is-ancestor',
          commitSha,
          'HEAD'
        ]);
      } catch {
        return {
          repoId: target.repoId,
          repoName: target.repoName,
          repoPath: target.repoPath,
          ok: false,
          summary: '',
          error: 'Selected commit is not on the current branch.'
        };
      }

      const { remote, mergeRef, displayTarget } = await resolveUpstreamForPush(
        target.repoPath
      );

      await runGit(target.repoPath, ['push', remote, `${commitSha}:${mergeRef}`]);

      return {
        repoId: target.repoId,
        repoName: target.repoName,
        repoPath: target.repoPath,
        ok: true,
        summary: `Pushed up to ${target.commitSha.slice(0, 7)} → ${displayTarget}`
      };
    } catch (err) {
      return {
        repoId: target.repoId,
        repoName: target.repoName,
        repoPath: target.repoPath,
        ok: false,
        summary: '',
        error: err instanceof Error ? err.message : String(err)
      };
    }
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function runWorker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx]);
    }
  }
  const workerCount = Math.min(limit, Math.max(1, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function runGitNetwork(
  repoPath: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  return runGitFull(repoPath, args);
}

export async function fetchAllRepos(
  repos: RepoBatchTarget[]
): Promise<RepoBatchResultItem[]> {
  return mapWithConcurrency(repos, 6, async (repo) => {
    try {
      const remotesRaw = (await runGit(repo.path, ['remote'])).trim();
      if (!remotesRaw) {
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'skipped',
          summary: 'No git remotes configured'
        };
      }
      const { stdout, stderr } = await runGitNetwork(repo.path, [
        'fetch',
        '--all',
        '--prune'
      ]);
      const combined = `${stdout}\n${stderr}`.trim();
      const updated = combined.length > 0;
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        status: updated ? 'updated' : 'up-to-date',
        summary: updated ? combined.split(/\r?\n/)[0] : 'Already up to date'
      };
    } catch (err) {
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        status: 'error',
        summary: 'Fetch failed',
        error: err instanceof Error ? err.message : String(err)
      };
    }
  });
}

export async function syncRepositories(
  repos: RepoBatchTarget[],
  options: SyncRepoOptions
): Promise<RepoBatchResultItem[]> {
  return mapWithConcurrency(repos, 6, async (repo) => {
    try {
      let upstream = '';
      try {
        upstream = (
          await runGit(repo.path, [
            'rev-parse',
            '--abbrev-ref',
            '--symbolic-full-name',
            '@{u}'
          ])
        ).trim();
      } catch {
        upstream = '';
      }

      if (!upstream) {
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'skipped',
          summary: 'No upstream tracking branch'
        };
      }

      await runGitNetwork(repo.path, ['fetch', '--prune']);
      const behindCount = Number(
        (
          await runGit(repo.path, ['rev-list', '--count', 'HEAD..@{u}'])
        ).trim() || '0'
      );

      if (behindCount === 0) {
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'up-to-date',
          summary: `Up to date with ${upstream}`
        };
      }

      const pullArgs = ['pull'];
      if (options.strategy === 'rebase') {
        pullArgs.push('--rebase');
      } else if (options.strategy === 'ff-only') {
        pullArgs.push('--ff-only');
      } else {
        pullArgs.push('--no-edit');
      }
      if (options.autoStash && options.strategy !== 'ff-only') {
        pullArgs.push('--autostash');
      }

      await runGitNetwork(repo.path, pullArgs);
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        status: 'updated',
        summary: `Pulled ${behindCount} commit(s) from ${upstream}`
      };
    } catch (err) {
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        status: 'error',
        summary: 'Pull failed',
        error: err instanceof Error ? err.message : String(err)
      };
    }
  });
}

function formatTrackLabel(trackRaw: string): string {
  const parts: string[] = [];
  const aheadMatch = trackRaw.match(/ahead\s+(\d+)/i);
  const behindMatch = trackRaw.match(/behind\s+(\d+)/i);
  if (aheadMatch) parts.push(`↑${aheadMatch[1]}`);
  if (behindMatch) parts.push(`↓${behindMatch[1]}`);
  return parts.join(' ') || trackRaw;
}

export async function getRepoBranches(repoPath: string): Promise<BranchListResult> {
  const SEP = '\x1f';
  const [currentRaw, localRaw, remoteRaw] = await Promise.all([
    runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
    runGit(repoPath, [
      'for-each-ref',
      `--format=%(refname:short)${SEP}%(committerdate:relative)${SEP}%(upstream:short)${SEP}%(upstream:track,nobracket)`,
      '--sort=-committerdate',
      'refs/heads'
    ]).catch(() => ''),
    runGit(repoPath, [
      'for-each-ref',
      `--format=%(refname:short)${SEP}%(committerdate:relative)`,
      '--sort=-committerdate',
      'refs/remotes'
    ]).catch(() => '')
  ]);

  const local: BranchEntry[] = [];
  for (const line of localRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name = '', relativeDate = '', upstream = '', trackRaw = ''] =
      line.split(SEP);
    const trimmedName = name.trim();
    if (!trimmedName) continue;
    const cleanUpstream = upstream.trim() || undefined;
    const cleanTrack = trackRaw.trim();

    let syncStatus: BranchEntry['syncStatus'] = 'local-only';
    let trackLabel: string | undefined;

    if (cleanUpstream) {
      if (cleanTrack.toLowerCase() === 'gone') {
        syncStatus = 'gone';
        trackLabel = 'remote gone';
      } else if (cleanTrack) {
        syncStatus = 'ahead-behind';
        trackLabel = formatTrackLabel(cleanTrack);
      } else {
        syncStatus = 'synced';
      }
    }

    local.push({
      name: trimmedName,
      relativeDate: relativeDate.trim(),
      upstream: cleanUpstream,
      syncStatus,
      trackLabel
    });
  }

  const remote: BranchEntry[] = [];
  for (const line of remoteRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name = '', relativeDate = ''] = line.split(SEP);
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.endsWith('/HEAD')) continue;
    remote.push({
      name: trimmedName,
      relativeDate: relativeDate.trim(),
      syncStatus: 'synced'
    });
  }

  return {
    current: currentRaw.trim(),
    local,
    remote
  };
}

async function runSwitchOrCheckout(
  repoPath: string,
  switchArgs: string[],
  checkoutArgs: string[]
): Promise<void> {
  try {
    await runGit(repoPath, switchArgs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("is not a git command") || msg.includes('unknown option')) {
      await runGit(repoPath, checkoutArgs);
    } else {
      throw err;
    }
  }
}

export async function checkoutBranchInRepo(
  repoPath: string,
  targetBranch: string,
  options?: { createNew?: boolean; isRemote?: boolean }
): Promise<{ branch: string; summary: string }> {
  const clean = targetBranch.trim();
  if (!clean) {
    throw new Error('Branch name cannot be empty.');
  }
  assertSafeRef(clean, 'branch name');

  if (options?.createNew) {
    await runSwitchOrCheckout(
      repoPath,
      ['switch', '-c', clean],
      ['checkout', '-b', clean]
    );
    return { branch: clean, summary: `Created and switched to ${clean}` };
  }

  if (options?.isRemote) {
    const slashIdx = clean.indexOf('/');
    const localName = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
    const localExists = await runGit(repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${localName}`
    ])
      .then(() => true)
      .catch(() => false);

    if (localExists) {
      await runSwitchOrCheckout(
        repoPath,
        ['switch', localName],
        ['checkout', localName]
      );
      return { branch: localName, summary: `Switched to ${localName}` };
    }

    await runSwitchOrCheckout(
      repoPath,
      ['switch', '-c', localName, '--track', clean],
      ['checkout', '-t', clean]
    );
    return {
      branch: localName,
      summary: `Switched to ${localName} (tracking ${clean})`
    };
  }

  await runSwitchOrCheckout(repoPath, ['switch', clean], ['checkout', clean]);
  return { branch: clean, summary: `Switched to ${clean}` };
}

export async function checkoutBranchAcrossRepos(
  repos: RepoBatchTarget[],
  targetBranch: string,
  createIfMissing: boolean
): Promise<RepoBatchResultItem[]> {
  const clean = targetBranch.trim();
  if (!clean) {
    throw new Error('Target branch cannot be empty.');
  }
  assertSafeRef(clean, 'branch name');

  return mapWithConcurrency(repos, 6, async (repo) => {
    try {
      const current = (
        await runGit(repo.path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(
          () => ''
        )
      ).trim();
      if (current === clean) {
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'up-to-date',
          summary: `Already on ${clean}`
        };
      }

      const localExists = await runGit(repo.path, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${clean}`
      ])
        .then(() => true)
        .catch(() => false);

      if (localExists) {
        await runSwitchOrCheckout(
          repo.path,
          ['switch', clean],
          ['checkout', clean]
        );
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'updated',
          summary: `Switched to ${clean}`
        };
      }

      const remotesRaw = (
        await runGit(repo.path, [
          'for-each-ref',
          '--format=%(refname:short)',
          'refs/remotes'
        ]).catch(() => '')
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && !s.endsWith('/HEAD'));

      const remoteMatch =
        remotesRaw.find((r) => r === `origin/${clean}`) ??
        remotesRaw.find((r) => r.endsWith(`/${clean}`));

      if (remoteMatch) {
        await runSwitchOrCheckout(
          repo.path,
          ['switch', '-c', clean, '--track', remoteMatch],
          ['checkout', '-t', remoteMatch]
        );
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'updated',
          summary: `Checked out ${clean} (tracking ${remoteMatch})`
        };
      }

      if (createIfMissing) {
        await runSwitchOrCheckout(
          repo.path,
          ['switch', '-c', clean],
          ['checkout', '-b', clean]
        );
        return {
          repoId: repo.id,
          repoName: repo.name,
          repoPath: repo.path,
          status: 'updated',
          summary: `Created new branch ${clean}`
        };
      }

      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        status: 'skipped',
        summary: `Branch "${clean}" not found`
      };
    } catch (err) {
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        status: 'error',
        summary: 'Checkout failed',
        error: err instanceof Error ? err.message : String(err)
      };
    }
  });
}

export async function deleteLocalBranch(
  repoPath: string,
  branchName: string,
  force = false
): Promise<void> {
  const clean = branchName.trim();
  if (!clean) throw new Error('Branch name cannot be empty.');
  assertSafeRef(clean, 'branch name');
  await runGit(repoPath, ['branch', force ? '-D' : '-d', clean]);
}

export async function cherryPickCommits(
  repoPath: string,
  shas: string[],
  noCommit = false
): Promise<{ ok: boolean; summary: string; error?: string }> {
  if (shas.length === 0) {
    return { ok: false, summary: 'No commits selected', error: 'No commits selected.' };
  }
  const args = ['cherry-pick'];
  if (noCommit) args.push('-n');
  try {
    args.push(...shas.map((sha) => assertSafeRef(sha, 'commit')));
    await runGit(repoPath, args);
    return {
      ok: true,
      summary: noCommit
        ? `Applied ${shas.length} commit(s) to working tree (not committed)`
        : `Cherry-picked ${shas.length} commit(s) onto current branch`
    };
  } catch (err) {
    return {
      ok: false,
      summary: 'Cherry-pick failed',
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function checkoutFileFromRef(
  repoPath: string,
  ref: string,
  filePath: string
): Promise<void> {
  await runGit(repoPath, ['checkout', assertSafeRef(ref), '--', filePath]);
}

export async function checkoutFilesFromRef(
  repoPath: string,
  ref: string,
  filePaths: string[]
): Promise<void> {
  if (filePaths.length === 0) return;
  await runGitForPaths(repoPath, ['checkout', assertSafeRef(ref)], filePaths);
}

export async function compareBranches(
  repo: Pick<RepoSummary, 'id' | 'name' | 'path' | 'branch'>,
  targetBranch: string,
  mode: 'direct' | 'target-only' = 'direct',
  baseBranch?: string
): Promise<BranchCompareResult> {
  const cleanTarget = targetBranch.trim();
  if (!cleanTarget) {
    throw new Error('Target branch cannot be empty.');
  }
  assertSafeRef(cleanTarget, 'target branch');
  const cleanBase = baseBranch?.trim();
  if (cleanBase) assertSafeRef(cleanBase, 'base branch');
  const baseRef = cleanBase || 'HEAD';

  // Commits reachable from targetBranch that are not on baseRef
  const commitsOnTarget = await getRepoCommits(
    repo,
    80,
    `${baseRef}..${cleanTarget}`
  );

  // Direct diff (baseRef vs targetBranch) vs Target-only (baseRef...targetBranch since merge-base)
  let nameStatusRaw = '';
  let numstatRaw = '';
  let directChangedPaths: Set<string> | null = null;
  if (mode === 'direct') {
    [nameStatusRaw, numstatRaw] = await Promise.all([
      runGit(repo.path, ['diff', '--name-status', '-M', '-z', baseRef, cleanTarget, '--']).catch(
        () => ''
      ),
      runGit(repo.path, ['diff', '--numstat', '-M', '-z', baseRef, cleanTarget, '--']).catch(
        () => ''
      )
    ]);
  } else {
    try {
      const [nsRaw, numRaw, directNamesRaw] = await Promise.all([
        runGit(repo.path, ['diff', '--name-status', '-M', '-z', `${baseRef}...${cleanTarget}`, '--']),
        runGit(repo.path, ['diff', '--numstat', '-M', '-z', `${baseRef}...${cleanTarget}`, '--']).catch(
          () => ''
        ),
        runGit(repo.path, ['diff', '--name-only', '-z', baseRef, cleanTarget, '--']).catch(
          () => ''
        )
      ]);
      nameStatusRaw = nsRaw;
      numstatRaw = numRaw;
      directChangedPaths = new Set(
        directNamesRaw.split('\0').filter(Boolean).map(toPosixPath)
      );
    } catch {
      [nameStatusRaw, numstatRaw] = await Promise.all([
        runGit(repo.path, ['diff', '--name-status', '-M', '-z', baseRef, cleanTarget, '--']).catch(
          () => ''
        ),
        runGit(repo.path, ['diff', '--numstat', '-M', '-z', baseRef, cleanTarget, '--']).catch(
          () => ''
        )
      ]);
    }
  }

  const statMap = new Map<
    string,
    { additions: number | null; deletions: number | null }
  >();
  if (numstatRaw) {
    const tokens = numstatRaw.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const line = tokens[i];
      i += 1;
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const addVal = parts[0] === '-' ? null : Number(parts[0]);
      const delVal = parts[1] === '-' ? null : Number(parts[1]);
      let filePath = parts[2];
      if (!filePath && i + 1 < tokens.length) {
        i += 1;
        filePath = tokens[i] ?? '';
        i += 1;
      }
      if (filePath) {
        statMap.set(toPosixPath(filePath), {
          additions: Number.isFinite(addVal as number) ? addVal : null,
          deletions: Number.isFinite(delVal as number) ? delVal : null
        });
      }
    }
  }

  const changedFiles: CommitFileChange[] = [];
  const tokens = nameStatusRaw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const statusTok = tokens[i];
    i += 1;
    if (!statusTok) continue;
    const code = statusTok[0];
    if (code === 'R' || code === 'C') {
      const oldP = toPosixPath(tokens[i] ?? '');
      const newP = toPosixPath(tokens[i + 1] ?? '');
      i += 2;
      if (newP) {
        const stats = statMap.get(newP) ?? { additions: null, deletions: null };
        const matchesBase = directChangedPaths
          ? !(directChangedPaths.has(newP) || (oldP ? directChangedPaths.has(oldP) : false))
          : false;
        changedFiles.push({
          path: newP,
          oldPath: oldP,
          status: mapStatusCode(code),
          ...stats,
          matchesBase
        });
      }
    } else {
      const filePath = toPosixPath(tokens[i] ?? '');
      i += 1;
      if (filePath) {
        const stats = statMap.get(filePath) ?? {
          additions: null,
          deletions: null
        };
        const matchesBase = directChangedPaths
          ? !directChangedPaths.has(filePath)
          : false;
        changedFiles.push({
          path: filePath,
          status: mapStatusCode(code),
          ...stats,
          matchesBase
        });
      }
    }
  }

  changedFiles.sort((a, b) => a.path.localeCompare(b.path));

  return {
    currentBranch: cleanBase || repo.branch,
    targetBranch: cleanTarget,
    commitsOnTarget,
    changedFiles
  };
}


// ---------------------------------------------------------------------------
// Repository details (read-only)
// ---------------------------------------------------------------------------

/** Hides passwords/tokens embedded in URLs so the details can be shown or copied. */
export function redactUrl(value: string): string {
  return value.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^\/\s@]+)@/gi,
    (_m, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(':');
      if (colon >= 0) return `${scheme}${userinfo.slice(0, colon)}:***@`;
      const looksLikeToken =
        /^(gh[pousr]_|github_pat_|glpat-|xox[bap]-|AKIA)/i.test(userinfo) ||
        userinfo.length > 30;
      return looksLikeToken ? `${scheme}***@` : `${scheme}${userinfo}@`;
    }
  );
}

const SECRET_KEY_RE = /(token|password|passwd|secret|apikey|api-key|extraheader)/i;

function redactConfigValue(key: string, value: string): string {
  if (SECRET_KEY_RE.test(key) && value) return '***';
  return redactUrl(value);
}

function classifyConfigOrigin(
  origin: string,
  commonDir: string,
  repoPath: string
): { scope: RepoConfigEntry['scope']; origin: string } {
  if (origin.startsWith('command line')) return { scope: 'command', origin: 'command line' };
  // Git prints the repo's own config relative to the working folder.
  const file = path.resolve(repoPath, origin.replace(/^file:/, ''));
  const norm = (p: string) => {
    const n = path.resolve(p).replace(/\\/g, '/');
    return process.platform === 'win32' || process.platform === 'darwin' ? n.toLowerCase() : n;
  };
  const n = norm(file);
  if (n === norm(path.join(commonDir, 'config')) || n === norm(path.join(commonDir, 'config.worktree'))) {
    return { scope: 'repository', origin: file };
  }
  const home = norm(os.homedir());
  if (n === `${home}/.gitconfig` || n.startsWith(`${home}/.config/git/`)) {
    return { scope: 'global', origin: file };
  }
  if (/\/etc\/gitconfig$|\/programdata\/git\/config$|\/git\/config$/.test(n) && !n.startsWith(home)) {
    return { scope: 'system', origin: file };
  }
  return { scope: 'included', origin: file };
}

/** Effective config (last value wins) with the file each value comes from. */
async function readEffectiveConfig(
  repoPath: string,
  commonDir: string
): Promise<RepoConfigEntry[]> {
  let out = '';
  try {
    out = await runGit(repoPath, ['config', '--show-origin', '-z', '--list']);
  } catch {
    return [];
  }
  const parts = out.split('\0');
  const byKey = new Map<string, RepoConfigEntry>();
  // Output is: origin NUL key NL value NUL, repeated.
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i];
    const entry = parts[i + 1];
    if (!origin || !entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl >= 0 ? entry.slice(0, nl) : entry;
    const value = nl >= 0 ? entry.slice(nl + 1) : '';
    // Entries from "command line" are flags this app passes to git itself.
    if (origin.startsWith('command line')) continue;
    const { scope, origin: shown } = classifyConfigOrigin(origin, commonDir, repoPath);
    const multi = /^(remote\.[^.]+\.(fetch|push)|url\..*\.insteadof|credential\.helper|include\.path)$/i.test(key);
    const mapKey = multi ? `${key}\0${value}` : key;
    byKey.set(mapKey, {
      key,
      value: redactConfigValue(key, value),
      scope,
      origin: shown
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

const HIGHLIGHT_KEYS = [
  'user.name', 'user.email', 'user.signingkey', 'commit.gpgsign', 'tag.gpgsign',
  'gpg.format', 'core.autocrlf', 'core.eol', 'core.filemode', 'core.ignorecase',
  'core.longpaths', 'core.symlinks', 'core.hookspath', 'core.editor',
  'init.defaultbranch', 'pull.rebase', 'pull.ff', 'push.default',
  'push.autosetupremote', 'fetch.prune', 'credential.helper', 'http.proxy',
  'http.sslverify', 'commit.template'
];

export async function getRepoDetails(repoPath: string): Promise<RepoDetails> {
  const line = async (args: string[]): Promise<string> =>
    (await runGit(repoPath, args).catch(() => '')).trim();

  const [topLevel, gitDirRaw, commonDirRaw, isBareRaw, branchRaw] = await Promise.all([
    line(['rev-parse', '--show-toplevel']),
    line(['rev-parse', '--absolute-git-dir']),
    line(['rev-parse', '--path-format=absolute', '--git-common-dir']),
    line(['rev-parse', '--is-bare-repository']),
    line(['rev-parse', '--abbrev-ref', 'HEAD'])
  ]);
  const gitDir = gitDirRaw || path.join(repoPath, '.git');
  const commonDir = commonDirRaw || gitDir;

  const [
    upstream, defaultBranchRaw, headRaw, remoteVRaw, configList,
    localRefs, remoteRefs, tagRefs, stashList, worktrees, objects, authorIdent, committerIdent
  ] = await Promise.all([
    line(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
    line(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']),
    line(['log', '-1', '--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s']),
    line(['remote', '-v']),
    readEffectiveConfig(repoPath, commonDir),
    line(['for-each-ref', '--format=x', 'refs/heads']),
    line(['for-each-ref', '--format=%(refname)', 'refs/remotes']),
    line(['for-each-ref', '--format=x', 'refs/tags']),
    line(['stash', 'list']),
    line(['worktree', 'list', '--porcelain']),
    line(['count-objects', '-v']),
    runGit(repoPath, ['var', 'GIT_AUTHOR_IDENT']).then((s) => s.trim(), (e: Error) => e),
    runGit(repoPath, ['var', 'GIT_COMMITTER_IDENT']).then((s) => s.trim(), (e: Error) => e)
  ]);

  const stripIdentDate = (v: string | Error): string | undefined =>
    typeof v === 'string' ? v.replace(/\s+\d+\s+[+-]\d{4}$/, '') : undefined;
  const identErr = [authorIdent, committerIdent].find((v): v is Error => v instanceof Error);

  const remoteMap = new Map<string, RepoRemoteInfo>();
  for (const l of remoteVRaw.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(l.trim());
    if (!m) continue;
    const r = remoteMap.get(m[1]) ?? { name: m[1], fetchUrl: '', pushUrl: '' };
    if (m[3] === 'fetch') r.fetchUrl = redactUrl(m[2]);
    else r.pushUrl = redactUrl(m[2]);
    remoteMap.set(m[1], r);
  }

  const [sha, author, email, date, ...subjectParts] = headRaw.split('\x1f');
  const find = (key: string) => configList.find((c) => c.key.toLowerCase() === key);
  const byKeyHighlight = new Map(configList.map((c) => [c.key.toLowerCase(), c]));
  const highlights: RepoConfigEntry[] = [];
  for (const k of HIGHLIGHT_KEYS) {
    const e = byKeyHighlight.get(k);
    if (e) highlights.push(e);
  }
  for (const e of configList) {
    if (/^url\..*\.insteadof$/i.test(e.key) || /^branch\.[^.]+\.(remote|merge)$/i.test(e.key)) {
      if (!highlights.includes(e) && (e.key.toLowerCase().startsWith('url.') || e.key.toLowerCase().startsWith(`branch.${branchRaw.toLowerCase()}.`))) {
        highlights.push(e);
      }
    }
  }

  let sizeBytes: number | undefined;
  const sizes = [...objects.matchAll(/^(size|size-pack|size-garbage):\s*(\d+)/gm)];
  if (sizes.length > 0) sizeBytes = sizes.reduce((sum, m) => sum + Number(m[2]) * 1024, 0);

  let lastFetchMs: number | undefined;
  try {
    lastFetchMs = (await fs.stat(path.join(commonDir, 'FETCH_HEAD'))).mtimeMs;
  } catch {
    // never fetched
  }

  return {
    path: repoPath,
    topLevel: topLevel || repoPath,
    gitDir,
    commonDir,
    isBare: isBareRaw === 'true',
    branch: branchRaw || 'unknown',
    upstream: upstream || undefined,
    defaultBranch: defaultBranchRaw ? defaultBranchRaw.replace(/^origin\//, '') : undefined,
    head: sha
      ? { sha, subject: subjectParts.join('\x1f'), author, email, date }
      : undefined,
    remotes: [...remoteMap.values()],
    user: { name: find('user.name'), email: find('user.email') },
    authorIdent: stripIdentDate(authorIdent),
    committerIdent: stripIdentDate(committerIdent),
    identError: identErr
      ? 'Git has no author identity for this repository (user.name / user.email are not set).'
      : undefined,
    counts: {
      localBranches: localRefs ? localRefs.split(/\r?\n/).length : 0,
      remoteBranches: remoteRefs
        ? remoteRefs.split(/\r?\n/).filter((r) => !r.endsWith('/HEAD')).length
        : 0,
      tags: tagRefs ? tagRefs.split(/\r?\n/).length : 0,
      stashes: stashList ? stashList.split(/\r?\n/).length : 0,
      worktrees: Math.max(1, (worktrees.match(/^worktree /gm) ?? []).length)
    },
    lastFetchMs,
    sizeBytes,
    highlights,
    allConfig: configList
  };
}
