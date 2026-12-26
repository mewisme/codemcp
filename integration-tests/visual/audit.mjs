// The measurements the responsive checks make inside a webview (Control Center, approval, consent), as one expression to run
// with a page session's `eval`. It reads what the page really laid out: boxes, clipping ancestors, hit tests, scroll regions.
// Result: { vw, vh, scrollWidth, controls, issues: [{ kind, el, detail }] }.
//
// kinds:  page-x-overflow    the page scrolls sideways (the offending elements are listed)
//         clipped            a control is cut off by an ancestor that hides overflow
//         offscreen-x        a control lies outside the page's width and nothing scrolls to it
//         covered-by-sticky  a sticky / fixed bar still covers a control with the page scrolled to its end
//         occluded           another element sits on top of the control's centre
//         overlap            two controls' boxes intersect
//         multiline-label    a button / tab / link label wraps onto more than one line
//         scroll-focus       a scrolling region cannot be reached with the keyboard
//         scroll-name        a keyboard-focusable scrolling region has no accessible name
//         decision-offscreen an approval / consent decision button is not fully inside the viewport
//         unnamed            a control has no accessible name
export const auditExpression = (opts = {}) => `((opts) => {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const issues = [];
  const describe = (el) => {
    if (!el || !el.tagName) return String(el);
    const key = el.getAttribute("data-key") || el.getAttribute("data-choice") || el.getAttribute("data-scope") || el.getAttribute("aria-label") || el.id || "";
    const text = (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 36);
    return el.tagName.toLowerCase() + (key ? "[" + key.slice(0, 48) + "]" : "") + (opts.classes ? "." + String(el.className && el.className.baseVal === undefined ? el.className : "").slice(0, 90).replace(/\\s+/g, ".") : "") + (text ? " “" + text + "”" : "");
  };
  const add = (kind, el, detail) => { if (issues.length < 60) issues.push({ kind, el: describe(el), detail }); };
  const rectOf = (el) => el.getBoundingClientRect();
  const visible = (el) => {
    const r = rectOf(el);
    if (r.width <= 1 || r.height <= 1) return false;
    const cs = window.getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || parseFloat(cs.opacity) === 0) return false;
    return !el.closest(".sr-only,[aria-hidden='true'],[inert]");
  };
  const FOCUSABLE = "a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex='-1'])";
  const CONTROLS = "button,a[href],[role=button],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=menuitem],input:not([type=hidden]),select,textarea,summary";
  /** The nearest sticky or fixed ancestor-or-self: such a bar covers what scrolls under it, which is only a defect at the end of the page. */
  const stickyOf = (el) => { for (let a = el; a && a !== document.documentElement; a = a.parentElement) { const p = window.getComputedStyle(a).position; if (p === "sticky" || p === "fixed") return a; } return null; };
  const clipsX = (cs) => cs.overflowX !== "visible";
  const clipsY = (cs) => cs.overflowY !== "visible";

  // (a) the page must not scroll sideways
  const se = document.scrollingElement;
  if (se.scrollWidth > se.clientWidth + 1) {
    const off = [];
    for (const el of document.body.querySelectorAll("*")) {
      const r = rectOf(el);
      if (r.width === 0 || (r.right <= vw + 1 && r.left >= -1)) continue;
      let clipped = false;
      for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) { if (clipsX(window.getComputedStyle(a)) && a !== document.body) { clipped = true; break; } }
      if (!clipped && window.getComputedStyle(el).position !== "fixed") off.push({ el, right: r.right });
    }
    if (off.length === 0) {
      // nothing unclipped sticks out: the page is widened by something a clipping ancestor lets through (list what reaches past the edge)
      for (const el of document.body.querySelectorAll("*")) { const r = rectOf(el); if (r.width > 0 && r.right > vw + 1 && window.getComputedStyle(el).position !== "fixed") off.push({ el, right: r.right }); }
    }
    if (off.length === 0) {
      // text that runs past the edge of a box that itself fits (a no-wrap line)
      const tw = document.createTreeWalker(document.body, 4);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) {
        if (!n.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const rr of range.getClientRects()) if (rr.width > 0 && rr.right > vw + 1) off.push({ el: n.parentElement, right: rr.right });
      }
    }
    off.sort((x, y) => y.right - x.right);
    add("page-x-overflow", document.body, "scrollWidth " + se.scrollWidth + " > clientWidth " + se.clientWidth + "; widest: " + off.slice(0, 4).map((o) => describe(o.el) + " right=" + Math.round(o.right)).join("; "));
  }

  /** True when the control's centre is inside every ancestor that clips or scrolls it (what has scrolled out of its region is not on screen). */
  const shownInRegions = (el) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      if (a === document.body) continue;
      const cs = window.getComputedStyle(a);
      if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
      const ar = a.getBoundingClientRect();
      if (cx < ar.left || cx > ar.right || cy < ar.top || cy > ar.bottom) return false;
    }
    return true;
  };
  const all = [...document.querySelectorAll(CONTROLS)].filter(visible);

  // (b) clipping, occlusion, overlap
  for (const el of all) {
    const r = rectOf(el);
    let doneX = false;
    let doneY = false;
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const cs = window.getComputedStyle(a);
      const ar = rectOf(a);
      for (const axis of ["x", "y"]) {
        if (axis === "x" ? doneX : doneY) continue;
        const o = axis === "x" ? cs.overflowX : cs.overflowY;
        if (o === "visible") continue;
        if (o === "auto" || o === "scroll") { if (axis === "x") doneX = true; else doneY = true; continue; }
        const inside = axis === "x" ? r.left >= ar.left - 1 && r.right <= ar.right + 1 : r.top >= ar.top - 1 && r.bottom <= ar.bottom + 1;
        if (!inside) add("clipped", el, "cut off by " + describe(a) + " on " + axis + " (control " + Math.round(axis === "x" ? r.left : r.top) + ".." + Math.round(axis === "x" ? r.right : r.bottom) + ", ancestor " + Math.round(axis === "x" ? ar.left : ar.top) + ".." + Math.round(axis === "x" ? ar.right : ar.bottom) + ")");
      }
    }
    if (!doneX && (r.right > vw + 1 || r.left < -1)) add("offscreen-x", el, "box " + Math.round(r.left) + ".." + Math.round(r.right) + " in a " + vw + "px page");
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx >= 0 && cx < vw && cy >= 0 && cy < vh && shownInRegions(el)) {
      const top = document.elementFromPoint(cx, cy);
      if (top && !el.contains(top) && !top.contains(el) && !top.closest("label") && !el.closest("label") && stickyOf(top) === stickyOf(el)) add("occluded", el, "covered by " + describe(top));
    }
    // (g) every control has a name
    const name = (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.textContent || el.getAttribute("title") || el.getAttribute("placeholder") || (el.id && document.querySelector("label[for='" + window.CSS.escape(el.id) + "']")) || "").toString().trim();
    if (!name && !el.closest("label")) add("unnamed", el, "no accessible name");
  }
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      if (a.contains(b) || b.contains(a) || stickyOf(a) !== stickyOf(b) || !shownInRegions(a) || !shownInRegions(b)) continue;
      const ra = rectOf(a);
      const rb = rectOf(b);
      const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (ox > 2 && oy > 2) add("overlap", a, "overlaps " + describe(b) + " by " + Math.round(ox) + "x" + Math.round(oy));
    }
  }

  // a sticky or fixed bar may cover controls that scroll under it, but never at the end of the page
  if (se.scrollHeight > se.clientHeight + 1) {
    const was = se.scrollTop;
    se.scrollTop = se.scrollHeight;
    for (const el of all) {
      const r = rectOf(el);
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 0 || cx >= vw || cy < 0 || cy >= vh || !shownInRegions(el)) continue;
      const top = document.elementFromPoint(cx, cy);
      const bar = top ? stickyOf(top) : null;
      // A sticky bar at the top keeps its own room in the page: what it covers here comes back by scrolling up.
      const header = bar && window.getComputedStyle(bar).position === "sticky" && se.scrollTop > 0 && bar.getBoundingClientRect().top <= 0;
      if (bar && !header && stickyOf(el) !== bar && !el.contains(top) && !top.contains(el)) add("covered-by-sticky", el, "still under " + describe(bar) + " with the page scrolled to its end");
    }
    se.scrollTop = was;
  }

  // (c) a button, tab or link label is one line (long item titles, cards, status chips and disclosure headings wrap by design)
  for (const el of all) {
    if (!el.matches("button,[role=tab],[role=button],a[href]")) continue;
    if (el.closest("li[data-id]") && el.matches("[data-key]") && el.className.includes("text-left")) continue;
    if ((el.getAttribute("data-key") || "").startsWith("card:") || (el.getAttribute("data-key") || "").startsWith("chip:")) continue;
    if (el.matches("[aria-expanded][data-state]")) continue; // a disclosure heading may wrap: it is a title, not a command
    const tops = [];
    const w = document.createTreeWalker(el, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (!n.textContent.trim() || n.parentElement.closest(".sr-only")) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const rr of range.getClientRects()) if (rr.width > 0 && rr.height > 0) tops.push(rr.top + rr.height / 2);
    }
    // text of different sizes on one line has slightly different box centres: a new line starts at a clear vertical step
    tops.sort((x, y) => x - y);
    let lines = tops.length ? 1 : 0;
    for (let i = 1; i < tops.length; i++) if (tops[i] - tops[i - 1] > 8) lines++;
    // a label may wrap when its button alone fills its container (it cannot go anywhere else); beside others it must stay on one line
    const parent = el.parentElement;
    const pcs = window.getComputedStyle(parent);
    const room = parent.clientWidth - parseFloat(pcs.paddingLeft) - parseFloat(pcs.paddingRight);
    const fillsLine = rectOf(el).width >= room - 2;
    // (a stress run may allow absurdly long labels to wrap inside a table cell, whose column width is capped: opts.wrapInCellsOver)
    const longInCell = opts.wrapInCellsOver !== undefined && el.textContent.trim().length > opts.wrapInCellsOver && el.closest("td, [role=cell]") !== null;
    if (lines > 1 && !fillsLine && !longInCell) add("multiline-label", el, lines + " lines at " + Math.round(rectOf(el).width) + "px wide");
  }

  // (d) scrolling regions are keyboard reachable and named
  for (const el of document.body.querySelectorAll("*")) {
    if (el === document.body) continue;
    const cs = window.getComputedStyle(el);
    const scrolls = (clipsX(cs) && (cs.overflowX === "auto" || cs.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1) || ((cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1);
    if (!scrolls || !visible(el)) continue;
    const stop = el.closest("[tabindex]:not([tabindex='-1'])");
    const reachable = el.matches(FOCUSABLE) || el.querySelector(FOCUSABLE) !== null || stop !== null;
    if (!reachable) add("scroll-focus", el, "scrolls (" + el.scrollWidth + "x" + el.scrollHeight + " in " + el.clientWidth + "x" + el.clientHeight + ") but nothing in it can take the keyboard focus");
    else if (stop && !stop.getAttribute("aria-label") && !stop.getAttribute("aria-labelledby")) add("scroll-name", stop, "focusable scrolling region has no accessible name");
  }

  // (e) the decision buttons of an approval or consent page are fully in view
  if (opts.decision) {
    const choices = [...document.querySelectorAll("[data-choice]")];
    if (choices.length === 0) add("decision-offscreen", document.body, "the page has no decision buttons");
    for (const b of choices) {
      const r = rectOf(b);
      if (r.left < -0.5 || r.right > vw + 0.5 || r.top < -0.5 || r.bottom > vh + 0.5) add("decision-offscreen", b, "box " + Math.round(r.left) + "," + Math.round(r.top) + " .. " + Math.round(r.right) + "," + Math.round(r.bottom) + " in a " + vw + "x" + vh + " viewport");
    }
  }
  return { vw, vh, iw: window.innerWidth, scrollWidth: se.scrollWidth, controls: all.length, issues };
})(${JSON.stringify(opts)})`;

/** Installed once per page: records CSP violations that happen after the audit started (earlier ones come from the Log domain). */
export const installViolationListener = `(() => { if (window.__qaCsp) return true; window.__qaCsp = []; document.addEventListener("securitypolicyviolation", (e) => { window.__qaCsp.push({ directive: e.effectiveDirective, blocked: e.blockedURI, sample: (e.sample || "").slice(0, 80), source: e.sourceFile ? e.sourceFile.slice(-40) : "", line: e.lineNumber }); }); return true; })()`;
