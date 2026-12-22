import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BranchEntry, BranchListResult } from '../../shared/types';
import { useBranchSource } from './branchSource';

export interface RepoBranchesResult {
  current: string;
  local: BranchEntry[];
  remote: BranchEntry[];
  remoteLoaded: boolean;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

interface CacheEntry {
  current: string;
  local: BranchEntry[];
  /** null = remote-tracking branches were not fetched yet. */
  remote: BranchEntry[] | null;
}

const EMPTY_BRANCHES: BranchEntry[] = [];
const MAX_CACHE_ENTRIES = 50;
const LOAD_ERROR = 'Could not load branches.';

const cache = new Map<string, CacheEntry>();
const errors = new Map<string, string>();
const inFlight = new Map<string, Promise<BranchListResult>>();
const listeners = new Set<() => void>();
let storeVersion = 0;

function notifyStore(): void {
  storeVersion += 1;
  for (const listener of listeners) listener();
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getStoreVersion(): number {
  return storeVersion;
}

function setCacheEntry(key: string, entry: CacheEntry): void {
  cache.set(key, entry);
  if (cache.size > MAX_CACHE_ENTRIES) {
    cache.clear();
    cache.set(key, entry);
  }
  errors.delete(key);
  notifyStore();
}

function setError(key: string, message: string): void {
  errors.set(key, message);
  notifyStore();
}

function flightKey(repoPath: string, includeRemote: boolean): string {
  return `${repoPath}|${includeRemote ? 'remote' : 'local'}`;
}

/** Shares one in-flight request per repo path and remote mode. */
function startFetch(repoPath: string, includeRemote: boolean): Promise<BranchListResult> {
  const key = flightKey(repoPath, includeRemote);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = window.gitViewer.getRepoBranches(repoPath, includeRemote);
  inFlight.set(key, promise);
  const clear = () => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  };
  void promise.then(clear, clear);
  return promise;
}

function writeLocal(key: string, res: BranchListResult): void {
  const prev = cache.get(key);
  setCacheEntry(key, {
    current: res.current,
    local: res.local,
    remote: prev?.remote ?? null
  });
}

function writeRemote(key: string, res: BranchListResult): void {
  const prev = cache.get(key);
  setCacheEntry(
    key,
    prev
      ? { current: prev.current || res.current, local: prev.local, remote: res.remote }
      : { current: res.current, local: res.local, remote: res.remote }
  );
}

/**
 * Lazy, cached branch list loader. Local branches load on mount; remote
 * branches load only when the app-wide branch source is 'remote' (or on
 * reload when they had already been loaded). Cache keys are
 * `${repoPath}|${refreshKey}`.
 */
export function useRepoBranches(
  repoPath: string | null | undefined,
  refreshKey?: string | number
): RepoBranchesResult {
  const path = repoPath ?? '';
  const key = path ? `${path}|${refreshKey ?? ''}` : '';
  const [source] = useBranchSource();
  useSyncExternalStore(subscribeStore, getStoreVersion, getStoreVersion);

  const [reloadNonce, setReloadNonce] = useState(0);

  const pathRef = useRef(path);
  pathRef.current = path;
  const keyRef = useRef(key);
  keyRef.current = key;
  const reloadRemoteRef = useRef(false);
  const appliedLocalReloadRef = useRef(0);
  const appliedRemoteReloadRef = useRef(0);

  const entry = path ? cache.get(key) : undefined;
  const hasEntry = Boolean(entry);
  const remoteLoaded = entry ? entry.remote !== null : false;

  // Local branches: fetch once per cache key (or again after reload()).
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    const existing = cache.get(key);
    const forceReload =
      reloadNonce > 0 && appliedLocalReloadRef.current !== reloadNonce;
    if (existing && !forceReload) return;
    void startFetch(path, false)
      .then((res) => {
        if (cancelled) return;
        if (reloadNonce > 0) appliedLocalReloadRef.current = reloadNonce;
        writeLocal(key, res);
      })
      .catch(() => {
        if (cancelled) return;
        setError(key, LOAD_ERROR);
      });
    return () => {
      cancelled = true;
    };
  }, [path, key, reloadNonce, hasEntry]);

  // Remote branches: fetch only when the source preference is 'remote' and
  // they are missing, or when reload() asks to refresh a previously loaded list.
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    const existing = cache.get(key);
    const forceReload =
      reloadNonce > 0 &&
      appliedRemoteReloadRef.current !== reloadNonce &&
      reloadRemoteRef.current;
    if (source !== 'remote' && !forceReload) return;
    if (existing && existing.remote !== null && !forceReload) return;
    void startFetch(path, true)
      .then((res) => {
        if (cancelled) return;
        if (reloadNonce > 0) appliedRemoteReloadRef.current = reloadNonce;
        writeRemote(key, res);
      })
      .catch(() => {
        if (cancelled) return;
        setError(key, LOAD_ERROR);
      });
    return () => {
      cancelled = true;
    };
  }, [path, key, source, reloadNonce, hasEntry, remoteLoaded]);

  const reload = useCallback(() => {
    const curPath = pathRef.current;
    const curKey = keyRef.current;
    if (!curPath) return;
    const existing = cache.get(curKey);
    reloadRemoteRef.current = existing ? existing.remote !== null : false;
    // Drop in-flight requests so the refetch actually hits the backend again.
    inFlight.delete(flightKey(curPath, false));
    if (reloadRemoteRef.current) inFlight.delete(flightKey(curPath, true));
    if (errors.delete(curKey)) notifyStore();
    setReloadNonce((n) => n + 1);
  }, []);

  const error = path ? errors.get(key) ?? null : null;
  const loading = Boolean(path) && !entry && !error;
  return {
    current: entry?.current ?? '',
    local: entry?.local ?? EMPTY_BRANCHES,
    remote: entry?.remote ?? EMPTY_BRANCHES,
    remoteLoaded,
    loading,
    error,
    reload
  };
}
