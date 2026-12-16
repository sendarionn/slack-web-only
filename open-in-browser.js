"use strict";

// Slack's launch page (https://<workspace>.slack.com/?redir=...) hands a
// shared message link to the web client only when "open this link in your
// browser" is chosen. That click is the one flow that opens the exact
// message or thread, so this script performs it automatically.
(() => {
  const host = location.hostname.toLowerCase();
  if (!host.endsWith(".slack.com") || host === "app.slack.com") return;
  if (host === "www.slack.com") return;

  // Guard against bouncing straight back to this page, while still letting a
  // later visit to the same link work.
  const handledKey = "slackWebOnly:openedAt";
  const handledAt = Number(sessionStorage.getItem(handledKey) || 0);
  if (Date.now() - handledAt < 10000) return;

  const BROWSER_TEXT = /open (this link )?in (your )?browser|ブラウザで開く/i;
  const CLICKABLE = "button, [role=button], [role=link]";
  const launched = new URLSearchParams(location.search).has("redir");

  function clickableAncestor(start) {
    for (let el = start; el && el !== document.body; el = el.parentElement) {
      if (el.matches("a[href]") || el.matches(CLICKABLE)) return el;
    }
    return null;
  }

  function findBrowserTarget() {
    if (!document.body) return null;

    // Fast path: the label is a single text node inside the link.
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      null
    );
    let node;
    while ((node = walker.nextNode())) {
      if (BROWSER_TEXT.test(node.nodeValue || "")) {
        return clickableAncestor(node.parentElement) || node.parentElement;
      }
    }

    // The label may be split across text nodes; check leaf elements instead.
    for (const el of document.querySelectorAll("a, button, span, div, p")) {
      if (el.children && el.children.length) continue;
      const text = (el.textContent || "").trim();
      if (text && text.length <= 120 && BROWSER_TEXT.test(text)) {
        return clickableAncestor(el) || el;
      }
    }

    return null;
  }

  function appClientHref() {
    for (const anchor of document.querySelectorAll("a[href]")) {
      let url;
      try {
        url = new URL(anchor.getAttribute("href"), location.href);
      } catch {
        continue;
      }
      if (
        url.hostname === "app.slack.com" &&
        (url.pathname.startsWith("/client/") ||
          url.pathname.startsWith("/archives/"))
      ) {
        return url.href;
      }
    }
    return null;
  }

  function mark() {
    sessionStorage.setItem(handledKey, String(Date.now()));
  }

  function openInBrowser() {
    const target = findBrowserTarget();

    if (target) {
      mark();
      const before = location.href;
      target.click();
      // Some links are JS-driven and ignore synthetic clicks; use the Web
      // Slack link directly if nothing happened.
      setTimeout(() => {
        if (location.href !== before) return;
        const href = appClientHref();
        if (href) location.replace(href);
      }, 300);
      return true;
    }

    if (!launched) return false;
    const href = appClientHref();
    if (!href) return false;
    mark();
    location.replace(href);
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
