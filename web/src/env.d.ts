/// <reference types="vite/client" />
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  /** The in-browser demo build (`pnpm build:demo`): a literal in every build, so demo-only
   *  branches are removed from the normal one. */
  readonly VITE_DEMO: boolean;
}
