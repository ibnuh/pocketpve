import { Check } from "lucide-react";
import { useId } from "react";
import { BACKUP_MODES, type BackupMode } from "../../lib/bulk.ts";
import { cx } from "../../lib/cx.ts";

/** The vzdump mode as a list of radios, each with what it does to the guest. `locked` is for
 *  a protected guest: the server takes its backup in snapshot mode only. */
export function BackupModeList({ value, onChange, locked, disabled }: { value: BackupMode; onChange: (m: BackupMode) => void; locked: boolean; disabled?: boolean }) {
  const name = useId();
  return (
    <fieldset disabled={disabled}>
      <legend className="mb-1.5 text-13 font-medium text-fg-2">Mode</legend>
      <div className="divide-y divide-line overflow-hidden rounded-control border border-line-strong bg-surface-2">
        {BACKUP_MODES.map((x) => {
          const refused = locked && x.value !== "snapshot";
          const on = value === x.value;
          return (
            <label
              key={x.value}
              className={cx(
                "relative flex min-h-13 cursor-pointer items-center gap-3 px-3 py-2 has-focus-visible:bg-surface-3",
                refused && "cursor-default opacity-45",
              )}
            >
              <input type="radio" name={name} className="absolute opacity-0" checked={on} disabled={refused} onChange={() => onChange(x.value)} />
              <span
                className={cx("flex size-5 shrink-0 items-center justify-center rounded-full border", on ? "border-accent bg-accent text-accent-fg" : "border-line-strong")}
                aria-hidden
              >
                {on && <Check size={13} strokeWidth={3} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-15 font-medium">{x.label}</span>
                <span className="block text-13 leading-snug text-fg-2">{refused ? "Not offered for a protected guest: it would interrupt it." : x.hint}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
