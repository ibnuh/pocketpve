import { SquareTerminal } from "lucide-react";
import { useState } from "react";
import { FONTS } from "../console/term-fonts.ts";
import { useTermPrefs } from "../console/term-prefs.ts";
import { SCHEMES } from "../console/term-schemes.ts";
import { TerminalSettingsSheet } from "../console/TerminalSettingsSheet.tsx";
import { Card, ListRow, Meta, Section } from "../ui/index.ts";

/** Settings entry for the terminal preferences (the same sheet the terminal's menu opens). */
export function TerminalSettings() {
  const prefs = useTermPrefs();
  const [open, setOpen] = useState(false);
  const scheme = SCHEMES.find((s) => s.id === prefs.scheme)?.name;
  const font = FONTS.find((f) => f.id === prefs.font)?.name;
  return (
    <Section title="Terminal">
      <Card pad="none">
        <ListRow
          leading={
            <span className="flex size-9 items-center justify-center rounded-control bg-surface-2">
              <SquareTerminal size={18} aria-hidden />
            </span>
          }
          title="Terminal settings"
          subtitle={<Meta items={[scheme, `${font} ${prefs.fontSize} px`, `${prefs.snippets.length} snippet${prefs.snippets.length === 1 ? "" : "s"}`]} />}
          chevron
          onClick={() => setOpen(true)}
        />
      </Card>
      <TerminalSettingsSheet open={open} onClose={() => setOpen(false)} />
    </Section>
  );
}
