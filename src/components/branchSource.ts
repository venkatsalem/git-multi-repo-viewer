import { useSyncExternalStore } from 'react';

export type BranchSource = 'local' | 'remote';

const BRANCH_SOURCE_STORAGE_KEY = 'gmrv.branchSource';

function readStoredBranchSource(): BranchSource {
  try {
    const raw = localStorage.getItem(BRANCH_SOURCE_STORAGE_KEY);
    return raw === 'remote' ? 'remote' : 'local';
  } catch {
    return 'local';
  }
}

let currentBranchSource: BranchSource = readStoredBranchSource();
const listeners = new Set<() => void>();

export function getBranchSource(): BranchSource {
  return currentBranchSource;
}

export function setBranchSource(source: BranchSource): void {
  const next: BranchSource = source === 'remote' ? 'remote' : 'local';
  try {
    localStorage.setItem(BRANCH_SOURCE_STORAGE_KEY, next);
  } catch {
    // ignore storage errors
  }
  if (next === currentBranchSource) return;
  currentBranchSource = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getServerSnapshot(): BranchSource {
  return 'local';
}

/**
 * App-wide Local/Remote branch list preference. Every picker (and the branch
 * modal) subscribes to the same store so switching one switches them all.
 */
export function useBranchSource(): [BranchSource, (source: BranchSource) => void] {
  const source = useSyncExternalStore(subscribe, getBranchSource, getServerSnapshot);
  return [source, setBranchSource];
}
