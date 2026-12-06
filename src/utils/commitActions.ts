import { CommitInfo, ResetMode } from '../../shared/types';
import { RepoActionContext } from '../components/repoActionContext';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function sampleList(files: string[], total: number): string {
  const lines = files.map((f) => `   • ${f}`);
  if (total > files.length) lines.push(`   • … and ${total - files.length} more`);
  return lines.join('\n');
}

/**
 * Reset the repo's current branch to a commit. Hard resets pass the unsaved-
 * editor guard first (they rewrite working-tree files) and then show exactly
 * what is at risk before anything is touched.
 */
export async function resetBranchToCommit(
  ctx: RepoActionContext,
  commit: Pick<CommitInfo, 'repoPath' | 'repoName' | 'sha' | 'shortSha' | 'subject'>,
  mode: ResetMode
): Promise<boolean> {
  const { repoPath, repoName } = commit;
  if (mode === 'hard' && !(await ctx.guard([repoPath]))) return false;

  let preview;
  try {
    preview = await window.gitViewer.resetPreview(repoPath, commit.sha);
  } catch (err) {
    ctx.notify('error', `${repoName}: ${err instanceof Error ? err.message : 'Could not inspect the repository'}`);
    return false;
  }

  const target = `${preview.shortSha} "${preview.subject}"`;
  const lines: string[] = [];
  if (preview.commitsDropped > 0) {
    lines.push(
      `${plural(preview.commitsDropped, 'commit')} will no longer be on ${preview.branch}` +
        (mode === 'hard' ? ' (recoverable only through git reflog).' : ' (their changes stay available, see below).')
    );
    if (preview.commitsDroppedPushed) {
      lines.push(
        `⚠ ${plural(preview.commitsDroppedPushed, 'of them is', 'of them are')} already on ${preview.upstream}: publishing this reset needs a force-push and rewrites shared history.`
      );
    }
  } else if (preview.commitsAdded > 0) {
    lines.push(`${preview.branch} moves forward by ${plural(preview.commitsAdded, 'commit')}.`);
  } else {
    lines.push(`${preview.branch} already points at this commit.`);
  }
  if (preview.commitsDropped > 0 && preview.commitsAdded > 0) {
    lines.push(`(${plural(preview.commitsAdded, 'commit')} from the other line of history will be added.)`);
  }

  if (mode === 'soft') {
    lines.push('', 'Soft: your files and the staging area stay exactly as they are; the changes of the removed commits show up as staged changes.');
  } else if (mode === 'mixed') {
    lines.push('', 'Mixed: your files stay as they are; the staging area is reset, so the changes of the removed commits show up as unstaged changes.');
  } else if (preview.dirtyTrackedFiles > 0) {
    lines.push(
      '',
      `🛑 DATA LOSS: ${plural(preview.dirtyTrackedFiles, 'file')} with uncommitted changes will be overwritten and the changes are gone for good:`,
      sampleList(preview.dirtyTrackedSample, preview.dirtyTrackedFiles)
    );
  } else {
    lines.push('', 'Hard: all tracked files are replaced with the content of that commit. You have no uncommitted changes to tracked files. Untracked files are left alone.');
  }

  const answer = await window.gitViewer.showMessage({
    type: 'warning',
    message: `${mode === 'hard' ? 'HARD reset' : mode === 'mixed' ? 'Mixed reset' : 'Soft reset'} ${repoName} (${preview.branch}) to ${target}?`,
    detail: lines.join('\n'),
    buttons: [mode === 'hard' ? 'Hard Reset' : 'Reset', 'Cancel'],
    defaultId: 1,
    cancelId: 1
  });
  if (answer !== 0) return false;

  try {
    const res = await window.gitViewer.resetBranch(repoPath, commit.sha, mode);
    if (res.ok) ctx.notify('success', `${repoName}: ${res.summary}`);
    else ctx.notify('error', `${repoName}: ${res.summary}${res.error ? ` — ${res.error}` : ''}`);
    await ctx.refresh(true);
    return res.ok;
  } catch (err) {
    ctx.notify('error', err instanceof Error ? err.message : 'Reset failed');
    return false;
  }
}

/** git revert: a new commit that undoes `commit`. Passes the unsaved-editor guard first. */
export async function revertCommitFlow(
  ctx: RepoActionContext,
  commit: Pick<CommitInfo, 'repoPath' | 'repoName' | 'sha' | 'shortSha' | 'subject'>
): Promise<boolean> {
  const { repoPath, repoName } = commit;
  if (!(await ctx.guard([repoPath]))) return false;

  let preview;
  try {
    preview = await window.gitViewer.revertPreview(repoPath, commit.sha);
  } catch (err) {
    ctx.notify('error', `${repoName}: ${err instanceof Error ? err.message : 'Could not inspect the repository'}`);
    return false;
  }

  const lines = [
    `A new commit will be created on ${preview.branch} that undoes ${preview.shortSha}.`,
    '',
    `It changes ${plural(preview.fileCount, 'file')} in your working tree:`,
    sampleList(preview.files, preview.fileCount)
  ];
  if (preview.isMerge) {
    lines.push('', 'This is a merge commit: it is reverted relative to its first parent (-m 1).');
  }
  if (preview.dirtyTrackedFiles > 0) {
    lines.push(
      '',
      `You have ${plural(preview.dirtyTrackedFiles, 'file')} with uncommitted changes. Git refuses to revert while they are in the way; commit or stash them first if it does.`
    );
  }
  lines.push('', 'If the revert conflicts with later changes it is cancelled automatically and nothing is changed.');

  const answer = await window.gitViewer.showMessage({
    type: 'warning',
    message: `Revert commit ${preview.shortSha} "${preview.subject}" in ${repoName}?`,
    detail: lines.join('\n'),
    buttons: ['Revert', 'Cancel'],
    defaultId: 1,
    cancelId: 1
  });
  if (answer !== 0) return false;

  try {
    const res = await window.gitViewer.revertCommit(repoPath, commit.sha);
    if (res.ok) ctx.notify('success', `${repoName}: ${res.summary}`);
    else ctx.notify('error', `${repoName}: ${res.summary}${res.error ? ` — ${res.error}` : ''}`);
    await ctx.refresh(true);
    return res.ok;
  } catch (err) {
    ctx.notify('error', err instanceof Error ? err.message : 'Revert failed');
    return false;
  }
}
