import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { startupErrors, startupForm, startupValue } from "./startup.ts";

describe("startup", () => {
  it("reads the named and the bare form", () => {
    expect(startupForm("order=2,up=30,down=60")).toEqual({ order: "2", up: "30", down: "60" });
    expect(startupForm("3,up=5")).toEqual({ order: "3", up: "5", down: "" });
    expect(startupForm(undefined)).toEqual({ order: "", up: "", down: "" });
  });

  it("writes only what changed and removes the key when all is cleared", () => {
    expect(startupValue("up=30,order=2", { order: "4", up: "30", down: "" })).toBe("up=30,order=4");
    expect(startupValue("3,up=5", { order: "3", up: "5", down: "" })).toBe("3,up=5");
    expect(startupValue("3", { order: "3", up: "", down: "90" })).toBe("order=3,down=90");
    expect(startupValue("order=1,up=2,down=3", { order: "", up: "", down: "" })).toBe("");
    expect(startupValue("order=1,x=y", { order: "", up: "", down: "" })).toBe("x=y");
    expect(startupValue(undefined, { order: "", up: "10", down: "" })).toBe("up=10");
  });

  it("round trips any values with unknown parts", () => {
    const num = fc.oneof(fc.constant(""), fc.nat(9999).map(String));
    fc.assert(
      fc.property(num, num, num, num, num, num, (a, b, c, d, e, f) => {
        const raw = [a && `order=${a}`, "x-new=1", b && `up=${b}`, c && `down=${c}`].filter(Boolean).join(",");
        const form = { order: d, up: e, down: f };
        const out = startupValue(raw, form);
        expect(startupForm(out)).toEqual(form);
        expect(out.split(",")).toContain("x-new=1");
      }),
    );
  });

  it("accepts whole numbers only", () => {
    expect(startupErrors({ order: "1", up: "", down: "0" })).toEqual({});
    expect(Object.keys(startupErrors({ order: "-1", up: "1.5", down: "x" }))).toEqual(["order", "up", "down"]);
  });
});
