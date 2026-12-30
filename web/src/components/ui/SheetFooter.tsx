import type { ReactNode } from "react";
import { Button } from "./Button.tsx";

/** The buttons under a sheet: sharing its width on a phone, at the right in their own size on a desktop. */
export const SHEET_BUTTONS = "flex gap-3 desk:justify-end desk:gap-2 desk:[&>*]:w-auto desk:[&>*]:min-w-24";

/** The footer of a form sheet: the way out on the left, the sheet's own button on the right. */
export function SheetFooter({ onClose, busy, cancelLabel = "Cancel", children }: { onClose: () => void; busy: boolean; cancelLabel?: string; children: ReactNode }) {
  return (
    <div className={SHEET_BUTTONS}>
      <Button full onClick={onClose} disabled={busy}>
        {cancelLabel}
      </Button>
      {children}
    </div>
  );
}
