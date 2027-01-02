import { useEffect, useState } from "react";
import { BottomSheet, Segmented, Select, Switch, Tabs } from "../ui/index.ts";
import { KeysTab } from "./KeysTab.tsx";
import { LookTab } from "./LookTab.tsx";
import { Group, ResetButton } from "./settings-parts.tsx";
import { SnippetsTab } from "./Snippets.tsx";
import { SCROLLBACK_CHOICES, setTermPrefs, useTermPrefs } from "./term-prefs.ts";
import type { BellMode, TermPrefs } from "./term-prefs.ts";

export type TermSettingsTab = "look" | "keys" | "snippets" | "behaviour";

const TABS: { value: TermSettingsTab; label: string }[] = [
  { value: "look", label: "Look" },
  { value: "keys", label: "Key bar" },
  { value: "snippets", label: "Snippets" },
  { value: "behaviour", label: "Behaviour" },
];

function BehaviourTab({ prefs }: { prefs: TermPrefs }) {
  const choices: number[] = [...SCROLLBACK_CHOICES];
  if (!choices.includes(prefs.scrollback)) choices.push(prefs.scrollback);
  choices.sort((a, b) => a - b);
  return (
    <>
      <Group title="Scrollback">
        <Select
          label="Lines kept"
          value={String(prefs.scrollback)}
          onChange={(v) => setTermPrefs({ scrollback: Number(v) })}
          options={choices.map((n) => ({ value: String(n), label: `${n.toLocaleString("en-US")} lines` }))}
          hint="More lines use more memory on this device."
        />
      </Group>
      <Group title="Bell">
        <Segmented<BellMode>
          label="Bell"
          className="flex w-full"
          items={[
            { value: "off", label: "Off" },
            { value: "vibrate", label: "Vibrate" },
            { value: "visual", label: "Flash" },
          ]}
          value={prefs.bell}
          onChange={(bell) => setTermPrefs({ bell })}
        />
        <p className="mt-2 px-1 text-13 leading-snug text-fg-3">Vibrate works on Android; other phones flash instead.</p>
      </Group>
      <Group title="Input and screen">
        <div className="divide-y divide-line">
          <Switch
            label="Show typing at once"
            description="On a slow connection, before the host has answered. Never at password prompts"
            checked={prefs.instantEcho}
            onChange={(instantEcho) => setTermPrefs({ instantEcho })}
          />
          <Switch
            label="Copy on select"
            description="Selected text goes to the clipboard right away"
            checked={prefs.copyOnSelect}
            onChange={(copyOnSelect) => setTermPrefs({ copyOnSelect })}
          />
          <Switch
            label="Option/Alt as Meta"
            description="On a hardware keyboard, Alt+key sends Esc then the key"
            checked={prefs.altIsMeta}
            onChange={(altIsMeta) => setTermPrefs({ altIsMeta })}
          />
          <Switch
            label="Keep the screen awake"
            description="While a terminal is connected"
            checked={prefs.wakeLock}
            onChange={(wakeLock) => setTermPrefs({ wakeLock })}
          />
          <Switch
            label="Screen reader support"
            description="Lets VoiceOver, TalkBack and others read the screen and new output. A little slower"
            checked={prefs.screenReader}
            onChange={(screenReader) => setTermPrefs({ screenReader })}
          />
          <Switch
            label="Draw with the GPU"
            description="Faster. Turn it off if characters look wrong on this device"
            checked={prefs.gpu}
            onChange={(gpu) => setTermPrefs({ gpu })}
          />
        </div>
      </Group>
      <ResetButton part="behaviour" label="Reset behaviour to defaults" />
    </>
  );
}

export interface TerminalSettingsSheetProps {
  open: boolean;
  onClose: () => void;
  tab?: TermSettingsTab;
}

/** All terminal preferences. Every change is saved and applied to open terminals at once. */
export function TerminalSettingsSheet({ open, onClose, tab: initial = "look" }: TerminalSettingsSheetProps) {
  const prefs = useTermPrefs();
  const [tab, setTab] = useState<TermSettingsTab>(initial);
  useEffect(() => {
    if (open) setTab(initial);
  }, [open, initial]);
  return (
    <BottomSheet pad="none" open={open} onClose={onClose} title="Terminal settings" subtitle="Saved on this device and applied right away">
      <div className="sticky top-0 z-10 border-b border-line bg-surface">
        <Tabs label="Terminal settings sections" items={TABS} value={tab} onChange={setTab} />
      </div>
      <div className="pb-4" data-testid={`term-settings-${tab}`}>
        {tab === "look" && <LookTab prefs={prefs} />}
        {tab === "behaviour" && <BehaviourTab prefs={prefs} />}
        {tab === "keys" && <KeysTab prefs={prefs} />}
        {tab === "snippets" && <SnippetsTab prefs={prefs} />}
      </div>
    </BottomSheet>
  );
}
