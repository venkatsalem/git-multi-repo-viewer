import { GIT_READ_TIMEOUT_MS, assertSafeRef, runGit, runGitFull } from './gitService';
import {
  AmendInfo,
  AmendRequest,
  BlameCommit,
  CreateTagRequest,
  FileBlameResult,
  FileHistoryEntry,
  FileStatusCode,
  GitOpResult,
  ResetMode,
  ResetPreview,
  RevertPreview,
  StashEntry,
  StashPushOptions,
  StashRef,
  TagEntry,
  TagListResult
} from '../shared/types';

/**
 * Stash, tags, reset/revert, amend, file history and blame.
 *
 * Every function takes the repository path explicitly (no shared state), so
 * several windows and workspaces can use them at once. Mutating commands are
 * never given a timeout (see READ_ONLY_SUBCOMMANDS in gitService.ts); the
 * read-only forms of `stash`/`tag` pass GIT_READ_TIMEOUT_MS explicitly.
 */

const READ = { timeout: GIT_READ_TIMEOUT_MS };

/** Text worth showing to the user from a failed git invocation. */
function gitErrorText(err: unknown): string {
  const e = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  const stdout = typeof e?.stdout === 'string' ? e.stdout.trim() : '';
  const text = stderr || stdout || (err instanceof Error ? err.message : String(err));
  return text.length > 800 ? `${text.slice(0, 800)}…` : text;
}

function fail(err: unknown, summary: string): GitOpResult {
  return { ok: false, summary, error: gitErrorText(err) };
}

// ---------------------------------------------------------------------------
// Stash
// ---------------------------------------------------------------------------

export async function listStashes(repoPath: string): Promise<StashEntry[]> {
  const out = await runGit(
    repoPath,
    ['stash', 'list', '--format=%gd%x1f%H%x1f%ct%x1f%gs'],
    READ
  );
  const entries: StashEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, sha, ts, subject = ''] = line.split('\x1f');
    const m = /^stash@\{(\d+)\}$/.exec(ref ?? '');
    if (!m || !sha) continue;
    const parsed = /^(?:WIP on|On) ([^:]+): ([\s\S]*)$/.exec(subject);
    entries.push({
      index: Number(m[1]),
      ref,
      sha,
      message: parsed ? parsed[2] : subject,
      branch: parsed ? parsed[1] : '',
      timestamp: Number(ts) || 0
    });
  }
  return entries;
}

/**
 * Stashes can be dropped or added from another window between listing and
 * acting; positions shift. Only act when stash@{index} is still the stash the
 * user saw.
 */
async function requireStash(repoPath: string, stash: StashRef): Promise<string> {
  if (!Number.isInteger(stash?.index) || stash.index < 0 || !/^[0-9a-f]{7,64}$/i.test(stash.sha ?? '')) {
    throw new Error('Invalid stash reference.');
  }
  const ref = `stash@{${stash.index}}`;
  let current = '';
  try {
    current = (await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref], READ)).trim();
  } catch {
    current = '';
  }
  if (!current || current.toLowerCase() !== stash.sha.toLowerCase()) {
    throw new Error('The stash list changed (another window or a command line?). Refresh and try again.');
  }
  return ref;
}

export async function stashPush(
  repoPath: string,
  options: StashPushOptions = {}
): Promise<GitOpResult> {
  const args = ['stash', 'push'];
  if (options.includeUntracked) args.push('--include-untracked');
  const message = options.message?.trim();
  if (message) args.push('-m', message);
  try {
    const { stdout } = await runGitFull(repoPath, args);
    if (/no local changes to save/i.test(stdout)) {
      return {
        ok: true,
        noop: true,
        summary: options.includeUntracked
          ? 'No local changes to stash.'
          : 'No tracked changes to stash (tick "Include untracked files" to stash new files).'
      };
    }
    return { ok: true, summary: 'Stashed working changes.' };
  } catch (err) {
    return fail(err, 'Stash failed');
  }
}

async function applyOrPop(
  repoPath: string,
  stash: StashRef,
  verb: 'apply' | 'pop'
): Promise<GitOpResult> {
  let ref: string;
  try {
    ref = await requireStash(repoPath, stash);
  } catch (err) {
    return fail(err, `Stash ${verb} failed`);
  }
  try {
    await runGitFull(repoPath, ['stash', verb, ref]);
    return {
      ok: true,
      summary: verb === 'pop' ? `Popped ${ref} (removed from the stash list).` : `Applied ${ref} (kept in the stash list).`
    };
  } catch (err) {
    const text = gitErrorText(err);
    const e = err as { stdout?: unknown };
    const all = `${typeof e?.stdout === 'string' ? e.stdout : ''}\n${text}`;
    const conflicts = /CONFLICT|merge conflict|needs merge|unmerged/i.test(all);
    return {
      ok: false,
      conflicts,
      summary: conflicts
        ? `${ref} applied with conflicts. The stash was kept. Resolve the conflicts in the Changes tab.`
        : `Stash ${verb} failed`,
      error: text
    };
  }
}

export function stashApply(repoPath: string, stash: StashRef): Promise<GitOpResult> {
  return applyOrPop(repoPath, stash, 'apply');
}

export function stashPop(repoPath: string, stash: StashRef): Promise<GitOpResult> {
  return applyOrPop(repoPath, stash, 'pop');
}

export async function stashDrop(repoPath: string, stash: StashRef): Promise<GitOpResult> {
  try {
    const ref = await requireStash(repoPath, stash);
    await runGit(repoPath, ['stash', 'drop', ref]);
    return { ok: true, summary: `Dropped ${ref}.` };
  } catch (err) {
    return fail(err, 'Stash drop failed');
  }
}

/** Which files a stash touches (untracked ones too where git supports it). */
export async function stashShow(repoPath: string, stash: StashRef): Promise<string> {
  const ref = await requireStash(repoPath, stash);
  try {
    return (
      await runGit(repoPath, ['stash', 'show', '--include-untracked', '--stat', ref], READ)
    ).trimEnd();
  } catch {
    // Git older than 2.32 has no --include-untracked for `stash show`.
    return (await runGit(repoPath, ['stash', 'show', '--stat', ref], READ)).trimEnd();
  }
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

async function listRemoteNames(repoPath: string): Promise<string[]> {
  const out = await runGit(repoPath, ['remote'], READ);
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** Only configured remotes are accepted: never a URL or something option-like. */
async function requireRemote(repoPath: string, remote: string): Promise<string> {
  const clean = assertSafeRef(remote, 'remote');
  if (!(await listRemoteNames(repoPath)).includes(clean)) {
    throw new Error(`Unknown remote: "${clean}"`);
  }
  return clean;
}

async function requireTagName(repoPath: string, name: string): Promise<string> {
  const clean = assertSafeRef(name, 'tag name');
  try {
    await runGit(repoPath, ['check-ref-format', `refs/tags/${clean}`], READ);
  } catch {
    throw new Error(`Invalid tag name: "${clean}"`);
  }
  return clean;
}

export async function listTags(repoPath: string): Promise<TagListResult> {
  const format = [
    '%(refname)',
    '%(objecttype)',
    '%(objectname)',
    '%(*objectname)',
    '%(creatordate:unix)',
    '%(taggername)',
    '%(contents:subject)'
  ].join('%1f');
  const [out, remotes, upstreamRemote] = await Promise.all([
    runGit(repoPath, ['for-each-ref', '--sort=-creatordate', `--format=${format}`, 'refs/tags'], READ),
    listRemoteNames(repoPath).catch(() => [] as string[]),
    runGit(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], READ).catch(() => '')
  ]);
  const tags: TagEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    const [ref, type, objectSha, peeled, ts, tagger, ...subject] = line.split('\x1f');
    if (!ref?.startsWith('refs/tags/')) continue;
    const annotated = type === 'tag';
    tags.push({
      name: ref.slice('refs/tags/'.length),
      annotated,
      objectSha,
      commitSha: annotated ? peeled || objectSha : objectSha,
      timestamp: Number(ts) || 0,
      tagger: annotated && tagger ? tagger : undefined,
      subject: subject.join('\x1f')
    });
  }
  const fromUpstream = upstreamRemote.trim().split('/')[0];
  const defaultRemote = remotes.includes(fromUpstream)
    ? fromUpstream
    : remotes.includes('origin')
      ? 'origin'
      : remotes[0];
  return { tags, remotes, defaultRemote };
}

/** Tags on a remote (name -> tag object SHA). A network read; fails if offline. */
export async function listRemoteTags(
  repoPath: string,
  remote: string
): Promise<Record<string, string>> {
  const name = await requireRemote(repoPath, remote);
  const out = await runGit(repoPath, ['ls-remote', '--tags', '--refs', name], READ);
  const result: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = /^([0-9a-f]{40,64})\trefs\/tags\/(.+)$/.exec(line.trim());
    if (m) result[m[2]] = m[1];
  }
  return result;
}

export async function createTag(
  repoPath: string,
  req: CreateTagRequest
): Promise<GitOpResult> {
  try {
    const name = await requireTagName(repoPath, req?.name ?? '');
    const target = assertSafeRef(req?.target || 'HEAD', 'commit');
    let sha: string;
    try {
      sha = (
        await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`], READ)
      ).trim();
    } catch {
      throw new Error(`"${target}" is not a commit in this repository.`);
    }
    const message = req.message?.trim();
    const args = ['tag'];
    if (message) args.push('-a', '-m', message);
    args.push(name, sha);
    await runGit(repoPath, args);
    return {
      ok: true,
      summary: `Created ${message ? 'annotated' : 'lightweight'} tag ${name} at ${sha.slice(0, 7)}.`
    };
  } catch (err) {
    return fail(err, 'Could not create the tag');
  }
}

export async function deleteTag(repoPath: string, name: string): Promise<GitOpResult> {
  try {
    const clean = await requireTagName(repoPath, name);
    await runGit(repoPath, ['tag', '-d', clean]);
    return { ok: true, summary: `Deleted local tag ${clean}.` };
  } catch (err) {
    return fail(err, 'Could not delete the tag');
  }
}

export async function pushTag(
  repoPath: string,
  remote: string,
  name: string
): Promise<GitOpResult> {
  try {
    const remoteName = await requireRemote(repoPath, remote);
    const clean = await requireTagName(repoPath, name);
    await runGit(repoPath, ['push', remoteName, `refs/tags/${clean}:refs/tags/${clean}`]);
    return { ok: true, summary: `Pushed tag ${clean} to ${remoteName}.` };
  } catch (err) {
    return fail(err, 'Could not push the tag');
  }
}

export async function deleteRemoteTag(
  repoPath: string,
  remote: string,
  name: string
): Promise<GitOpResult> {
  try {
    const remoteName = await requireRemote(repoPath, remote);
    const clean = await requireTagName(repoPath, name);
    // Some transports report success when deleting a ref that is not there.
    if (!(clean in (await listRemoteTags(repoPath, remoteName)))) {
      return { ok: false, summary: 'Could not delete the remote tag', error: `Tag ${clean} does not exist on ${remoteName}.` };
    }
    await runGit(repoPath, ['push', remoteName, '--delete', `refs/tags/${clean}`]);
    return { ok: true, summary: `Deleted tag ${clean} on ${remoteName}.` };
  } catch (err) {
    return fail(err, 'Could not delete the remote tag');
  }
}

// ---------------------------------------------------------------------------
// Reset / revert
// ---------------------------------------------------------------------------

async function resolveCommit(repoPath: string, ref: string): Promise<string> {
  const clean = assertSafeRef(ref, 'commit');
  try {
    return (await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${clean}^{commit}`], READ)).trim();
  } catch {
    throw new Error(`"${clean}" is not a commit in this repository.`);
  }
}

async function currentBranch(repoPath: string): Promise<{ branch: string; detached: boolean; headSha: string }> {
  let headSha = '';
  try {
    headSha = (await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], READ)).trim();
  } catch {
    throw new Error('This repository has no commits yet.');
  }
  const abbrev = (await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], READ)).trim();
  return { branch: abbrev === 'HEAD' ? '(detached HEAD)' : abbrev, detached: abbrev === 'HEAD', headSha };
}

async function countRevs(repoPath: string, args: string[]): Promise<number> {
  return Number((await runGit(repoPath, ['rev-list', '--count', ...args], READ)).trim()) || 0;
}

/** Tracked files with staged or unstaged changes (a hard reset throws these away). */
async function dirtyTracked(repoPath: string): Promise<string[]> {
  const out = await runGit(repoPath, ['diff', '--name-only', '-z', 'HEAD', '--'], READ);
  return out.split('\0').filter(Boolean);
}

export async function getResetPreview(repoPath: string, target: string): Promise<ResetPreview> {
  const sha = await resolveCommit(repoPath, target);
  const { branch, detached, headSha } = await currentBranch(repoPath);
  const subject = (await runGit(repoPath, ['log', '-1', '--format=%s', sha, '--'], READ)).trim();
  const upstream =
    (await runGit(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], READ).catch(() => '')).trim() ||
    undefined;
  const [commitsDropped, commitsAdded, unpushedDropped, dirty] = await Promise.all([
    countRevs(repoPath, [`${sha}..HEAD`]),
    countRevs(repoPath, [`HEAD..${sha}`]),
    upstream && !detached ? countRevs(repoPath, [`${sha}..HEAD`, '--not', '@{u}']) : Promise.resolve(null),
    dirtyTracked(repoPath)
  ]);
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    branch,
    detached,
    upstream,
    headSha,
    commitsDropped,
    commitsDroppedPushed: unpushedDropped === null ? null : Math.max(0, commitsDropped - unpushedDropped),
    commitsAdded,
    dirtyTrackedFiles: dirty.length,
    dirtyTrackedSample: dirty.slice(0, 6)
  };
}

export async function resetBranch(
  repoPath: string,
  target: string,
  mode: ResetMode
): Promise<GitOpResult> {
  try {
    if (mode !== 'soft' && mode !== 'mixed' && mode !== 'hard') {
      throw new Error(`Unknown reset mode: "${String(mode)}"`);
    }
    const sha = await resolveCommit(repoPath, target);
    const { branch, headSha } = await currentBranch(repoPath);
    await runGit(repoPath, ['reset', `--${mode}`, sha, '--']);
    return {
      ok: true,
      summary:
        `Reset ${branch} to ${sha.slice(0, 7)} (${mode}). ` +
        (headSha === sha ? '' : `Previous tip was ${headSha.slice(0, 7)} (git reflog can bring it back).`)
    };
  } catch (err) {
    return fail(err, 'Reset failed');
  }
}

async function commitParents(repoPath: string, sha: string): Promise<number> {
  const out = (await runGit(repoPath, ['rev-list', '--parents', '-n', '1', sha, '--'], READ)).trim();
  return Math.max(0, out.split(/\s+/).length - 1);
}

export async function getRevertPreview(repoPath: string, target: string): Promise<RevertPreview> {
  const sha = await resolveCommit(repoPath, target);
  const { branch, detached } = await currentBranch(repoPath);
  const subject = (await runGit(repoPath, ['log', '-1', '--format=%s', sha, '--'], READ)).trim();
  const parents = await commitParents(repoPath, sha);
  const filesOut = await runGit(
    repoPath,
    ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', ...(parents > 1 ? ['-m', '--first-parent'] : []), sha],
    READ
  );
  const files = filesOut.split('\0').filter(Boolean);
  const dirty = await dirtyTracked(repoPath);
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    branch,
    detached,
    isMerge: parents > 1,
    fileCount: files.length,
    files: files.slice(0, 10),
    dirtyTrackedFiles: dirty.length
  };
}

/**
 * Creates a commit undoing `target`. If it conflicts with later changes the
 * revert is aborted again, so the repository never stays half-reverted.
 */
export async function revertCommit(repoPath: string, target: string): Promise<GitOpResult> {
  try {
    const sha = await resolveCommit(repoPath, target);
    const parents = await commitParents(repoPath, sha);
    const args = ['revert', '--no-edit'];
    if (parents > 1) args.push('-m', '1');
    args.push(sha);
    try {
      await runGit(repoPath, args);
    } catch (err) {
      const text = gitErrorText(err);
      let started = false;
      try {
        await runGit(repoPath, ['rev-parse', '-q', '--verify', 'REVERT_HEAD'], READ);
        started = true;
      } catch {
        started = false;
      }
      if (!started) throw err;
      const conflicted = (
        await runGit(repoPath, ['diff', '--name-only', '--diff-filter=U', '-z'], READ).catch(() => '')
      )
        .split('\0')
        .filter(Boolean);
      await runGit(repoPath, ['revert', '--abort']);
      return {
        ok: false,
        conflicts: true,
        summary: `Reverting ${sha.slice(0, 7)} conflicts with later changes, so it was cancelled and nothing was changed.`,
        error: conflicted.length > 0 ? `Conflicting files: ${conflicted.slice(0, 8).join(', ')}` : text
      };
    }
    const head = (await runGit(repoPath, ['rev-parse', '--short', 'HEAD'], READ)).trim();
    return { ok: true, summary: `Reverted ${sha.slice(0, 7)} in new commit ${head}.` };
  } catch (err) {
    return fail(err, 'Revert failed');
  }
}

// ---------------------------------------------------------------------------
// Amend
// ---------------------------------------------------------------------------

export async function getAmendInfo(repoPath: string): Promise<AmendInfo> {
  const { headSha } = await currentBranch(repoPath);
  const [message, subject, parents, containing, staged] = await Promise.all([
    runGit(repoPath, ['log', '-1', '--format=%B', headSha, '--'], READ),
    runGit(repoPath, ['log', '-1', '--format=%s', headSha, '--'], READ),
    commitParents(repoPath, headSha),
    runGit(
      repoPath,
      ['for-each-ref', '--contains', headSha, '--format=%(refname:short)', 'refs/remotes'],
      READ
    ).catch(() => ''),
    runGit(repoPath, ['diff', '--cached', '--name-only', '-z'], READ).catch(() => '')
  ]);
  return {
    sha: headSha,
    shortSha: headSha.slice(0, 7),
    subject: subject.trim(),
    message: message.trimEnd(),
    isMerge: parents > 1,
    pushedTo: containing
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.endsWith('/HEAD')),
    stagedFiles: staged.split('\0').filter(Boolean)
  };
}

/**
 * Rewrites the last commit: a new message and/or the staged changes. Without
 * `includeStaged` only the message changes and the index is left as it is.
 */
export async function amendCommit(repoPath: string, req: AmendRequest): Promise<GitOpResult> {
  try {
    const info = await getAmendInfo(repoPath);
    const newMessage = req?.message?.trim();
    const messageChanged = Boolean(newMessage) && newMessage !== info.message.trim();
    if (req?.message !== undefined && !newMessage) throw new Error('The commit message cannot be empty.');
    const includeStaged = req?.includeStaged === true;
    if (includeStaged && info.stagedFiles.length === 0 && !messageChanged) {
      throw new Error('Nothing to amend: no staged changes and the message is unchanged.');
    }
    if (!includeStaged && !messageChanged) {
      throw new Error('Nothing to amend: the message is unchanged and staged changes are not included.');
    }
    const args = ['commit', '--amend'];
    if (messageChanged) args.push('-m', newMessage as string);
    else args.push('--no-edit');
    if (!includeStaged) args.push('--only');
    await runGit(repoPath, args);
    const head = (await runGit(repoPath, ['rev-parse', '--short', 'HEAD'], READ)).trim();
    return {
      ok: true,
      summary:
        `Amended ${info.shortSha} → ${head}` +
        (info.pushedTo.length > 0 ? `. It was already on ${info.pushedTo[0]}: pushing needs --force-with-lease.` : '.')
    };
  } catch (err) {
    return fail(err, 'Amend failed');
  }
}

// ---------------------------------------------------------------------------
// File history (git log --follow) and blame
// ---------------------------------------------------------------------------

const MAX_BLAME_LINES = 20000;

function cleanFilePath(filePath: string): string {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  return filePath;
}

function statusCode(c: string): FileStatusCode {
  return c === 'A' || c === 'D' || c === 'R' || c === 'C' || c === 'M' ? c : 'M';
}

/** Commits that touched one file, following renames. Newest first. */
export async function getFileHistory(
  repoPath: string,
  filePath: string,
  limit = 300
): Promise<FileHistoryEntry[]> {
  const file = cleanFilePath(filePath);
  const max = Math.min(Math.max(Math.floor(Number(limit)) || 300, 1), 2000);
  const format = ['%x1e%H', '%h', '%an', '%ae', '%aI', '%at', '%P', '%D', '%s'].join('%x1f');
  const out = await runGit(
    repoPath,
    ['log', '--follow', '-M', '--name-status', '-n', String(max), '--format=' + format, '--', file],
    READ
  );
  const entries: FileHistoryEntry[] = [];
  for (const chunk of out.split('\x1e')) {
    if (!chunk.trim()) continue;
    const nl = chunk.indexOf('\n');
    const header = nl >= 0 ? chunk.slice(0, nl) : chunk;
    const rest = nl >= 0 ? chunk.slice(nl + 1) : '';
    const [sha, shortSha, author, email, dateIso, ts, parents, refs, ...subject] = header.split('\x1f');
    if (!sha) continue;
    const change = rest.split('\n').find((l) => l.trim() !== '') ?? '';
    const cols = change.split('\t');
    const code = statusCode((cols[0] ?? 'M')[0]);
    const renamed = (code === 'R' || code === 'C') && cols.length >= 3;
    entries.push({
      sha,
      shortSha,
      author,
      email,
      dateIso,
      timestamp: Number(ts) || 0,
      subject: subject.join('\x1f'),
      refs: refs ? refs.split(',').map((r) => r.trim()).filter(Boolean) : [],
      path: renamed ? cols[2] : cols[1] ?? file,
      oldPath: renamed ? cols[1] : undefined,
      status: code,
      parentSha: parents.trim().split(/\s+/)[0] || undefined
    });
  }
  return entries;
}

const BLAME_HEADER = /^([0-9a-f]{40,64}) \d+ \d+(?: \d+)?$/;
const ZERO_SHA = /^0+$/;

/** Who last changed each line. Blames the working copy, or the file as of `rev`. */
export async function getFileBlame(
  repoPath: string,
  filePath: string,
  rev?: string
): Promise<FileBlameResult> {
  const file = cleanFilePath(filePath);
  const args = ['blame', '--line-porcelain'];
  if (rev) args.push(assertSafeRef(rev, 'revision'));
  args.push('--', file);
  const out = await runGit(repoPath, args, READ);
  if (out.includes('\0')) throw new Error('This looks like a binary file; blame is only available for text files.');
  const commits: Record<string, BlameCommit> = {};
  const lines: { sha: string; content: string }[] = [];
  let total = 0;
  const src = out.split('\n');
  let i = 0;
  while (i < src.length) {
    const m = BLAME_HEADER.exec(src[i]);
    if (!m) {
      i++;
      continue;
    }
    const sha = m[1];
    i++;
    let author = '';
    let time = 0;
    let summary = '';
    while (i < src.length && !src[i].startsWith('\t')) {
      const l = src[i];
      if (l.startsWith('author ')) author = l.slice(7);
      else if (l.startsWith('author-time ')) time = Number(l.slice(12)) || 0;
      else if (l.startsWith('summary ')) summary = l.slice(8);
      i++;
    }
    const content = (src[i] ?? '\t').slice(1).replace(/\r$/, '');
    i++;
    total++;
    if (!commits[sha]) {
      commits[sha] = { author, timestamp: time, summary, uncommitted: ZERO_SHA.test(sha) };
    }
    if (lines.length < MAX_BLAME_LINES) lines.push({ sha, content });
  }
  return { commits, lines, totalLines: total, truncated: total > lines.length };
}
