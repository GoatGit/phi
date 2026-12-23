import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Check, X } from "./icons/phiIconSet";

export function BottomSheet({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;
  const content = (
    <div className="pm-sheet-root" role="dialog" aria-modal="true" aria-label={title || "面板"}>
      <button type="button" className="pm-sheet-scrim" aria-label="关闭面板" onClick={onClose} />
      <div className="pm-sheet-panel">
        <div className="pm-sheet-grabber" aria-hidden />
        {title && (
          <div className="pm-sheet-head">
            <span className="pm-sheet-title">{title}</span>
            <button type="button" className="pm-sheet-close" aria-label="关闭" onClick={onClose}>
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        )}
        <div className="pm-sheet-body">{children}</div>
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

export interface SheetOption {
  value: string;
  label: string;
  meta?: string;
}

export function OptionSheet({
  open,
  title,
  options,
  value,
  onSelect,
  onClose,
  emptyText = "暂无可选项",
}: {
  open: boolean;
  title: string;
  options: SheetOption[];
  value: string;
  onSelect: (value: string) => void;
  onClose: () => void;
  emptyText?: string;
}) {
  return (
    <BottomSheet open={open} title={title} onClose={onClose}>
      {options.length === 0 ? (
        <div className="pm-sheet-empty">{emptyText}</div>
      ) : (
        <div className="pm-option-list">
          {options.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                className={`pm-option-row ${active ? "pm-option-row-active" : ""}`}
                onClick={() => {
                  onSelect(opt.value);
                  onClose();
                }}
              >
                <span className="pm-option-main">
                  <span className="pm-option-label">{opt.label}</span>
                  {opt.meta && <span className="pm-option-meta">{opt.meta}</span>}
                </span>
                {active && <Check size={19} strokeWidth={2.2} className="pm-option-check" />}
              </button>
            );
          })}
        </div>
      )}
    </BottomSheet>
  );
}
