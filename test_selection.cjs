const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");
const path = require("node:path");

function extension() {
  const state = { opened: [], session: {} };
  const event = (key) => ({
    addListener: (fn) => {
      state[key] = fn;
    },
  });
  const chrome = {
    runtime: { onInstalled: event("install"), getURL: (p) => "chrome-extension://example/" + p },
    action: { onClicked: event("icon") },
    tabs: { create: (options) => state.opened.push(options.url) },
    storage: { session: { set: (data) => Object.assign(state.session, data) } },
    contextMenus: {
      create: (menu) => {
        state.menu = menu;
      },
      onClicked: event("select"),
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "selection.js"), "utf8"), {
    chrome,
    URL,
    crypto,
  });
  state.install();
  return state;
}

test("Gemini selection goes into session storage and never into the URL", async () => {
  const app = extension();
  const text = "请复查这个方案。<tag>\n?query#hash";
  assert.equal(app.menu.documentUrlPatterns[0], "https://gemini.google.com/*");
  await app.select(
    { menuItemId: app.menu.id, pageUrl: "https://gemini.google.com/app/123", selectionText: text },
    { id: 23 },
  );
  const url = new URL(app.opened[0]);
  assert.equal(url.pathname, "/index.html");
  assert.equal(url.search, "");
  assert.match(url.hash, /^#[0-9a-f-]{36}$/);
  const draft = app.session[url.hash.slice(1)];
  assert.equal(draft.text, text);
  assert.equal(draft.source.tabId, 23);
  assert.equal(draft.source.href, "https://gemini.google.com/app/123");
});

test("Other pages and unrelated context menu items do nothing", async () => {
  const app = extension();
  await app.select({ menuItemId: app.menu.id, pageUrl: "https://gemini.google.com.example.org/" });
  await app.select({ menuItemId: 0 });
  assert.equal(app.opened.length, 0);
  await app.icon();
  assert.equal(app.opened[0], "chrome-extension://example/index.html");
});

test("Only a known top-level conversation gets a draft destination", async () => {
  const app = extension();
  const menuItemId = app.menu.id;
  await app.select(
    { menuItemId, pageUrl: "https://gemini.google.com/app", selectionText: "plain" },
    { id: 2 },
  );
  await app.select(
    { menuItemId, pageUrl: "https://gemini.google.com/u/0/app/a12", selectionText: "thread" },
    { id: 4 },
  );
  await app.select(
    {
      menuItemId,
      pageUrl: "https://gemini.google.com/app/a12",
      frameId: 18,
      selectionText: "frame",
    },
    { id: 6 },
  );
  assert.equal(app.opened.length, 2);
  const entries = app.opened.map((url) => app.session[new URL(url).hash.slice(1)]);
  assert.equal(entries[0].source, null);
  assert.equal(entries[1].source.tabId, 4);
});

function draftFixture() {
  const location = new URL("https://gemini.google.com/app/abc?mode=writer");
  const source = { tabId: 17, href: location.href };
  const activated = [];
  const field = {
    tagName: "DIV",
    textContent: "",
    get innerText() {
      return this.textContent;
    },
    isContentEditable: true,
    isConnected: true,
    getClientRects: () => [{}],
    closest: () => null,
    getAttribute: () => null,
    querySelector: () => null,
    focus() {
      document.activeElement = this;
    },
    setRangeText(s) {
      this.value = s;
    },
    dispatchEvent(e) {
      assert.equal(e.type, "input");
    },
  };
  const document = {
    querySelectorAll: () => [field],
    activeElement: null,
    createRange: () => ({
      selectNodeContents(el) {
        assert.equal(el, field);
      },
      collapse() {},
    }),
    execCommand(name, _, text) {
      assert.equal(name, "insertText");
      field.textContent = text;
    },
  };
  const window = { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) };
  const chrome = {
    scripting: {
      async executeScript(options) {
        assert.equal(options.target.tabId, 17);
        return [{ result: options.func(...options.args) }];
      },
    },
    tabs: {
      update(id) {
        activated.push(id);
      },
    },
  };
  const ctx = {
    location,
    document,
    window,
    chrome,
    InputEvent: class {
      constructor(type) {
        this.type = type;
      }
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "draft.js"), "utf8"), ctx);
  return { ctx, field, source, activated };
}

test("Only plain text enters the original draft, with no submission", async () => {
  for (const tag of ["DIV", "TEXTAREA"]) {
    const { ctx, field, source, activated } = draftFixture();
    field.tagName = tag;
    field.value = "";
    const text = "笔记\n<more> & 'test'";
    const [en, zh] = await ctx.returnDraft(source, text);
    assert.match(en, /Draft inserted/);
    assert.match(zh, /手动发送/);
    assert.equal(tag === "DIV" ? field.textContent : field.value, text);
    assert.deepEqual(activated, [17]);
  }
});

test("Paragraph editors use one line per paragraph, including empty lines", async () => {
  const { ctx, field, source } = draftFixture();
  ctx.document.execCommand = (_name, _ui, text) => {
    field.childNodes = text
      .split("\n")
      .map((textContent) => ({ nodeName: "P", textContent, querySelector: () => null }));
    field.textContent = text.replace(/\n/g, "");
  };
  assert.match((await ctx.returnDraft(source, "one\n\n  two"))[0], /Draft inserted/);
});

test("A changed line break cannot be reported as a successful insertion", async () => {
  const { ctx, field, source, activated } = draftFixture();
  ctx.document.execCommand = (_name, _ui, text) => {
    field.textContent = text.replace("\n", "\n\n");
  };
  assert.match((await ctx.returnDraft(source, "one\n  two"))[0], /could not be verified/);
  assert.deepEqual(activated, []);
});

test("A changed conversation, existing draft or ambiguous editor prevents insertion", async () => {
  for (const change of [
    "changed",
    "occupied",
    "multiple",
    "closed",
    "blur",
    "duringFocus",
    "whitespace",
    "attachment",
    "disabled",
    "hidden",
    "draftOnFocus",
  ]) {
    const { ctx, field, source, activated } = draftFixture();
    if (change === "changed") ctx.location.pathname = "/app/other";
    if (change === "occupied") field.textContent = "My unfinished draft";
    if (change === "whitespace") field.textContent = "  ";
    if (change === "attachment") field.querySelector = () => ({});
    if (change === "disabled") field.disabled = true;
    if (change === "hidden") field.getClientRects = () => [];
    if (change === "draftOnFocus")
      field.focus = () => {
        ctx.document.activeElement = field;
        field.textContent = "Restored";
      };
    if (change === "multiple") ctx.document.querySelectorAll = () => [field, field];
    if (change === "closed")
      ctx.chrome.scripting.executeScript = async () => {
        throw Error("closed");
      };
    if (change === "blur") field.focus = () => {};
    if (change === "duringFocus")
      field.focus = () => {
        ctx.location.pathname = "/app/replaced";
      };
    const before = field.textContent;
    const result = await ctx.returnDraft(source, "Do not insert");
    assert.doesNotMatch(result[0], /Draft inserted/);
    assert.doesNotMatch(result[1], /草稿已填入/);
    assert.equal(field.textContent, change === "draftOnFocus" ? "Restored" : before);
    assert.equal(activated.length, 0);
  }
});
