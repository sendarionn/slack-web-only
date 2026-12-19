"use strict";

// Slack's launch page hands a shared message link to the web client only when
// "open this link in your browser" is chosen. That click is the one flow that
// opens the exact message or thread, so this script performs it automatically.
//
// Observed launch page markup (ja-JP, logged in):
//   <div class="p-ssb_redirect" data-qa="ssb_redirect_loading_page">
//     <p data-qa="loading_messages">…
//       <a target="_blank" href="/get">(download the desktop app)</a>
//       <a target="_self" href="/messages/C…/p…?thread_ts=…">(open in browser)</a>
//     </p>
//   </div>
// The link is found by its destination, not its label, so the display
// language does not matter. The label is only a fallback.
(() => {
  const host = location.hostname.toLowerCase();
  if (!host.endsWith(".slack.com") || host === "app.slack.com") return;
  if (host === "www.slack.com") return;

  // The manifest content script and the re-injection from background.js share
  // this isolated world; run only once per document.
  if (globalThis.__slackWebOnlyStarted) return;
  globalThis.__slackWebOnlyStarted = true;

  const PAGE = '[data-qa="ssb_redirect_loading_page"]';
  const BROWSER_TEXT = /open (this link )?in (your )?browser|ブラウザで開く/i;
  const CLICKABLE = "a[href], button, [role=button], [role=link]";
  const launched = new URLSearchParams(location.search).has("redir");

  // Guard against bouncing straight back to the same link, while still letting
  // a different shared link (or a later visit) work.
  const handledKey = "slackWebOnly:handled";

  function recentlyHandled(key) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(handledKey) || "null");
      return !!saved && saved.key === key && Date.now() - saved.at < 10000;
    } catch {
      return false;
    }
  }

  function mark(key) {
    sessionStorage.setItem(handledKey, JSON.stringify({ key, at: Date.now() }));
  }

  // Web Slack link on this workspace: /messages/<channel>[/p<ts>].
  function messagesUrl(el) {
    if (!el.matches("a[href]")) return null;
    if ((el.getAttribute("target") || "").toLowerCase() === "_blank") return null;
    let url;
    try {
      url = new URL(el.getAttribute("href"), location.href);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== host) return null;
    if (!/^\/messages\/[A-Z0-9]+(\/|$)/i.test(url.pathname)) return null;
    return url.href;
  }

  function byDestination(root) {
    for (const el of root.querySelectorAll("a[href]")) {
      const href = messagesUrl(el);
      if (href) return { el, href };
    }
    return null;
  }

  function clickableAncestor(start) {
    for (let el = start; el && el !== document.body; el = el.parentElement) {
      if (el.matches(CLICKABLE)) return el;
    }
    return null;
  }

  // Fallback for markup changes: find the label, but never act on download or
  // app-launch links.
  function byText() {
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      null
    );
    let node;
    while ((node = walker.nextNode())) {
      if (!BROWSER_TEXT.test(node.nodeValue || "")) continue;
      const found = usable(clickableAncestor(node.parentElement));
      if (found) return found;
    }

    // The label may be split across text nodes.
    for (const el of document.querySelectorAll(CLICKABLE)) {
      const text = (el.textContent || "").trim();
      if (!text || text.length > 120 || !BROWSER_TEXT.test(text)) continue;
      const found = usable(el);
      if (found) return found;
    }
    return null;
  }

  function usable(el) {
    if (!el) return null;
    if (!el.matches("a[href]")) return { el, href: null };
    const href = messagesUrl(el);
    return href ? { el, href } : null;
  }

  function findTarget() {
    if (!document.body) return null;
    const page = document.querySelector(PAGE);
    if (!page && !launched) return null; // Not the launch page.
    return (page && byDestination(page)) || byText();
  }

  let leaving = false;
  addEventListener("beforeunload", () => { leaving = true; });

  function openInBrowser() {
    const target = findTarget();
    if (!target) return false;

    const key = target.href || location.href;
    if (recentlyHandled(key)) return true;
    mark(key);

    // Click first so Slack's own handler runs, as with a manual click.
    target.el.click();
    if (target.href) {
      setTimeout(() => {
        if (!leaving) location.assign(target.href);
      }, 1000);
    }
    return true;
  }

  if (openInBrowser()) return;

  // The page is rendered by script, so keep watching for a short while.
  let timer = 0;
  const observer = new MutationObserver(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      if (openInBrowser()) observer.disconnect();
    }, 200);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });
  setTimeout(() => observer.disconnect(), 15000);
})();
