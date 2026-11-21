import { useEffect } from "react";
import { isRouteErrorResponse, useRouteError } from "react-router";
import { Button, ErrorState } from "./ui/index.ts";

const RELOAD_KEY = "pp-chunk-reload";

function isChunkError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /dynamically imported module|Importing a module script failed|error loading dynamically|Unable to preload|is not a valid JavaScript MIME/i.test(
    msg,
  );
}

/** Per-route error boundary. A failed lazy chunk after a deploy triggers ONE reload to
 *  pick up the new build; everything else shows the error with ways out. */
export function RouteError() {
  const error = useRouteError();
  const chunk = isChunkError(error);

  useEffect(() => {
    if (!chunk) return;
    try {
      const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
      if (Date.now() - last > 30_000) {
        sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
        window.location.reload();
      }
    } catch {
      /* no storage: show the manual reload button */
    }
  }, [chunk]);

  const shown = isRouteErrorResponse(error) ? new Error(`${error.status} ${error.statusText}`) : error;

  return (
    <div className="mx-auto flex min-h-[70dvh] max-w-page flex-col items-center justify-center pt-sat">
      <ErrorState
        error={chunk ? new Error("The app was updated or the connection dropped. Reload to continue.") : shown}
        title={chunk ? "Could not load this screen" : "This screen crashed"}
      />
      <div className="flex gap-3">
        <Button variant="primary" onClick={() => window.location.reload()}>
          Reload
        </Button>
        <Button onClick={() => window.location.assign(import.meta.env.BASE_URL)}>Go home</Button>
      </div>
    </div>
  );
}
