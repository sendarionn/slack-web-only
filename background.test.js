"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

function loadFunctions() {
  const listeners = [];
  const chrome = {
    storage: { local: { get() {}, set() {} } },
    tabs: {
      onRemoved: { addListener(listener) { listeners.push(listener); } },
      update() {}
    },
    webNavigation: {
      onBeforeNavigate: { addListener(listener) { listeners.push(listener); } },
      onCompleted: { addListener(listener) { listeners.push(listener); } }
    },
    scripting: { executeScript() {} }
  };
  const context = { chrome, URL, URLSearchParams };
  vm.createContext(context);
  const source = fs.readFileSync("background.js", "utf8");
  vm.runInContext(
    `${source}\nglobalThis.testApi = { parseTarget, directUrl, launchUrl };`,
    context
  );
  return context.testApi;
}

test("スレッド返信の共有URLはSlackの中間ページ経由の遷移先になる", () => {
  const { parseTarget, launchUrl } = loadFunctions();
  const target = parseTarget(
    "https://example.slack.com/archives/C123/p1750000000123456" +
      "?thread_ts=1749999999.654321&cid=C123"
  );

  assert.equal(
    launchUrl(target),
    "https://example.slack.com/?redir=" +
      encodeURIComponent(
        "/archives/C123/p1750000000123456" +
          "?thread_ts=1749999999.654321&cid=C123" +
          "&name=C123&perma=1750000000123456"
      )
  );
});

test("通常メッセージの共有URLも中間ページ経由の遷移先になる", () => {
  const { parseTarget, launchUrl } = loadFunctions();
  const target = parseTarget(
    "https://example.slack.com/archives/C123/p1750000000123456"
  );

  assert.equal(
    launchUrl(target),
    "https://example.slack.com/?redir=" +
      encodeURIComponent(
        "/archives/C123/p1750000000123456?name=C123&perma=1750000000123456"
      )
  );
});

test("チャンネルだけの共有URLは従来どおりWeb Slackへ直接開く", () => {
  const { parseTarget, directUrl } = loadFunctions();
  const target = parseTarget(
    "https://example.slack.com/archives/C123"
  );

  assert.equal(
    directUrl("T123", target),
    "https://app.slack.com/client/T123/C123"
  );
});

class FakeElement {
  constructor(tag, { href = null, role = null, target = null, dataQa = null, parent = null } = {}) {
    this.tag = tag;
    this.href = href;
    this.role = role;
    this.target = target;
    this.dataQa = dataQa;
    this.parentElement = parent;
    this.textContent = "";
    this.clicks = 0;
  }

  click() {
    this.clicks += 1;
  }

  matches(selector) {
    const isLink = this.tag === "a" && this.href !== null;
    if (selector === "a[href]") return isLink;
    if (selector === "a[href], button, [role=button], [role=link]") {
      return isLink || this.tag === "button" ||
        this.role === "button" || this.role === "link";
    }
    return false;
  }

  contains(other) {
    for (let el = other; el; el = el.parentElement) {
      if (el === this) return true;
    }
    return false;
  }

  getAttribute(name) {
    if (name === "href") return this.href;
    if (name === "target") return this.target;
    return null;
  }
}

// blocks: [{ dataQa?, parts: [string | {tag, href, target, role, text}] }]
function makePage(blocks) {
  const body = new FakeElement("body");
  const elements = [];
  const textNodes = [];

  for (const block of blocks) {
    const container = new FakeElement("div", { dataQa: block.dataQa || null, parent: body });
    elements.push(container);
    for (const part of block.parts) {
      if (typeof part === "string") {
        textNodes.push({ nodeValue: part, parentElement: container });
        continue;
      }
      const element = new FakeElement(part.tag || "a", {
        href: part.href || null,
        role: part.role || null,
        target: part.target || null,
        parent: container
      });
      const pieces = Array.isArray(part.text) ? part.text : [part.text];
      element.textContent = pieces.join("");
      elements.push(element);
      for (const piece of pieces) {
        textNodes.push({ nodeValue: piece, parentElement: element });
      }
    }
  }

  function scoped(root) {
    return {
      querySelectorAll(selector) {
        return elements.filter((el) => root.contains(el) && el.matches(selector));
      }
    };
  }

  const document = {
    body,
    documentElement: {},
    querySelector(selector) {
      const m = selector.match(/^\[data-qa="(.+)"\]$/);
      const el = m && elements.find((e) => e.dataQa === m[1]);
      return el ? Object.assign(scoped(el), { el }) : null;
    },
    querySelectorAll(selector) {
      return scoped(body).querySelectorAll(selector);
    },
    createTreeWalker() {
      let index = 0;
      return {
        nextNode() {
          return index < textNodes.length ? textNodes[index++] : null;
        }
      };
    }
  };

  return { document, elements };
}

function runContentScript({ url, blocks, storage = new Map(), now = Date.now() }) {
  const assigned = [];
  const timers = [];
  const parsed = new URL(url);
  const location = {
    hostname: parsed.hostname,
    search: parsed.search,
    href: url,
    assign(target) { assigned.push(target); }
  };
  const { document, elements } = makePage(blocks);
  class MutationObserver {
    observe() {}
    disconnect() {}
  }
  const context = {
    location,
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver,
    addEventListener() {},
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value)
    },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    Date: { now: () => now },
    JSON,
    URL,
    URLSearchParams
  };
  vm.createContext(context);
  const source = fs.readFileSync("open-in-browser.js", "utf8");
  vm.runInContext(source, context);
  // A second injection into the same document must not act again.
  vm.runInContext(source, context);

  const clicked = elements
    .filter((element) => element.clicks > 0)
    .map((element) => element.href || element.role || element.tag);
  return {
    clicked,
    assigned,
    storage,
    runTimers() { timers.splice(0).forEach((fn) => fn()); }
  };
}

const WS = "https://tut-arl1218.slack.com";
const PERMA =
  `${WS}/archives/C01KDTDK8A1/p1775026470004289` +
  "?thread_ts=1774959569.904149&cid=C01KDTDK8A1&name=C01KDTDK8A1&perma=1775026470004289";
const MESSAGES =
  "/messages/C01KDTDK8A1/p1775026470004289?thread_ts=1774959569.904149";

// Markup observed on the logged-in ja-JP launch page.
function launchPage(label, href = MESSAGES) {
  return [{
    dataQa: "ssb_redirect_loading_page",
    parts: [
      "間もなくリダイレクトします。アプリがまだインストールされていませんか？",
      { tag: "a", href: "/get", target: "_blank", text: "Slack デスクトップアプリをダウンロードする" },
      { tag: "a", href, target: "_self", text: label },
      "こともできます。"
    ]
  }];
}

test("日本語の中間ページでブラウザで開くリンクを押す", () => {
  const { clicked } = runContentScript({
    url: PERMA,
    blocks: launchPage("このリンクをブラウザで開く")
  });
  assert.deepEqual(clicked, [MESSAGES]);
});

test("文言に依存せずリンク先から対象を見つける", () => {
  const { clicked } = runContentScript({
    url: PERMA,
    blocks: launchPage("Im Browser öffnen")
  });
  assert.deepEqual(clicked, [MESSAGES]);
});

test("redir付きの中間ページでも同じリンクを押す", () => {
  const { clicked } = runContentScript({
    url: `${WS}/?redir=%2Farchives%2FC01KDTDK8A1%2Fp1775026470004289`,
    blocks: launchPage("open this link in your browser")
  });
  assert.deepEqual(clicked, [MESSAGES]);
});

test("クリックで遷移しなければリンク先へ直接移動する", () => {
  const result = runContentScript({
    url: PERMA,
    blocks: launchPage("このリンクをブラウザで開く")
  });
  result.runTimers();
  assert.deepEqual(result.assigned, [`${WS}${MESSAGES}`]);
});

test("デスクトップアプリのダウンロードリンクは押さない", () => {
  const { clicked } = runContentScript({
    url: PERMA,
    blocks: [{
      dataQa: "ssb_redirect_loading_page",
      parts: [{ tag: "a", href: "/get", target: "_blank", text: "ダウンロード" }]
    }]
  });
  assert.deepEqual(clicked, []);
});

test("文言が一致してもアプリ起動リンクは押さない", () => {
  const { clicked, assigned } = runContentScript({
    url: `${WS}/?redir=%2Farchives%2FC123`,
    blocks: [{
      parts: [{ tag: "a", href: "slack://channel?id=C123", text: "ブラウザで開く" }]
    }]
  });
  assert.deepEqual(clicked, []);
  assert.deepEqual(assigned, []);
});

test("マークアップが変わっても文言からクリック対象を見つける", () => {
  const { clicked } = runContentScript({
    url: `${WS}/?redir=%2Farchives%2FC123`,
    blocks: [{
      parts: [{ tag: "span", role: "link", text: ["open this link in ", "your browser"] }]
    }]
  });
  assert.deepEqual(clicked, ["link"]);
});

test("中間ページ以外のSlackページでは何もしない", () => {
  const { clicked, assigned } = runContentScript({
    url: `${WS}/admin`,
    blocks: [{
      parts: [{ tag: "a", href: "/messages/C123", text: "open in browser" }]
    }]
  });
  assert.deepEqual(clicked, []);
  assert.deepEqual(assigned, []);
});

test("同じリンクへ10秒以内に戻った場合は押さない", () => {
  const storage = new Map();
  const now = 1_800_000_000_000;
  runContentScript({ url: PERMA, blocks: launchPage("x"), storage, now });
  const second = runContentScript({
    url: PERMA, blocks: launchPage("x"), storage, now: now + 3000
  });
  assert.deepEqual(second.clicked, []);
});

test("10秒以内でも別の共有リンクなら押す", () => {
  const storage = new Map();
  const now = 1_800_000_000_000;
  runContentScript({ url: PERMA, blocks: launchPage("x"), storage, now });
  const other = "/messages/C01KDTDK8A1/p1775026470009999";
  const second = runContentScript({
    url: `${WS}/archives/C01KDTDK8A1/p1775026470009999`,
    blocks: launchPage("x", other),
    storage,
    now: now + 3000
  });
  assert.deepEqual(second.clicked, [other]);
});
