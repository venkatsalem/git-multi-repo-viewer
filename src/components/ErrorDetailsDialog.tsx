import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';

export interface ErrorDetailItem {
  title: string;
  detail: string;
}

interface ErrorDetailsDialogProps {
  title: string;
  /** Optional one-line context, e.g. "Pushed 2 of 5 repositories; 3 failed." */
  summary?: string;
  items: ErrorDetailItem[];
  onClose: () => void;
}

/**
 * Blocking error dialog. Unlike a toast it never auto-dismisses, ignores
 * backdrop clicks, and shows each error in full as selectable text with a
 * Copy button. It only closes via its own button (or Esc).
 */
export const ErrorDetailsDialog: React.FC<ErrorDetailsDialogProps> = ({
  title,
  summary,
  items,
  onClose
}) => {
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    // Capture phase so a modal underneath doesn't also close on this Esc.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    []
  );

  const buildText = () =>
    [title, summary, '']
      .filter((l) => l !== undefined)
      .concat(items.map((i) => `${i.title}\n${i.detail}`))
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  const handleCopy = async () => {
    const text = buildText();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API unavailable: fall back to a hidden textarea.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(ta);
      }
    }
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="modal-backdrop" style={{ zIndex: 450 }}>
      <div
        className="modal-card"
        style={{ maxWidth: 640 }}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-title">
          <AlertTriangle size={18} style={{ color: 'var(--status-d)' }} />
          <span>{title}</span>
        </div>

        {summary && (
          <div
            style={{
              fontSize: '0.923rem',
              color: 'var(--text-secondary)'
            }}
          >
            {summary}
          </div>
        )}

        <div
          style={{
            maxHeight: '50vh',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 10
          }}
        >
          {items.map((item, idx) => (
            <div key={`${idx}-${item.title}`}>
              <div
                style={{
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                  marginBottom: 4,
                  userSelect: 'text'
                }}
              >
                {item.title}
              </div>
              <pre
                style={{
                  margin: 0,
                  padding: '8px 10px',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  background: 'var(--bg-root)',
                  color: 'var(--status-d)',
                  fontFamily: 'var(--font-editor, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)',
                  fontSize: '0.846rem',
                  lineHeight: 1.45,
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                  userSelect: 'text',
                  cursor: 'text'
                }}
              >
                {item.detail}
              </pre>
            </div>
          ))}
        </div>

        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void handleCopy()}
            title="Copy all error details to the clipboard"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            autoFocus
            onClick={onClose}
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
};
