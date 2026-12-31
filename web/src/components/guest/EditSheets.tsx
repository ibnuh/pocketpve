import { Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ApiError, errorMessage, pve } from "../../lib/api.ts";
import { guestApi, useGuestConfig } from "../../lib/guest-queries.ts";
import type { GuestRef } from "../../lib/guest-queries.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, IconButton, Meta, Textarea, TextField, SheetFooter } from "../ui/index.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import { tagError } from "./parse.ts";
import { isIpTag } from "../../lib/guests.ts";
import { tagColor, useTagStyle } from "../../lib/tag-colors.ts";
import { cx } from "../../lib/cx.ts";
import { Notice, staleConfig } from "./shared.tsx";

interface EditProps {
  open: boolean;
  onClose: () => void;
  gref: GuestRef;
  /** "atlas" */
  name: string;
  /** "VM 106" */
  idLabel: string;
  block: string | undefined;
}

/** The three safe quick edits all go through here: one config key, set or deleted. */
export function putConfig(gref: GuestRef, label: string, key: string, value: string | number | undefined, rethrow = false, digest?: unknown) {
  return runTask(
    label,
    () =>
      pve.put(guestApi(gref, "config"), {
        ...(value === undefined || value === "" ? { delete: key } : { [key]: value }),
        ...(typeof digest === "string" ? { digest } : {}),
      }),
    { rethrow },
  );
}

/** The digest of the configuration as it was when the sheet opened, so that saving does not
 *  overwrite what was changed elsewhere meanwhile. */
function useOpenDigest(open: boolean, gref: GuestRef): unknown {
  const current = useGuestConfig(gref).data?.digest;
  const [digest, setDigest] = useState(current);
  useOnOpen(open, () => setDigest(current));
  return digest;
}

/** The busy and error state of a sheet that saves, cleared each time it opens. */
export function useSave(open: boolean) {
  const [busy, setBusy] = useState(false);
  /** What is wrong with the field. */
  const [error, setError] = useState<string | undefined>();
  /** What went wrong with saving, when it is not the field. */
  const [failed, setFailed] = useState<string | undefined>();
  useEffect(() => {
    if (open) {
      setBusy(false);
      setError(undefined);
      setFailed(undefined);
    }
  }, [open]);
  const save = async (fn: () => Promise<unknown>, field: string, done: () => void) => {
    setBusy(true);
    setError(undefined);
    setFailed(undefined);
    try {
      await fn();
      done();
    } catch (e) {
      const refused = e instanceof ApiError ? e.errors?.[field]?.trim() : undefined;
      if (refused) setError(refused);
      else setFailed(staleConfig(errorMessage(e)) ?? errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, failed, save, setError };
}

/** Notes editor shared by guests and the node: `onSave` gets the trimmed text ("" removes). */
export function NotesSheet({
  open,
  onClose,
  subtitle,
  block,
  value,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  subtitle: ReactNode;
  block: string | undefined;
  value: string;
  onSave: (text: string) => Promise<unknown>;
}) {
  const [text, setText] = useState(value);
  const { busy, error, failed, save } = useSave(open);
  useOnOpen(open, () => setText(value));
  const dirty = text.trim() !== value.trim();

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      desktopMode="drawer"
      title="Edit notes"
      subtitle={subtitle}
      footer={
        <div className="space-y-3">
          {failed && <Notice tone="warn" copyable>{failed}</Notice>}
          <SheetFooter onClose={onClose} busy={busy}>
            <Button
              variant="primary"
              full
              loading={busy}
              disabled={!!block || !dirty}
              onClick={() => void save(() => onSave(text.trim()), "description", onClose)}
            >
              Save notes
            </Button>
          </SheetFooter>
        </div>
      }
    >
      <div className="space-y-3">
        {block && <Notice tone="blocked">{block}</Notice>}
        <Textarea
          label="Notes"
          value={text}
          onChange={setText}
          rows={12}
          error={error}
          hint="Markdown, as in Proxmox. Leave empty to remove the notes."
          disabled={!!block}
          autoCapitalize="sentences"
          spellCheck={false}
          mono
        />
      </div>
    </BottomSheet>
  );
}

export function EditNotesSheet({ open, onClose, gref, name, idLabel, block, value }: EditProps & { value: string }) {
  const digest = useOpenDigest(open, gref);
  return (
    <NotesSheet
      open={open}
      onClose={onClose}
      subtitle={<Meta items={[name, idLabel]} />}
      block={block}
      value={value}
      onSave={(text) => putConfig(gref, `Notes of ${name} saved`, "description", text, true, digest)}
    />
  );
}

export function EditTagsSheet({ open, onClose, gref, name, idLabel, block, value }: EditProps & { value: string[] }) {
  const [tags, setTags] = useState<string[]>(value);
  const tagStyle = useTagStyle();
  const digest = useOpenDigest(open, gref);
  const [draft, setDraft] = useState("");
  const { busy, error, failed, save, setError } = useSave(open);
  const key = value.join(";");
  useOnOpen(open, () => {
    setTags(value);
    setDraft("");
  });

  /** Returns the list including the draft, or undefined when the draft is invalid. */
  const withDraft = (): string[] | undefined => {
    const parts = draft
      .toLowerCase()
      .split(/[;,\s]+/)
      .filter(Boolean);
    const bad = parts.find((p) => tagError(p));
    if (bad) {
      setError(`"${bad}": ${tagError(bad)}`);
      return undefined;
    }
    return [...new Set([...tags, ...parts])];
  };
  const add = () => {
    const next = withDraft();
    if (!next) return;
    setError(undefined);
    setTags(next);
    setDraft("");
  };
  const submit = () => {
    const next = withDraft();
    if (!next) return;
    void save(() => putConfig(gref, `Tags of ${name} saved`, "tags", next.join(";"), true, digest), "tags", onClose);
  };
  const dirty = tags.join(";") !== key || draft.trim() !== "";

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      desktopMode="drawer"
      title="Edit tags"
      subtitle={<Meta items={[name, idLabel]} />}
      footer={
        <div className="space-y-3">
          {failed && <Notice tone="warn" copyable>{failed}</Notice>}
          <SheetFooter onClose={onClose} busy={busy}>
            <Button variant="primary" full loading={busy} disabled={!!block || !dirty} onClick={submit}>
              Save tags
            </Button>
          </SheetFooter>
        </div>
      }
    >
      <div className="space-y-3">
        {block && <Notice tone="blocked">{block}</Notice>}
        {tags.length === 0 ? (
          <p className="text-sm text-fg-2">No tags.</p>
        ) : (
          <ul className="flex flex-wrap gap-2" aria-label="Tags">
            {tags.map((t) => {
              const c = isIpTag(t) ? undefined : tagColor(t, tagStyle);
              return (
                <li
                  key={t}
                  className={cx("flex h-9 max-w-full items-center rounded-full pl-3 text-sm", c ? "font-medium" : "border border-line bg-surface-2")}
                  style={c && { backgroundColor: c.bg, color: c.fg }}
                >
                  <span className={cx("truncate", !c && "num font-mono")}>{t}</span>
                  <button
                    type="button"
                    aria-label={`Remove tag ${t}`}
                    disabled={!!block}
                    onClick={() => setTags(tags.filter((x) => x !== t))}
                    className={cx(
                      "tap-area flex size-9 shrink-0 items-center justify-center rounded-full",
                      c ? "opacity-70 active:opacity-100" : "text-fg-3 active:text-fg",
                    )}
                  >
                    <X size={15} aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <TextField
          label="Add a tag"
          value={draft}
          onChange={(v) => {
            setDraft(v);
            setError(undefined);
          }}
          onEnter={add}
          error={error}
          hint="Letters, digits and _ - + . Separate several with a space."
          disabled={!!block}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="done"
          trailing={<IconButton label="Add tag" icon={<Plus size={20} />} onClick={add} disabled={!draft.trim() || !!block} />}
        />
      </div>
    </BottomSheet>
  );
}
