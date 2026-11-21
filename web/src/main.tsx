import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { prefetchMe, queryClient } from "./lib/queries.ts";
import "./lib/install.ts"; // captures the install prompt before anything else runs
import { registerServiceWorker } from "./lib/sw.ts";
import { listenForNotificationClicks } from "./lib/alerts.ts";
import "./lib/theme.ts";
import { router } from "./router.tsx";
import "./styles.css";

// The session check runs while the router loads the first screen's chunk.
void prefetchMe();

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);

registerServiceWorker();

// Charts (uPlot) load on demand so startup stays small; fetch their code once the first screen
// is idle, so the first chart a user opens draws at once instead of waiting for the chunk.
const whenIdle = (fn: () => void) => ("requestIdleCallback" in window ? window.requestIdleCallback(fn, { timeout: 4000 }) : setTimeout(fn, 1500));
window.addEventListener("load", () => whenIdle(() => void import("./components/ui/TimeChart.tsx").then((m) => m.preloadTimeChart())), { once: true });
listenForNotificationClicks((url) => void router.navigate(url));
