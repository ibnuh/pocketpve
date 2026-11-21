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
listenForNotificationClicks((url) => void router.navigate(url));
