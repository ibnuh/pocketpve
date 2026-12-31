import { ArrowUp, Pencil, Plus, SquareTerminal, Trash2 } from "lucide-react";
import { useState } from "react";
import { BottomSheet, Button, Card, EmptyState, IconButton, Switch, Textarea, TextField } from "../ui/index.ts";
import { moveKey } from "./keybar-config.ts";
import { Group } from "./settings-parts.tsx";
import { LIMITS, newId, setTermPrefs, useTermPrefs } from "./term-prefs.ts";
import type { Snippet, TermPrefs } from "./term-prefs.ts";

/** Saved commands: the settings tab that edits them. */
export function SnippetsTab({ prefs }: { prefs: TermPrefs }) {
  const [form, setForm] = useState<Snippet | undefined>(undefined);
  const isNew = form ? !prefs.snippets.some((s) => s.id === form.id) : false;
  const save = () => {
    if (!form || !form.text.trim()) return;
    setTermPrefs((p) => ({
      snippets: isNew ? [...p.snippets, form] : p.snippets.map((s) => (s.id === form.id ? form : s)),
    }));
    setForm(undefined);
  };
  const full = prefs.snippets.length >= LIMITS.snippets;

  return (
    <>
      <div className="px-gutter pt-3">
        <p className="px-1 text-13 leading-snug text-fg-3">
          Saved commands, stored on this device only. Tapping one on the key bar types it into the terminal.
        </p>
      </div>
      {form ? (
        <Group title={isNew ? "New snippet" : "Edit snippet"}>
          <Card pad="sm" className="space-y-3">
            <TextField label="Name" value={form.name} onChange={(name) => setForm({ ...form, name })} maxLength={LIMITS.snippetName} placeholder="Disk usage" data-autofocus />
            <Textarea
              label="Command"
              value={form.text}
              onChange={(text) => setForm({ ...form, text })}
              rows={3}
              mono
              maxLength={LIMITS.snippetText}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="df -h"
            />
            <Switch label="Press Enter after" description="Off: the text is typed and waits for you" checked={form.enter} onChange={(enter) => setForm({ ...form, enter })} />
            <div className="flex gap-2">
              <Button full onClick={() => setForm(undefined)}>
                Cancel
              </Button>
              <Button variant="primary" full disabled={!form.text.trim()} onClick={save}>
                Save snippet
              </Button>
            </div>
          </Card>
        </Group>
      ) : (
        <div className="px-gutter pt-3">
          <Button variant="primary" full icon={<Plus size={18} aria-hidden />} disabled={full} onClick={() => setForm({ id: newId(), name: "", text: "", enter: true })}>
            New snippet
          </Button>
        </div>
      )}
      <Group title={`Saved (${prefs.snippets.length})`}>
        {prefs.snippets.length === 0 ? (
          <Card>
            <EmptyState icon={<SquareTerminal size={22} />} title="No snippets yet" description="Save commands you type often, like df -h or journalctl -f." />
          </Card>
        ) : (
          <Card pad="none">
            {prefs.snippets.map((s, i) => (
              <div key={s.id} className="flex min-h-14 items-center gap-1 py-1.5 pl-3 pr-1">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-15 font-medium">{s.name}</div>
                  <div tabIndex={-1} className="select-text truncate font-mono text-12 text-fg-2">
                    {s.text}
                    {s.enter ? " ⏎" : ""}
                  </div>
                </div>
                <IconButton label={`Move ${s.name} up`} icon={<ArrowUp size={18} />} disabled={i === 0} onClick={() => setTermPrefs((p) => ({ snippets: moveKey(p.snippets, i, -1) }))} />
                <IconButton label={`Edit ${s.name}`} icon={<Pencil size={17} />} onClick={() => setForm({ ...s })} />
                <IconButton label={`Delete ${s.name}`} icon={<Trash2 size={17} />} onClick={() => setTermPrefs((p) => ({ snippets: p.snippets.filter((x) => x.id !== s.id) }))} />
              </div>
            ))}
          </Card>
        )}
      </Group>
    </>
  );
}

/** Snippet picker opened from the key bar. */
export function SnippetPicker({ open, onClose, onSend, onManage }: { open: boolean; onClose: () => void; onSend: (s: Snippet) => void; onManage: () => void }) {
  const { snippets } = useTermPrefs();
  return (
    <BottomSheet pad="none" open={open} onClose={onClose} title="Snippets" subtitle="Tap one to type it into the terminal">
      {snippets.length === 0 ? (
        <EmptyState
          icon={<SquareTerminal size={22} />}
          title="No snippets yet"
          description="Save commands you type often and send them with one tap."
          action={
            <Button variant="primary" icon={<Plus size={18} aria-hidden />} onClick={onManage}>
              New snippet
            </Button>
          }
        />
      ) : (
        <>
          {snippets.map((s) => (
            <button key={s.id} type="button" onClick={() => onSend(s)} className="pressable flex min-h-14 w-full items-center gap-3 px-gutter py-2 text-left" data-testid="snippet">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-2">
                <SquareTerminal size={18} aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-15 font-medium">{s.name}</span>
                <span className="block truncate font-mono text-12 text-fg-2">
                  {s.text}
                  {s.enter ? " ⏎" : ""}
                </span>
              </span>
            </button>
          ))}
          <div className="px-gutter pt-2">
            <Button full icon={<Pencil size={16} aria-hidden />} onClick={onManage}>
              Manage snippets
            </Button>
          </div>
        </>
      )}
    </BottomSheet>
  );
}
