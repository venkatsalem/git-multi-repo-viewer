import { useEffect, useState } from "react";
import { AlertTriangle, HelpCircle, Info } from "lucide-react";
import {
  ActiveMessageBox,
  resolveActiveMessageBox,
  subscribeMessageBox,
} from "../lib/tauriGitApi";

export function MessageBoxHost() {
  const [active, setActive] = useState<ActiveMessageBox | null>(null);

  useEffect(() => subscribeMessageBox(setActive), []);

  useEffect(() => {
    if (!active) return;
    const { buttons, defaultId, cancelId } = active.req;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        const idx =
          typeof cancelId === "number" ? cancelId : Math.max(0, buttons.length - 1);
        resolveActiveMessageBox(idx);
      } else if (e.key === "Enter" && typeof defaultId === "number") {
        e.preventDefault();
        resolveActiveMessageBox(defaultId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);

  if (!active) return null;

  const { type, message, detail, buttons, defaultId, cancelId } = active.req;
  const dismissIdx =
    typeof cancelId === "number" ? cancelId : Math.max(0, buttons.length - 1);

  return (
    <div
      className="modal-backdrop"
      style={{ zIndex: 400 }}
      onClick={() => resolveActiveMessageBox(dismissIdx)}
    >
      <div
        className="modal-card"
        style={{ maxWidth: 440 }}
        onClick={(e) => e.stopPropagation()}
        role="alertdialog"
        aria-modal="true"
      >
        <div className="modal-title">
          {type === "warning" ? (
            <AlertTriangle size={18} style={{ color: "var(--folder-color)" }} />
          ) : type === "question" ? (
            <HelpCircle size={18} style={{ color: "var(--accent)" }} />
          ) : (
            <Info size={18} style={{ color: "var(--accent)" }} />
          )}
          <span>{message}</span>
        </div>

        {detail && (
          <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: "0.962rem", lineHeight: 1.45 }}>
            {detail}
          </p>
        )}

        <div className="modal-actions">
          {buttons.map((label, idx) => {
            const isPrimary = idx === (defaultId ?? 0);
            return (
              <button
                key={`${idx}-${label}`}
                type="button"
                autoFocus={isPrimary}
                className={isPrimary ? "btn btn-primary" : "btn"}
                onClick={() => resolveActiveMessageBox(idx)}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
