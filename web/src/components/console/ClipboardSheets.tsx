import { useEffect, useState } from "react";
import { BottomSheet, Button, Textarea } from "../ui/index.ts";

/** Where the browser gives the page no clipboard (plain http, or permission denied). */

export function PasteSheet({ open, onClose, onSend }: { open: boolean; onClose: () => void; onSend: (text: string) => void }) {
  const [text, setText] = useState("");
  useEffect(() => {
    if (open) setText("");
  }, [open]);
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Paste into terminal"
      subtitle="This browser does not let the page read the clipboard. Paste here instead."
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            full
            disabled={!text}
            onClick={() => {
              onSend(text);
              onClose();
            }}
          >
            Send
          </Button>
        </div>
      }
    >
      <div>
        <Textarea
          label="Text to send"
          value={text}
          onChange={setText}
          rows={4}
          mono
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-autofocus
        />
      </div>
    </BottomSheet>
  );
}

/** `text` undefined: closed. */
export function CopySheet({ text, onClose }: { text: string | undefined; onClose: () => void }) {
  return (
    <BottomSheet
      open={text !== undefined}
      onClose={onClose}
      title="Copy text"
      subtitle="Clipboard access is blocked here. Select the text and copy it."
    >
      <div className="pb-2">
        <textarea
          readOnly
          aria-label="Terminal text"
          value={text ?? ""}
          rows={10}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full rounded-control border border-line bg-surface-2 p-2 font-mono leading-snug text-fg pointer-fine:text-xs"
        />
      </div>
    </BottomSheet>
  );
}
