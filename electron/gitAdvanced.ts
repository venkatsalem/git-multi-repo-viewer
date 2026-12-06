import { GIT_READ_TIMEOUT_MS, assertSafeRef, runGit, runGitFull } from './gitService';
import {
  CreateTagRequest,
  GitOpResult,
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
