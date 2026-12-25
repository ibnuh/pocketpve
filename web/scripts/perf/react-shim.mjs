// Alias target for "react" in the perf build (vite-perf.config.ts routes it here).
//
// This module's own `import * as React from "react"` resolves to the REAL react
// (the shim plugin leaves imports made from this directory alone), so there is exactly
// one react instance. Everything is re-exported unchanged except the three entry points
// through which function components reach the renderer:
//   - createElement wraps function `type`s,
//   - memo wraps the inner component,
//   - forwardRef wraps the render function.
// Local exports shadow the `export *` star re-exports, which is why the full named-export
// list of react never has to be spelled out here.
import * as React from "react";
import { wrapType } from "./instrument.mjs";

export * from "react";

export const createElement = function createElement(type, ...rest) {
  if (typeof type === "function") type = wrapType(type);
  return React.createElement(type, ...rest);
};

export const memo = function memo(type, cmp) {
  if (typeof type === "function") type = wrapType(type);
  return React.memo(type, cmp);
};

export const forwardRef = function forwardRef(render) {
  if (typeof render === "function") render = wrapType(render);
  return React.forwardRef(render);
};
