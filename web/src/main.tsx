import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { hostsHint, prefetchMe, queryClient } from "./lib/queries.ts";
import "./lib/install.ts"; // captures the install prompt before anything else runs
import { registerServiceWorker, watchForUpdate } from "./lib/sw.ts";
import { listenForNotificationClicks } from "./lib/alerts.ts";
import "./lib/theme.ts";
import { preloadPage, router } from "./router.tsx";
import { keepScreensReady, readNow } from "./lib/ahead.ts";
import { preloadOnPointerDown, startEarlyData, startScreenData } from "./lib/early.ts";
import { preloadTimeChart } from "./components/ui/TimeChart.tsx";
import "./styles.css";

// The session check and the first screen's data load while the router loads its chunk.
void startScreenData(preloadPage, Promise.all([prefetchMe(), startEarlyData()]));
// No sign-in remembered: the login screen comes next, so its code need not wait for the answer.
if (!hostsHint() && !import.meta.env.VITE_DEMO) import("./pages/Login.tsx").catch(() => {});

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
if (import.meta.env.PROD && !import.meta.env.VITE_DEMO) watchForUpdate();

// Charts (uPlot) load on demand so startup stays small. Their code comes with that of the other
// screens, once the first one has its data: on `load` it took the connection from that data.
// TimeChart.tsx itself is a small wrapper already in the main bundle (ui/index.ts); only
// TimeChartImpl.tsx (uPlot) is a separate chunk.
const readyOthers = () =>
  keepScreensReady((href, read) => {
    void preloadTimeChart();
    return preloadPage(href, read);
  });
// Not while the first screen's own code is still on its way.
if (router.state.initialized) readyOthers();
else {
  const stop = router.subscribe((state) => {
    if (!state.initialized) return;
    stop();
    readyOthers();
  });
}
preloadOnPointerDown(
  (href) => void preloadPage(href, () => {}),
  (href) => void preloadPage(href, readNow),
);
listenForNotificationClicks((url) => void router.navigate(url));
