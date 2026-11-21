// Alias target for "react/jsx-dev-runtime" (development JSX). The perf harness builds
// production, where react/jsx-runtime is used instead, but dev runs of the perf config
// go through here; same instrumentation.
import * as JSXD from "react/jsx-dev-runtime";
import { wrapType } from "./instrument.mjs";

export * from "react/jsx-dev-runtime";

function instrumented(fn) {
  return function jsxDEV(type, config, ...rest) {
    if (typeof type === "function") type = wrapType(type);
    return fn(type, config, ...rest);
  };
}

export const jsxDEV = instrumented(JSXD.jsxDEV);
export const jsxs = instrumented(JSXD.jsxs);
