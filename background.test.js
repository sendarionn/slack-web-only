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
  constructor(tag, { href = null, role = null, parent = null } = {}) {
    this.tag = tag;
    this.href = href;
    this.role = role;
    this.parentElement = parent;
    this.children = [];
    this.textContent = "";
    this.clicks = 0;
  }

  click() {
    this.clicks += 1;
  }

  matches(selector) {
    if (selector === "a[href]") return this.tag === "a" && this.href !== null;
    if (selector === "button, [role=button], [role=link]") {
      return this.tag === "button" ||
        this.role === "button" ||
        this.role === "link";
    }
    return false;
  }

  getAttribute(name) {
    return name === "href" ? this.href : null;
  }
}

function makePage(blocks) {
  const body = new FakeElement("body");
  const elements = [];
  const textNodes = [];

  function addText(parent, value) {
    textNodes.push({ nodeValue: value, parentElement: parent });
  }

  for (const block of blocks) {
    const paragraph = new FakeElement("p", { parent: body });
    elements.push(paragraph);
    for (const part of block) {
      if (typeof part === "string") {
        addText(paragraph, part);
        continue;
      }
      const element = new FakeElement(part.tag || "a", {
        href: part.href || null,
        role: part.role || null,
        parent: paragraph
      });
      const pieces = Array.isArray(part.text) ? part.text : [part.text];
      element.textContent = pieces.join("");
      elements.push(element);
      for (const piece of pieces) addText(element, piece);
    }
  }

  const document = {
    body,
    documentElement: {},
    querySelectorAll(selector) {
      if (selector === "a[href]") {
        return elements.filter((element) => element.matches("a[href]"));
      }
      return elements;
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

function runContentScript({ url, blocks }) {
  const replaced = [];
  const storage = new Map();
  const parsed = new URL(url);
  const location = {
    hostname: parsed.hostname,
    search: parsed.search,
    href: url,
    replace(target) { replaced.push(target); }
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
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, value)
    },
    setTimeout: () => 0,
    Date,
    URL,
    URLSearchParams
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync("open-in-browser.js", "utf8"), context);

  const clicked = elements
    .filter((element) => element.clicks > 0)
    .map((element) => element.href || element.role || element.tag);
  return { replaced, clicked };
}

test("中間ページの「open this link in your browser」を自動で押す", () => {
  const { clicked, replaced } = runContentScript({
    url: "https://example.slack.com/?redir=%2Farchives%2FC123%2Fp1750000000123456",
    blocks: [
      [
        "You can also ",
        {
          tag: "a",
          href: "https://app.slack.com/client/T123/C123/thread/C123-1749999999.654321",
          text: "open this link in your browser"
        },
        "."
      ]
    ]
  });

  assert.deepEqual(clicked, [
    "https://app.slack.com/client/T123/C123/thread/C123-1749999999.654321"
  ]);
  assert.deepEqual(replaced, []);
});

test("リンクがspanでも文言からクリック対象を見つける", () => {
  const { clicked } = runContentScript({
    url: "https://example.slack.com/?redir=%2Farchives%2FC123",
    blocks: [
      [
        "You can also ",
        {
          tag: "span",
          role: "link",
          text: "open this link in your browser"
        },
        "."
      ]
    ]
  });

  assert.deepEqual(clicked, ["link"]);
});

test("文言が複数のテキストノードに分かれていても要素単位で見つける", () => {
  const { clicked } = runContentScript({
    url: "https://example.slack.com/?redir=%2Farchives%2FC123",
    blocks: [
      [
        "You can also ",
        {
          tag: "span",
          role: "link",
          text: ["open this link in ", "your browser"]
        }
      ]
    ]
  });

  assert.deepEqual(clicked, ["link"]);
});

test("該当リンクのないページでは何もしない", () => {
  const { clicked, replaced } = runContentScript({
    url: "https://example.slack.com/",
    blocks: [["Welcome to Slack"]]
  });

  assert.deepEqual(clicked, []);
  assert.deepEqual(replaced, []);
});

test("文言が見つからない場合はredir付きページでWeb Slackリンクを直接開く", () => {
  const { replaced } = runContentScript({
    url: "https://example.slack.com/?redir=%2Farchives%2FC123",
    blocks: [
      [
        {
          tag: "a",
          href: "https://app.slack.com/client/T123/C123",
          text: "Open Slack"
        }
      ]
    ]
  });

  assert.deepEqual(replaced, ["https://app.slack.com/client/T123/C123"]);
});
