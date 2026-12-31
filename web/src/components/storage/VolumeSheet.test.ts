import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { TestBackupSheet } from "../backup/TestBackup.tsx";
import { SheetAction } from "../ui/index.ts";
import { VolumeSheet } from "./VolumeSheet.tsx";

// The component on a bare React: `render` calls it again with the state it kept.
const slots = vi.hoisted(() => ({ all: [] as { value?: unknown }[], at: 0 }));
vi.mock("react", async (original) => {
  const slot = () => (slots.all[slots.at++] ??= {});
  return {
    ...(await original<typeof import("react")>()),
    useState: (initial: unknown) => {
      const s = slot();
      if (!("value" in s)) s.value = initial;
      return [s.value, (next: unknown) => (s.value = next)];
    },
    useRef: (current: unknown) => (slot().value ??= { current }),
    useEffect: () => {},
  };
});
vi.mock("react-router", async (original) => ({ ...(await original<typeof import("react-router")>()), useNavigate: () => () => {} }));
vi.mock("@tanstack/react-query", async (original) => ({ ...(await original<typeof import("@tanstack/react-query")>()), useQueryClient: () => ({}) }));
vi.mock("../../lib/queries.ts", async (original) => ({
  ...(await original<typeof import("../../lib/queries.ts")>()),
  useSession: () => ({ authenticated: true, readOnly: false, protectedVmids: [] }),
}));
vi.mock("../../lib/backup-tests.ts", async (original) => ({ ...(await original<typeof import("../../lib/backup-tests.ts")>()), useBackupTests: () => ({ data: undefined }) }));

/** Every element in a tree, fragments and conditions included. */
function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const el = node as ReactElement<Record<string, unknown>>;
  return [el, ...elements(el.props.children)];
}

describe("a backup on a storage", () => {
  const volid = "local:backup/vzdump-lxc-100-2026_12_01-02_00_00.tar.zst";
  const render = () => {
    slots.at = 0;
    return elements(VolumeSheet({ volume: { volid, content: "backup" }, node: "pve", storage: "local", guests: [], onClose: () => {} }));
  };

  it("opens the test sheet from Test this backup", () => {
    const action = render().find((e) => e.type === SheetAction && e.props.label === "Test this backup");
    (action!.props.onClick as () => void)();
    const sheet = render().find((e) => e.type === TestBackupSheet);
    expect(sheet?.props.target).toEqual({ node: "pve", volid });
  });
});
