// Runs before first paint (classic blocking script, CSP friendly: no inline code).
// Applies the saved appearance: mode, colour palette, accent and text size.
// Keep in sync with web/src/lib/theme.ts and palettes.ts (theme.test.ts compares them).
// Then asks for the session and the first screen's data (below).
(function () {
  // Palette id -> [dark bg, light bg]; 0 = the palette has no such mode.
  var P = {
    default: ["#0b0d10", "#f1f3f5"],
    midnight: ["#000000", 0],
    paper: [0, "#f3eee3"],
    contrast: ["#000000", "#ffffff"],
    arctic: ["#242933", "#e5e9f0"],
    solar: ["#002b36", "#eee8d5"],
    retro: ["#1d2021", "#f2e5bc"],
    pastel: ["#181825", "#e6e9ef"],
    forest: ["#0c1410", "#ecf1ea"],
  };
  var ACCENTS = ["blue", "teal", "green", "amber", "orange", "red", "pink", "violet"];
  function get(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }
  var mode = get("pp-theme");
  var palette = get("pp-palette");
  var accent = get("pp-accent");
  var text = get("pp-text");
  if (mode !== "dark" && mode !== "light") mode = "system";
  if (!palette || !Object.prototype.hasOwnProperty.call(P, palette)) palette = "default";
  if (ACCENTS.indexOf(accent) < 0) accent = "";
  if (text !== "xs" && text !== "small" && text !== "large") text = "default";

  var prefersLight = false;
  try {
    prefersLight = !!(window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches);
  } catch (e) {}
  var light = mode === "light" || (mode === "system" && prefersLight);
  var bgs = P[palette];
  if (!bgs[light ? 1 : 0]) light = !light; // single-mode palette

  var root = document.documentElement;
  root.setAttribute("data-theme", light ? "light" : "dark");
  root.setAttribute("data-palette", palette);
  root.setAttribute("data-text", text);
  if (accent) root.setAttribute("data-accent", accent);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", bgs[light ? 1 : 0]);
})();

// Sends what the app asks for first, so that the answers travel while its scripts still do.
// The app takes each answer once (web/src/lib/api.ts, takeEarly), so the request here must be
// the one it would send: early-fetch.test.ts compares them. Not in the demo (no data-early).
(function () {
  try {
    if (!document.currentScript || !document.currentScript.hasAttribute("data-early")) return;
    var hosts = localStorage.getItem("pocketpve.hosts"); // only there after a sign-in
    // A lock the server has not heard of yet must be sent before anything is asked.
    if (localStorage.getItem("pocketpve.lockPending") !== null) return;
    if (/[?&]host=/.test(location.search)) return; // the app picks that host first
    var host = localStorage.getItem("pocketpve.host");
    if (!host || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(host)) host = null;
    var headers = { Accept: "application/json", "X-Requested-With": "pocketpve" };
    if (host) headers["X-PocketPVE-Host"] = host;
    var path = location.pathname;
    var me = "/api/auth/me"; // answers without a sign-in too
    var sent = {};
    function ask(url) {
      sent[url] = fetch(url, { method: "GET", headers: headers, credentials: "same-origin" });
      sent[url].catch(function () {}); // the app asks again
    }
    function askData(many) {
      if (path !== "/console" && path.indexOf("/console/") !== 0) ask(path === "/" && many ? "/api/overview" : "/api/pve/cluster/resources");
    }
    window.ppEarly = { at: Date.now(), host: host, sent: sent };
    ask(me);
    if (hosts === "one" || hosts === "many") return askData(hosts === "many");
    // Nothing remembered: the first visit, or back from a sign-in elsewhere. The session says what
    // comes next, well before the app's scripts are here.
    var login = (document.currentScript.getAttribute("data-login") || "").split(" ");
    sent[me]
      .then(function (res) {
        return res.clone().json();
      })
      .then(function (session) {
        if (!session.authenticated)
          return login.forEach(function (file) {
            if (!file) return;
            var link = document.createElement("link");
            link.rel = "modulepreload";
            link.href = file;
            document.head.appendChild(link);
          });
        // Once the app has taken the session's answer it asks by itself.
        if (sent[me] && window.ppEarly && !session.locked) askData((session.hosts || []).length > 1);
      })
      .catch(function () {});
  } catch (e) {}
})();
