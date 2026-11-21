import { useTrackedTasks } from "../../lib/tasks.ts";

/** Extra room at the end of a long page while a task pill floats above the bottom nav,
 *  so the last rows can still be scrolled clear of it. */
export function DockSpacer() {
  const tasks = useTrackedTasks();
  if (tasks.length === 0) return null;
  return <div aria-hidden style={{ height: Math.min(3, tasks.length) * 64 }} />;
}
