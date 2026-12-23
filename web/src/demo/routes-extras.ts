/** Routes for node, cluster, firewall and storage-library screens. */
import type { Router } from "./router.ts";
import { registerAgents } from "./routes-agents.ts";
import { registerBackups } from "./routes-backups.ts";
import { registerCluster } from "./routes-cluster.ts";
import { registerFirewall } from "./routes-firewall.ts";
import { registerLibrary } from "./routes-library.ts";
import { registerNode } from "./routes-node.ts";
import { registerTests } from "./routes-tests.ts";

export function registerExtras(r: Router): void {
  registerAgents(r);
  registerBackups(r);
  registerTests(r);
  registerNode(r);
  registerFirewall(r);
  registerCluster(r);
  registerLibrary(r);
}
