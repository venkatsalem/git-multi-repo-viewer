import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { monaco } from '../monacoSetup';
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Columns2,
  ExternalLink,
  FileCode2,
  GitCompare,
  RotateCcw,
  Rows2,
  Save
} from 'lucide-react';
import {
  CompareSource,
  DiffContentResult,
  FileContentResult,
  FileEntry,
  ReadOnlyReason,
  RepoRefs,
  RepoSummary,
  TextEncodingKind,
  WorkingFileMeta
} from '../../shared/types';
import { pathsEqual } from '../utils/platform';

export type WorkingDiffPreset =
  | 'head-working'
  | 'head-staged'
  | 'staged-working'
  | 'baseline-working';

export interface CompareSlot {
  repoPath: string;
  repoName: string;
  filePath: string;
  refMode: 'working' | 'staged' | 'HEAD' | 'custom';
  customRef: string;
}

export type ActiveViewerState =
  | {
      mode: 'working-diff';
      repo: RepoSummary;
      filePath: string;
      oldPath?: string;
      preset: WorkingDiffPreset;
    }
  | {
      mode: 'commit-diff';
      repoName: string;
      repoPath: string;
      sha: string;
      parentSha?: string;
      subject: string;
      filePath: string;
      oldPath?: string;
    }
  | {
      mode: 'file-view';
      repo: RepoSummary;
      filePath: string;
    }
  | {
      mode: 'custom-compare';
      left: CompareSlot;
      right: CompareSlot;
    };

/** What App needs from the (single) editable buffer of this window. */
export interface EditorController {
  isDirty(): boolean;
  describe(): { repoPath: string; filePath: string } | null;
  /** Resolves true when the buffer is clean afterwards (saved or nothing to save). */
  save(): Promise<boolean>;
  /** Drops unsaved edits (back to the last loaded/saved text), in place. */
  revert(): void;
  /** Checks the open editable file on disk for external changes. */
  checkDisk(): void;
}

export interface DirtyInfo {
  repoPath: string;
  filePath: string;
}

type EditBlockReason = ReadOnlyReason | 'unsupported-text';

interface DiffPaneProps {
  viewerState: ActiveViewerState | null;
  repos: RepoSummary[];
  baselineMap: Record<string, string>;
  resolvedTheme: 'light' | 'dark';
  editorFont?: string;
  editorFontSize?: number;
  onChangeViewerState: (next: ActiveViewerState) => void;
  onUpdateCompareSlots: (left: CompareSlot, right: CompareSlot) => void;
  onOpenCompareSetup?: () => void;
  controllerRef?: React.MutableRefObject<EditorController | null>;
  onDirtyChange?: (info: DirtyInfo | null) => void;
  onSaved?: (repoPath: string, filePath: string) => void;
  onNotify?: (kind: 'success' | 'error', message: string) => void;
}

type LoadRequest =
  | { type: 'file'; repoPath: string; filePath: string }
  | { type: 'diff'; left: CompareSource; right: CompareSource };

type Loaded =
  | { type: 'file'; res: FileContentResult }
  | { type: 'diff'; res: DiffContentResult };

interface BufferRef {
  meta: WorkingFileMeta;
  /** Text as last loaded or saved: what "revert" goes back to. */
  baselineText: string;
  /** File editor, or the modified side of the diff editor. */
  editor: monaco.editor.IStandaloneCodeEditor;
  monaco: typeof monaco;
  cleanVersionId: number;
  dirty: boolean;
  saving: boolean;
  /** Last disk state we reacted to (polling / broadcasts). */
  seen: { exists: boolean; mtimeMs: number; size: number };
  dispose: () => void;
}

const ENCODING_LABELS: Record<TextEncodingKind, string> = {
  utf8: 'UTF-8',
  utf8bom: 'UTF-8 BOM',
  utf16le: 'UTF-16 LE',
  utf16be: 'UTF-16 BE',
  windows1252: 'Windows-1252'
};

const READ_ONLY_LABELS: Record<EditBlockReason, string> = {
  binary: 'binary file',
  'too-large': 'file over 2 MB',
  missing: 'file not found',
  'mixed-eol': 'mixed line endings',
  'symlink-outside': 'links outside the repository',
  'not-working-tree': 'not a working-tree file',
  'unsupported-text': 'text the editor cannot keep exactly'
};

const FILE_POLL_MS = 3000;

function buildRequest(
  viewerState: ActiveViewerState,
  baselineSha: string | undefined
): LoadRequest {
  if (viewerState.mode === 'file-view') {
    return {
      type: 'file',
      repoPath: viewerState.repo.path,
      filePath: viewerState.filePath
    };
  }
  let left: CompareSource;
  let right: CompareSource;
  if (viewerState.mode === 'working-diff') {
    const rp = viewerState.repo.path;
    const fp = viewerState.filePath;
    const oldFp = viewerState.oldPath ?? fp;
    if (viewerState.preset === 'head-staged') {
      left = { kind: 'rev', repoPath: rp, filePath: oldFp, ref: 'HEAD' };
      right = { kind: 'staged', repoPath: rp, filePath: fp };
    } else if (viewerState.preset === 'staged-working') {
      left = { kind: 'staged', repoPath: rp, filePath: oldFp };
      right = { kind: 'working', repoPath: rp, filePath: fp };
    } else if (viewerState.preset === 'baseline-working' && baselineSha) {
      left = { kind: 'rev', repoPath: rp, filePath: oldFp, ref: baselineSha };
      right = { kind: 'working', repoPath: rp, filePath: fp };
    } else {
      left = { kind: 'rev', repoPath: rp, filePath: oldFp, ref: 'HEAD' };
      right = { kind: 'working', repoPath: rp, filePath: fp };
    }
  } else if (viewerState.mode === 'commit-diff') {
    left = viewerState.parentSha
      ? {
          kind: 'rev',
          repoPath: viewerState.repoPath,
          filePath: viewerState.oldPath ?? viewerState.filePath,
          ref: viewerState.parentSha
        }
      : { kind: 'empty', label: '(initial commit)' };
    right = {
      kind: 'rev',
      repoPath: viewerState.repoPath,
      filePath: viewerState.filePath,
      ref: viewerState.sha
    };
  } else {
    left = slotToSource(viewerState.left);
    right = slotToSource(viewerState.right);
  }
  return { type: 'diff', left, right };
}

async function fetchRequest(req: LoadRequest): Promise<Loaded> {
  if (req.type === 'file') {
    return {
      type: 'file',
      res: await window.gitViewer.readFile(req.repoPath, req.filePath)
    };
  }
  return { type: 'diff', res: await window.gitViewer.getDiff(req.left, req.right) };
}

function editableOf(loaded: Loaded): {
  meta?: WorkingFileMeta;
  reason?: ReadOnlyReason;
  text: string;
} {
  if (loaded.type === 'file') {
    return {
      meta: loaded.res.isBinary ? undefined : loaded.res.editable,
      reason: loaded.res.readOnlyReason,
      text: loaded.res.content
    };
  }
  return {
    meta: loaded.res.isBinary ? undefined : loaded.res.rightEditable,
    reason: loaded.res.rightReadOnlyReason,
    text: loaded.res.rightContent
  };
}

function workingTargetOf(
  req: LoadRequest | null
): { repoPath: string; filePath: string } | null {
  if (!req) return null;
  if (req.type === 'file') return { repoPath: req.repoPath, filePath: req.filePath };
  if (req.right.kind === 'working') {
    return { repoPath: req.right.repoPath, filePath: req.right.filePath };
  }
  return null;
}

function slotToSource(slot: CompareSlot): CompareSource {
  if (slot.refMode === 'working') {
    return { kind: 'working', repoPath: slot.repoPath, filePath: slot.filePath };
  }
  if (slot.refMode === 'staged') {
    return { kind: 'staged', repoPath: slot.repoPath, filePath: slot.filePath };
  }
  const ref = slot.refMode === 'HEAD' ? 'HEAD' : slot.customRef || 'HEAD';
  return {
    kind: 'rev',
    repoPath: slot.repoPath,
    filePath: slot.filePath,
    ref
  };
}

export const DiffPane: React.FC<DiffPaneProps> = React.memo(({
  viewerState,
  repos,
  baselineMap,
  resolvedTheme,
  editorFont,
  editorFontSize,
  onChangeViewerState,
  onUpdateCompareSlots,
  onOpenCompareSetup,
  controllerRef,
  onDirtyChange,
  onSaved,
  onNotify
}) => {
  const [sideBySide, setSideBySide] = useState(true);
  const [ignoreTrimWhitespace, setIgnoreTrimWhitespace] = useState(false);
  const [wordWrap, setWordWrap] = useState<'auto' | 'on' | 'off'>('auto');
  const [isCompactWidth, setIsCompactWidth] = useState(false);
  const [isNarrowSideBySide, setIsNarrowSideBySide] = useState(false);
  const [diffData, setDiffData] = useState<DiffContentResult | null>(null);
  const [fileData, setFileData] = useState<FileContentResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contentReady, setContentReady] = useState(false);
  const [refsByRepo, setRefsByRepo] = useState<Record<string, RepoRefs>>({});
  const [filesByRepo, setFilesByRepo] = useState<Record<string, FileEntry[]>>({});

  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const diffHostRef = useRef<HTMLDivElement | null>(null);
  const fileHostRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastShownModeRef = useRef<'none' | 'file' | 'diff'>('none');

  // --- Inline editing state -------------------------------------------------
  /** Hard reload of the current view (only ever used while clean). */
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadedPayload, setLoadedPayload] = useState<{
    seq: number;
    loaded: Loaded;
  } | null>(null);
  const [editMeta, setEditMeta] = useState<WorkingFileMeta | null>(null);
  const [editBlock, setEditBlock] = useState<EditBlockReason | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [diskBanner, setDiskBanner] = useState<'changed' | 'deleted' | null>(null);
  const [currentRequest, setCurrentRequest] = useState<LoadRequest | null>(null);

  const bufRef = useRef<BufferRef | null>(null);
  const navTokenRef = useRef(0);
  const requestRef = useRef<LoadRequest | null>(null);
  /** Text + meta of the latest load, picked up when attaching the editor buffer. */
  const pendingRef = useRef<{ meta?: WorkingFileMeta; text: string } | null>(null);
  const checkingRef = useRef(false);
  const callbacksRef = useRef({ onDirtyChange, onSaved, onNotify });
  callbacksRef.current = { onDirtyChange, onSaved, onNotify };

  const baselineShaForView =
    viewerState?.mode === 'working-diff' && viewerState.preset === 'baseline-working'
      ? baselineMap[viewerState.repo.id]
      : undefined;

  const monacoTheme = resolvedTheme === 'dark' ? 'vs-dark' : 'vs';
  const effectiveWordWrap: 'on' | 'off' =
    wordWrap === 'on' || (wordWrap === 'auto' && isCompactWidth) ? 'on' : 'off';
  const editable = Boolean(editMeta) && !editBlock;

  const editorOptions = useMemo<monaco.editor.IStandaloneEditorConstructionOptions>(
    () => ({
      readOnly: !editable,
      unusualLineTerminators: 'off',
      minimap: { enabled: false },
      wordWrap: effectiveWordWrap,
      fontFamily: editorFont,
      fontSize: editorFontSize ?? 13,
      scrollBeyondLastLine: false,
      automaticLayout: true
    }),
    [editable, effectiveWordWrap, editorFont, editorFontSize]
  );

  const diffEditorOptions = useMemo<monaco.editor.IDiffEditorConstructionOptions>(
    () => ({
      readOnly: !editable,
      originalEditable: false,
      unusualLineTerminators: 'off',
      renderSideBySide: sideBySide,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 720,
      compactMode: isCompactWidth,
      wordWrap: effectiveWordWrap,
      ignoreTrimWhitespace,
      minimap: { enabled: false },
      fontFamily: editorFont,
      fontSize: editorFontSize ?? 13,
      scrollBeyondLastLine: false,
      automaticLayout: true,
      renderOverviewRuler: true
    }),
    [
      editable,
      sideBySide,
      isCompactWidth,
      effectiveWordWrap,
      ignoreTrimWhitespace,
      editorFont,
      editorFontSize
    ]
  );

  const editorOptionsRef = useRef(editorOptions);
  editorOptionsRef.current = editorOptions;
  const diffEditorOptionsRef = useRef(diffEditorOptions);
  diffEditorOptionsRef.current = diffEditorOptions;
  const monacoThemeRef = useRef(monacoTheme);
  monacoThemeRef.current = monacoTheme;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width;
        setIsCompactWidth((prev) => {
          const next = w > 0 && w < 680;
          return prev === next ? prev : next;
        });
        setIsNarrowSideBySide((prev) => {
          const next = w > 0 && w < 720;
          return prev === next ? prev : next;
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [Boolean(viewerState)]);

  useEffect(() => {
    monaco.editor.setTheme(monacoTheme);
  }, [monacoTheme]);

  useEffect(() => {
    editorRef.current?.updateOptions(editorOptions);
  }, [editorOptions]);

  useEffect(() => {
    diffEditorRef.current?.updateOptions(diffEditorOptions);
  }, [diffEditorOptions]);

  // Dispose reused Monaco editors and their active models on unmount.
  useEffect(() => {
    return () => {
      detachBuffer();
      const ed = editorRef.current;
      if (ed) {
        const m = ed.getModel();
        ed.setModel(null);
        ed.dispose();
        m?.dispose();
        editorRef.current = null;
      }
      const diffEd = diffEditorRef.current;
      if (diffEd) {
        const pair = diffEd.getModel();
        diffEd.setModel(null);
        diffEd.dispose();
        pair?.original?.dispose();
        pair?.modified?.dispose();
        diffEditorRef.current = null;
      }
      lastShownModeRef.current = 'none';
    };
  }, []);

  const notify = (kind: 'success' | 'error', message: string) =>
    callbacksRef.current.onNotify?.(kind, message);

  const ask = (
    message: string,
    detail: string,
    buttons: string[],
    cancelId: number,
    defaultId = 0
  ) =>
    window.gitViewer.showMessage({
      type: 'warning',
      message,
      detail,
      buttons,
      defaultId,
      cancelId
    });

  const reportDirty = (b: BufferRef | null, next: boolean) => {
    setDirty(next);
    callbacksRef.current.onDirtyChange?.(
      next && b ? { repoPath: b.meta.repoPath, filePath: b.meta.filePath } : null
    );
  };

  const updateDirty = () => {
    const b = bufRef.current;
    if (!b) return;
    const model = b.editor.getModel();
    if (!model) return;
    const next = model.getAlternativeVersionId() !== b.cleanVersionId;
    if (next !== b.dirty) {
      b.dirty = next;
      reportDirty(b, next);
    }
  };

  const detachBuffer = () => {
    const b = bufRef.current;
    bufRef.current = null;
    if (b) {
      b.dispose();
      if (b.dirty) reportDirty(null, false);
    }
    setDirty(false);
    setSaving(false);
    setDiskBanner(null);
  };

  const eolOf = (m: typeof monaco, eol: WorkingFileMeta['eol']) =>
    eol === 'CRLF' ? m.editor.EndOfLineSequence.CRLF : m.editor.EndOfLineSequence.LF;

  /** Hooks an editor up as the window's editable buffer (called from onMount). */
  const attachBuffer = (
    ed: monaco.editor.IStandaloneCodeEditor,
    m: typeof monaco
  ) => {
    if (bufRef.current) detachBuffer();
    const pending = pendingRef.current;
    const meta = pending?.meta;
    const model = ed.getModel();
    if (!pending || !meta || !model) return;
    model.setEOL(eolOf(m, meta.eol));
    if (model.getValue() !== pending.text) {
      // Monaco would not give this text back unchanged (e.g. a leading U+FEFF).
      setEditMeta(null);
      setEditBlock('unsupported-text');
      return;
    }
    const sub = ed.onDidChangeModelContent(() => updateDirty());
    bufRef.current = {
      meta,
      baselineText: pending.text,
      editor: ed,
      monaco: m,
      cleanVersionId: model.getAlternativeVersionId(),
      dirty: false,
      saving: false,
      seen: { exists: true, mtimeMs: meta.mtimeMs, size: meta.size },
      dispose: () => sub.dispose()
    };
  };

  /** Replaces the buffer text in place (no remount, view state kept). */
  const setBufferText = (b: BufferRef, text: string, eol: WorkingFileMeta['eol']) => {
    const model = b.editor.getModel();
    if (!model) return false;
    const view = b.editor.saveViewState();
    model.setValue(text);
    model.setEOL(eolOf(b.monaco, eol));
    if (view) b.editor.restoreViewState(view);
    b.cleanVersionId = model.getAlternativeVersionId();
    b.baselineText = text;
    if (b.dirty) {
      b.dirty = false;
      reportDirty(b, false);
    }
    return model.getValue() === text;
  };

  const blockEditing = (reason: EditBlockReason) => {
    const b = bufRef.current;
    if (b?.dirty) return;
    detachBuffer();
    setEditMeta(null);
    setEditBlock(reason);
  };

  /** Applies a fresh read of the current view to the open buffer, in place. */
  const applyInPlace = (b: BufferRef, loaded: Loaded, meta: WorkingFileMeta, text: string) => {
    if (loaded.type === 'diff') {
      const original = diffEditorRef.current?.getOriginalEditor().getModel();
      if (original && original.getValue() !== loaded.res.leftContent) {
        original.setValue(loaded.res.leftContent);
      }
    }
    const exact = setBufferText(b, text, meta.eol);
    b.meta = meta;
    b.seen = { exists: true, mtimeMs: meta.mtimeMs, size: meta.size };
    setDiskBanner(null);
    if (!exact) {
      blockEditing('unsupported-text');
      return;
    }
    setEditMeta(meta);
    setEditBlock(null);
  };

  /**
   * Re-reads the current view. 'external': something changed on disk (clean ->
   * reload in place, dirty -> banner). 'reload': the user asked to reload.
   */
  const refetchAndApply = async (mode: 'external' | 'reload') => {
    const req = requestRef.current;
    const token = navTokenRef.current;
    if (!req) return;
    const loaded = await fetchRequest(req);
    if (token !== navTokenRef.current) return;
    const b = bufRef.current;
    if (!b || b.saving) return;
    const fresh = editableOf(loaded);
    if (mode === 'external' && fresh.meta && fresh.meta.hash === b.meta.hash) {
      b.seen = { exists: true, mtimeMs: fresh.meta.mtimeMs, size: fresh.meta.size };
      if (!b.dirty) {
        b.meta = { ...b.meta, mtimeMs: fresh.meta.mtimeMs, size: fresh.meta.size };
      }
      return;
    }
    if (mode === 'external' && b.dirty) {
      if (fresh.meta) {
        b.seen = { exists: true, mtimeMs: fresh.meta.mtimeMs, size: fresh.meta.size };
      }
      setDiskBanner(fresh.reason === 'missing' ? 'deleted' : 'changed');
      return;
    }
    if (!fresh.meta) {
      // No longer editable (deleted, binary, too large...): show it fresh.
      detachBuffer();
      setReloadNonce((n) => n + 1);
      return;
    }
    applyInPlace(b, loaded, fresh.meta, fresh.text);
  };

  const checkDisk = async () => {
    const b = bufRef.current;
    if (!b || b.saving || checkingRef.current) return;
    checkingRef.current = true;
    try {
      const st = await window.gitViewer.statFile(b.meta.repoPath, b.meta.filePath);
      if (bufRef.current !== b || b.saving) return;
      if (!st.exists) {
        if (!b.seen.exists) return;
        b.seen = { exists: false, mtimeMs: 0, size: 0 };
        if (b.dirty) {
          setDiskBanner('deleted');
        } else {
          blockEditing('missing');
        }
        return;
      }
      if (b.seen.exists && st.mtimeMs === b.seen.mtimeMs && st.size === b.seen.size) return;
      b.seen = { exists: true, mtimeMs: st.mtimeMs ?? 0, size: st.size ?? 0 };
      await refetchAndApply('external');
    } catch {
      // transient; next poll retries
    } finally {
      checkingRef.current = false;
    }
  };

  const fileLabel = (b: BufferRef) => b.meta.filePath.split(/[\\/]/).pop() || b.meta.filePath;

  const save = async (): Promise<boolean> => {
    const b = bufRef.current;
    if (!b) return true;
    const model = b.editor.getModel();
    if (!model) return true;
    if (model.getAlternativeVersionId() === b.cleanVersionId) return true;
    if (b.saving) return false;
    b.saving = true;
    setSaving(true);
    try {
      const text = model.getValue();
      const version = model.getAlternativeVersionId();
      let force = false;
      let allowEncodingChange = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await window.gitViewer.saveFile({
          repoPath: b.meta.repoPath,
          filePath: b.meta.filePath,
          content: text,
          encoding: b.meta.encoding,
          eol: b.meta.eol,
          expectedHash: b.meta.hash,
          force,
          allowEncodingChange
        });
        if (bufRef.current !== b) return false;
        if (res.status === 'saved') {
          b.meta = res.meta;
          b.baselineText = text;
          b.cleanVersionId = version;
          b.seen = { exists: true, mtimeMs: res.meta.mtimeMs, size: res.meta.size };
          setEditMeta(res.meta);
          setDiskBanner(null);
          updateDirty();
          callbacksRef.current.onSaved?.(res.meta.repoPath, res.meta.filePath);
          return !b.dirty;
        }
        if (res.status === 'unencodable') {
          const answer = await ask(
            `${fileLabel(b)} contains characters that ${ENCODING_LABELS[b.meta.encoding]} cannot store.`,
            'Save the file as UTF-8 instead?',
            ['Save as UTF-8', 'Cancel'],
            1
          );
          if (answer !== 0) return false;
          allowEncodingChange = true;
          continue;
        }
        if (res.status === 'conflict') {
          if (!res.disk.exists) {
            notify('error', `${b.meta.filePath}: File no longer exists, so it was not saved.`);
            setDiskBanner('deleted');
            return false;
          }
          const answer = await ask(
            `${fileLabel(b)} was changed on disk after you opened it.`,
            'Reload from Disk discards your edits. Overwrite replaces the file on disk with your version.',
            ['Reload from Disk', 'Overwrite', 'Cancel'],
            2,
            2
          );
          if (answer === 0) {
            b.saving = false;
            await refetchAndApply('reload');
            return false;
          }
          if (answer !== 1) return false;
          force = true;
          continue;
        }
        notify('error', `Could not save ${b.meta.filePath}: ${res.message}`);
        return false;
      }
      return false;
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Save failed');
      return false;
    } finally {
      b.saving = false;
      if (bufRef.current === b || !bufRef.current) setSaving(false);
    }
  };

  const revert = () => {
    const b = bufRef.current;
    if (!b) return;
    setBufferText(b, b.baselineText, b.meta.eol);
    setDiskBanner(null);
  };

  // The latest closures, for the controller and long-lived listeners.
  const opsRef = useRef({ save, revert, checkDisk, refetchAndApply });
  opsRef.current = { save, revert, checkDisk, refetchAndApply };

  useEffect(() => {
    if (!controllerRef) return;
    const ctl: EditorController = {
      isDirty: () => {
        const b = bufRef.current;
        const model = b?.editor.getModel();
        return Boolean(b && model && model.getAlternativeVersionId() !== b.cleanVersionId);
      },
      describe: () => {
        const b = bufRef.current;
        return b ? { repoPath: b.meta.repoPath, filePath: b.meta.filePath } : null;
      },
      save: () => opsRef.current.save(),
      revert: () => opsRef.current.revert(),
      checkDisk: () => void opsRef.current.checkDisk()
    };
    controllerRef.current = ctl;
    return () => {
      if (controllerRef.current === ctl) controllerRef.current = null;
      callbacksRef.current.onDirtyChange?.(null);
    };
  }, [controllerRef]);

  // Poll the open editable file: on focus and every few seconds while visible.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') void opsRef.current.checkDisk();
    };
    const timer = setInterval(tick, FILE_POLL_MS);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, []);

  // Saves from other windows of this process.
  useEffect(
    () =>
      window.gitViewer.onFileChanged((payload) => {
        const b = bufRef.current;
        if (!b || b.saving || !pathsEqual(b.meta.absPath, payload.absPath)) return;
        if (payload.hash === b.meta.hash) {
          b.seen = { exists: true, mtimeMs: payload.mtimeMs, size: payload.size };
          return;
        }
        b.seen = { exists: true, mtimeMs: payload.mtimeMs, size: payload.size };
        void opsRef.current.refetchAndApply('external');
      }),
    []
  );

  // Load diff or file content on navigation (not on unrelated baseline changes).
  useEffect(() => {
    const token = ++navTokenRef.current;
    detachBuffer();
    pendingRef.current = null;
    if (!viewerState) {
      requestRef.current = null;
      setCurrentRequest(null);
      setContentReady(false);
      setLoadError(null);
      setDiffData(null);
      setFileData(null);
      setLoadedPayload(null);
      setEditMeta(null);
      setEditBlock(null);
      lastShownModeRef.current = 'none';
      return;
    }

    setLoading(true);
    setContentReady(false);
    setLoadError(null);
    setDiffData(null);
    setFileData(null);
    setLoadedPayload(null);
    setEditMeta(null);
    setEditBlock(null);
    lastShownModeRef.current = 'none';
    const req = buildRequest(viewerState, baselineShaForView);
    requestRef.current = req;
    setCurrentRequest(req);

    void fetchRequest(req)
      .then((loaded) => {
        if (token !== navTokenRef.current) return;
        const info = editableOf(loaded);
        pendingRef.current = { meta: info.meta, text: info.text };
        setEditMeta(info.meta ?? null);
        setEditBlock(info.meta ? null : info.reason ?? null);
        if (loaded.type === 'file') {
          setFileData(loaded.res);
          setDiffData(null);
        } else {
          setDiffData(loaded.res);
          setFileData(null);
        }
        setLoadError(null);
        setContentReady(true);
        setLoadedPayload({ seq: token, loaded });
      })
      .catch((err) => {
        if (token !== navTokenRef.current) return;
        const msg = err instanceof Error ? err.message : 'Failed to load content';
        setLoadError(msg);
        setContentReady(false);
        notify('error', msg);
      })
      .finally(() => {
        if (token === navTokenRef.current) setLoading(false);
      });
  }, [viewerState, baselineShaForView, reloadNonce]);

  // Swap text models onto the single reused editor / diffEditor instance so
  // clicking between files does not destroy and recreate Monaco widgets.
  useLayoutEffect(() => {
    if (!loadedPayload) return;
    const { loaded } = loadedPayload;

    if (loaded.type === 'file') {
      if (loaded.res.isBinary) {
        detachBuffer();
        lastShownModeRef.current = 'none';
        return;
      }
      const host = fileHostRef.current;
      if (!host) return;
      let ed = editorRef.current;
      if (!ed) {
        ed = monaco.editor.create(host, {
          ...editorOptionsRef.current,
          theme: monacoThemeRef.current
        });
        editorRef.current = ed;
      }
      const nextModel = monaco.editor.createModel(loaded.res.content, loaded.res.language);
      const prevModel = ed.getModel();
      ed.setModel(nextModel);
      prevModel?.dispose();
      ed.updateOptions(editorOptionsRef.current);
      ed.setScrollTop(0);
      ed.setScrollLeft(0);
      ed.setPosition({ lineNumber: 1, column: 1 });
      if (lastShownModeRef.current !== 'file') {
        ed.layout();
      }
      lastShownModeRef.current = 'file';
      attachBuffer(ed, monaco);
      return;
    }

    if (loaded.res.isBinary) {
      detachBuffer();
      lastShownModeRef.current = 'none';
      return;
    }
    const host = diffHostRef.current;
    if (!host) return;
    let diffEd = diffEditorRef.current;
    if (!diffEd) {
      diffEd = monaco.editor.createDiffEditor(host, {
        ...diffEditorOptionsRef.current,
        theme: monacoThemeRef.current
      });
      diffEditorRef.current = diffEd;
    }
    const origModel = monaco.editor.createModel(loaded.res.leftContent, loaded.res.language);
    const modModel = monaco.editor.createModel(loaded.res.rightContent, loaded.res.language);
    const prevPair = diffEd.getModel();
    // Swap models BEFORE disposing the previous pair so DiffEditorWidget never
    // observes a disposed model.
    diffEd.setModel({ original: origModel, modified: modModel });
    prevPair?.original?.dispose();
    prevPair?.modified?.dispose();
    diffEd.updateOptions(diffEditorOptionsRef.current);
    const origEd = diffEd.getOriginalEditor();
    const modEd = diffEd.getModifiedEditor();
    origEd.setScrollTop(0);
    origEd.setScrollLeft(0);
    modEd.setScrollTop(0);
    modEd.setScrollLeft(0);
    modEd.setPosition({ lineNumber: 1, column: 1 });
    if (lastShownModeRef.current !== 'diff') {
      diffEd.layout();
    }
    lastShownModeRef.current = 'diff';
    attachBuffer(modEd, monaco);
  }, [loadedPayload]);

  // Fetch refs & file list when in custom-compare mode
  useEffect(() => {
    if (viewerState?.mode !== 'custom-compare') return;
    const needed = new Set([
      viewerState.left.repoPath,
      viewerState.right.repoPath
    ]);
    for (const rp of needed) {
      if (!rp) continue;
      if (!refsByRepo[rp]) {
        void window.gitViewer.getRepoRefs(rp).then((refs) => {
          setRefsByRepo((prev) => ({ ...prev, [rp]: refs }));
        });
      }
      if (!filesByRepo[rp]) {
        void window.gitViewer.listRepoFiles(rp).then((files) => {
          setFilesByRepo((prev) => ({ ...prev, [rp]: files }));
        });
      }
    }
  }, [viewerState]);

  const navigateDiff = (direction: 'next' | 'previous') => {
    const editor = diffEditorRef.current;
    if (!editor) return;
    editor.goToDiff(direction);
  };

  if (!viewerState) {
    return (
      <div className="editor-area">
        <div className="empty-state">
          <GitCompare size={36} style={{ color: 'var(--accent)', opacity: 0.7 }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
            Select a file or commit to inspect
          </div>
          <div style={{ maxWidth: 460, lineHeight: 1.5 }}>
            Use <strong>Changes</strong> to review uncommitted edits across all
            nested repositories, <strong>File Explorer</strong> to browse or
            pick files for A/B compare, or <strong>Commit Explorer</strong> to
            audit recent and unpushed commits.
          </div>
          {onOpenCompareSetup && repos.length > 0 && (
            <button
              className="btn"
              onClick={onOpenCompareSetup}
              style={{ marginTop: 4 }}
            >
              <GitCompare size={13} /> Choose Repo &amp; Branches to Compare...
            </button>
          )}
        </div>
      </div>
    );
  }

  const workingTarget = workingTargetOf(currentRequest);
  // Deleted files in a diff already say "deleted/missing" in the label row.
  const showReadOnlyChip =
    !editable &&
    Boolean(workingTarget) &&
    Boolean(editBlock) &&
    editBlock !== 'not-working-tree' &&
    !(editBlock === 'missing' && currentRequest?.type === 'diff');

  const handleRevertClick = async () => {
    const b = bufRef.current;
    if (!b || !b.dirty) return;
    const answer = await ask(
      `Revert unsaved edits to ${b.meta.filePath}?`,
      'Your unsaved edits will be lost.',
      ['Revert', 'Cancel'],
      1,
      1
    );
    if (answer === 0) revert();
  };

  const handleOpenExternal = async () => {
    if (!workingTarget) return;
    const b = bufRef.current;
    if (b?.dirty) {
      const answer = await ask(
        `Save changes to ${b.meta.filePath} before opening it in another editor?`,
        'The other editor reads the file from disk.',
        ['Save', 'Open Without Saving', 'Cancel'],
        2
      );
      if (answer === 2 || answer < 0) return;
      if (answer === 0 && !(await save())) return;
    }
    const res = await window.gitViewer.openFileExternal(
      workingTarget.repoPath,
      workingTarget.filePath
    );
    if (!res.ok) {
      notify('error', `Could not open ${workingTarget.filePath}: ${res.error ?? 'unknown error'}`);
    } else if (res.revealed) {
      notify('success', 'Executable file shown in its folder instead of being run.');
    }
  };

  const handleBannerReload = () => {
    const b = bufRef.current;
    if (!b) return;
    if (diskBanner === 'deleted') {
      // Nothing to reload: show the file as it is now (missing).
      b.dirty = false;
      reportDirty(b, false);
      detachBuffer();
      setReloadNonce((n) => n + 1);
      return;
    }
    void refetchAndApply('reload');
  };

  const renderSlotControls = (
    label: string,
    slot: CompareSlot,
    onChange: (updated: CompareSlot) => void
  ) => {
    const refs = refsByRepo[slot.repoPath];
    const files = filesByRepo[slot.repoPath] ?? [];
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>{label}:</span>
        <select
          className="compare-select"
          value={slot.repoPath}
          onChange={(e) => {
            const repo = repos.find((r) => r.path === e.target.value);
            if (!repo) return;
            onChange({
              ...slot,
              repoPath: repo.path,
              repoName: repo.name,
              filePath: filesByRepo[repo.path]?.[0]?.path ?? slot.filePath
            });
          }}
        >
          {repos.map((r) => (
            <option key={r.id} value={r.path}>
              {r.name}
            </option>
          ))}
        </select>

        <select
          className="compare-select"
          value={slot.filePath}
          onChange={(e) => onChange({ ...slot, filePath: e.target.value })}
        >
          {!files.some((f) => f.path === slot.filePath) && slot.filePath && (
            <option value={slot.filePath}>{slot.filePath}</option>
          )}
          {files.slice(0, 800).map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
            </option>
          ))}
        </select>

        <select
          className="compare-select"
          value={
            slot.refMode === 'custom' ? `ref:${slot.customRef}` : slot.refMode
          }
          onChange={(e) => {
            const val = e.target.value;
            if (val === 'working' || val === 'staged' || val === 'HEAD') {
              onChange({ ...slot, refMode: val });
            } else if (val.startsWith('ref:')) {
              onChange({
                ...slot,
                refMode: 'custom',
                customRef: val.slice(4)
              });
            }
          }}
        >
          <option value="working">Working Tree</option>
          <option value="staged">Staged (Index)</option>
          <option value="HEAD">HEAD</option>
          {refs?.branches.map((b) => (
            <option key={`b:${b}`} value={`ref:${b}`}>
              branch: {b}
            </option>
          ))}
          {refs?.tags.map((t) => (
            <option key={`t:${t}`} value={`ref:${t}`}>
              tag: {t}
            </option>
          ))}
          {slot.refMode === 'custom' &&
            slot.customRef &&
            !refs?.branches.includes(slot.customRef) &&
            !refs?.tags.includes(slot.customRef) && (
              <option value={`ref:${slot.customRef}`}>
                commit: {slot.customRef.slice(0, 8)}
              </option>
            )}
        </select>
      </div>
    );
  };

  return (
    <div className="editor-area">
      <div className="diff-toolbar">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            minWidth: 0,
            flex: 1
          }}
        >
          <FileCode2 size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          {viewerState.mode === 'working-diff' && (
            <>
              <span className="tag-pill repo">{viewerState.repo.name}</span>
              <span
                style={{
                  fontWeight: 500,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
              >
                {viewerState.filePath}
              </span>
            </>
          )}
          {viewerState.mode === 'commit-diff' && (
            <>
              <span className="tag-pill repo">{viewerState.repoName}</span>
              <span className="sha-pill">{viewerState.sha.slice(0, 7)}</span>
              <span
                style={{
                  fontWeight: 500,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
              >
                {viewerState.filePath}
              </span>
            </>
          )}
          {viewerState.mode === 'file-view' && (
            <>
              <span className="tag-pill repo">{viewerState.repo.name}</span>
              <span style={{ fontWeight: 500 }}>{viewerState.filePath}</span>
            </>
          )}
          {viewerState.mode === 'custom-compare' && (
            <>
              <span style={{ fontWeight: 600 }}>Compare A ↔ B</span>
              {onOpenCompareSetup && (
                <button
                  className="btn"
                  style={{ padding: '2px 8px', fontSize: '0.846rem' }}
                  onClick={onOpenCompareSetup}
                  title="Choose repo, branches, or files to compare"
                >
                  Choose...
                </button>
              )}
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {editable && editMeta && (
            <>
              {dirty && (
                <span className="edit-unsaved-pill" title="This file has unsaved edits">
                  ● Unsaved
                </span>
              )}
              <span
                className="edit-chip"
                title="Saved back with the same encoding and line endings"
              >
                {ENCODING_LABELS[editMeta.encoding]} · {editMeta.eol}
              </span>
              <button
                className={`btn ${dirty ? 'btn-primary' : ''}`}
                style={{ padding: '2px 8px' }}
                disabled={!dirty || saving}
                onClick={() => void save()}
                title="Save (Ctrl+S / ⌘S)"
              >
                <Save size={13} /> {saving ? 'Saving...' : 'Save'}
              </button>
              <button
                className="icon-btn edit-action"
                disabled={!dirty || saving}
                onClick={() => void handleRevertClick()}
                title="Revert unsaved edits"
              >
                <RotateCcw size={14} />
              </button>
            </>
          )}
          {showReadOnlyChip && editBlock && (
            <span className="edit-chip readonly" title="This file cannot be edited here">
              Read-only: {READ_ONLY_LABELS[editBlock]}
            </span>
          )}
          {workingTarget && editBlock !== 'missing' && (
            <button
              className="icon-btn"
              onClick={() => void handleOpenExternal()}
              title="Open in external editor"
            >
              <ExternalLink size={14} />
            </button>
          )}
          {viewerState.mode === 'working-diff' && (
            <div className="segmented">
              <button
                className={
                  viewerState.preset === 'head-working' ? 'active' : ''
                }
                onClick={() =>
                  onChangeViewerState({
                    ...viewerState,
                    preset: 'head-working'
                  })
                }
              >
                HEAD ↔ Work
              </button>
              <button
                className={viewerState.preset === 'head-staged' ? 'active' : ''}
                onClick={() =>
                  onChangeViewerState({
                    ...viewerState,
                    preset: 'head-staged'
                  })
                }
              >
                HEAD ↔ Staged
              </button>
              <button
                className={
                  viewerState.preset === 'staged-working' ? 'active' : ''
                }
                onClick={() =>
                  onChangeViewerState({
                    ...viewerState,
                    preset: 'staged-working'
                  })
                }
              >
                Staged ↔ Work
              </button>
              {baselineMap[viewerState.repo.id] && (
                <button
                  className={
                    viewerState.preset === 'baseline-working' ? 'active' : ''
                  }
                  onClick={() =>
                    onChangeViewerState({
                      ...viewerState,
                      preset: 'baseline-working'
                    })
                  }
                >
                  Baseline ↔ Work
                </button>
              )}
            </div>
          )}

          {viewerState.mode === 'file-view' && (
            <button
              className="btn"
              onClick={() =>
                onChangeViewerState({
                  mode: 'working-diff',
                  repo: viewerState.repo,
                  filePath: viewerState.filePath,
                  preset: 'head-working'
                })
              }
            >
              <GitCompare size={13} /> Diff vs HEAD
            </button>
          )}

          {viewerState.mode !== 'file-view' && (
            <>
              <button
                className="icon-btn"
                title="Previous Diff Hunk"
                onClick={() => navigateDiff('previous')}
              >
                <ArrowUp size={14} />
              </button>
              <button
                className="icon-btn"
                title="Next Diff Hunk"
                onClick={() => navigateDiff('next')}
              >
                <ArrowDown size={14} />
              </button>
              <button
                className={`icon-btn ${sideBySide ? 'active' : ''}`}
                title={
                  sideBySide
                    ? isNarrowSideBySide
                      ? 'Side-by-Side (auto-inline below 720px)'
                      : 'Side-by-Side Diff'
                    : 'Inline Diff'
                }
                onClick={() => setSideBySide((v) => !v)}
              >
                {sideBySide && !isNarrowSideBySide ? (
                  <Columns2 size={14} />
                ) : (
                  <Rows2 size={14} />
                )}
              </button>
              <button
                className={`btn ${effectiveWordWrap === 'on' ? 'btn-primary' : ''}`}
                style={{ padding: '2px 7px', fontSize: 11 }}
                onClick={() =>
                  setWordWrap((prev) =>
                    prev === 'auto' ? 'on' : prev === 'on' ? 'off' : 'auto'
                  )
                }
                title={`Word Wrap: ${wordWrap} (auto wraps below 680px)`}
              >
                Wrap{wordWrap === 'auto' ? ' (Auto)' : ''}
              </button>
              <button
                className={`btn ${ignoreTrimWhitespace ? 'btn-primary' : ''}`}
                style={{ padding: '2px 7px', fontSize: 11 }}
                onClick={() => setIgnoreTrimWhitespace((v) => !v)}
                title="Toggle ignoring leading/trailing whitespace"
              >
                Trim WS
              </button>
            </>
          )}
        </div>
      </div>

      {viewerState.mode === 'custom-compare' && (
        <div className="compare-bar">
          {renderSlotControls('A (Left)', viewerState.left, (nextLeft) =>
            onUpdateCompareSlots(nextLeft, viewerState.right)
          )}
          <button
            className="icon-btn"
            title="Swap Left and Right"
            onClick={() =>
              onUpdateCompareSlots(viewerState.right, viewerState.left)
            }
          >
            <ArrowLeftRight size={14} />
          </button>
          {renderSlotControls('B (Right)', viewerState.right, (nextRight) =>
            onUpdateCompareSlots(viewerState.left, nextRight)
          )}
        </div>
      )}

      {diffData && viewerState.mode !== 'file-view' && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            gap: '2px 12px',
            padding: '3px 12px',
            background: 'var(--bg-subbar)',
            borderBottom: '1px solid var(--border)',
            fontSize: 11,
            color: 'var(--text-secondary)'
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
            Original: {diffData.leftLabel}
          </span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
            Modified: {diffData.rightLabel}
          </span>
        </div>
      )}

      {diskBanner && (
        <div className="disk-banner" role="alert">
          <span>
            {diskBanner === 'deleted'
              ? 'This file was deleted on disk. Your edits cannot be saved to it.'
              : 'This file was changed on disk. Saving will ask before overwriting it.'}
          </span>
          <button className="btn" onClick={handleBannerReload}>
            {diskBanner === 'deleted' ? 'Discard my edits' : 'Reload from disk'}
          </button>
          <button className="btn" onClick={() => setDiskBanner(null)}>
            Keep my edits
          </button>
        </div>
      )}

      <div className="editor-container" ref={containerRef} style={{ position: 'relative' }}>
        <div
          ref={fileHostRef}
          style={{
            width: '100%',
            height: '100%',
            display:
              contentReady &&
              viewerState.mode === 'file-view' &&
              fileData &&
              !fileData.isBinary
                ? 'block'
                : 'none'
          }}
        />
        <div
          ref={diffHostRef}
          style={{
            width: '100%',
            height: '100%',
            display:
              contentReady &&
              viewerState.mode !== 'file-view' &&
              diffData &&
              !diffData.isBinary
                ? 'block'
                : 'none'
          }}
        />
        {!loading && contentReady && viewerState.mode === 'file-view' && fileData?.isBinary && (
          <div className="empty-state">{fileData.content}</div>
        )}
        {!loading && contentReady && viewerState.mode !== 'file-view' && diffData?.isBinary && (
          <div className="empty-state">
            Binary or oversized file cannot be diffed in text view.
          </div>
        )}
        {!loading && loadError && <div className="empty-state">{loadError}</div>}
        {loading && (
          <div className="editor-loading-overlay" style={{ opacity: 1 }}>
            <div className="empty-state">Loading content...</div>
          </div>
        )}
      </div>
    </div>
  );
});
