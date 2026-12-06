import { GIT_READ_TIMEOUT_MS, runGit, runGitFull } from './gitService';
import {
  GitOpResult,
  StashEntry,
  StashPushOptions,
  StashRef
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
