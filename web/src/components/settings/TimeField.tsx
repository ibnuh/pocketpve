/**
 * A `HH:MM` setting that saves itself. With a keyboard a time field has a whole value after
 * every digit (09:30 passes through 00:00 and 00:03), so it keeps its own text while it is
 * typed into and saves once that has paused, or on leaving the field.
 */
import { useEffect, useRef, useState } from "react";
import { TextField } from "../ui/index.ts";

const SAVE_AFTER_MS = 1000;

export function TimeField({
  value,
  saving,
  onSave,
  label,
  hint,
  error,
  className,
}: {
  /** As saved. */
  value: string;
  /** A save is on its way: what comes back meanwhile is older than the field. */
  saving: boolean;
  onSave: (value: string) => void;
  label: string;
  hint?: string;
  error?: string | undefined;
  className?: string;
}) {
  const [text, setText] = useState(value);
  const pending = useRef<{ value: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const save = useRef(onSave);
  save.current = onSave;
  const [flush] = useState(() => () => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    clearTimeout(p.timer);
    save.current(p.value);
  });
  // A screen left within the second still saves what was typed.
  useEffect(() => flush, [flush]);
  // What the server has, unless newer text is on its way there: also after a refusal.
  useEffect(() => {
    if (!saving && !pending.current) setText(value);
  }, [value, saving]);

  return (
    <TextField
      label={label}
      type="time"
      value={text}
      onChange={(next) => {
        setText(next);
        if (pending.current) clearTimeout(pending.current.timer);
        pending.current = /^\d{2}:\d{2}$/.test(next) ? { value: next, timer: setTimeout(flush, SAVE_AFTER_MS) } : null;
      }}
      onBlur={flush}
      {...(hint ? { hint } : {})}
      error={error}
      {...(className ? { className } : {})}
    />
  );
}
