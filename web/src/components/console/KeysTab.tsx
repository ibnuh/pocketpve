import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { Button, Card, Chip, Gap, IconButton, TextField } from "../ui/index.ts";
import { KEY_GROUPS, MAX_CUSTOM_KEYS, MAX_KEY_LABEL, addKey, customKeyId, decodeKeyBytes, encodeKeyBytes, moveKey, removeKey, resolveKey } from "./keybar-config.ts";
import type { CustomKey } from "./keybar-config.ts";
import { CLASSIC_FIRST_ROW, KEY_LAYOUTS, LAYOUT_INFO, fixedKeyIds } from "./keybar-layout.ts";
import type { KeyLayout } from "./keybar-layout.ts";
import { Group, ResetButton } from "./settings-parts.tsx";
import { newId, setTermPrefs } from "./term-prefs.ts";
import type { TermPrefs } from "./term-prefs.ts";

/** Mini diagram of a key bar layout: grey modifiers, accent arrows, faint scrolling keys,
 *  an outlined keyboard key. Decorative; the option's name and description say it in words. */
function LayoutDiagram({ layout }: { layout: KeyLayout }) {
  const cell = "h-2.5 w-2 shrink-0 rounded-[2px]";
  const mod = (n: number) => Array.from({ length: n }, (_, i) => <i key={`m${i}`} className={cx(cell, "bg-fg-2")} />);
  const arrow = (key: string) => <i key={key} className={cx(cell, "bg-accent")} />;
  const kb = <i key="kb" className={cx(cell, "border border-fg-3")} />;
  const strip = (key: string) => (
    <span key={key} className="flex min-w-0 flex-1 gap-0.5 overflow-hidden">
      {Array.from({ length: 6 }, (_, i) => (
        <i key={i} className={cx(cell, "border border-line-strong")} />
      ))}
    </span>
  );
  const row = (children: ReactNode, key?: string) => (
    <span key={key} className="flex items-center gap-0.5">
      {children}
    </span>
  );
  const gap = (key: string) => <i key={key} className="w-1 shrink-0" />;
  let body: ReactNode;
  if (layout === "classic")
    body = (
      <>
        {row([...mod(4), arrow("l"), arrow("d"), arrow("u"), arrow("r"), gap("g"), kb])}
        {row(strip("s"))}
      </>
    );
  else if (layout === "laptop")
    body = (
      <>
        {row([...mod(2), gap("g1"), strip("s"), gap("g2"), <i key="e" className="w-2 shrink-0" />, arrow("u"), kb])}
        {row([...mod(3), gap("g1"), strip("s"), gap("g2"), arrow("l"), arrow("d"), arrow("r")])}
      </>
    );
  else if (layout === "compact")
    body = row([
      ...mod(5),
      gap("g1"),
      strip("s"),
      gap("g2"),
      arrow("l"),
      <span key="ud" className="flex shrink-0 flex-col gap-px">
        <i className="h-[4.5px] w-2 rounded-[2px] bg-accent" />
        <i className="h-[4.5px] w-2 rounded-[2px] bg-accent" />
      </span>,
      arrow("r"),
      kb,
    ]);
  else if (layout === "split")
    body = (
      <>
        {row([...mod(5), <i key="sp" className="min-w-1 flex-1" />, arrow("l"), arrow("u"), arrow("d"), arrow("r"), kb])}
        {row(strip("s"))}
      </>
    );
  else
    body = (
      <span className="flex items-center gap-1">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {row([...mod(2), gap("g1"), strip("s"), kb], "r1")}
          {row([...mod(3), gap("g1"), strip("s")], "r2")}
        </span>
        <span className="flex size-5.5 shrink-0 items-center justify-center rounded-full border-2 border-accent">
          <i className="size-1 rounded-full bg-accent" />
        </span>
      </span>
    );
  return (
    <span aria-hidden className="flex h-9 w-full flex-col justify-center gap-0.5 rounded-chip border border-line bg-surface-2 px-1.5 [&_i]:block">
      {body}
    </span>
  );
}

function LayoutPicker({ value }: { value: KeyLayout }) {
  return (
    <div role="radiogroup" aria-label="Key layout" className="grid grid-cols-2 gap-2">
      {KEY_LAYOUTS.map((id) => {
        const selected = value === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => setTermPrefs({ keyLayout: id })}
            className={cx(
              "pressable flex min-h-touch min-w-0 flex-col gap-1.5 rounded-control border p-2 text-left",
              selected ? "border-accent ring-2 ring-accent/30" : "border-line",
            )}
          >
            <LayoutDiagram layout={id} />
            <span className="min-w-0">
              <span className="block text-14 font-medium">{LAYOUT_INFO[id].name}</span>
              <span className="block text-xs leading-snug text-fg-2">{LAYOUT_INFO[id].description}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const LAYOUT_HINT: Record<KeyLayout, string> = {
  classic: `The first ${CLASSIC_FIRST_ROW} keys share the top row; the others scroll in the row below.`,
  laptop: "Esc, Tab, Shift, Ctrl, Alt and the arrows have fixed places in this layout. The other keys scroll in two rows: the first half on top, the rest below.",
  pad: "Esc, Tab, Shift, Ctrl, Alt and the arrow pad have fixed places in this layout. The other keys scroll in two rows: the first half on top, the rest below.",
  compact: "Esc, Shift, Ctrl, Alt, Tab and the arrows have fixed places in this layout. The other keys scroll between them.",
  split: "Esc, Shift, Ctrl, Alt, Tab and the arrows fill the top row in this layout. The other keys scroll in the row below.",
};

/** The key bar: its layout, its keys and their order, and custom keys. */
export function KeysTab({ prefs }: { prefs: TermPrefs }) {
  const [label, setLabel] = useState("");
  const [bytes, setBytes] = useState("");
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const keys = prefs.keys.map((id) => ({ id, def: resolveKey(id, prefs.customKeys) }));
  const fixed = new Set(fixedKeyIds(prefs.keyLayout));
  const classic = prefs.keyLayout === "classic";

  /** Loads the form with `k`, or empties it for a new key. */
  const startEdit = (k?: CustomKey) => {
    setEditing(k?.id);
    setLabel(k?.label ?? "");
    setBytes(k ? encodeKeyBytes(k.data) : "");
    setError(undefined);
  };

  const saveCustom = () => {
    const name = label.trim();
    if (!name) return setError("Give the key a label");
    const r = decodeKeyBytes(bytes);
    if (!r.ok) return setError(r.error);
    setError(undefined);
    if (editing) {
      setTermPrefs((p) => ({ customKeys: p.customKeys.map((k) => (k.id === editing ? { ...k, label: name, data: r.data } : k)) }));
    } else {
      const id = newId();
      setTermPrefs((p) => ({ customKeys: [...p.customKeys, { id, label: name, data: r.data }], keys: addKey(p.keys, customKeyId(id)) }));
    }
    startEdit();
  };

  return (
    <>
      <Group title="Key layout">
        <LayoutPicker value={prefs.keyLayout} />
        <p className="mt-2 px-1 text-13 leading-snug text-fg-3">With little height (landscape), Laptop, Split and Pad use the Compact row.</p>
      </Group>

      <Group title={`On the bar (${prefs.keys.length})`}>
        <p className="mb-2 px-1 text-13 leading-snug text-fg-3">{LAYOUT_HINT[prefs.keyLayout]}</p>
        {keys.length === 0 ? (
          <Card>
            <p className="text-sm text-fg-2">The key bar is empty. Add keys below.</p>
          </Card>
        ) : (
          <Card pad="none">
            {keys.map(({ id, def }, i) => (
              <div
                key={id}
                className={cx("flex min-h-13 items-center gap-1 pl-3 pr-1", classic && i === CLASSIC_FIRST_ROW - 1 && keys.length > CLASSIC_FIRST_ROW && "border-b-2 !border-b-line-strong")}
                data-testid="bar-key"
              >
                <span className="num w-6 shrink-0 text-xs text-fg-3">{i + 1}</span>
                <span className="flex h-8 min-w-10 shrink-0 items-center justify-center rounded-chip border border-line bg-surface-2 px-2 font-mono text-13">
                  {def?.label ?? id}
                </span>
                <span className="min-w-0 flex-1 truncate pl-2 text-13 text-fg-2">
                  {def?.name}
                  {fixed.has(id) && <span className="text-fg-3"><Gap />fixed</span>}
                </span>
                <IconButton label={`Move ${def?.name ?? id} up`} icon={<ArrowUp size={18} />} disabled={i === 0} onClick={() => setTermPrefs((p) => ({ keys: moveKey(p.keys, i, -1) }))} />
                <IconButton
                  label={`Move ${def?.name ?? id} down`}
                  icon={<ArrowDown size={18} />}
                  disabled={i === keys.length - 1}
                  onClick={() => setTermPrefs((p) => ({ keys: moveKey(p.keys, i, 1) }))}
                />
                <IconButton label={`Remove ${def?.name ?? id}`} icon={<X size={18} />} onClick={() => setTermPrefs((p) => ({ keys: removeKey(p.keys, i) }))} />
              </div>
            ))}
          </Card>
        )}
      </Group>

      <Group title="Add keys">
        {KEY_GROUPS.map(({ group, keys: defs }) => {
          const missing = defs.filter((d) => !prefs.keys.includes(d.id));
          if (!missing.length) return null;
          return (
            <div key={group} className="mb-3">
              <div className="mb-1.5 px-1 text-13 font-medium text-fg-2">{group}</div>
              <div className="flex flex-wrap gap-2">
                {missing.map((d) => (
                  <Chip key={d.id} icon={<Plus size={14} aria-hidden />} onClick={() => setTermPrefs((p) => ({ keys: addKey(p.keys, d.id) }))} className="font-mono">
                    {d.label}
                  </Chip>
                ))}
              </div>
            </div>
          );
        })}
      </Group>

      <Group title="Custom keys">
        {prefs.customKeys.length > 0 && (
          <Card pad="none" className="mb-3">
            {prefs.customKeys.map((k) => {
              const onBar = prefs.keys.includes(customKeyId(k.id));
              return (
                <div key={k.id} className="flex min-h-13 items-center gap-1 pl-3 pr-1">
                  <span className="flex h-8 min-w-10 shrink-0 items-center justify-center rounded-chip border border-line bg-surface-2 px-2 text-13">{k.label}</span>
                  <span className="min-w-0 flex-1 truncate pl-2 font-mono text-13 text-fg-2">{encodeKeyBytes(k.data)}</span>
                  {!onBar && (
                    <IconButton label={`Add ${k.label} to the bar`} icon={<Plus size={18} />} onClick={() => setTermPrefs((p) => ({ keys: addKey(p.keys, customKeyId(k.id)) }))} />
                  )}
                  <IconButton
                    label={`Edit ${k.label}`}
                    icon={<Pencil size={17} />}
                    onClick={() => startEdit(k)}
                  />
                  <IconButton label={`Delete ${k.label}`} icon={<Trash2 size={17} />} onClick={() => {
                      // Keeps the typed text, which Save then adds as a new key.
                      if (editing === k.id) setEditing(undefined);
                      setTermPrefs((p) => ({ customKeys: p.customKeys.filter((x) => x.id !== k.id) }));
                    }}
                  />
                </div>
              );
            })}
          </Card>
        )}
        {(editing || prefs.customKeys.length < MAX_CUSTOM_KEYS) && (
          <Card pad="sm" className="space-y-3">
            <div className="text-15 font-medium">{editing ? "Edit custom key" : "New custom key"}</div>
            <TextField label="Label" value={label} onChange={setLabel} maxLength={MAX_KEY_LABEL} autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="sudo" />
            <TextField
              label="Sends"
              value={bytes}
              onChange={setBytes}
              mono
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="sudo "
              error={error}
              hint={<>Text as typed. Escapes: \e Esc, \r Enter, \t Tab, \x1b hex, ^C Ctrl+C.</>}
            />
            <div className="flex gap-2">
              {editing && (
                <Button full onClick={() => startEdit()}>
                  Cancel
                </Button>
              )}
              <Button variant="primary" full onClick={saveCustom} disabled={!label.trim() || !bytes}>
                {editing ? "Save key" : "Add key"}
              </Button>
            </div>
          </Card>
        )}
      </Group>
      <ResetButton part="keys" label="Restore the default key bar" />
    </>
  );
}
