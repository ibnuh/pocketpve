import { lazy, Suspense, useRef } from "react";
import type { TestTarget } from "./TestSheet.tsx";

const TestSheet = lazy(() => import("./TestSheet.tsx"));

/** The test sheet, fetched the first time a backup is picked for a test. */
export function TestBackupSheet({ target, onClose }: { target: TestTarget | null; onClose: () => void }) {
  // Kept while the sheet animates out.
  const last = useRef(target);
  if (target) last.current = target;
  if (!last.current) return null;
  return (
    <Suspense fallback={null}>
      <TestSheet key={last.current.volid} target={last.current} open={!!target} onClose={onClose} />
    </Suspense>
  );
}
