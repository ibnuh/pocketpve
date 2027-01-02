import { RotateCcw } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../ui/index.ts";
import { resetTermPrefs } from "./term-prefs.ts";

/** What the tabs of the terminal settings share. */

export function Group({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="px-gutter pt-4">
      <div className="mb-2 flex min-h-6 items-center justify-between gap-3 px-1">
        <h3 className="text-14 font-semibold text-fg">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function ResetButton({ part, label }: { part: Parameters<typeof resetTermPrefs>[0]; label: string }) {
  return (
    <div className="px-gutter pt-3">
      <Button variant="ghost" full icon={<RotateCcw size={16} aria-hidden />} onClick={() => resetTermPrefs(part)}>
        {label}
      </Button>
    </div>
  );
}
