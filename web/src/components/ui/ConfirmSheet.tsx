import { ShieldAlert, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { BottomSheet } from "./BottomSheet.tsx";
import { Button } from "./Button.tsx";
import { TextField } from "./Fields.tsx";
import { SHEET_BUTTONS } from "./SheetFooter.tsx";

export interface ConfirmSheetProps {
  open: boolean;
  onClose: () => void;
  /** Runs on the explicit confirm tap. The sheet shows a spinner until the promise
   *  settles, then closes. Errors should be handled inside (runTask does it). */
  onConfirm: () => void | Promise<unknown>;
  /** The question, e.g. "Stop this guest?" */
  title: string;
  /** WHAT is affected, shown prominently: the guest name. */
  subject: ReactNode;
  /** Identifying detail next to the subject: "CT 104 on proxmox". */
  subjectDetail?: ReactNode;
  /** Consequences in one or two sentences. */
  message?: ReactNode;
  confirmLabel: string;
  /** "danger" (default) paints the confirm button red. */
  tone?: "danger" | "default";
  /** Require typing this exact text (the guest name or vmid) before confirm unlocks.
   *  Use it for irreversible actions: destroy, rollback, wipe. */
  typeToConfirm?: string;
  /** When set, the action cannot be confirmed and this explanation is shown
   *  (read-only server, protected guest). */
  blocked?: string;
}

/** Confirmation step for destructive actions. Nothing happens until the user taps the
 *  labelled confirm button; Cancel is always the safe default. */
export function ConfirmSheet({
  open,
  onClose,
  onConfirm,
  title,
  subject,
  subjectDetail,
  message,
  confirmLabel,
  tone = "danger",
  typeToConfirm,
  blocked,
}: ConfirmSheetProps) {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");

  useEffect(() => {
    if (open) {
      setTyped("");
      setBusy(false);
    }
  }, [open]);

  const unlocked = !blocked && (!typeToConfirm || typed.trim() === typeToConfirm);

  const confirm = async () => {
    if (!open || !unlocked || busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
      onClose();
    }
  };

  const longLabel = confirmLabel.length > 14;
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title={title}
      footer={
        <div className={SHEET_BUTTONS}>
          {/* A long confirm label ("Open upgrade terminal") gets the room a 50/50 split would truncate. */}
          <Button variant="secondary" full={!longLabel} onClick={onClose} disabled={busy} data-autofocus>
            Cancel
          </Button>
          <Button
            variant={tone === "danger" ? "danger" : "primary"}
            full
            onClick={() => void confirm()}
            disabled={!unlocked}
            loading={busy}
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center gap-3 rounded-control border border-line bg-surface-2 p-3">
          <span
            className={
              tone === "danger"
                ? "flex size-9 shrink-0 items-center justify-center rounded-control bg-err-soft text-err"
                : "flex size-9 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent"
            }
          >
            <TriangleAlert size={18} aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="truncate text-15 font-semibold">{subject}</div>
            {subjectDetail && <div className="num truncate text-13 text-fg-2">{subjectDetail}</div>}
          </div>
        </div>
        {message && <p className="text-sm leading-relaxed text-fg-2">{message}</p>}
        {blocked && (
          <p className="flex gap-2 rounded-control bg-warn-soft p-3 text-13 leading-snug text-warn">
            <ShieldAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>{blocked}</span>
          </p>
        )}
        {typeToConfirm && !blocked && (
          <TextField
            label={
              <>
                Type <span className="font-mono font-semibold text-fg">{typeToConfirm}</span> to confirm
              </>
            }
            value={typed}
            onChange={setTyped}
            autoCapitalize="off"
            data-no-draft
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            mono
            onEnter={() => void confirm()}
          />
        )}
      </div>
    </BottomSheet>
  );
}
