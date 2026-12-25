import type { ReactNode } from "react";
import { Button } from "./Button.tsx";

/** The footer of a form sheet: the way out on the left, the sheet's own button on the right. */
export function SheetFooter({ onClose, busy, cancelLabel = "Cancel", children }: { onClose: () => void; busy: boolean; cancelLabel?: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <Button full onClick={onClose} disabled={busy}>
        {cancelLabel}
      </Button>
      {children}
    </div>
  );
}
