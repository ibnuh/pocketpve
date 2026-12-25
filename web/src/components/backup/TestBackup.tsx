import { lazy, Suspense } from "react";
import type { TestTarget } from "./TestSheet.tsx";
import { useLast } from "../../lib/hooks.ts";

const TestSheet = lazy(() => import("./TestSheet.tsx"));

/** The test sheet, fetched the first time a backup is picked for a test. */
export function TestBackupSheet({ target, onClose }: { target: TestTarget | null; onClose: () => void }) {
  // Kept while the sheet animates out.
  const shown = useLast(target);
  if (!shown) return null;
  return (
    <Suspense fallback={null}>
      <TestSheet key={shown.volid} target={shown} open={!!target} onClose={onClose} />
    </Suspense>
  );
}
