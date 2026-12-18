/* ZMarkdown front-end adapter.
 *
 * All real logic (text transforms, markdown rendering, file IO, state) lives in
 * Nim and is reachable through bound functions on `window`. This script only
 * reads the textarea and selection, calls those functions, and applies what
 * comes back. Every bound call returns a Promise (webview resolves them), so we
 * await them.
 *
 * Bound by Nim (see src/zmarkdown.nim):
 *   render(src)            -> HTML fragment string
 *   imageData(token)       -> {uri, error} for one local image in the preview
 *   highlighterScript()    -> the code highlighter's source text, asked for once,
 *                             the first time a render has a block naming a language
 *   mermaidScript()        -> the diagram library's source text, asked for once,
 *                             the first time a document has a ```mermaid block
 *   applyEdit(kind, text, selStart, selEnd) -> {text, selStart, selEnd}
 *   loadInitialState()     -> {width,height,view,splitRatio}  (view/ratio used here)
 *   persistState(view, ratio)   (fire and forget)
 *   saveSettings(font, bg, fg, indentPref, tabWidth, highlightCode, drawDiagrams)
 *                          (fire and forget; the last two may be left off)
 *   menuOpen(dirty, text)  -> {action, ...} for open flow
 *   menuSave(text) / menuSaveAs(text) -> {saved, title}
 *   openLink(dirty, text, href) -> {kind, text, title, view, canBack, canForward, entry}
 *   openLinkInNewWindow(href) -> {kind}  ("window" when a new window took it)
 *   navState() / navBack(dirty, text) / navForward(dirty, text)
 *                          -> ... {canBack, canForward, entry} (entry: the visit on show)
 *   recentState() / recentRemove(path) / recentClear() / recentSetEnabled(on)
 *   newWindow()            -> {ok}   (a second instance of the app)
 *   setWindowTitle(name)   (the native window/taskbar title)
 *   docPaths()             -> {shown, absolute, folder} for the open document
 *   copyText(text)         -> {ok} (the system clipboard, written natively)
 *   requestExit(dirty, text) -> {exit: bool}
 *   logMsg(s)
 */

(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const app = $("app");
  const editor = $("editor");
  const reading = $("reading");
  const preview = $("preview");
  const divider = $("divider");
  const panes = $("panes");
  const editorPane = $("editor-pane");
  const previewPane = $("preview-pane");
  const fileMenu = $("file-menu");
  const btnFile = $("btn-file");
  const docTitle = $("doc-title");
  const pathMenu = $("path-menu");
  const btnNavBack = $("nav-back");
  const btnNavFwd = $("nav-fwd");
  const emptyHint = $("empty-hint");
  const recentSep = $("recent-sep");
  const recentSection = $("recent-section");
  const recentItems = $("recent-items");
  const recentMoreWrap = $("recent-more-wrap");
  const recentMoreMenu = $("recent-more-menu");
  const btnUndo = $("btn-undo");
  const btnRedo = $("btn-redo");
  const findBar = $("findbar");
  const findInput = $("find-input");
  const replaceInput = $("replace-input");
  const findCount = $("find-count");
  const findField = findInput.closest(".find-field");
  const findNote = $("find-note");
  const findReplaceRow = $("find-replace-row");
  const btnFindExpand = $("find-expand");
  const btnFindPrev = $("find-prev");
  const btnFindNext = $("find-next");
  const btnFindCase = $("find-case");
  const btnFindWord = $("find-word");
  const btnFindClose = $("find-close");
  const btnReplaceOne = $("replace-one");
  const btnReplaceAll = $("replace-all");
  const hlInner = document.querySelector("#editor-highlights .hl-inner");

  let splitRatio = 0.5;
  let currentView = "split";
  // What Tab puts into the document in front of you. `indentPref` is the
  // setting ("auto", "tab", "space"); `indentKind` is what that works out to for
  // this document, which the toolbar button can flip without changing the
  // setting. It is deliberately not remembered per file: it is a property of the
  // document's own text, so the next one it is worked out again from scratch.
  let indentPref = "auto";
  let indentKind = "tab";
  let tabWidth = 4;
  let dirty = false;
  let renderTimer = null;
  let lastRenderedHtml = "";
  let historyTimer = null;
  let lastCommitted = "";

  function log(msg) {
    try { if (window.logMsg) window.logMsg(String(msg)); } catch (e) {}
  }

  /* ---- Render (debounced) ---------------------------------------------- */

  // Set when the document changed while the preview pane was hidden; the
  // skipped render happens when the pane next becomes visible.
  let previewStale = false;

  // `typing`: this render is the document catching up with a keystroke, which
  // lets a diagram being edited wait for a pause before it is redrawn.
  // `newDocument`: what is on screen belongs to a different document, so none
  // of its drawings may stand in for this one's while they are drawn.
  async function doRender(typing, newDocument) {
    // Snapshot the source: edits made while the render round-trip is in
    // flight must keep their staleness rather than be marked rendered.
    const source = editor.value;
    try {
      const html = await window.render(source);
      // Skip the DOM rebuild when the output is unchanged (e.g. edits inside
      // a construct that renders the same).
      if (html !== lastRenderedHtml) {
        // The drawings on screen now, so the ones whose source has not changed
        // can be moved into the new preview as they are rather than drawn again.
        const drawings = currentDrawings();
        // The highlighter is fetched the first time it has something to do.
        // Once the window is up, the render waits for it, so the code appears
        // coloured rather than plain for a moment and then repainted. While the
        // window is still starting it does not: the document goes up plain and
        // is coloured the moment the highlighter arrives, so opening a file
        // full of code is no slower than opening one without.
        if (highlightCode && !window.hljs && COLOURABLE.test(html)) {
          if (bootFinished) await loadHighlighter();
          else loadHighlighter().then((ok) => { if (ok) refreshPreviewExtras(true); });
        }
        reading.innerHTML = html;
        highlightCodeBlocks();
        const drawn = syncDiagrams(drawings, !!typing, !newDocument);
        keepOutOfTabOrder(reading);
        lastRenderedHtml = html;
        // Diagrams count as part of the preview arriving, as pictures do: both
        // change how tall it is after it first appears.
        hydration = Promise.all([hydrateImages(), drawn]);
        // The rebuild threw away any search marks; put them back.
        if (find.open && find.target === "preview") refreshFind({ keepIndex: true });
      }
      if (editor.value === source) previewStale = false;
    } catch (e) {
      reading.innerHTML =
        '<div class="render-error">Preview failed: ' + escapeHtml(String(e)) + "</div>";
      lastRenderedHtml = null; // never matches, so the next render repaints
    }
  }

  // The links in the preview (and anything else in a document that could take
  // focus) are for the mouse, not stops for Tab. The preview is for reading and
  // copying from, and a Tab pressed there is nearly always a slip on the way to
  // Alt+Tab: left in the tab order, the next link after wherever the mouse last
  // pressed would take focus and scroll the page to itself, losing your place.
  // Taken out of the order, clicking them works exactly as before, and Tab moves
  // between the app's own controls only, from wherever focus happens to be.
  // Code blocks and tables are on the list because they scroll sideways: the
  // engine behind WebView2 makes a scrolling box a Tab stop of its own when
  // nothing inside it can take focus, unless it is marked -1 like the rest.
  // Links inside an SVG are listed apart because theirs is an xlink:href,
  // which a plain [href] does not match.
  const PREVIEW_FOCUSABLE = "a[href], area[href], svg a, button, input, select, " +
    "textarea, summary, iframe, audio[controls], video[controls], [tabindex], " +
    "[contenteditable], pre, table";
  function keepOutOfTabOrder(root) {
    for (const el of root.querySelectorAll(PREVIEW_FOCUSABLE)) el.tabIndex = -1;
  }

  /* ---- Coloured code and diagrams in the preview ------------------------ */
  // Two of GitHub's habits, applied to every freshly built preview. A fenced code
  // block that names its language is coloured by it (highlight.js), and a
  // ```mermaid block is drawn as the diagram it describes (Mermaid). Neither
  // library is in the page at startup: each is compiled into the binary and
  // fetched from Nim the first time a document needs it, so a document without
  // code or diagrams opens exactly as fast as it would without either feature
  // (see loadHighlighter and loadMermaid). A block with no language,
  // or one nobody recognizes, is left exactly as it was - GitHub does not guess
  // at a language, and neither does this. Both can be switched off in Settings,
  // which puts the plain blocks straight back.

  let highlightCode = true;
  let drawDiagrams = true;

  // The language a fenced block names: the renderer writes ```python as
  // <code class="language-python">.
  function codeLanguage(code) {
    for (const c of code.classList) {
      if (c.startsWith("language-")) return c.slice(9).toLowerCase();
    }
    return "";
  }

  // Each source block that could be coloured or drawn: what the renderer wrote
  // for a fence. A <code> that already has elements inside came from raw HTML in
  // the document, with markup of its own that colouring would throw away.
  function fencedBlocks() {
    const out = [];
    for (const code of reading.querySelectorAll("pre > code[class*='language-']")) {
      if (!code.firstElementChild) out.push(code);
    }
    return out;
  }

  /* -- Light or dark -- */
  // Which set of colours the code and the diagrams use. It is worked out from
  // the colour actually behind the preview, because that can be anything: the
  // desktop's light or dark palette, or any background picked in Settings. The
  // page is marked data-tone="light" or "dark" and the stylesheet does the rest:
  // the text, links, rules and code panels in both panes, the menus and the text
  // boxes all take the palette that suits the paper, and so do the code colours.
  // The diagrams have to be drawn again in the other theme.
  let previewTone = "";

  function backgroundTone() {
    for (let el = preview; el instanceof Element; el = el.parentElement) {
      const m = /rgba?\(([^)]*)\)/.exec(getComputedStyle(el).backgroundColor || "");
      if (!m) continue;
      const v = m[1].split(/[\s,\/]+/).filter(Boolean).map(parseFloat);
      // A see-through background is not the one being read on: look behind it.
      if (v.length < 3 || (v.length > 3 && v[3] === 0)) continue;
      const lin = (c) => {
        c /= 255;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      const lum = 0.2126 * lin(v[0]) + 0.7152 * lin(v[1]) + 0.0722 * lin(v[2]);
      // 0.179 is the luminance on which black and white have equal contrast:
      // darker than that, light colours read better on it, and vice versa.
      return lum < 0.179 ? "dark" : "light";
    }
    return "light";
  }

  // Called whenever the background may have changed: a colour picked in
  // Settings, Reset, the desktop switching between light and dark.
  function refreshTone() {
    const tone = backgroundTone();
    if (tone === previewTone) return;
    const first = previewTone === "";
    previewTone = tone;
    document.documentElement.dataset.tone = tone;
    if (!first) refreshPreviewExtras(false);
  }
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", refreshTone);
  } catch (e) {}

  /* -- Colouring code -- */
  // The preview is rebuilt on every keystroke, and colouring a long block is
  // the expensive part, so what highlight.js made of each (language, text) is
  // kept: typing in one block colours that block again and merely re-uses the
  // rest. Bounded by size, like the picture cache, so a document of many small
  // blocks stays entirely cached while a few enormous ones cannot fill memory.
  const HL_CACHE_MAX_CHARS = 8 * 1024 * 1024;
  // A block bigger than this stays plain: colouring it would make every
  // keystroke typed into it noticeably slow, for something that big is mostly
  // scrolled past rather than read.
  const HL_MAX_BLOCK_CHARS = 200 * 1024;
  const PLAIN_LANGUAGES = new Set(["text", "plaintext", "plain", "txt"]);
  const hlCache = new Map();   // language + "\0" + text -> highlighted HTML
  let hlCacheChars = 0;

  // Whether a render has a block worth fetching the highlighter for: one that
  // names a language other than the ones that stay plain anyway.
  const COLOURABLE = /<code class="language-(?!(?:mermaid|text|plaintext|plain|txt)")/i;
  let highlighterLoad = null;

  // Small next to the diagram library (about 170 KB), but still most of what
  // the page would otherwise parse at startup, for documents that may have no
  // code in them at all. A failure leaves code plain, which is how it looked
  // before anyway; it is not retried.
  function loadHighlighter() {
    if (!highlighterLoad) {
      highlighterLoad = (async () => {
        await booted;   // see doRender: never part of the window starting up
        try {
          const source = await window.highlighterScript();
          const el = document.createElement("script");
          el.textContent = source;
          document.head.appendChild(el);
        } catch (e) { log("code highlighter failed to load: " + e); }
        return !!window.hljs;
      })();
    }
    return highlighterLoad;
  }

  function highlightedHtml(lang, text) {
    const key = lang + "\u0000" + text;
    const hit = hlCache.get(key);
    if (hit !== undefined) {
      hlCache.delete(key);   // touch it, so eviction takes the longest unused
      hlCache.set(key, hit);
      return hit;
    }
    let html;
    try {
      html = window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
    } catch (e) {
      log("highlighting " + lang + " failed: " + e);
      return null;
    }
    hlCache.set(key, html);
    hlCacheChars += key.length + html.length;
    while (hlCacheChars > HL_CACHE_MAX_CHARS && hlCache.size > 1) {
      const oldest = hlCache.keys().next().value;
      hlCacheChars -= oldest.length + hlCache.get(oldest).length;
      hlCache.delete(oldest);
    }
    return html;
  }

  // Colour every block in the preview that names a language highlight.js
  // knows. Only ever adds spans around the text, never changes it, so find,
  // copying and everything else that reads the text sees exactly what was there.
  function highlightCodeBlocks() {
    if (!highlightCode || !window.hljs) return;
    for (const code of fencedBlocks()) {
      const lang = codeLanguage(code);
      if (!lang || PLAIN_LANGUAGES.has(lang) || !window.hljs.getLanguage(lang)) continue;
      const text = code.textContent;
      if (text.length > HL_MAX_BLOCK_CHARS) continue;
      const html = highlightedHtml(lang, text);
      if (html === null) continue;
      code.innerHTML = html;
      code.setAttribute("data-zm-hl", "");
    }
  }

  function unhighlightCodeBlocks() {
    for (const code of reading.querySelectorAll("code[data-zm-hl]")) {
      code.textContent = code.textContent;
      code.removeAttribute("data-zm-hl");
    }
  }

  const DRAWING_MARK = (() => {
    const words = new Uint32Array(4);
    crypto.getRandomValues(words);
    return Array.from(words, (w) => w.toString(16).padStart(8, "0")).join("");
  })();

  /* -- Drawing diagrams -- */
  // A drawing goes in just before the block it was drawn from, and the block
  // stays where it is, hidden (pre[data-zm-drawn]). Turning diagrams off, or the
  // source turning invalid, then only has to show it again; and the drawing
  // carries its source (data-zm-diagram) for the copy handler. A drawing knows
  // its block (zmFor), what it was drawn from (zmKey: theme and source), and its
  // place among the document's diagrams (zmIndex).
  //
  // Both markers carry DRAWING_MARK, a random value made fresh for each run.
  // The document's own raw HTML reaches the page unsanitized, so it could
  // carry class="zm-diagram" and a data-zm-diagram of its choosing; without
  // the mark, copying the harmless text inside such an element would put that
  // hidden attribute on the clipboard instead. The copy handler trusts only
  // elements bearing this run's mark, which no document can know in advance.
  //
  // Drawing is asynchronous and takes a moment, so nothing on screen waits on
  // it, and whatever was drawn before stays up until its replacement is ready:
  // a rebuild moves every unchanged drawing into the new preview untouched, and
  // a diagram being edited keeps showing its previous drawing meanwhile. While
  // typing inside a diagram, the redraw waits for a short pause rather than
  // chasing every keystroke, most of which leave it half-written and invalid.
  const DIAGRAM_TYPING_DELAY_MS = 400;
  // A drawing wider than the pane is scaled down to fit, but never below this
  // share of its own size: a diagram's labels start out at 14-16px, and much
  // under 10px they stop being readable. Past that it scrolls sideways.
  const DIAGRAM_MIN_SCALE = 0.7;
  const SVG_CACHE_MAX_CHARS = 16 * 1024 * 1024;
  const XLINK_NS = "http://www.w3.org/1999/xlink";
  const svgCache = new Map();   // theme + "\0" + source -> {svg} or {error}
  let svgCacheChars = 0;
  let mermaidLoad = null;       // a promise of the library, once it has been asked for
  let diagramSeq = 0;           // makes every drawing's ids unique on the page
  let diagramPass = 0;          // the latest claim on the source blocks; see syncDiagrams
  let diagramWait = null;       // {timer, resolve}: a pass waiting out the typing delay
  let diagramQueue = Promise.resolve();
  // Self-test only, and always null in use: while set, drawing waits on it, so
  // the test can look at a preview whose diagrams are not drawn yet.
  let diagramHold = null;
  let bootDone = null;
  let bootFinished = false;
  const booted = new Promise((resolve) => { bootDone = resolve; });

  // The library is about 2.6 MB of script, more than the rest of the page put
  // together, and most documents never draw a diagram; so it is not in the page
  // but compiled into the binary, and fetched and run the first time a document
  // has a mermaid block - once per window, never again. Not before the window
  // has finished starting up either: a document that opens with a diagram
  // should show its text first and parse the library after.
  function loadMermaid() {
    if (!mermaidLoad) {
      mermaidLoad = (async () => {
        await booted;
        const t0 = Date.now();
        const source = await window.mermaidScript();
        const el = document.createElement("script");
        el.textContent = source;
        document.head.appendChild(el);
        const m = window.mermaid;
        if (!m || typeof m.render !== "function") {
          throw new Error("the diagram library did not start");
        }
        // Straight away, in the same breath as running it: the library's own
        // start-up would otherwise go looking for class="mermaid" elements to
        // draw by itself a moment later, and raw HTML in a document can have
        // those. Strict is the library's default; it is spelled out so it stays
        // that way. It keeps a diagram's labels from carrying markup that runs
        // anything, and its links to ordinary web and mail addresses.
        m.initialize({ startOnLoad: false, securityLevel: "strict" });
        log("diagram library loaded in " + (Date.now() - t0) + " ms");
        return m;
      })();
    }
    return mermaidLoad;
  }

  function cachedDrawing(key) {
    const hit = svgCache.get(key);
    if (hit) { svgCache.delete(key); svgCache.set(key, hit); }
    return hit;
  }

  function rememberDrawing(key, entry) {
    const old = svgCache.get(key);
    if (old) svgCacheChars -= old.size;
    entry.size = key.length + (entry.svg || entry.error || "").length;
    svgCache.set(key, entry);
    svgCacheChars += entry.size;
    while (svgCacheChars > SVG_CACHE_MAX_CHARS && svgCache.size > 1) {
      const oldest = svgCache.keys().next().value;
      svgCacheChars -= svgCache.get(oldest).size;
      svgCache.delete(oldest);
    }
  }

  // A short, plain reason, like the one line GitHub shows over a diagram it
  // could not draw - not the library's own full-size error picture.
  function diagramError(e) {
    const lines = String((e && e.message) || e || "").split("\n")
      .map((l) => l.trim()).filter(Boolean);
    let why = (lines[0] || "the diagram library gave no reason").replace(/:$/, "");
    if (why.length > 160) why = why.slice(0, 157) + "...";
    return "This diagram could not be drawn: " + why;
  }

  async function drawDiagram(m, source, tone) {
    const id = "zm-diagram-" + (++diagramSeq);
    try {
      const res = await m.render(id, source, {
        config: { theme: tone === "dark" ? "dark" : "default", securityLevel: "strict" },
      });
      if (res && typeof res.svg === "string" && res.svg) return { svg: res.svg };
      return { error: diagramError("nothing was drawn") };
    } catch (e) {
      return { error: diagramError(e) };
    }
  }

  function makeDrawing(svg, source, key) {
    const el = document.createElement("div");
    el.className = "zm-diagram";
    el.setAttribute("data-zm-diagram", source);
    el.setAttribute("data-zm-mark", DRAWING_MARK);
    el.innerHTML = svg;
    el.zmKey = key;
    // A link in a diagram is an SVG link, which may only carry an xlink:href.
    // Give each a plain href too: that is what the preview's link handling
    // looks for, so a click on one is caught and followed like any other link
    // in the document, rather than left to navigate the whole app away.
    for (const a of el.querySelectorAll("a")) {
      const href = a.getAttribute("href") || a.getAttributeNS(XLINK_NS, "href");
      if (href && !a.hasAttribute("href")) a.setAttribute("href", href);
    }
    keepOutOfTabOrder(el);
    // How far a wide drawing may shrink to fit the pane (see app.css): no
    // further than its viewBox width, its own size, times DIAGRAM_MIN_SCALE.
    const root = el.querySelector(":scope > svg");
    const box = root && root.viewBox && root.viewBox.baseVal;
    if (box && box.width > 0) {
      root.style.minWidth = Math.round(box.width * DIAGRAM_MIN_SCALE) + "px";
    }
    return el;
  }

  // Put `el` up as the drawing for the source block `pre`.
  function showDrawing(pre, el, index) {
    if (pre.previousElementSibling !== el) pre.before(el);
    el.zmFor = pre;
    el.zmIndex = index;
    pre.setAttribute("data-zm-drawn", DRAWING_MARK);
    pre.removeAttribute("data-zm-error");
  }

  // Show what drawing `pre` came to: a new drawing, or its source with the
  // reason it could not be drawn.
  function placeDrawing(b, entry) {
    const prev = b.pre.previousElementSibling;
    const mine = prev && prev.zmFor === b.pre ? prev : null;
    if (entry.svg) {
      if (mine && mine.zmKey === b.key) return;
      if (mine) mine.remove();
      showDrawing(b.pre, makeDrawing(entry.svg, b.src, b.key), b.index);
    } else {
      if (mine) mine.remove();
      b.pre.removeAttribute("data-zm-drawn");
      b.pre.setAttribute("data-zm-error", entry.error);
    }
  }

  // The drawings now in the preview (and not some element of the same name
  // that raw HTML in the document brought along).
  function currentDrawings() {
    return Array.from(reading.querySelectorAll(".zm-diagram")).filter((el) => el.zmFor);
  }

  // Take the drawings out of the preview, leaving the plain source blocks, so
  // they can be gone through again from scratch; returns them for re-use.
  function takeDrawings() {
    const old = currentDrawings();
    for (const el of old) el.remove();
    for (const pre of reading.querySelectorAll("pre[data-zm-drawn], pre[data-zm-error]")) {
      pre.removeAttribute("data-zm-drawn");
      pre.removeAttribute("data-zm-error");
    }
    return old;
  }

  // Give every mermaid block in the preview its drawing. `old` is what was on
  // screen before: a drawing of the very same source in the same theme is put
  // back as it is; otherwise one already made is used from the cache; and only
  // what is left is actually drawn, with the previous drawing in that place
  // standing in for it until then - but only within the same document, so a
  // newly opened one never shows another file's diagram, even for a moment,
  // and a copy made meanwhile cannot pick up that file's source. Each pass
  // claims the blocks it covers, so an older pass still drawing in the
  // background cannot put its out-of-date results over them. Resolves once
  // every drawing of this pass is up.
  function syncDiagrams(old, typing, standIns) {
    const pass = ++diagramPass;
    // A pass still waiting out the typing delay was for a preview that has
    // just been replaced; it has nothing left to do.
    if (diagramWait) {
      clearTimeout(diagramWait.timer);
      diagramWait.resolve();
      diagramWait = null;
    }
    if (!drawDiagrams) return Promise.resolve();
    const blocks = [];
    for (const code of fencedBlocks()) {
      if (codeLanguage(code) !== "mermaid") continue;
      const pre = code.parentNode;
      const src = code.textContent;
      pre.zmPass = pass;
      blocks.push({ pre: pre, src: src, tone: previewTone, key: previewTone + "\u0000" + src,
                    pass: pass, index: blocks.length });
    }
    if (!blocks.length) return Promise.resolve();
    const used = new Set();
    const pending = [];
    for (const b of blocks) {
      const same = old.find((el) => el.zmKey === b.key && !used.has(el));
      if (same) { used.add(same); showDrawing(b.pre, same, b.index); continue; }
      const hit = cachedDrawing(b.key);
      if (hit) { placeDrawing(b, hit); continue; }
      pending.push(b);
    }
    if (!pending.length) return Promise.resolve();
    if (standIns) {
      for (const b of pending) {
        const standIn = old.find((el) => el.zmIndex === b.index && !used.has(el));
        if (standIn) { used.add(standIn); showDrawing(b.pre, standIn, b.index); }
      }
    }
    return new Promise((resolve) => {
      const go = () => {
        if (diagramWait && diagramWait.resolve === resolve) diagramWait = null;
        diagramQueue = diagramQueue
          .then(() => drawPending(pending))
          .catch((e) => log("drawing diagrams failed: " + e))
          .then(resolve);
      };
      if (typing) diagramWait = { timer: setTimeout(go, DIAGRAM_TYPING_DELAY_MS), resolve: resolve };
      else go();
    });
  }

  async function drawPending(items) {
    const live = (b) => drawDiagrams && b.pre.isConnected && b.pre.zmPass === b.pass;
    if (diagramHold) await diagramHold.promise;
    if (!items.some(live)) return;
    let m = null;
    let unavailable = "";
    try { m = await loadMermaid(); }
    catch (e) {
      log("diagram library failed to load: " + e);
      unavailable = diagramError(e);
    }
    let placed = false;
    for (const b of items) {
      if (!live(b)) continue;
      let entry = cachedDrawing(b.key);
      if (!entry) {
        if (!m) entry = { error: unavailable };
        else {
          entry = await drawDiagram(m, b.src, b.tone);
          rememberDrawing(b.key, entry);
        }
      }
      if (!live(b)) continue;
      placeDrawing(b, entry);
      placed = true;
    }
    if (placed) {
      // The preview has changed height: a place being put back after Back or
      // Forward is applied again (see settlePreview).
      reading.dispatchEvent(new Event("zm-diagram"));
      // A block that was showing its source is a picture now (or the other way
      // round), which changes the text find searches.
      if (find.open && find.target === "preview") refreshFind({ keepIndex: true });
    }
  }

  // Go over the preview on screen again after a setting changed under it:
  // either switch, or the tone (`code` false: the code colours follow the tone
  // by themselves, so only the diagrams need doing).
  function refreshPreviewExtras(code) {
    if (lastRenderedHtml === null) return;   // a render error is on show, not a document
    // Find's marks sit inside the text being re-done; they go back on below.
    clearPreviewHighlights();
    if (code) { unhighlightCodeBlocks(); highlightCodeBlocks(); }
    const drawn = syncDiagrams(takeDrawings(), false);
    keepOutOfTabOrder(reading);
    hydration = Promise.all([hydration, drawn]);
    if (find.open && find.target === "preview") refreshFind({ keepIndex: true });
  }

  function scheduleRender() {
    // Every path that changes the document ends up here (typing, undo, replace,
    // a formatting shortcut), which makes this the one place the "this file is
    // empty" watermark has to be reconsidered from.
    updateEmptyHint();
    if (renderTimer) clearTimeout(renderTimer);
    // Nobody is looking at the preview in Text view: skip the whole render
    // pipeline (markdown -> bridge -> DOM) and catch up on the view switch.
    if (currentView === "text") { previewStale = true; return; }
    renderTimer = setTimeout(() => doRender(true), 120);
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  /* ---- Images in the preview ------------------------------------------- */
  // The page is handed to the webview as a string, so it has no base URL to
  // resolve `pictures/cat.png` against and could not read the file anyway.
  // Nim replaces every local image source with a token; this redeems the token
  // for the bytes. A token encodes the file's size and timestamp, so it only
  // changes when the picture does: a document that re-renders on every
  // keystroke fetches each image once, not once per keystroke.

  const imageCache = new Map(); // token -> {promise, bytes}
  const IMAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
  let imageCacheBytes = 0;
  // Self-test only, and always null in use: while set, every picture fetch
  // waits on it, so the test can look at a preview whose pictures have not
  // arrived yet - the case a restored scroll position has to survive.
  let imageHold = null;

  // Drop the least recently wanted pictures until the cache fits its budget.
  // Bounding by bytes rather than by count is what keeps a document of many
  // small images entirely cached (so typing in it re-fetches nothing) while a
  // handful of huge ones still cannot fill the heap.
  function evictImages() {
    while (imageCacheBytes > IMAGE_CACHE_MAX_BYTES && imageCache.size > 1) {
      const oldest = imageCache.keys().next().value;
      const entry = imageCache.get(oldest);
      imageCache.delete(oldest);
      imageCacheBytes -= entry.bytes;
    }
  }

  // Caching the promise rather than its result also collapses duplicates: the
  // same picture used twice in a document is fetched once.
  function imageFor(token) {
    const hit = imageCache.get(token);
    if (hit) {
      // Touch it, so eviction takes what nobody has looked at for longest.
      imageCache.delete(token);
      imageCache.set(token, hit);
      return hit.promise;
    }
    const entry = { promise: null, bytes: 0 };
    entry.promise = (async () => {
      let res;
      try {
        if (imageHold) await imageHold.promise;
        const r = await window.imageData(token);
        res = { uri: (r && r.uri) || "", error: (r && r.error) || "" };
      } catch (e) {
        log("imageData failed: " + e);
        res = { uri: "", error: "Image could not be read" };
      }
      // Never remember a failure: whatever went wrong may not be wrong next
      // time, and the token would otherwise pin the placeholder for the rest
      // of the session even after the file comes back.
      if (res.error) {
        if (imageCache.get(token) === entry) imageCache.delete(token);
        return res;
      }
      if (imageCache.get(token) === entry) {
        entry.bytes = res.uri.length;
        imageCacheBytes += entry.bytes;
        evictImages();
      }
      return res;
    })();
    imageCache.set(token, entry);
    return entry.promise;
  }

  // The placeholder drawing lives in Nim (it is what a missing image already
  // gets at render time); an empty token asks for it on its own.
  let placeholderUri = "";
  async function placeholder() {
    if (!placeholderUri) placeholderUri = (await imageFor("")).uri;
    return placeholderUri;
  }

  // An image the page fetched itself can still fail: no network, a dead URL, a
  // corrupt file. Give it the same placeholder a missing local file gets rather
  // than the engine's own broken-image glyph. `error` does not bubble, so this
  // listens in the capture phase.
  reading.addEventListener("error", (ev) => {
    const el = ev.target;
    if (!el || el.tagName !== "IMG" || el.hasAttribute("data-zm-missing")) return;
    const src = el.getAttribute("src") || "";
    // An inlined image carries its whole self in the src; naming it in the
    // tooltip would be a screenful of base64, so only a real URL is quoted.
    const shown = src.startsWith("data:") ? ""
      : (src.length > 80 ? src.slice(0, 77) + "..." : src);
    el.setAttribute("data-zm-missing",
      shown ? "Image could not be loaded: " + shown : "Image could not be displayed");
    if (!el.title) el.title = el.getAttribute("data-zm-missing");
    placeholder().then((uri) => { if (uri && el.isConnected) el.src = uri; });
  }, true);

  function applyImage(el, res) {
    if (res.error) {
      el.setAttribute("data-zm-missing", res.error);
      el.removeAttribute("data-zm-img");
    }
    if (res.uri) el.src = res.uri;
    else if (res.error) {
      // Nothing came back at all (the bridge call itself failed): still show
      // the placeholder rather than an empty frame.
      placeholder().then((uri) => {
        if (uri && el.isConnected && !el.getAttribute("src")) el.src = uri;
      });
    }
    // Hovering a placeholder should say why it is one, unless the document
    // gave the image a title of its own.
    if (!el.title && el.hasAttribute("data-zm-missing")) {
      el.title = el.getAttribute("data-zm-missing");
    }
  }

  // The hydration of the latest render. A render does not wait on it - the text
  // must appear (and the caret land) without waiting on a 9 MB photo - but the
  // self-test does, so it can assert on finished images.
  let hydration = Promise.resolve();

  // Give every image in the freshly rendered preview its source. Resolves once
  // they all have one (or an explanation instead).
  function hydrateImages() {
    const pending = [];
    for (const el of reading.querySelectorAll("img[data-zm-img], img[data-zm-missing]")) {
      const token = el.getAttribute("data-zm-img");
      if (!token) {
        applyImage(el, { uri: "", error: el.getAttribute("data-zm-missing") || "" });
        continue;
      }
      pending.push(imageFor(token).then((res) => {
        // The preview may have been rebuilt while the bytes were in flight.
        if (el.isConnected) applyImage(el, res);
      }));
    }
    return pending.length ? Promise.all(pending) : Promise.resolve();
  }

  /* ---- Following links in the preview ---------------------------------- */
  // A link must never be left to the engine: the page IS the application, so
  // letting it navigate would replace the whole UI with whatever was linked and
  // there would be no way back. Every click on a link is therefore swallowed
  // here and handed to Nim, which sends web addresses to the browser, pictures
  // and PDFs to the desktop, and markdown straight into the editor. #reading
  // survives every render, so one delegated handler covers every rendered link.

  // Raw HTML in a document is deliberately passed through unsanitized, so a
  // document can also carry a <form>. Submitting one would navigate the app
  // away exactly as a link would; stop that too. (An <iframe> in a document
  // still loads on its own - it does not take the window with it.)
  document.addEventListener("submit", (ev) => {
    ev.preventDefault();
    log("a form in the document was not submitted");
  }, true);

  // A link to a heading inside this same document: scroll to it rather than
  // going anywhere. Nim gives every heading an id built from its text.
  function gotoAnchor(fragment) {
    let id = fragment;
    try { id = decodeURIComponent(fragment); } catch (e) {}
    if (!id) { preview.scrollTop = 0; return true; }
    let target = null;
    // getElementById would search the whole page; the anchor must be in the
    // rendered document, and an id there may be any text at all.
    for (const el of reading.querySelectorAll("[id], a[name]")) {
      if (el.id === id || el.getAttribute("name") === id) { target = el; break; }
    }
    if (!target) return false;
    target.scrollIntoView({ block: "start", inline: "nearest" });
    return true;
  }

  // One document change at a time. Everything that hands the document to Nim
  // and puts what comes back in the window - a link, Back and Forward, Open, a
  // recent file, a drop, New, a refresh, a save - asks first and loads after,
  // with awaits in between, and Nim moves its chain the moment it is asked. Two
  // of them overlapping (Alt+Left held down, Back clicked twice) would each
  // start from a window the other was still changing: a place kept against the
  // wrong visit, one document's place put back on another, a save writing one
  // document's text under the next one's name. So they queue, each starting
  // only once the one before has finished - and reading the editor, the dirty
  // flag and the arrows only then, so it acts on what is really on show.
  let docQueue = Promise.resolve();
  function inDocQueue(task) {
    docQueue = docQueue.catch(() => {}).then(task);
    return docQueue;
  }

  function followLink(href) {
    return inDocQueue(async () => {
      try {
        const res = await window.openLink(dirty, editor.value, href);
        if (res && res.kind === "opened") {
          await loadIntoEditor(res.text, res.title, openedOpts(res));
        }
        if (res) applyNavState(res);
      } catch (e) { log("openLink failed: " + e); }
    });
  }

  // The browser's "open in new tab", which here is a window of its own. Nim
  // sorts the link exactly as it sorts a plain click - a web address or a
  // picture still goes to the desktop, a program is still refused - and only a
  // document this window would have opened itself goes to a new window
  // instead. Nothing here changes either way: not the document, not where it
  // is scrolled to, not the back and forward arrows. So there is nothing to
  // ask about unsaved changes, and nothing to apply from the answer.
  async function followLinkElsewhere(href) {
    try { await window.openLinkInNewWindow(href); }
    catch (e) { log("openLinkInNewWindow failed: " + e); }
  }

  // The link in the rendered document an event happened on, if any. Links in
  // an SVG count when they carry a plain href, as they do for a click.
  function linkAt(target) {
    if (!(target instanceof Element)) return null;
    const a = target.closest("a[href]");
    return a && reading.contains(a) ? a : null;
  }

  // Do what a link means. `elsewhere` is the middle button's version (and
  // Ctrl+click's): see followLinkElsewhere. A link to a heading in this same
  // document jumps there either way - a new window could only show this
  // document again, from the top.
  function activateLink(a, elsewhere) {
    const href = (a.getAttribute("href") || "").trim();
    if (!href) return;
    if (href.charAt(0) === "#") {
      if (!gotoAnchor(href.slice(1))) log("no heading matches " + href);
      return;
    }
    if (elsewhere) followLinkElsewhere(href);
    else followLink(href);
  }

  reading.addEventListener("click", (ev) => {
    const a = linkAt(ev.target);
    if (!a) return;
    ev.preventDefault();
    // Only the primary button follows a link from here. The middle button is
    // dealt with on its own press and release (with the autoscroll, below),
    // and an engine that reports a middle click as a click as well must not
    // get the document replaced on top of opening a new window. Ctrl+click is
    // the other browser habit for "somewhere else", so it does the same as the
    // middle button.
    if (ev.button !== 0) return;
    activateLink(a, ev.ctrlKey || ev.metaKey);
  });

  /* ---- Dirty / title --------------------------------------------------- */

  let baseTitle = "Untitled";

  function paintTitle() {
    // The whole path is on show, split so the file's own name can never be the
    // part that gets truncated away: the folders shrink, the name does not.
    const cut = Math.max(baseTitle.lastIndexOf("/"), baseTitle.lastIndexOf("\\"));
    const dir = cut > 0 ? baseTitle.slice(0, cut + 1) : "";
    const name = cut > 0 ? baseTitle.slice(cut + 1) : baseTitle;
    // One run of text, trimmed from the left when the toolbar runs out of room,
    // so what survives longest is the end of the path: the folder the file is in
    // and then its name. A narrow window can still eat into the name itself -
    // the whole path is on the window title and under the pointer either way.
    // The bdi keeps the path reading left to right inside a box whose direction
    // is flipped purely to move the ellipsis to the front.
    docTitle.innerHTML =
      (dirty ? '<span class="dirty">&#9679;</span>' : "") +
      '<span class="path"><bdi>' + escapeHtml(dir) +
      '<span class="name">' + escapeHtml(name) + "</span></bdi></span>";
    docTitle.title = baseTitle;
  }

  function setTitle(name, isDirty) {
    baseTitle = name || "Untitled";
    dirty = !!isDirty;
    paintTitle();
    // The window title carries the file name too, so a taskbar of ZMarkdown
    // windows says which document each one holds.
    try { if (window.setWindowTitle) window.setWindowTitle(baseTitle); } catch (e) {}
    updateEmptyHint();
  }

  function markDirty() {
    if (!dirty) {
      dirty = true;
      paintTitle();
    }
  }

  /* ---- Copying the path (right-click on the toolbar's path) ------------ */

  // One way to put text on the clipboard, for every copy the page offers. Nim
  // does it natively where it can; where it cannot, the engine's clipboard API
  // is tried, and then the old select-and-copy trick, which needs no permission.
  async function copyToClipboard(text) {
    try {
      const r = await window.copyText(text);
      if (r && r.ok) return true;
    } catch (e) {}
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) {
      return false;
    }
  }

  let pathMenuPaths = null;   // what the open menu's rows would copy

  function closePathMenu() {
    if (!pathMenu.classList.contains("open")) return;
    pathMenu.classList.remove("open");
    pathMenuPaths = null;
  }

  async function openPathMenu(x, y) {
    let paths = null;
    try { paths = await window.docPaths(); } catch (e) {}
    // Nothing open, nothing to copy: the menu stays away.
    if (!paths || !paths.absolute) return;
    pathMenuPaths = paths;
    closeMenu();
    pathMenu.classList.add("open");
    // Open at the pointer, but never off the edge of the window: the path sits
    // at the right-hand end of the toolbar, where a menu hung to the right of
    // the click would be mostly out of view.
    const w = pathMenu.offsetWidth, h = pathMenu.offsetHeight;
    const left = Math.max(4, Math.min(x, window.innerWidth - w - 4));
    const top = Math.max(4, Math.min(y, window.innerHeight - h - 4));
    pathMenu.style.left = left + "px";
    pathMenu.style.top = top + "px";
    // Focus the first row, so the keyboard works from the moment it opens:
    // the arrows walk the rows, Enter copies, Escape puts the menu away.
    const first = pathMenu.querySelector("button");
    if (first) first.focus();
  }

  docTitle.addEventListener("contextmenu", (ev) => {
    // Only the path itself has a menu; with no document open the engine's own
    // menu (or nothing) is as good an answer as any.
    if (!ev.target.closest(".path") || baseTitle === "Untitled") return;
    ev.preventDefault();
    ev.stopPropagation();
    openPathMenu(ev.clientX, ev.clientY);
  });

  pathMenu.addEventListener("click", async (ev) => {
    const b = ev.target.closest("button[data-copy]");
    if (!b) return;
    ev.stopPropagation();
    const which = b.getAttribute("data-copy");
    const text = pathMenuPaths ? (pathMenuPaths[which] || "") : "";
    closePathMenu();
    if (text) await copyToClipboard(text);
  });

  pathMenu.addEventListener("keydown", (ev) => {
    const rows = Array.from(pathMenu.querySelectorAll("button"));
    const at = rows.indexOf(document.activeElement);
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const step = ev.key === "ArrowDown" ? 1 : -1;
      rows[(at + step + rows.length) % rows.length].focus();
    } else if (isTabKey(ev)) {
      // The menu is modal in spirit: leaving it closes it.
      closePathMenu();
    }
  });

  // Any click outside the menu, or a right-click anywhere else, puts it away.
  document.addEventListener("mousedown", (ev) => {
    if (!pathMenu.contains(ev.target)) closePathMenu();
  });
  document.addEventListener("contextmenu", (ev) => {
    if (!pathMenu.contains(ev.target)) closePathMenu();
  });

  // Copying from the preview puts the document's own markup on the clipboard,
  // not the engine's rendering of it. Left to itself the engine serializes the
  // selection with every computed style written out inline - this page's
  // fonts, colours and code-box styling, some of it as stylesheet variables
  // that mean nothing anywhere else - and a rich editor on the receiving end
  // makes what it can of that. The clipboard gets the rendered HTML as the
  // document wrote it instead, with the ids, classes and tab stops this page
  // added for its own purposes taken off, so a heading pastes as a heading and
  // a list as a list in the receiving editor's own style; and the plain text of
  // it, for everything that only takes text.
  document.addEventListener("copy", (ev) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !ev.clipboardData) return;
    if (!preview.contains(sel.anchorNode) || !preview.contains(sel.focusNode)) return;
    const range = sel.getRangeAt(0);
    let fragment = range.cloneContents();
    // A range clones only what is inside it, so a selection within one code
    // block comes back as bare text. Wrap it in the elements it was selected
    // from, up to the preview itself, so the structure travels with it.
    let el = range.commonAncestorContainer;
    if (el.nodeType !== Node.ELEMENT_NODE) el = el.parentElement;
    while (el && el !== preview && preview.contains(el)) {
      const shell = el.cloneNode(false);
      shell.appendChild(fragment);
      fragment = shell;
      el = el.parentElement;
    }
    const box = document.createElement("div");
    box.appendChild(fragment);
    // Coloured code goes back to the plain text it was coloured from: the
    // colours are this page's reading aid, not part of the document.
    for (const code of box.querySelectorAll("[data-zm-hl]")) code.textContent = code.textContent;
    // A diagram, or any part of one, copies as the code block it was drawn
    // from - the document's own markup - and the hidden copy of that block
    // kept beside the drawing is dropped so it does not come along twice.
    let drew = false;
    // Only drawings this page made: see DRAWING_MARK.
    for (const d of box.querySelectorAll('.zm-diagram[data-zm-diagram][data-zm-mark="' +
                                         DRAWING_MARK + '"]')) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = d.getAttribute("data-zm-diagram");
      pre.appendChild(code);
      d.replaceWith(pre);
      drew = true;
    }
    for (const pre of box.querySelectorAll('pre[data-zm-drawn="' + DRAWING_MARK + '"]')) pre.remove();
    for (const node of box.querySelectorAll("*")) {
      node.removeAttribute("class");
      node.removeAttribute("id");
      node.removeAttribute("tabindex");
      for (const a of Array.from(node.attributes)) {
        if (a.name.startsWith("data-")) node.removeAttribute(a.name);
      }
    }
    // A code block names a monospace face outright: an editor that keeps
    // styles then shows it in one, rather than in whatever its page's default
    // for <pre> happens to be.
    for (const pre of box.querySelectorAll("pre")) {
      if (!pre.style.fontFamily) {
        pre.style.fontFamily =
          "ui-monospace, 'DejaVu Sans Mono', Menlo, Consolas, 'Liberation Mono', monospace";
      }
    }
    // The plain text is the selection's own, except across a diagram: the
    // engine's version of that is the drawing's labels, so the text is read
    // off the copy just built instead, which has the source there.
    let plain = sel.toString();
    if (drew) {
      box.style.cssText = "position:fixed;left:-100000px;top:0;";
      document.body.appendChild(box);
      plain = box.innerText;
      box.remove();
      box.removeAttribute("style");
    }
    ev.clipboardData.setData("text/html", box.innerHTML);
    ev.clipboardData.setData("text/plain", plain);
    ev.preventDefault();
  });

  // The engine's own right-click menu is only ever useful over something: text
  // being edited, a link or a picture, or a selection in the preview to copy.
  // Anywhere else it offers the page's navigation - Back, Forward, Stop,
  // Reload - which means nothing in a window that is one page set from memory
  // (Reload would leave it blank). On Linux the native side takes those items
  // out of every menu the engine builds, and shows nothing when nothing is
  // left, so the page stays out of it there: a debug build keeps its Inspect
  // Element that way. Elsewhere the page has to keep the engine's menu off
  // the blank spots itself.
  const TEXT_INPUT_TYPES = ["", "text", "search", "number", "url", "email", "tel", "password"];
  document.addEventListener("contextmenu", (ev) => {
    if (window.__zmNativeMenu || ev.defaultPrevented) return;
    const t = ev.target;
    if (!(t instanceof Element)) return;
    if (t.closest("textarea, [contenteditable]")) return;
    const input = t.closest("input");
    if (input && TEXT_INPUT_TYPES.includes(input.getAttribute("type") || "")) return;
    if (t.closest("a[href], img")) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && preview.contains(t)) return;
    ev.preventDefault();
  });
  window.addEventListener("blur", closePathMenu);
  window.addEventListener("resize", closePathMenu);

  /* ---- Session document history (the back and forward arrows) ---------- */

  // Nim answers a cancelled or failed open with just {opened:false} and no
  // history in it, which must leave the arrows exactly as they were.
  function applyNavState(state) {
    if (!state || typeof state.canBack !== "boolean") return;
    if (btnNavBack) btnNavBack.disabled = !state.canBack;
    if (btnNavFwd) btnNavFwd.disabled = !state.canForward;
  }

  async function refreshNavState() {
    try { applyNavState(await window.navState()); } catch (e) {}
  }

  function navigate(forward) {
    return inDocQueue(async () => {
      // Checked when this step's turn comes, not when it was asked for: the
      // steps queued ahead of it may have reached the end of the chain.
      const btn = forward ? btnNavFwd : btnNavBack;
      if (btn && btn.disabled) return;
      try {
        const res = await (forward ? window.navForward(dirty, editor.value)
                                   : window.navBack(dirty, editor.value));
        if (res && res.opened) await loadIntoEditor(res.text, res.title, openedOpts(res));
        applyNavState(res && res.opened ? res : await window.navState());
      } catch (e) { log("history navigation failed: " + e); }
    });
  }

  if (btnNavBack) btnNavBack.addEventListener("click", () => navigate(false));
  if (btnNavFwd) btnNavFwd.addEventListener("click", () => navigate(true));

  /* ---- Where you were in each document --------------------------------- */
  // Back and Forward put you back where you were, the way a browser does: each
  // visit in the chain keeps its own place. Nim gives every visit an id that is
  // never handed out twice (`entry`, on every answer that carries the arrows),
  // and the place is kept here against that id rather than against the file,
  // because the same file visited twice is two visits with a place each. A
  // fresh open is always a fresh id with nothing kept for it, so a link, Open,
  // or a recent file still starts at the top; only stepping back or forward
  // onto a visit already made finds a place waiting.

  const places = new Map();   // entry id -> {previewScroll, editorScroll, selStart, selEnd}
  const PLACES_MAX = 400;     // the chain itself keeps 200 visits; room for them all
  let shownEntry = null;      // the visit on show; null when what is on show is
                              // not one (a new document, dropped content)

  function entryOf(res) {
    return res && typeof res.entry === "number" && res.entry > 0 ? res.entry : null;
  }

  // What a document Nim has just opened is loaded with: the view it is read in,
  // and which visit in the chain it is.
  function openedOpts(res) {
    return { view: res.view, entry: entryOf(res) };
  }

  // A place in the preview that is being put back but may not have been
  // reached yet: {target, lastSet}, where it is meant to be and where the
  // preview actually ended up the last time it was put there. See previewPlace.
  let pendingPlace = null;

  // Where the preview is, for keeping. Normally that is simply its scroll
  // position. But a place being put back is cut short until the pictures above
  // it arrive (see settlePreview), and leaving before then - a second Back in
  // quick succession - must keep the place it was on its way to, not the
  // cut-short one, or every quick pass through a document would ratchet its
  // place up towards the top. Once the reader has moved the page themselves,
  // where they moved it to is the place.
  function previewPlace() {
    const at = preview.scrollTop;
    const p = pendingPlace;
    return p && Math.abs(at - p.lastSet) <= 1 ? p.target : at;
  }

  // Keep the place of the document on show against its visit, just before
  // something else replaces it. A pane the current view hides has no scroll
  // position to read (it reads as the top), so none is kept for it rather than
  // a wrong one. Kept newest last, so the oldest go first past the bound.
  function rememberPlace() {
    if (shownEntry === null) return;
    places.delete(shownEntry);
    places.set(shownEntry, {
      previewScroll: currentView === "text" ? null : previewPlace(),
      editorScroll: currentView === "preview" ? null : editor.scrollTop,
      selStart: editor.selectionStart,
      selEnd: editor.selectionEnd,
    });
    while (places.size > PLACES_MAX) places.delete(places.keys().next().value);
  }

  // The document on show has become a different visit without being replaced:
  // a Save As in a refresh's prompt put it in the chain under its new name. Its
  // place so far stays with the visit it is leaving, and is kept against the
  // new one from now on.
  function adoptVisit(entry) {
    if (entry === null || entry === shownEntry) return;
    rememberPlace();
    shownEntry = entry;
  }

  // A place in the preview is put back the moment the document is on screen,
  // but a preview with pictures in it has not finished growing by then: each
  // picture gets its bytes from Nim after the render (and an http one from the
  // network), and takes up no room until it has loaded. Meanwhile a place far
  // down the document is cut short at the bottom of what has loaded so far,
  // and an engine that anchors the scroll to the content in view (the one
  // behind WebView2 does) moves it as pictures above it arrive. So the place
  // is applied again each time a picture finishes, for a few seconds - and the
  // moment the reader scrolls, clicks, or presses a key, that stops, so it
  // never drags the page away from someone who has already started reading.
  const SETTLE_MS = 4000;
  const TAKEOVER_EVENTS = ["wheel", "mousedown", "keydown", "touchstart"];
  let settling = null;   // {target, stop} of a restore still being kept in place

  function stopSettling() {
    if (settling) settling.stop();
  }

  function settlePreview(target, hydrated) {
    stopSettling();
    let done = false;
    const pending = { target: target, lastSet: preview.scrollTop };
    pendingPlace = pending;
    const apply = () => {
      if (done) return;
      preview.scrollTop = target;
      pending.lastSet = preview.scrollTop;
    };
    const onPicture = (ev) => {
      if (ev.target && ev.target.tagName === "IMG") apply();
    };
    // Diagrams are drawn after the document is on screen, and each one that
    // arrives changes the height above the place just like a picture does.
    const onDiagram = () => apply();
    const me = {
      target: target,
      stop: () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const t of TAKEOVER_EVENTS) window.removeEventListener(t, me.stop, true);
        reading.removeEventListener("load", onPicture, true);
        reading.removeEventListener("error", onPicture, true);
        reading.removeEventListener("zm-diagram", onDiagram);
        if (settling === me) settling = null;
        // Reached: from here on the preview's own position is the place. Not
        // reached (the reader took over, or time ran out first): previewPlace
        // still answers with the target until the page is actually moved.
        if (pendingPlace === pending && Math.abs(preview.scrollTop - target) <= 1) {
          pendingPlace = null;
        }
      },
    };
    settling = me;
    const timer = setTimeout(me.stop, SETTLE_MS);
    for (const t of TAKEOVER_EVENTS) {
      window.addEventListener(t, me.stop, { capture: true, passive: true });
    }
    // load and error do not bubble, so the preview hears them in the capture
    // phase: one listener for every picture, including a placeholder that
    // replaces one that failed.
    reading.addEventListener("load", onPicture, true);
    reading.addEventListener("error", onPicture, true);
    reading.addEventListener("zm-diagram", onDiagram);
    hydrated.then(() => {
      if (done) return;
      apply();   // every picture has its source, and every diagram is drawn
      // Nothing left to load: the document is as tall as it is going to get.
      if (Array.from(reading.querySelectorAll("img")).every((el) => el.complete)) me.stop();
    });
  }

  /* ---- "This file is empty" watermark ---------------------------------- */
  // Only in Preview-only view: in Split the editor is right there, so a blank
  // pane says nothing surprising and the advice would be wrong.

  function updateEmptyHint() {
    if (!emptyHint) return;
    // Testing for a non-space character stops at the first one, where trim()
    // would copy the whole document - and this runs on every keystroke.
    const blank = !/\S/.test(editor.value);
    emptyHint.hidden = !(currentView === "preview" && blank);
  }

  if (emptyHint) {
    emptyHint.addEventListener("click", () => {
      setView("text");
      editor.focus();
    });
  }

  /* ---- Editing shortcuts ----------------------------------------------- */

  // Edits queue behind one another. Each one reads the editor, hands the text to
  // Nim, and writes the answer back; two of them in flight at once would both
  // start from the same text and the second would throw away the first. That is
  // no risk for a Ctrl+B, but Tab is a typing key and repeats when held.
  let editQueue = Promise.resolve();

  function runEdit(kind) {
    editQueue = editQueue.catch(() => {}).then(() => applyEditNow(kind));
    return editQueue;
  }

  async function applyEditNow(kind) {
    // Capture the text and selection synchronously, before any await, so nothing
    // can shift them in the async gap.
    const text = editor.value;
    const s = editor.selectionStart;
    const e = editor.selectionEnd;
    await commitHistory(); // flush any pending typing so it is its own undo step
    try {
      const res = await window.applyEdit(kind, text, s, e, indentKind, tabWidth);
      editor.value = res.text;
      editor.selectionStart = res.selStart;
      editor.selectionEnd = res.selEnd;
      editor.focus();
      markDirty();
      scheduleRender();
      findTextReplaced(); // the markup shifted every offset after it
      await commitHistory(); // record the inserted markup as one undo step
    } catch (err) {
      log("edit " + kind + " failed: " + err);
    }
  }

  /* ---- Indentation ----------------------------------------------------- */
  // The toolbar button says what Tab will put in, and flips it for the document
  // in front of you. The setting behind it (and the width) live in Settings; a
  // flip here is for this document only and is not written anywhere.

  const btnIndent = $("btn-indent");

  function applyTabWidth() {
    // The editor and the highlight layer behind it must draw a tab at exactly
    // the same width or every search mark would sit off to one side of its word.
    document.documentElement.style.setProperty("--tab-size", String(tabWidth));
    syncHighlightMetrics();
  }

  function paintIndentToggle() {
    if (!btnIndent) return;
    const spaces = indentKind === "space";
    btnIndent.textContent = spaces ? "Spaces" : "Tabs";
    btnIndent.setAttribute("aria-pressed", spaces ? "true" : "false");
    btnIndent.title = spaces
      ? "Tab inserts " + tabWidth + " spaces (click for a tab)"
      : "Tab inserts a tab (click for spaces)";
  }

  // Work out what this document indents with. Nim does the scanning, so there is
  // one answer to "what does this file use" and the tests can drive it directly.
  async function refreshIndent(text) {
    try {
      const st = await window.indentState(
        typeof text === "string" ? text : editor.value, indentPref, tabWidth);
      if (st) {
        if (typeof st.pref === "string") indentPref = st.pref;
        if (typeof st.kind === "string") indentKind = st.kind;
        if (typeof st.width === "number") { tabWidth = st.width; applyTabWidth(); }
      }
    } catch (e) { log("indentState failed: " + e); }
    paintIndentToggle();
  }

  if (btnIndent) btnIndent.addEventListener("click", () => {
    indentKind = indentKind === "space" ? "tab" : "space";
    paintIndentToggle();
    editor.focus();
  });

  /* ---- Undo / redo ----------------------------------------------------- */
  // History lives in Nim (bounded by memory, not step count). JS captures
  // snapshots of the editor text and applies what undo/redo hand back.

  function updateHistoryButtons(state) {
    if (!state) return;
    if (btnUndo) btnUndo.disabled = !state.canUndo;
    if (btnRedo) btnRedo.disabled = !state.canRedo;
  }

  async function commitHistory() {
    if (historyTimer) { clearTimeout(historyTimer); historyTimer = null; }
    const text = editor.value;
    if (text === lastCommitted) return; // nothing new since the last commit
    lastCommitted = text;
    try {
      updateHistoryButtons(
        await window.historyRecord(text, editor.selectionStart, editor.selectionEnd));
    } catch (e) { log("historyRecord failed: " + e); }
  }

  function scheduleCommit() {
    if (historyTimer) clearTimeout(historyTimer);
    historyTimer = setTimeout(commitHistory, 400);
  }

  async function resetHistory(text) {
    lastCommitted = text;
    try {
      updateHistoryButtons(await window.historyReset(text));
    } catch (e) { log("historyReset failed: " + e); }
  }

  function applySnapshot(snap) {
    editor.value = snap.text;
    const n = snap.text.length;
    editor.selectionStart = Math.max(0, Math.min(n, snap.selStart | 0));
    editor.selectionEnd = Math.max(0, Math.min(n, snap.selEnd | 0));
    lastCommitted = snap.text; // this is now the current state; no pending commit
    markDirty();
    scheduleRender();
    editor.focus();
    updateHistoryButtons(snap);
    findTextReplaced();
  }

  async function doUndo() {
    await commitHistory(); // flush pending typing so it can be undone too
    try {
      const r = await window.historyUndo();
      if (r && r.ok) applySnapshot(r); else updateHistoryButtons(r);
    } catch (e) { log("undo failed: " + e); }
  }

  async function doRedo() {
    try {
      const r = await window.historyRedo();
      if (r && r.ok) applySnapshot(r); else updateHistoryButtons(r);
    } catch (e) { log("redo failed: " + e); }
  }

  /* ---- Find and replace ------------------------------------------------ */
  // The matching itself is Nim's (core/search): it returns UTF-16 code unit
  // offsets, which is exactly what the textarea's selection API speaks, so the
  // results can be used verbatim. This side decides WHAT to search — the
  // markdown source normally, the rendered text when Preview is all you can
  // see — then paints the matches and moves the selection.

  const find = {
    open: false,
    replaceShown: false,
    matchCase: false,
    wholeWord: false,
    target: "editor",   // "editor" (markdown source) | "preview" (rendered text)
    matches: [],        // [[start, stop], ...], UTF-16 offsets into the target
    total: 0,           // true match count, which can exceed matches.length
    capped: false,      // more matches exist than were returned
    index: -1,          // the current match, -1 when there is none
    token: 0,           // discards results of superseded searches
    timer: null,
    pending: null,      // opts of the debounced refresh, so it can be flushed
  };

  function findTargetForView(view) {
    // Preview-only hides the editor, so search what the reader can actually
    // see. Text and Split both show the source, which is what replace needs.
    return view === "preview" ? "preview" : "editor";
  }

  /* -- The editor's highlight layer -- */

  // The mirror only has to agree with the textarea on where characters land,
  // which means matching its wrap width exactly (clientWidth excludes the
  // scrollbar) and following its scroll offset.
  function syncHighlightMetrics() {
    if (!hlInner) return;
    hlInner.style.width = editor.clientWidth + "px";
    hlInner.style.transform =
      "translate(" + -editor.scrollLeft + "px, " + -editor.scrollTop + "px)";
  }

  function clearEditorHighlights() {
    if (hlInner) hlInner.textContent = "";
  }

  function renderEditorHighlights() {
    if (!hlInner) return;
    if (!find.matches.length) { clearEditorHighlights(); return; }
    const text = editor.value;
    let html = "";
    let pos = 0;
    for (let i = 0; i < find.matches.length; i++) {
      const s = find.matches[i][0], e = find.matches[i][1];
      if (s < pos || e > text.length) continue; // stale offsets: skip, never slice wrongly
      html += escapeHtml(text.slice(pos, s)) +
        (i === find.index ? '<mark class="current">' : "<mark>") +
        escapeHtml(text.slice(s, e)) + "</mark>";
      pos = e;
    }
    // The trailing zero-width space keeps a final empty line from collapsing,
    // so the mirror stays exactly as tall as the textarea's content.
    hlInner.innerHTML = html + escapeHtml(text.slice(pos)) + "​";
    syncHighlightMetrics();
  }

  function scrollEditorToCurrent() {
    const mark = hlInner && hlInner.querySelector("mark.current");
    if (!mark) return;
    // offsetTop ignores the layer's transform, so it is the match's position in
    // the unscrolled text — exactly the scrollTop that puts it at the top.
    const top = mark.offsetTop;
    const height = mark.offsetHeight;
    const view = editor.clientHeight;
    if (top < editor.scrollTop || top + height > editor.scrollTop + view) {
      editor.scrollTop = Math.max(0, top - (view - height) / 2);
    }
    syncHighlightMetrics();
  }

  /* -- The preview's highlight marks -- */

  // Every text node under #reading, with where each one starts in the
  // concatenated text. JS string offsets are UTF-16, so they line up with what
  // Nim returns without conversion.
  function previewTextMap() {
    // Markdown may carry raw HTML through, so skip the text inside elements
    // that render nothing: matching there would count invisible hits.
    // A drawn diagram is a picture, not text, and the source block it was drawn
    // from is out of sight; neither is searched. Asked once up front, so a
    // document without diagrams pays nothing per text node for it.
    const drawings = !!reading.querySelector("pre[data-zm-drawn]");
    const walker = document.createTreeWalker(reading, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const parent = n.parentNode;
        const tag = parent && parent.nodeName;
        if (tag === "SCRIPT" || tag === "STYLE") return NodeFilter.FILTER_REJECT;
        if (drawings && parent.closest(".zm-diagram, pre[data-zm-drawn]")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let text = "";
    let node;
    while ((node = walker.nextNode())) {
      nodes.push({ node: node, start: text.length });
      text += node.nodeValue;
    }
    return { text: text, nodes: nodes };
  }

  function clearPreviewHighlights() {
    const marks = reading.querySelectorAll("mark.zm-hit");
    if (!marks.length) return;
    for (const m of marks) {
      const parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
    }
    reading.normalize(); // stitch the split text nodes back together
  }

  function applyPreviewHighlights() {
    clearPreviewHighlights();
    if (!find.matches.length) return;
    const map = previewTextMap();
    // Walk nodes and matches together (both are in document order) and collect
    // the piece of each match that falls inside each node. A match spanning an
    // element boundary simply becomes one mark per node it crosses.
    const perNode = new Map();
    let mi = 0;
    for (const entry of map.nodes) {
      const nStart = entry.start;
      const nEnd = nStart + entry.node.nodeValue.length;
      while (mi < find.matches.length && find.matches[mi][1] <= nStart) mi++;
      for (let k = mi; k < find.matches.length && find.matches[k][0] < nEnd; k++) {
        const s = Math.max(find.matches[k][0], nStart) - nStart;
        const e = Math.min(find.matches[k][1], nEnd) - nStart;
        if (e <= s) continue;
        if (!perNode.has(entry.node)) perNode.set(entry.node, []);
        perNode.get(entry.node).push({ s: s, e: e, cur: k === find.index });
      }
    }
    for (const [node, segs] of perNode) {
      const value = node.nodeValue;
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const seg of segs) {
        if (seg.s > pos) frag.appendChild(document.createTextNode(value.slice(pos, seg.s)));
        const mark = document.createElement("mark");
        mark.className = seg.cur ? "zm-hit current" : "zm-hit";
        mark.textContent = value.slice(seg.s, seg.e);
        frag.appendChild(mark);
        pos = seg.e;
      }
      if (pos < value.length) frag.appendChild(document.createTextNode(value.slice(pos)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    }
    const current = reading.querySelector("mark.zm-hit.current");
    if (current) current.scrollIntoView({ block: "center", inline: "nearest" });
  }

  /* -- Painting, selection, and the bar's own state -- */

  function paintMatches() {
    if (find.target === "editor") {
      clearPreviewHighlights();
      renderEditorHighlights();
    } else {
      clearEditorHighlights();
      applyPreviewHighlights();
    }
  }

  function selectCurrentMatch() {
    if (find.index < 0 || find.index >= find.matches.length) return;
    if (find.target !== "editor") return; // the preview scrolls its mark instead
    const m = find.matches[find.index];
    try { editor.setSelectionRange(m[0], m[1]); } catch (e) {}
    scrollEditorToCurrent();
  }

  function updateFindUi() {
    const query = findInput.value;
    const n = find.matches.length;
    findField.classList.toggle("none", query.length > 0 && find.total === 0);
    if (!query.length) findCount.textContent = "";
    else if (find.total === 0) findCount.textContent = "No results";
    else findCount.textContent = (find.index + 1) + " / " + find.total;
    findCount.title = find.capped
      ? "Only the first " + n + " of " + find.total + " matches are highlighted."
      : "";
    btnFindPrev.disabled = n === 0;
    btnFindNext.disabled = n === 0;
    const canReplace = find.target === "editor";
    replaceInput.disabled = !canReplace;
    btnReplaceOne.disabled = !canReplace || n === 0;
    btnReplaceAll.disabled = !canReplace || n === 0;
    findNote.textContent = canReplace
      ? (find.capped ? "First " + n + " matches shown" : "")
      : "Searching the rendered text";
  }

  async function refreshFind(opts) {
    opts = opts || {};
    const query = findInput.value;
    const token = ++find.token;
    if (!find.open || !query.length) {
      find.matches = []; find.total = 0; find.capped = false; find.index = -1;
      clearEditorHighlights();
      clearPreviewHighlights();
      updateFindUi();
      return;
    }
    const haystack = find.target === "preview" ? previewTextMap().text : editor.value;
    let res = null;
    try {
      res = await window.searchFind(haystack, query, find.matchCase, find.wholeWord);
    } catch (e) {
      log("searchFind failed: " + e);
    }
    // A later search (or a close) overtook this one: drop the stale answer.
    if (token !== find.token || !find.open) return;
    const flat = (res && res.offsets) || [];
    const matches = [];
    for (let i = 0; i + 1 < flat.length; i += 2) matches.push([flat[i], flat[i + 1]]);
    find.matches = matches;
    find.total = (res && res.total) || 0;
    find.capped = !!(res && res.capped);
    if (!matches.length) {
      find.index = -1;
    } else if (opts.keepIndex && find.index >= 0) {
      find.index = Math.min(find.index, matches.length - 1);
    } else {
      // Start from where the user is: the first match at or after the caret,
      // wrapping to the top when there is none below it.
      const anchor = typeof opts.anchor === "number" ? opts.anchor
        : (find.target === "editor"
            ? Math.min(editor.selectionStart, editor.selectionEnd) : 0);
      let i = -1;
      for (let k = 0; k < matches.length; k++) {
        if (matches[k][0] >= anchor) { i = k; break; }
      }
      find.index = i < 0 ? 0 : i;
    }
    paintMatches();
    if (opts.select !== false) selectCurrentMatch();
    updateFindUi();
  }

  function findState() {
    return {
      open: find.open,
      target: find.target,
      total: find.total,
      shown: find.matches.length,
      index: find.index,
      capped: find.capped,
      count: findCount.textContent,
      editorMarks: hlInner ? hlInner.querySelectorAll("mark").length : 0,
      previewMarks: reading.querySelectorAll("mark.zm-hit").length,
      // What the preview actually marked: proves the rendered text was searched
      // with rendered offsets, not the source's.
      previewMarkText: (function () {
        const m = reading.querySelector("mark.zm-hit.current");
        return m ? m.textContent : "";
      })(),
      selStart: editor.selectionStart,
      selEnd: editor.selectionEnd,
      selected: editor.value.slice(editor.selectionStart, editor.selectionEnd),
      text: editor.value,
    };
  }

  function scheduleFindRefresh(opts) {
    if (find.timer) clearTimeout(find.timer);
    find.pending = opts;
    find.timer = setTimeout(() => { find.timer = null; refreshFind(find.pending); }, 90);
  }

  // Run a debounced refresh right now. Pressing Enter straight after typing
  // must step through the matches of what was just typed, not the previous
  // query's list.
  function flushFindRefresh() {
    if (!find.timer) return Promise.resolve();
    clearTimeout(find.timer);
    find.timer = null;
    return refreshFind(find.pending);
  }

  function gotoMatch(delta) {
    const n = find.matches.length;
    if (!n) return;
    find.index = ((find.index + delta) % n + n) % n;
    paintMatches();
    selectCurrentMatch();
    updateFindUi();
  }

  function showReplaceRow(on) {
    find.replaceShown = on;
    findReplaceRow.hidden = !on;
    btnFindExpand.setAttribute("aria-expanded", on ? "true" : "false");
    syncHighlightMetrics();
  }

  function openFind(withReplace) {
    // Replace edits the source, which Preview-only does not show: move to Split
    // so there is something to replace in. Not persisted: the view a document
    // opens in is the one the user last picked, and this was the app's doing,
    // not theirs.
    if (withReplace && currentView === "preview") setView("split", false);
    const wasOpen = find.open;
    find.open = true;
    findBar.hidden = false;
    find.target = findTargetForView(currentView);
    if (withReplace) showReplaceRow(true);
    // Bring the controls in line with the target NOW, not after the search
    // round trip: a disabled input cannot take focus, so the replace box would
    // otherwise stay unfocusable and the replacement text would land in the
    // find box instead.
    updateFindUi();
    // Seed from the editor selection, the way every editor does — but only on
    // a fresh open. Re-opening would otherwise overwrite the query being typed
    // with the match this controller itself selected.
    if (!wasOpen && find.target === "editor") {
      const sel = editor.value.slice(editor.selectionStart, editor.selectionEnd);
      if (sel.length > 0 && sel.length <= 200 && sel.indexOf("\n") < 0) {
        findInput.value = sel;
      }
    }
    // Ctrl+H with something already in the find box means "I know what I am
    // looking for, let me type what it becomes": focus the replacement instead.
    const focusEl = withReplace && findInput.value.length > 0 ? replaceInput : findInput;
    focusEl.focus();
    focusEl.select();
    syncHighlightMetrics();
    return refreshFind();
  }

  function closeFind() {
    if (!find.open) return;
    find.open = false;
    find.token++; // any search still in flight must not repaint after this
    findBar.hidden = true;
    find.matches = []; find.total = 0; find.capped = false; find.index = -1;
    clearEditorHighlights();
    clearPreviewHighlights();
    if (currentView !== "preview") editor.focus();
  }

  // The document was replaced wholesale (undo, redo, a file opened, New) rather
  // than typed into, so no input event fired: the matches must be recomputed or
  // the highlight layer would keep painting the old text's offsets.
  // Repaint only: the caller (undo, a freshly opened file, a formatting
  // shortcut) has just placed the caret deliberately, so the selection is left
  // exactly where it put it.
  function findTextReplaced() {
    if (find.open && find.target === "editor") {
      refreshFind({ keepIndex: true, select: false });
    }
  }

  function onFindViewChanged(docReplaced) {
    if (!find.open) return;
    const target = findTargetForView(currentView);
    if (target !== find.target) {
      // Leave no marks behind in the pane we are no longer searching.
      if (target === "editor") clearPreviewHighlights(); else clearEditorHighlights();
      find.target = target;
      updateFindUi(); // enable/disable the replace controls for the new target
    }
    syncHighlightMetrics();
    refreshFind({ keepIndex: true, select: !docReplaced });
  }

  async function doReplaceOne() {
    if (find.target !== "editor" || !findInput.value.length) return;
    // Capture before any await, as runEdit does, so nothing shifts underneath.
    const text = editor.value;
    const s = editor.selectionStart;
    const e = editor.selectionEnd;
    await commitHistory(); // pending typing becomes its own undo step
    let res = null;
    try {
      res = await window.searchReplace(text, findInput.value, replaceInput.value,
                                       find.matchCase, find.wholeWord, s, e);
    } catch (err) {
      log("searchReplace failed: " + err);
      return;
    }
    if (res && res.replaced) {
      editor.value = res.text;
      editor.selectionStart = res.selStart;
      editor.selectionEnd = res.selEnd;
      markDirty();
      scheduleRender();
      await commitHistory(); // the replacement is one undo step
      await refreshFind({ anchor: res.selStart });
    } else {
      // The selection was not on a match: move to one, so pressing Replace
      // again does the obvious thing.
      await refreshFind({ keepIndex: true });
    }
  }

  async function doReplaceAll() {
    if (find.target !== "editor" || !findInput.value.length) return;
    const text = editor.value;
    await commitHistory();
    let res = null;
    try {
      res = await window.searchReplaceAll(text, findInput.value, replaceInput.value,
                                          find.matchCase, find.wholeWord);
    } catch (err) {
      log("searchReplaceAll failed: " + err);
      return;
    }
    if (!res || !res.replaced) return;
    editor.value = res.text;
    editor.selectionStart = res.selStart;
    editor.selectionEnd = res.selEnd;
    markDirty();
    scheduleRender();
    await commitHistory(); // every replacement together is a single undo step
    log("replaced " + res.replaced + " occurrence(s)");
    await refreshFind({ anchor: res.selStart });
  }

  /* -- Wiring -- */

  editor.addEventListener("scroll", syncHighlightMetrics);
  window.addEventListener("resize", syncHighlightMetrics);
  if (window.ResizeObserver) {
    // The editor resizes when the divider moves, the window changes, or this
    // very bar opens; the mirror's wrap width has to follow.
    new ResizeObserver(() => {
      syncHighlightMetrics();
      if (find.open && find.target === "editor") scrollEditorToCurrent();
    }).observe(editor);
  }

  $("btn-find").addEventListener("click", () => openFind(false));
  btnFindClose.addEventListener("click", closeFind);
  btnFindNext.addEventListener("click", () => gotoMatch(1));
  btnFindPrev.addEventListener("click", () => gotoMatch(-1));
  btnFindExpand.addEventListener("click", () => showReplaceRow(!find.replaceShown));
  btnReplaceOne.addEventListener("click", doReplaceOne);
  btnReplaceAll.addEventListener("click", doReplaceAll);

  btnFindCase.addEventListener("click", () => {
    find.matchCase = !find.matchCase;
    btnFindCase.setAttribute("aria-pressed", find.matchCase ? "true" : "false");
    refreshFind();
  });
  btnFindWord.addEventListener("click", () => {
    find.wholeWord = !find.wholeWord;
    btnFindWord.setAttribute("aria-pressed", find.wholeWord ? "true" : "false");
    refreshFind();
  });

  findInput.addEventListener("input", () => scheduleFindRefresh());
  findInput.addEventListener("keydown", async (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    await flushFindRefresh();
    gotoMatch(ev.shiftKey ? -1 : 1);
  });
  replaceInput.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    if (ev.ctrlKey || ev.metaKey) doReplaceAll(); else doReplaceOne();
  });

  /* ---- View modes ------------------------------------------------------ */

  // `docReplaced` says the document itself is changing under this switch, so
  // the find bar must repaint its matches without moving the selection: the
  // caller has just placed the caret at the top of the new document, and the
  // ordinary "keep your place" behavior would drag it onto a match instead.
  function setView(view, persist, docReplaced) {
    currentView = view;
    app.setAttribute("data-view", view);
    for (const b of document.querySelectorAll(".viewmodes button")) {
      b.classList.toggle("active", b.getAttribute("data-view") === view);
    }
    if (view === "split") applyRatio();
    // In Text/Preview the per-view CSS controls the panes, so clear the inline
    // flex that split mode set (otherwise a collapsed editor stays collapsed).
    else { editorPane.style.flex = ""; previewPane.style.flex = ""; }
    // Catch up on renders skipped while the preview was hidden.
    if (view !== "text" && previewStale) doRender();
    // Which pane the find bar searches follows the view.
    onFindViewChanged(docReplaced);
    updateEmptyHint();
    if (persist !== false) persist_state();
  }

  /* ---- Divider --------------------------------------------------------- */

  function applyRatio() {
    // splitRatio is the fraction of width given to the editor (left) pane.
    const r = Math.max(0, Math.min(1, splitRatio));
    editorPane.style.flex = "0 0 " + (r * 100) + "%";
    previewPane.style.flex = "1 1 0";
  }

  function ratioFromClientX(clientX) {
    const rect = panes.getBoundingClientRect();
    const w = rect.width;
    if (w <= 0) return splitRatio;
    let r = (clientX - rect.left) / w;
    return Math.max(0, Math.min(1, r));
  }

  let dragging = false;

  function startDrag(clientX) {
    dragging = true;
    app.classList.add("resizing");
    divider.classList.add("dragging");
  }
  function moveDrag(clientX) {
    if (!dragging) return;
    splitRatio = ratioFromClientX(clientX);
    applyRatio();
  }
  function endDrag() {
    if (!dragging) return;
    dragging = false;
    app.classList.remove("resizing");
    divider.classList.remove("dragging");
    persist_state();
  }

  divider.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    divider.setPointerCapture(ev.pointerId);
    startDrag(ev.clientX);
  });
  divider.addEventListener("pointermove", (ev) => moveDrag(ev.clientX));
  divider.addEventListener("pointerup", (ev) => {
    try { divider.releasePointerCapture(ev.pointerId); } catch (e) {}
    endDrag();
  });
  divider.addEventListener("pointercancel", endDrag);

  // Keyboard resize for accessibility.
  divider.addEventListener("keydown", (ev) => {
    let step = 0;
    if (ev.key === "ArrowLeft") step = -0.02;
    else if (ev.key === "ArrowRight") step = 0.02;
    else if (ev.key === "Home") { splitRatio = 0; }
    else if (ev.key === "End") { splitRatio = 1; }
    else return;
    ev.preventDefault();
    if (step) splitRatio = Math.max(0, Math.min(1, splitRatio + step));
    applyRatio();
    persist_state();
  });

  /* ---- State persistence ----------------------------------------------- */

  function persist_state() {
    try {
      if (window.persistState) window.persistState(currentView, splitRatio);
    } catch (e) {}
  }

  /* ---- File menu ------------------------------------------------------- */

  function openMenu() {
    closePathMenu();
    fileMenu.classList.add("open");
    btnFile.setAttribute("aria-expanded", "true");
    // Draw the list we already know about first, so the menu opens at its full
    // height rather than growing under the pointer when the answer comes back.
    if (recentCache) paintRecent(recentCache);
    refreshRecentMenu();
  }
  function closeMenu() {
    fileMenu.classList.remove("open");
    btnFile.setAttribute("aria-expanded", "false");
    closeRecentSubmenu();
    setHoveredRecent(null);
  }
  function toggleMenu() {
    if (fileMenu.classList.contains("open")) closeMenu(); else openMenu();
  }

  btnFile.addEventListener("click", (ev) => { ev.stopPropagation(); toggleMenu(); });
  document.addEventListener("click", (ev) => {
    if (!fileMenu.contains(ev.target) && ev.target !== btnFile) closeMenu();
  });

  fileMenu.addEventListener("click", async (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    // "More recent files" only opens the panel beside it; it is not a command.
    // Hovering already shows it, so clicking pins it there.
    if (b === $("recent-more")) {
      ev.stopPropagation();
      submenuPinned = !submenuPinned;
      showRecentSubmenu(submenuPinned);
      return;
    }
    const recentPath = b.getAttribute("data-recent");
    if (recentPath) {
      closeMenu();
      await openRecent(recentPath);
      return;
    }
    const action = b.getAttribute("data-action");
    if (!action) return;
    closeMenu();
    await doFileAction(action);
  });

  /* ---- Recently opened files ------------------------------------------- */
  // The list itself lives in Nim (it is persisted with the rest of the
  // settings); this builds the menu rows for it and reports what the user does
  // to them. Hovering a row and pressing Delete forgets that file.

  let hoveredRecent = null;   // the row Delete would forget
  let recentCache = null;     // last state fetched, so a repaint needs no round trip
  let submenuPinned = false;  // "More recent files" clicked open rather than hovered
  let pointerX = -1, pointerY = -1;

  document.addEventListener("mousemove", (ev) => {
    pointerX = ev.clientX;
    pointerY = ev.clientY;
  }, true);

  // The row Delete acts on is marked, so it is never a guess which file is
  // about to be forgotten.
  function setHoveredRecent(row) {
    if (hoveredRecent === row) return;
    if (hoveredRecent) hoveredRecent.classList.remove("hovered");
    hoveredRecent = row;
    if (hoveredRecent) hoveredRecent.classList.add("hovered");
  }

  // The submenu opens on hover and stays open when clicked. One class drives
  // it either way, so what the button reports is what is on screen.
  function showRecentSubmenu(on) {
    if (!recentMoreWrap) return;
    recentMoreWrap.classList.toggle("open", on);
    const more = $("recent-more");
    if (more) more.setAttribute("aria-expanded", on ? "true" : "false");
    if (on) positionRecentSubmenu();
  }

  function closeRecentSubmenu() {
    submenuPinned = false;
    showRecentSubmenu(false);
  }

  // Enough recent files and the panel would hang off the bottom of the window,
  // which has no scrollbar of its own to reach it with. Lift it until it fits.
  function positionRecentSubmenu() {
    const menu = recentMoreMenu;
    if (!menu) return;
    menu.style.top = "";
    menu.style.maxHeight = "";
    const wrapTop = recentMoreWrap.getBoundingClientRect().top;
    const margin = 8;
    const floor = window.innerHeight - margin;
    let top = -5;                                   // the resting -0.3rem, in px
    const height = menu.scrollHeight;
    if (wrapTop + top + height > floor) top = floor - height - wrapTop;
    if (wrapTop + top < margin) {
      top = margin - wrapTop;
      menu.style.maxHeight = (floor - margin) + "px";
    }
    menu.style.top = top + "px";
  }

  if (recentMoreWrap) {
    recentMoreWrap.addEventListener("mouseenter", () => showRecentSubmenu(true));
    recentMoreWrap.addEventListener("mouseleave", () => {
      if (!submenuPinned) showRecentSubmenu(false);
    });
  }

  function recentRow(entry) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "recent";
    b.setAttribute("role", "menuitem");
    b.setAttribute("data-recent", entry.path);
    // The row is the file's own name; where it lives is in the tooltip, so a
    // menu of them stays a list of names rather than a wall of repeated paths.
    b.title = entry.path + "\n(Delete forgets this file)";
    const name = document.createElement("span");
    name.className = "rf-name";
    name.textContent = entry.name;
    b.appendChild(name);
    b.addEventListener("mouseenter", () => setHoveredRecent(b));
    b.addEventListener("mouseleave", () => { if (hoveredRecent === b) setHoveredRecent(null); });
    b.addEventListener("focus", () => setHoveredRecent(b));
    b.addEventListener("blur", () => { if (hoveredRecent === b) setHoveredRecent(null); });
    return b;
  }

  function paintRecent(state) {
    recentCache = state;
    if (!recentItems) return;
    const files = (state && state.enabled && state.files) || [];
    const inline = (state && state.menuCount) || 10;
    recentItems.textContent = "";
    recentMoreMenu.textContent = "";
    for (let i = 0; i < files.length; i++) {
      (i < inline ? recentItems : recentMoreMenu).appendChild(recentRow(files[i]));
    }
    recentMoreWrap.hidden = files.length <= inline;
    if (recentMoreWrap.hidden) closeRecentSubmenu();
    else if (recentMoreWrap.classList.contains("open")) positionRecentSubmenu();
    const empty = files.length === 0;
    recentSection.hidden = empty;
    recentSep.hidden = empty;
    // Every row was just replaced, so the one under the pointer never got a
    // mouseenter of its own. Find it again, or a second Delete without moving
    // the mouse would have nothing to act on.
    const under = pointerX >= 0 ? document.elementFromPoint(pointerX, pointerY) : null;
    setHoveredRecent(under && under.closest ? under.closest("button.recent") : null);
  }

  async function refreshRecentMenu() {
    try { paintRecent(await window.recentState()); }
    catch (e) { log("recentState failed: " + e); }
  }

  function openRecent(path) {
    return inDocQueue(async () => {
      try {
        const res = await window.openPath(dirty, editor.value, path);
        if (res && res.opened) await loadIntoEditor(res.text, res.title, openedOpts(res));
        applyNavState(res);
      } catch (e) { log("opening a recent file failed: " + e); }
    });
  }

  async function forgetRecent(path) {
    try { paintRecent(await window.recentRemove(path)); }
    catch (e) { log("recentRemove failed: " + e); }
  }

  // Delete forgets the row under the pointer (or the focused one), while the
  // File menu is open.
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Delete" && ev.key !== "Del") return;
    if (!fileMenu.classList.contains("open")) return;
    const row = hoveredRecent ||
      (document.activeElement && document.activeElement.closest
        ? document.activeElement.closest("button.recent") : null);
    if (!row) return;
    ev.preventDefault();
    ev.stopPropagation();
    forgetRecent(row.getAttribute("data-recent"));
  }, true);

  // The actions that only start something elsewhere, or only open a panel,
  // need not wait their turn behind a document change.
  const OUTSIDE_DOC_QUEUE = ["new-window", "settings"];

  function doFileAction(action) {
    if (OUTSIDE_DOC_QUEUE.includes(action)) return fileActionNow(action);
    return inDocQueue(() => fileActionNow(action));
  }

  async function fileActionNow(action) {
    try {
      if (action === "new") {
        const res = await window.menuNew(dirty, editor.value);
        if (res && res.ok) {
          // A blank document is not a visit in the chain: the one it replaces
          // keeps its place, and nothing is kept for this one.
          stopSettling();
          rememberPlace();
          pendingPlace = null;
          shownEntry = null;
          editor.value = "";
          setTitle(res.title, false);
          await doRender();
          // A blank document has no view of its own and nothing to preview, so
          // Nim hands back Text rather than leaving the previous file's view on.
          if (res.view && res.view !== currentView) setView(res.view, false, true);
          await refreshIndent("");
          await resetHistory("");
          editor.focus();
          findTextReplaced();
        }
      } else if (action === "new-window") {
        await window.newWindow();
      } else if (action === "open") {
        const res = await window.menuOpen(dirty, editor.value);
        if (res && res.opened) await loadIntoEditor(res.text, res.title, openedOpts(res));
        applyNavState(res);
      } else if (action === "reload") {
        // Nim asks what to do about unsaved changes and reports what is on disk
        // now. Keeping the caret and the scroll makes this a refresh rather than
        // a reopen: you carry on reading where you were.
        const res = await window.reloadFile(dirty, editor.value);
        if (!res) return;
        // `moved`: a Save As in the prompt made the document on show a new
        // visit in the chain. Nothing else changes which visit it is - least
        // of all for a new document saved for the first time, which is no
        // visit at all and must not be handed the chain's current one.
        const movedTo = res.moved ? entryOf(res) : null;
        if (res.ok) {
          await loadIntoEditor(res.text, res.title, { keepPosition: true, entry: movedTo });
        } else if (movedTo !== null) {
          // Saved under its new name, then could not be read back from it.
          adoptVisit(movedTo);
          setTitle(res.title, false);
        }
        applyNavState(res);
      } else if (action === "save") {
        const res = await window.menuSave(editor.value);
        if (res && res.saved) { setTitle(res.title, false); await doRender(); }
      } else if (action === "save-as") {
        const res = await window.menuSaveAs(editor.value);
        // Saving can move the document to another folder, and relative image
        // paths are read from wherever it now lives: render again so they are.
        if (res && res.saved) { setTitle(res.title, false); await doRender(); }
      } else if (action === "settings") {
        await openSettings();
      } else if (action === "exit") {
        await window.requestExit(dirty, editor.value);
      }
    } catch (e) {
      log("file action " + action + " failed: " + e);
    }
  }

  /* ---- Drag and drop a file to open it --------------------------------- */

  function fileUrlToPath(uri) {
    if (!uri || !/^file:\/\//i.test(uri)) return "";
    let p = uri.replace(/^file:\/\//i, "");
    try { p = decodeURIComponent(p); } catch (e) {}
    if (/^\/[A-Za-z]:[\/\\]/.test(p)) p = p.slice(1); // Windows: /C:/... -> C:/...
    return p;
  }

  // The first file:// URL in a uri-list / plain-text blob (skipping # comments).
  function firstFileUri(s) {
    const line = (s || "").split(/[\r\n]+/).map((x) => x.trim()).find((x) => x && !x.startsWith("#"));
    return line && /^file:\/\//i.test(line) ? line : "";
  }
  // A file:// URL out of an href/src in an HTML drag payload.
  function fileUriFromHtml(s) {
    const m = (s || "").match(/(?:href|src)\s*=\s*["']?(file:\/\/[^"'\s>]+)/i);
    return m ? m[1] : "";
  }

  // `opts`: `view`, the view to read it in; `entry`, the visit in the chain it
  // is (missing or null for content that is no visit at all); `keepPosition`,
  // for a reload of the document already on show.
  async function loadIntoEditor(text, title, opts) {
    opts = opts || {};
    stopSettling();
    // A reload of the same document keeps you where you were. Anything else is
    // a different document: the one leaving has its place kept against its
    // visit first, and the one arriving gets back the place kept for its own
    // visit if there is one - which only a step back or forward can find - or
    // starts at the top.
    const keep = !!opts.keepPosition;
    const entry = entryOf(opts);
    if (!keep) {
      rememberPlace();
      shownEntry = entry;
    } else {
      // A refresh passes an entry only when a Save As in its prompt made the
      // document a new visit.
      adoptVisit(entry);
    }
    const place = !keep && entry !== null ? (places.get(entry) || null) : null;
    const clamp = (n) => Math.max(0, Math.min(n || 0, text.length));
    let selStart = 0, selEnd = 0, editorScroll = 0, previewScroll = 0;
    if (keep) {
      selStart = selEnd = clamp(editor.selectionStart);
      editorScroll = editor.scrollTop;
      previewScroll = previewPlace();
    } else if (place) {
      selStart = clamp(place.selStart);
      selEnd = Math.max(selStart, clamp(place.selEnd));
      editorScroll = place.editorScroll;    // null: the editor was hidden then
      previewScroll = place.previewScroll;  // null: the preview was hidden then
    }
    pendingPlace = null;   // whatever was being put back belonged to what is leaving
    editor.value = text;
    editor.selectionStart = selStart;
    editor.selectionEnd = selEnd;
    editor.scrollTop = editorScroll || 0;   // again below, once it is surely visible
    setTitle(title, false);
    // Render before revealing the pane the document belongs in, or switching
    // into Preview would show the previous document until this finished.
    await doRender(false, !keep);
    const hydrated = hydration;   // this render's pictures, for settlePreview
    // The view this document was last read in, decided by Nim from the recent
    // files list. Deliberately not persisted: honoring a document's own view is
    // not the user choosing one, and it must not become what the next blank
    // document falls back to.
    if (opts.view && opts.view !== currentView) setView(opts.view, false, true);
    // Auto-detect reads the document, so it has to be re-read for this one.
    await refreshIndent(text);
    // Scroll positions go on only now, with the document's own view on screen:
    // a pane that is hidden cannot take one.
    // A reload that changed the document rebuilt its pictures too, so it is
    // held in place the same way.
    preview.scrollTop = previewScroll || 0;
    if ((place || keep) && previewScroll) settlePreview(previewScroll, hydrated);
    await resetHistory(editor.value);
    // Focusing a text box scrolls it to its caret, which would undo the
    // editor's own place whenever the caret was left out of sight (scrolled
    // away from with the wheel). So focus without scrolling, then put the
    // place on, for an engine that scrolls regardless.
    editor.focus({ preventScroll: true });
    editor.scrollTop = editorScroll || 0;
    findTextReplaced();
  }

  function openDroppedPath(path) {
    log("drop: opening path " + path);
    return inDocQueue(async () => {
      try {
        const res = await window.openPath(dirty, editor.value, path);
        if (res && res.opened) await loadIntoEditor(res.text, res.title, openedOpts(res));
        applyNavState(res);
      } catch (e) { log("drop openPath failed: " + e); }
    });
  }
  function openDroppedFile(file) {
    return inDocQueue(async () => {
      try {
        const text = await file.text();
        log("drop: read content of " + (file.name || "?") + " (" + text.length + " chars)");
        const res = await window.loadDropped(dirty, editor.value, file.name || "");
        // Content with no file behind it is no visit in the chain: no entry.
        if (res && res.ok) await loadIntoEditor(text, res.title, { view: res.view });
      } catch (e) { log("drop content read failed: " + e); }
    });
  }

  // The native GTK drop handler (Linux) calls this with a real filesystem path,
  // since WebKitGTK does not expose the dropped file to the JS drop event.
  window.__zmDropOpen = openDroppedPath;

  // Always take over drops so the webview cannot navigate to the dropped file or
  // paste its URL. The handler is deliberately NOT async: dataTransfer (getData
  // and items) is only valid synchronously during the event, so read it all here
  // and hand the async work off.
  ["dragenter", "dragover"].forEach((t) =>
    document.addEventListener(t, (ev) => { ev.preventDefault(); }));
  document.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const dt = ev.dataTransfer;
    if (!dt) return;

    const g = {};
    for (const t of ["text/uri-list", "text/plain", "URL", "text/html"]) {
      let v = ""; try { v = dt.getData(t) || ""; } catch (e) {}
      g[t] = v;
      log("drop " + t + "=[" + v.slice(0, 240) + "]");
    }
    const fileCount = dt.files ? dt.files.length : 0;
    log("drop files=" + fileCount + " types=[" + Array.from(dt.types || []).join(",") + "]");

    let uri = firstFileUri(g["text/uri-list"]) || firstFileUri(g["text/plain"]) ||
              firstFileUri(g["URL"]) || fileUriFromHtml(g["text/html"]);
    let path = fileUrlToPath(uri);
    if (!path && fileCount && dt.files[0].path) path = dt.files[0].path;

    // The drag often carries an HTML <a>. Log its href and accept it as a path,
    // whether it is a file:// URL or a bare absolute path.
    const hrefM = (g["text/html"] || "").match(/href\s*=\s*["']([^"']*)["']/i);
    log("drop html href=[" + (hrefM ? hrefM[1] : "NONE") + "] htmlLen=" + (g["text/html"] || "").length);
    if (!path && hrefM && hrefM[1]) {
      const h = hrefM[1].trim();
      if (/^file:\/\//i.test(h)) path = fileUrlToPath(h);
      else if (h[0] === "/") { try { path = decodeURIComponent(h); } catch (e) { path = h; } }
    }

    if (path) { openDroppedPath(path); return; }
    if (fileCount) { openDroppedFile(dt.files[0]); return; }

    // Async fallback: some WebKit builds expose the drag strings only via items.
    if (dt.items && dt.items.length) {
      let tried = false;
      for (const it of dt.items) {
        if (it.kind === "string" && /uri-list|text\/plain|text\/html/i.test(it.type)) {
          tried = true;
          const ty = it.type;
          it.getAsString((s) => {
            log("drop item " + ty + "=[" + (s || "").slice(0, 240) + "]");
            const u = firstFileUri(s) || (/html/i.test(ty) ? fileUriFromHtml(s) : "");
            const p = fileUrlToPath(u);
            if (p) openDroppedPath(p);
            else log("drop: item gave no file path");
          });
        }
      }
      if (tried) return;
    }
    log("drop: nothing usable");
  });

  /* ---- Toolbar buttons ------------------------------------------------- */

  $("btn-bold").addEventListener("click", () => runEdit("bold"));
  $("btn-italic").addEventListener("click", () => runEdit("italic"));
  $("btn-underline").addEventListener("click", () => runEdit("underline"));
  $("btn-link").addEventListener("click", () => runEdit("link"));
  $("btn-image").addEventListener("click", () => runEdit("image"));
  btnUndo.addEventListener("click", doUndo);
  btnRedo.addEventListener("click", doRedo);

  for (const b of document.querySelectorAll(".viewmodes button")) {
    // Recenter the divider on any mode click, so a divider dragged to an edge is
    // always recoverable just by clicking a view button.
    b.addEventListener("click", async () => {
      splitRatio = 0.5;
      const v = b.getAttribute("data-view");
      // Catch up on renders skipped in Text view BEFORE revealing the pane,
      // so it never flashes outdated content. setView's own catch-up stays
      // as the safety net for other callers.
      if (v !== "text" && previewStale) await doRender();
      setView(v);
    });
  }

  /* ---- Editor events --------------------------------------------------- */

  editor.addEventListener("input", () => {
    markDirty();
    scheduleRender();
    scheduleCommit();
    updateEmptyHint();
    // The text moved under the matches, so recompute them — but never move the
    // selection while someone is typing: that would yank the caret onto the
    // current match and the next keystroke would overwrite it.
    if (find.open && find.target === "editor") {
      scheduleFindRefresh({ keepIndex: true, select: false });
    }
  });

  // The Tab key, however the engine names it. WebKitGTK reports Shift+Tab with
  // key "Unidentified" (GTK hands it over as a key of its own, ISO_Left_Tab),
  // so there the physical key's code is the part to go by.
  function isTabKey(ev) {
    return ev.key === "Tab" || (ev.key === "Unidentified" && ev.code === "Tab");
  }

  // Tab in the editor is a character, not a way out of it: this is where you
  // write, and a key that indents everywhere else must not be the one key that
  // jumps to the toolbar instead. Shift+Tab takes one level of indentation back
  // off. Keyboard-only use still needs a way out, so Escape arms the next Tab to
  // move focus the way it does everywhere else; any other key disarms it again.
  let tabLeavesEditor = false;

  editor.addEventListener("keydown", (ev) => {
    // A modifier pressed on its own is not a change of mind about the escape
    // hatch: Shift+Tab has to be able to leave too, and its own keydown lands
    // first.
    if (ev.key === "Shift" || ev.key === "Control" ||
        ev.key === "Alt" || ev.key === "Meta") return;
    if (ev.key === "Escape") {
      // Escape backs out of whatever is open, innermost first; only when it has
      // nothing left to close does it mean "let the next Tab out of here". This
      // handler runs before the window-level one that does the closing, so what
      // is open here is what Escape is about to be spent on.
      if (settingsOverlay.hidden && !find.open) tabLeavesEditor = true;
      return;
    }
    if (!isTabKey(ev)) { tabLeavesEditor = false; return; }
    // Ctrl+Tab belongs to whatever is holding the window; never swallow it.
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (tabLeavesEditor) { tabLeavesEditor = false; return; }
    // Mid-composition the key is the input method's, not ours.
    if (ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    runEdit(ev.shiftKey ? "outdent" : "indent");
  });

  // Anything else that happens is a fresh start. The arm is for the Tab pressed
  // straight after Escape; one pressed after a click, or after wandering off and
  // coming back, is somebody indenting again.
  editor.addEventListener("blur", () => { tabLeavesEditor = false; });
  editor.addEventListener("mousedown", () => { tabLeavesEditor = false; });

  // One handler for every accelerator, wherever focus happens to be. The
  // formatting shortcuts only make sense in the editor; the rest are global.
  document.addEventListener("keydown", (ev) => {
    // F5 re-reads the file from disk. It has to be swallowed either way: left
    // to the engine it would reload the page itself and take the document with
    // it.
    if (ev.key === "F5") { ev.preventDefault(); doFileAction("reload"); return; }
    // Alt+Left / Alt+Right walk the documents opened this session, as they do
    // in a browser.
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey &&
        (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
      ev.preventDefault();
      navigate(ev.key === "ArrowRight");
      return;
    }
    const mod = ev.ctrlKey || ev.metaKey;
    if (!mod) return;
    const k = (ev.key || "").toLowerCase();
    const inEditor = ev.target === editor;
    // A text field other than the editor: the find and replace boxes.
    const inTextField = !inEditor && ev.target && ev.target.tagName === "INPUT";

    if (inEditor) {
      if (k === "b") { ev.preventDefault(); runEdit("bold"); return; }
      if (k === "i") { ev.preventDefault(); runEdit("italic"); return; }
      if (k === "u") { ev.preventDefault(); runEdit("underline"); return; }
    }
    if (k === "f") { ev.preventDefault(); openFind(false); return; }
    // Ctrl+H is the editor convention for replace; in a GTK text field it would
    // otherwise delete the previous character, so it must be swallowed here.
    if (k === "h") { ev.preventDefault(); openFind(true); return; }
    // Leave a text field's own undo stack alone; Ctrl+Z there should undo the
    // typing in that box, not roll back the document.
    if (!inTextField) {
      if (k === "z" && ev.shiftKey) { ev.preventDefault(); doRedo(); return; }
      if (k === "z") { ev.preventDefault(); doUndo(); return; }
      if (k === "y") { ev.preventDefault(); doRedo(); return; }
    }
    // Ctrl+R is the page-reload accelerator; give it the same meaning F5 has
    // here rather than letting it throw the document away.
    if (k === "r") { ev.preventDefault(); doFileAction("reload"); return; }
    if (k === "s" && ev.shiftKey) { ev.preventDefault(); doFileAction("save-as"); }
    else if (k === "s") { ev.preventDefault(); doFileAction("save"); }
    else if (k === "o") { ev.preventDefault(); doFileAction("open"); }
    else if (k === "n" && ev.shiftKey) { ev.preventDefault(); doFileAction("new-window"); }
    else if (k === "n") { ev.preventDefault(); doFileAction("new"); }
  });

  /* ---- Settings (font + background, for both panes) -------------------- */

  const settingsOverlay = $("settings-overlay");
  const setFont = $("set-font");
  const setBg = $("set-bg");
  const setFg = $("set-fg");
  const setIndent = $("set-indent");
  const setTabWidth = $("set-tabwidth");
  let fontChoice = "";
  let bgColor = "";
  let textColor = "";

  const FONT_FAMILIES = {
    "": null, // default: keep the built-in serif preview / mono editor
    serif4: '"Source Serif 4", Georgia, "Times New Roman", serif',
    plex: '"IBM Plex Mono", "SFMono-Regular", Menlo, Consolas, monospace',
    sans: 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif',
    sysserif: 'Georgia, "Times New Roman", serif',
    mono: '"SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
  };

  function applyFont(choice) {
    const fam = FONT_FAMILIES[choice] || null;
    const root = document.documentElement.style;
    // One chosen font drives both panes (and code); default restores the pair.
    if (fam) { root.setProperty("--serif", fam); root.setProperty("--mono", fam); }
    else { root.removeProperty("--serif"); root.removeProperty("--mono"); }
  }
  function applyBg(hex) {
    const root = document.documentElement.style;
    if (hex) root.setProperty("--paper", hex); else root.removeProperty("--paper");
    // The code colours and the diagrams' theme follow the background.
    refreshTone();
  }
  function applyFg(hex) {
    // Scoped to the editor and preview only (not the toolbar) via --content-ink.
    const root = document.documentElement.style;
    if (hex) root.setProperty("--content-ink", hex); else root.removeProperty("--content-ink");
  }
  function applySettings() { applyFont(fontChoice); applyBg(bgColor); applyFg(textColor); }
  function persistSettings() {
    try {
      if (window.saveSettings) {
        window.saveSettings(fontChoice, bgColor, textColor, indentPref, tabWidth,
                            highlightCode, drawDiagrams);
      }
    } catch (e) {}
  }
  // Read off the editor rather than the page: the ink there is the one that
  // suits the paper, which need not be the desktop's (see refreshTone).
  function cssVarHex(name, fallback) {
    return (getComputedStyle(editor).getPropertyValue(name).trim()) || fallback;
  }

  const setRecent = $("set-recent");
  const setRecentClear = $("set-recent-clear");
  const setHighlight = $("set-highlight");
  const setDiagrams = $("set-diagrams");

  function paintRecentSetting(state) {
    if (state) paintRecent(state);
    const st = state || recentCache;
    if (setRecent && st) setRecent.checked = !!st.enabled;
    // A list hidden by the switch is still remembered, so the count that
    // decides whether there is anything to clear is the stored one.
    if (setRecentClear && st) setRecentClear.disabled = !st.storedCount;
  }

  async function openSettings() {
    if (setFont) setFont.value = (fontChoice in FONT_FAMILIES) ? fontChoice : "";
    if (setBg) setBg.value = bgColor || cssVarHex("--paper", "#EDEBE4");
    if (setFg) setFg.value = textColor || cssVarHex("--ink", "#1A1D24");
    if (setIndent) setIndent.value = indentPref;
    if (setTabWidth) setTabWidth.value = String(tabWidth);
    if (setHighlight) setHighlight.checked = highlightCode;
    if (setDiagrams) setDiagrams.checked = drawDiagrams;
    settingsOverlay.hidden = false;
    try { paintRecentSetting(await window.recentState()); }
    catch (e) { log("recentState failed: " + e); }
  }
  function closeSettings() { settingsOverlay.hidden = true; }

  if (setRecent) setRecent.addEventListener("change", async () => {
    try { paintRecentSetting(await window.recentSetEnabled(setRecent.checked)); }
    catch (e) { log("recentSetEnabled failed: " + e); }
  });
  if (setRecentClear) setRecentClear.addEventListener("click", async () => {
    try { paintRecentSetting(await window.recentClear()); }
    catch (e) { log("recentClear failed: " + e); }
  });

  if (setFont) setFont.addEventListener("change", () => {
    fontChoice = setFont.value; applyFont(fontChoice); persistSettings();
  });
  if (setBg) setBg.addEventListener("input", () => {
    bgColor = setBg.value; applyBg(bgColor); persistSettings();
  });
  if (setFg) setFg.addEventListener("input", () => {
    textColor = setFg.value; applyFg(textColor); persistSettings();
  });
  // Both apply to the document on show at once, not just to the next one.
  if (setHighlight) setHighlight.addEventListener("change", async () => {
    highlightCode = setHighlight.checked;
    persistSettings();
    if (highlightCode && !window.hljs && lastRenderedHtml && COLOURABLE.test(lastRenderedHtml)) {
      await loadHighlighter();
    }
    refreshPreviewExtras(true);
  });
  if (setDiagrams) setDiagrams.addEventListener("change", () => {
    drawDiagrams = setDiagrams.checked;
    persistSettings();
    refreshPreviewExtras(false);
  });
  if (setIndent) setIndent.addEventListener("change", async () => {
    indentPref = setIndent.value;
    persistSettings();
    // The preference has just changed under the open document, so what Tab puts
    // into it changes now rather than when something else is opened.
    await refreshIndent();
  });
  if (setTabWidth) setTabWidth.addEventListener("input", async () => {
    const n = parseInt(setTabWidth.value, 10);
    if (!isFinite(n)) return;             // mid-edit empty box: wait for a number
    tabWidth = Math.max(1, Math.min(16, n));
    applyTabWidth();
    paintIndentToggle();
    persistSettings();
  });
  $("set-reset").addEventListener("click", async () => {
    fontChoice = ""; bgColor = ""; textColor = "";
    indentPref = "auto"; tabWidth = 4;
    const extrasWereOff = !highlightCode || !drawDiagrams;
    highlightCode = true; drawDiagrams = true;
    applySettings(); applyTabWidth(); persistSettings();
    if (extrasWereOff) {
      if (!window.hljs && lastRenderedHtml && COLOURABLE.test(lastRenderedHtml)) {
        await loadHighlighter();
      }
      refreshPreviewExtras(true);
    }
    if (setHighlight) setHighlight.checked = true;
    if (setDiagrams) setDiagrams.checked = true;
    if (setFont) setFont.value = "";
    if (setBg) setBg.value = cssVarHex("--paper", "#EDEBE4");
    if (setFg) setFg.value = cssVarHex("--ink", "#1A1D24");
    if (setIndent) setIndent.value = indentPref;
    if (setTabWidth) setTabWidth.value = String(tabWidth);
    await refreshIndent();
  });
  $("set-close").addEventListener("click", closeSettings);
  settingsOverlay.addEventListener("mousedown", (ev) => { if (ev.target === settingsOverlay) closeSettings(); });
  // Escape backs out of whatever is open, innermost first.
  window.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    if (pathMenu.classList.contains("open")) { closePathMenu(); return; }
    if (!settingsOverlay.hidden) { closeSettings(); return; }
    if (find.open) closeFind();
  });

  /* ---- The middle button in the preview -------------------------------- */
  // Two things, as in a browser: pressed on a link it opens that link
  // somewhere else (see followLinkElsewhere), and pressed anywhere else it
  // starts drag-to-scroll, the way a Windows browser does.
  //
  // The link is opened on the release, and only when the release is over the
  // same link it went down on - a press that wanders off before letting go is
  // a press changed into nothing, as it is with any button. That is decided
  // from mousedown and mouseup alone, which every engine reports for every
  // button. Whether a middle click also arrives as `auxclick`, as `click`, or
  // not at all differs between engines and their versions, so neither is
  // relied on: both are only ever cancelled here, which is also what stops the
  // engine's own idea of a middle click on a link (WebView2 would open it in a
  // browser window of its own).

  (function initMiddleButton() {
    const scroller = preview; // #preview is the scroll container
    const marker = $("autoscroll-marker");
    let active = false, anchorX = 0, anchorY = 0, curX = 0, curY = 0, raf = null;

    function frame() {
      if (!active) return;
      const dead = 12, factor = 0.14;
      const dy = curY - anchorY, dx = curX - anchorX;
      if (Math.abs(dy) > dead) scroller.scrollTop += (dy - Math.sign(dy) * dead) * factor;
      if (Math.abs(dx) > dead) scroller.scrollLeft += (dx - Math.sign(dx) * dead) * factor;
      raf = requestAnimationFrame(frame);
    }
    function start(x, y) {
      active = true; anchorX = curX = x; anchorY = curY = y;
      if (marker) { marker.style.left = x + "px"; marker.style.top = y + "px"; marker.classList.add("active"); }
      document.body.classList.add("autoscrolling");
      raf = requestAnimationFrame(frame);
    }
    function stop() {
      if (!active) return;
      active = false;
      if (raf) { cancelAnimationFrame(raf); raf = null; }
      if (marker) marker.classList.remove("active");
      document.body.classList.remove("autoscrolling");
    }

    let pressedLink = null;     // the link a middle press went down on, until its release
    let pressStopped = false;   // the latest press only stopped the autoscroll
    let pressStoppedTimer = null;

    function forgetStopPress() {
      pressStopped = false;
      if (pressStoppedTimer) { clearTimeout(pressStoppedTimer); pressStoppedTimer = null; }
    }

    // While autoscroll is on, any press just stops it - and that is all it
    // does: it neither opens a link nor starts scrolling again. Otherwise a
    // middle press in the preview either waits on a link for its release or
    // starts the autoscroll. The engine's own handling of a middle press -
    // pasting the primary selection on Linux, a native autoscroll - is
    // cancelled either way. Capture phase, so this runs before anything else.
    document.addEventListener("mousedown", (ev) => {
      pressedLink = null;
      forgetStopPress();
      if (active) { ev.preventDefault(); stop(); pressStopped = true; return; }
      if (ev.button !== 1 || !scroller.contains(ev.target)) return;
      ev.preventDefault();
      const a = linkAt(ev.target);
      if (a) { pressedLink = a; return; }
      start(ev.clientX, ev.clientY);
    }, true);
    window.addEventListener("mouseup", (ev) => {
      // The clicks a release makes arrive straight after it; give them a
      // moment, then let the stopping press go so it can swallow nothing else.
      if (pressStopped && !pressStoppedTimer) {
        pressStoppedTimer = setTimeout(forgetStopPress, 400);
      }
      if (ev.button !== 1 || !pressedLink) return;
      const a = pressedLink;
      pressedLink = null;
      ev.preventDefault();
      if (linkAt(ev.target) === a) activateLink(a, true);
    }, true);
    window.addEventListener("blur", () => { pressedLink = null; forgetStopPress(); });
    // The clicks that end a press which only stopped the autoscroll do nothing
    // at all, wherever they land: not follow a link, not press the Back arrow
    // or a view button, not open the File menu. And a middle click, however the
    // engine reports it, is never left to the engine.
    function swallow(ev) {
      if (pressStopped) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (ev.button === 1 && scroller.contains(ev.target)) ev.preventDefault();
    }
    window.addEventListener("click", swallow, true);
    window.addEventListener("auxclick", swallow, true);
    window.addEventListener("dblclick", swallow, true);
    window.addEventListener("mousemove", (ev) => {
      if (!active) return;
      curX = ev.clientX; curY = ev.clientY;
      // The round marker follows the mouse (the real cursor is hidden while active).
      if (marker) { marker.style.left = curX + "px"; marker.style.top = curY + "px"; }
    });
    window.addEventListener("keydown", stop, true);
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("blur", stop);
  })();

  /* ---- Startup --------------------------------------------------------- */

  async function bootSteps() {
    try {
      const st = await window.loadInitialState();
      if (st) {
        // Clamp the restored divider so neither pane launches fully collapsed
        // (you can still drag it all the way during a session).
        if (typeof st.splitRatio === "number") splitRatio = Math.max(0.1, Math.min(0.9, st.splitRatio));
        if (st.view) currentView = st.view;
        if (typeof st.fontChoice === "string") fontChoice = st.fontChoice;
        if (typeof st.indentPref === "string") indentPref = st.indentPref;
        if (typeof st.tabWidth === "number") tabWidth = st.tabWidth;
        if (typeof st.bgColor === "string") bgColor = st.bgColor;
        if (typeof st.textColor === "string") textColor = st.textColor;
        if (typeof st.highlightCode === "boolean") highlightCode = st.highlightCode;
        if (typeof st.drawDiagrams === "boolean") drawDiagrams = st.drawDiagrams;
      }
    } catch (e) { log("loadInitialState failed: " + e); }
    applySettings();
    applyTabWidth();
    // setView applies the divider ratio when the view is split; calling
    // applyRatio here unconditionally would re-set the inline flex that
    // setView just cleared, capping the editor at the split width even in
    // Text view until a view button is clicked.
    setView(currentView, false);
    syncHighlightMetrics();
    await doRender();
    // Name the window even before anything is opened, so it never sits in the
    // taskbar as a bare "ZMarkdown" among others.
    setTitle(baseTitle, false);
    // A file passed on the command line (e.g. opened from the file manager).
    // Nim has already read it; a path that does not exist yet comes back empty
    // and is written on the first save, so the editor just shows it either way.
    await inDocQueue(async () => {
      try {
        const sf = await window.startupFile();
        if (sf && sf.path) {
          await loadIntoEditor(sf.text || "", sf.title || "", openedOpts(sf));
          if (sf.created) log("new file " + sf.path);
        }
        // Nothing to do when there is no startup file, or when the one named
        // could not be read: the window already came up in the view an empty
        // document gets, which is what is open in both cases.
      } catch (e) { log("startup file open failed: " + e); }
    });
    await refreshNavState();
    await refreshIndent();
    await resetHistory(editor.value);
    updateEmptyHint();
    editor.focus();
    // Warm the recent list so the first File menu opens at its final height.
    refreshRecentMenu();
    log("ui ready");
  }

  // Startup is over however it ended. A step that failed must not leave the
  // code colouring and the diagrams waiting forever for a start that already
  // happened, so the libraries a document on show needs may be fetched now.
  async function boot() {
    try {
      await bootSteps();
    } finally {
      bootFinished = true;
      bootDone();
    }
  }

  /* ---- Hooks for automated self-test ----------------------------------- */
  // These let the Nim --self-test drive the UI and read results back through
  // the bridge without a human. They are harmless in normal use.
  window.__zm = {
    setEditor: async function (text) {
      editor.value = text;
      markDirty();
      updateEmptyHint();
      await refreshIndent(text);
      await doRender();
      return true;
    },
    // What the toolbar button says, and what it does when a person clicks it.
    indentState: function () {
      return { pref: indentPref, kind: indentKind, width: tabWidth,
               label: btnIndent ? btnIndent.textContent : "",
               tabSize: getComputedStyle(editor).tabSize };
    },
    indentToggle: function () {
      if (btnIndent) btnIndent.click();
      return { kind: indentKind, label: btnIndent ? btnIndent.textContent : "" };
    },
    setIndentPref: async function (pref, width) {
      if (setIndent) setIndent.value = pref;
      indentPref = pref;
      if (typeof width === "number") { tabWidth = width; applyTabWidth(); }
      try {
        await window.saveSettings(fontChoice, bgColor, textColor, indentPref, tabWidth);
      } catch (e) {}
      await refreshIndent();
      return { pref: indentPref, kind: indentKind, width: tabWidth };
    },
    getPreviewHtml: function () { return reading.innerHTML; },
    // Whether each library has been fetched into the page yet.
    diagramLibraryLoaded: function () { return typeof window.mermaid !== "undefined"; },
    highlighterLoaded: function () { return typeof window.hljs !== "undefined"; },
    // Throw away every drawing made so far, so the next diagram on show has
    // to be drawn again, as it would after a theme change.
    forgetDrawings: function () { svgCache.clear(); svgCacheChars = 0; return true; },
    holdDiagrams: function () {
      let release = null;
      const promise = new Promise((r) => { release = r; });
      diagramHold = { promise: promise, release: release };
      return true;
    },
    releaseDiagrams: function () {
      const h = diagramHold;
      diagramHold = null;
      if (h) h.release();
      return true;
    },
    // The fragment Nim returned, before the images in it were given their
    // sources: this is what the self-test asserts the rewriting on.
    getRenderedHtml: function () { return lastRenderedHtml; },
    getEditorValue: function () { return editor.value; },
    getTitle: function () { return baseTitle; },
    // Every image in the preview, once each has either loaded or given up, so
    // the self-test can assert on what a reader would actually see.
    imagesLoaded: async function () {
      await hydration; // every image has a source before any of this waits on one
      const els = Array.from(reading.querySelectorAll("img"));
      await Promise.all(els.map((el) => el.complete ? Promise.resolve() : new Promise((done) => {
        el.addEventListener("load", done, { once: true });
        el.addEventListener("error", done, { once: true });
        setTimeout(done, 1500); // a source that never answers must not hang the test
      })));
      return els.map((el) => ({
        ok: el.naturalWidth > 0,
        src: (el.getAttribute("src") || "").slice(0, 40),
        missing: el.getAttribute("data-zm-missing") || "",
        alt: el.getAttribute("alt") || "",
      }));
    },
    setView: function (v) { setView(v, false); return app.getAttribute("data-view"); },
    getView: function () { return app.getAttribute("data-view"); },
    // A view button pressed the way a person presses one, so the choice is
    // recorded against the open document exactly as a real click records it.
    pickView: async function (v) {
      const b = document.querySelector('.viewmodes button[data-view="' + v + '"]');
      if (b) b.click();
      await new Promise((r) => setTimeout(r, 250)); // the write goes out async
      return app.getAttribute("data-view");
    },
    // Clicking a rendered link, the way a reader does, so the whole path
    // (delegated handler -> Nim -> editor) is what gets exercised.
    clickLink: async function (selectorIndex) {
      const links = reading.querySelectorAll("a[href]");
      const a = links[selectorIndex || 0];
      if (!a) return { clicked: false };
      a.click();
      // The click queues the whole open; wait for it to have landed.
      await docQueue.catch(() => {});
      return {
        clicked: true,
        title: baseTitle,
        text: editor.value,
        canBack: !btnNavBack.disabled,
        canForward: !btnNavFwd.disabled,
      };
    },
    navGo: async function (forward) {
      await navigate(!!forward);
      return {
        title: baseTitle,
        text: editor.value,
        canBack: !btnNavBack.disabled,
        canForward: !btnNavFwd.disabled,
      };
    },
    navState: function () {
      return { canBack: !btnNavBack.disabled, canForward: !btnNavFwd.disabled };
    },
    // Finish an openPath() the way the real callers do, so the title, history
    // arrows, and render all end up where they would in normal use.
    loadOpened: async function (res) {
      await inDocQueue(() => loadIntoEditor(res.text, res.title, openedOpts(res)));
      applyNavState(res);
      return { title: baseTitle, text: editor.value };
    },
    gotoAnchor: function (fragment) { return gotoAnchor(fragment); },
    // Where the document on show is, and which visit it is, for the checks on
    // Back and Forward putting you back where you were.
    place: function () {
      return {
        entry: shownEntry,
        previewScroll: preview.scrollTop,
        previewMax: preview.scrollHeight - preview.clientHeight,
        editorScroll: editor.scrollTop,
        selStart: editor.selectionStart,
        selEnd: editor.selectionEnd,
        settling: !!settling,
        autoscrolling: document.body.classList.contains("autoscrolling"),
      };
    },
    scrollPreview: function (y) { preview.scrollTop = y; return preview.scrollTop; },
    // Resolves once every document change asked for so far has finished.
    docIdle: function () { return docQueue.catch(() => {}); },
    // Hold back every picture until released, starting from an empty cache so
    // the next render's pictures really do arrive late.
    holdImages: function () {
      let release = null;
      const promise = new Promise((r) => { release = r; });
      imageHold = { promise: promise, release: release };
      imageCache.clear();
      imageCacheBytes = 0;
      return true;
    },
    releaseImages: function () {
      const h = imageHold;
      imageHold = null;
      if (h) h.release();
      return true;
    },
    // The preview's position once its pictures have all loaded (or given up)
    // and been laid out: where a restored place has to have ended up.
    previewSettled: async function () {
      await window.__zm.imagesLoaded();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return preview.scrollTop;
    },
    // Whether the "this file is empty" watermark is on show right now.
    emptyHintShown: function () { return emptyHint && !emptyHint.hidden; },
    recentMenu: async function () {
      await refreshRecentMenu();
      const rows = Array.from(fileMenu.querySelectorAll("button.recent"));
      return {
        paths: rows.map((b) => b.getAttribute("data-recent")),
        names: rows.map((b) => b.querySelector(".rf-name").textContent),
        titles: rows.map((b) => b.title),
        inline: recentItems.querySelectorAll("button.recent").length,
        more: recentMoreMenu.querySelectorAll("button.recent").length,
        sectionShown: !recentSection.hidden,
      };
    },
    recentForget: async function (path) {
      await forgetRecent(path);
      return recentCache;
    },
    runEdit: async function (kind, text, s, e) {
      editor.value = text;
      editor.selectionStart = s; editor.selectionEnd = e;
      await runEdit(kind);
      return { text: editor.value, selStart: editor.selectionStart, selEnd: editor.selectionEnd };
    },
    setRatio: function (r) { splitRatio = r; applyRatio(); return splitRatio; },
    markClean: function () { setTitle(baseTitle, false); return true; },
    // Find and replace, driven step by step so the self-test can assert on the
    // state after each one rather than racing the debounce.
    findOpen: async function (withReplace) { await openFind(!!withReplace); return findState(); },
    findClose: function () { closeFind(); return findState(); },
    findQuery: async function (q, matchCase, wholeWord) {
      findInput.value = q;
      find.matchCase = !!matchCase;
      find.wholeWord = !!wholeWord;
      await refreshFind();
      return findState();
    },
    findNext: function () { gotoMatch(1); return findState(); },
    findPrev: function () { gotoMatch(-1); return findState(); },
    findReplaceOne: async function (text) {
      replaceInput.value = text;
      await doReplaceOne();
      return findState();
    },
    findReplaceAll: async function (text) {
      replaceInput.value = text;
      await doReplaceAll();
      return findState();
    },
    findState: function () { return findState(); },
    ready: false,
  };

  // Signal readiness after boot so the self-test can wait on it.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => boot().then(() => { window.__zm.ready = true; }));
  } else {
    boot().then(() => { window.__zm.ready = true; });
  }
})();
