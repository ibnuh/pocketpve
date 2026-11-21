// Alias target for "react/jsx-runtime" in the perf build: the automatic JSX runtime every
// component goes through. Function component types are wrapped before the element is made.
// (The real runtime's own `require("react")` also resolves through react-shim.mjs, whose
// createElement does not re-wrap an already-wrapped function.)
import * as JSX from "react/jsx-runtime";
import { wrapType } from "./instrument.mjs";

export * from "react/jsx-runtime";

function instrumented(fn) {
  return function jsx(type, config, ...rest) {
    if (typeof type === "function") type = wrapType(type);
    return fn(type, config, ...rest);
  };
}

export const jsx = instrumented(JSX.jsx);
export const jsxs = instrumented(JSX.jsxs);
