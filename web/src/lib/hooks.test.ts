import { describe, expect, it, vi } from "vitest";
import { useLongPress } from "./hooks.ts";

// No DOM here: the handlers only need the refs to last between calls.
vi.mock("react", () => ({ useRef: (current: unknown) => ({ current }), useEffect: () => {}, useState: () => [] }));

describe("useLongPress with a mouse", () => {
  it("opens the menu on every right click, with no other click in between", () => {
    const open = vi.fn();
    const press = useLongPress(open);
    for (let i = 0; i < 3; i++) {
      press.onPointerDown({ pointerType: "mouse", button: 2 } as React.PointerEvent);
      press.onContextMenu({ preventDefault: () => {} } as React.MouseEvent);
    }
    expect(open).toHaveBeenCalledTimes(3);
  });
});
