// The mock /api of `web-load.mjs --real`: three hosts on Home, the perf fixtures for the rest
// (web/scripts/perf/fixtures-perf.mjs). GETs only; every request is logged with its time so the
// harness can count requests and spot refetch storms. Served by web-load.mjs's own HTTP server.
import * as fx from "../../web/scripts/fixtures.mjs";
import { NODE, guestDetailMocks, meMulti, nodeStatusJittered, overviewMulti, resourcesJittered, rrdFull, sortTasks } from "../../web/scripts/perf/fixtures-perf.mjs";

const guests = fx.manyGuests(100);

function answer(path) {
  if (path === "auth/me") return meMulti;
  if (path === "overview") return overviewMulti();
  if (path === "pve/cluster/resources") return resourcesJittered(guests);
  if (path === "pve/cluster/tasks") return sortTasks(fx.tasks());
  if (path === "pve/cluster/status") return [{ type: "cluster", name: "c", quorate: 1, nodes: 1 }, { type: "node", name: NODE, online: 1, local: 1, ip: "10.20.0.2" }];
  if (path === `pve/nodes/${NODE}/status`) return nodeStatusJittered();
  if (path === `pve/nodes/${NODE}/rrddata`) return rrdFull();
  if (path === "host/sensors") return fx.sensors;
  if (path === "host/reboot-required") return { required: false, checkedAt: Date.now() };
  const g = /^pve\/nodes\/[^/]+\/(qemu|lxc)\/(\d+)\/(.+)$/.exec(path);
  if (g) {
    const d = guestDetailMocks(Number(g[2]), g[1]);
    return g[3] === "rrddata" ? d.rrd : (d[g[3]] ?? null);
  }
  return null;
}

export function createBackend({ delayMs = 20 } = {}) {
  const requests = [];
  return {
    requests,
    /** The session check says that nobody is signed in. */
    signedOut: false,
    reset() {
      requests.length = 0;
    },
    /** Answers one /api request on the harness's HTTP server, after `delayMs`. */
    handle(req, res) {
      const url = new URL(req.url, "http://x");
      const path = url.pathname.replace(/^\/api\//, "");
      requests.push({ at: Date.now(), path: `${req.method} ${path}${url.search}` });
      const body = req.method !== "GET" ? null : path === "auth/me" && this.signedOut ? { authenticated: false } : answer(path);
      setTimeout(() => {
        if (body === null || body === undefined) return void res.writeHead(404, { "Content-Type": "application/json" }).end('{"message":"no mock"}');
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
      }, delayMs);
    },
  };
}
