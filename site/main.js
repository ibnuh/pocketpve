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

  // ---- syntax highlighting ----------------------------------------------------------------
  // A small shell and JSON highlighter: enough for the commands on these pages, no library.
  // The text is unchanged (only wrapped in spans), so copying still takes code.textContent.
  // Each line becomes its own block so a wrapped line gets a hanging indent.
  function shellTokens(text, st) {
    var out = [];
    var i = 0;
    function push(cls, s) {
      out.push([cls, s]);
      i += s.length;
    }
    var m;
    while (i < text.length) {
      var rest = text.slice(i);
      var mode = st.stack[st.stack.length - 1];
      if (mode === "dq") {
        if ((m = /^[^"$\\]+/.exec(rest))) push("s", m[0]);
        else if ((m = /^\\./.exec(rest))) push("s", m[0]);
        else if (rest[0] === '"') {
          st.stack.pop();
          push("s", '"');
        } else if (rest.slice(0, 2) === "$(") {
          st.stack.push("sh");
          st.cmd = true;
          push("v", "$(");
        } else if ((m = /^\$(\{[^}]*\}|[A-Za-z_]\w*|[?#@*0-9])/.exec(rest))) push("v", m[0]);
        else push("s", rest[0]);
        continue;
      }
      if ((m = /^\s+/.exec(rest))) push(null, m[0]);
      else if (rest[0] === "#" && (i === 0 || /\s/.test(text[i - 1]))) push("c", rest);
      else if ((m = /^'[^']*'?/.exec(rest))) {
        push("s", m[0]);
        st.cmd = false;
      } else if (rest[0] === '"') {
        st.stack.push("dq");
        st.cmd = false;
        push("s", '"');
      } else if (rest.slice(0, 2) === "$(") {
        st.stack.push("sh");
        st.cmd = true;
        push("v", "$(");
      } else if (rest[0] === ")" && st.stack.length > 1) {
        st.stack.pop();
        push("v", ")");
      } else if ((m = /^\$(\{[^}]*\}|[A-Za-z_]\w*|[?#@*0-9])/.exec(rest))) push("v", m[0]);
      else if ((m = /^(&&|\|\||2>&1|[|;&]|>>?|<)/.exec(rest))) {
        st.cmd = m[0] !== ">" && m[0] !== ">>" && m[0] !== "<" && m[0] !== "2>&1";
        push("o", m[0]);
      } else if ((m = /^\\$/.exec(rest))) push("o", m[0]);
      else if ((m = /^[{}]/.exec(rest))) push("o", m[0]);
      else if ((m = /^[^\s'"$|&;<>(){}]+/.exec(rest))) {
        var w = m[0];
        var a = /^([A-Za-z_]\w*)=/.exec(w);
        if (st.cmd && a) {
          push("v", a[0]);
          if (w.length > a[0].length) push(null, w.slice(a[0].length));
        } else if (st.cmd) {
          st.cmd = false;
          push("k", w);
        } else if (/^--?[A-Za-z]/.test(w)) push("f", w);
        else push(null, w);
      } else push(null, rest[0]);
    }
    return out;
  }
  function jsonTokens(text) {
    var out = [];
    var re = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?|true|false|null)|([{}\[\],:])|(\s+|[^"\s{}\[\],:]+)/g;
    var m;
    while ((m = re.exec(text))) {
      if (m[1]) {
        out.push([m[2] ? "a" : "s", m[1]]);
        if (m[2]) out.push(["o", m[2]]);
      } else if (m[3]) out.push(["n", m[3]]);
      else if (m[4]) out.push(["o", m[4]]);
      else out.push([null, m[5]]);
    }
    return out;
  }
  // Adds text so that a long URL or path that has to wrap breaks after a "/" and not in the middle
  // of a name: a <wbr> after each "/" inside a word, and no break after a hyphen inside a word.
  // textContent stays the same.
  function breakable(el, text) {
    text.split(/([^\s\/]\/+(?=[^\s\/])|-[^\s-])/).forEach(function (part, i) {
      if (!part) return;
      if (i % 2 === 0) el.appendChild(document.createTextNode(part));
      else if (part.charAt(0) === "-") {
        var nb = document.createElement("span");
        nb.className = "nb";
        nb.textContent = part;
        el.appendChild(nb);
      } else {
        el.appendChild(document.createTextNode(part));
        el.appendChild(document.createElement("wbr"));
      }
    });
  }
  function highlight(code) {
    var block = code.closest(".code");
    if (!block || block.classList.contains("prompt") || block.hasAttribute("data-plain")) return;
    var src = code.textContent;
    var lang = block.getAttribute("data-lang") || (/^\s*[\[{]/.test(src) ? "json" : "sh");
    // Segments with their existing class (.c comments, .p prompts are kept as written).
    var segs = [];
    Array.prototype.forEach.call(code.childNodes, function (n) {
      if (n.nodeType === 3) segs.push([null, n.nodeValue, false]);
      else segs.push([n.className || null, n.textContent, true]);
    });
    // Split into lines.
    var lines = [[]];
    segs.forEach(function (s) {
      var parts = s[1].split("\n");
      parts.forEach(function (p, j) {
        if (j > 0) lines.push([]);
        if (p) lines[lines.length - 1].push([s[0], p, s[2]]);
      });
    });
    var st = { stack: ["sh"], cmd: true };
    var frag = document.createDocumentFragment();
    lines.forEach(function (line, li) {
      var cont = st.stack.length > 1 || st.cont;
      if (!cont) st.cmd = true;
      var el = document.createElement("span");
      el.className = "ln";
      line.forEach(function (s) {
        var toks = s[2] ? [[s[0], s[1]]] : lang === "json" ? jsonTokens(s[1]) : shellTokens(s[1], st);
        toks.forEach(function (t) {
          var into = el;
          if (t[0]) {
            into = document.createElement("span");
            into.className = t[0];
            el.appendChild(into);
          }
          breakable(into, t[1]);
        });
      });
      var text = el.textContent;
      st.cont = /\\$/.test(text);
      // Wrapped parts hang two columns past the line's own indent.
      var lead = /^ */.exec(text)[0].length;
      if (lead) el.style.cssText = "padding-left:" + (lead + 2) + "ch;text-indent:-" + (lead + 2) + "ch";
      if (li < lines.length - 1) el.appendChild(document.createTextNode("\n"));
      frag.appendChild(el);
    });
    code.textContent = "";
    code.appendChild(frag);
    if (code.textContent !== src) {
      // Never change what is copied: fall back to the original text.
      code.textContent = src;
    }
  }
  Array.prototype.forEach.call(document.querySelectorAll(".code pre code"), highlight);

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
    // Shows the label next to the icon for a moment (styles.css hides it otherwise).
    function flash(state, text) {
      btn.removeAttribute("data-done");
      btn.removeAttribute("data-failed");
      btn.setAttribute(state, "");
      label.textContent = text;
      clearTimeout(timer);
      timer = setTimeout(function () {
        btn.removeAttribute(state);
        label.textContent = idle;
      }, 1800);
    }
    btn.addEventListener("click", function () {
      copyText(raw ? code.textContent : commandText(code)).then(
        function () {
          flash("data-done", "Copied");
        },
        function () {
          // No clipboard access: select the text so a long-press or Ctrl+C copies it.
          flash("data-failed", "Selected: copy it");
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
      var heading = panel.querySelector("h5");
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
