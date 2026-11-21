// PocketPVE site: progressive enhancement only. Everything on the page works without this file.
(function () {
  "use strict";
  var root = document.documentElement;
  var KEY = "pp-site-theme";
  var lightQuery = window.matchMedia ? matchMedia("(prefers-color-scheme: light)") : null;

  // ---- theme ------------------------------------------------------------------------------
  function current() {
    var t = root.dataset.theme;
    if (t === "light" || t === "dark") return t;
    return lightQuery && lightQuery.matches ? "light" : "dark";
  }
  // Screenshots follow the page theme: each <picture> has a light <source> gated by a media
  // query, which is forced on or off once the visitor has picked a theme explicitly.
  function syncPictures() {
    var forced = root.dataset.theme;
    var media = forced === "light" ? "all" : forced === "dark" ? "not all" : "(prefers-color-scheme: light)";
    var sources = document.querySelectorAll('source[data-scheme="light"]');
    for (var i = 0; i < sources.length; i++) if (sources[i].media !== media) sources[i].media = media;
  }
  function syncToggle() {
    var btn = document.querySelector(".theme-toggle");
    if (btn) btn.setAttribute("aria-label", current() === "dark" ? "Switch to light theme" : "Switch to dark theme");
  }
  if (root.dataset.theme) syncPictures();
  syncToggle();
  var toggle = document.querySelector(".theme-toggle");
  if (toggle)
    toggle.addEventListener("click", function () {
      var next = current() === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      try {
        localStorage.setItem(KEY, next);
      } catch (e) {}
      syncPictures();
      syncToggle();
    });
  if (lightQuery && lightQuery.addEventListener) lightQuery.addEventListener("change", syncToggle);

  // ---- copy buttons -----------------------------------------------------------------------
  var COPY_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
  function commandText(code) {
    // Comment-only lines and the "$ " prompt are for reading, not for pasting.
    var clone = code.cloneNode(true);
    var drop = clone.querySelectorAll(".p");
    for (var i = 0; i < drop.length; i++) drop[i].remove();
    return clone.textContent
      .split("\n")
      .map(function (l) {
        return l.replace(/\s+#\s.*$/, "").replace(/\s+$/, "");
      })
      .filter(function (l) {
        return l && !/^\s*#/.test(l);
      })
      .join("\n");
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (e) {}
      ta.remove();
      ok ? resolve() : reject(new Error("copy failed"));
    });
  }
  var blocks = document.querySelectorAll(".code");
  Array.prototype.forEach.call(blocks, function (block) {
    var code = block.querySelector("code");
    if (!code || block.hasAttribute("data-nocopy")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "copy";
    // data-copy="raw": prose or JSON, copied exactly as shown (no comment or prompt stripping).
    var raw = block.getAttribute("data-copy") === "raw";
    var idle = block.getAttribute("data-copy-label") || "Copy";
    btn.innerHTML = COPY_ICON + '<span aria-live="polite"></span>';
    btn.setAttribute("aria-label", raw ? idle : "Copy command");
    var label = btn.querySelector("span");
    label.textContent = idle;
    var timer;
    btn.addEventListener("click", function () {
      copyText(raw ? code.textContent : commandText(code)).then(
        function () {
          btn.setAttribute("data-done", "");
          label.textContent = "Copied";
          clearTimeout(timer);
          timer = setTimeout(function () {
            btn.removeAttribute("data-done");
            label.textContent = idle;
          }, 1800);
        },
        function () {
          // No clipboard access: select the text so a long-press or Ctrl+C copies it.
          label.textContent = "Selected: copy it";
          try {
            var range = document.createRange();
            range.selectNodeContents(code);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          } catch (e) {}
        },
      );
    });
    block.appendChild(btn);
  });

  // ---- install tabs -----------------------------------------------------------------------
  // Markup is three stacked panels with headings; here they become a tab list.
  Array.prototype.forEach.call(document.querySelectorAll("[data-tabs]"), function (tabs) {
    var panels = Array.prototype.slice.call(tabs.querySelectorAll(":scope > .panel"));
    if (panels.length < 2) return;
    var list = document.createElement("div");
    list.className = "tablist";
    list.setAttribute("role", "tablist");
    list.setAttribute("aria-label", "Install method");
    var buttons = panels.map(function (panel, i) {
      var heading = panel.querySelector("h4");
      var b = document.createElement("button");
      b.type = "button";
      b.id = panel.id + "-tab";
      b.textContent = heading ? heading.textContent : "Option " + (i + 1);
      b.setAttribute("role", "tab");
      b.setAttribute("aria-controls", panel.id);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", b.id);
      list.appendChild(b);
      return b;
    });
    function select(i, focus) {
      buttons.forEach(function (b, j) {
        var on = i === j;
        b.setAttribute("aria-selected", on ? "true" : "false");
        b.tabIndex = on ? 0 : -1;
        panels[j].hidden = !on;
      });
      if (focus) buttons[i].focus();
    }
    buttons.forEach(function (b, i) {
      b.addEventListener("click", function () {
        select(i);
      });
      b.addEventListener("keydown", function (e) {
        var n = buttons.length;
        var to = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i + n - 1) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
        if (to < 0) return;
        e.preventDefault();
        select(to, true);
      });
    });
    tabs.insertBefore(list, panels[0]);
    tabs.classList.add("tabs-ready");
    tabs.style.display = "grid";
    tabs.style.gap = "14px";
    // A link straight to a method (index.html#tab-script) opens that tab.
    var want = panels.findIndex(function (p) {
      return "#" + p.id === location.hash;
    });
    select(want < 0 ? 0 : want);
  });

  // ---- screenshot rail --------------------------------------------------------------------
  // Scrolling and snapping are CSS. The buttons are a pointer convenience on wide screens.
  Array.prototype.forEach.call(document.querySelectorAll(".gallery"), function (gallery) {
    var rail = gallery.querySelector(".rail");
    var prev = gallery.querySelector('[data-rail="-1"]');
    var next = gallery.querySelector('[data-rail="1"]');
    if (!rail || !prev || !next) return;
    function step(dir) {
      var slide = rail.querySelector(".slide");
      var by = slide ? slide.getBoundingClientRect().width + 20 : 280;
      var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
      rail.scrollBy({ left: dir * by * (rail.clientWidth > 900 ? 2 : 1), behavior: reduce ? "auto" : "smooth" });
    }
    function sync() {
      var max = rail.scrollWidth - rail.clientWidth - 2;
      prev.disabled = rail.scrollLeft <= 2;
      next.disabled = rail.scrollLeft >= max;
      gallery.querySelector(".rail-nav").hidden = max <= 0;
    }
    prev.addEventListener("click", function () {
      step(-1);
    });
    next.addEventListener("click", function () {
      step(1);
    });
    rail.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    sync();
  });
})();
