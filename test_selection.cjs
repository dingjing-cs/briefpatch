const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");
const path = require("node:path");

function extension() {
  const state = {opened: [], session: {}};
  const event = key => ({addListener: fn => { state[key] = fn; }});
  const chrome = {
    runtime: {onInstalled: event("install"), getURL: p => "chrome-extension://example/" + p},
    action: {onClicked: event("icon")},
    tabs: {create: options => state.opened.push(options.url)},
    storage: {session: {set: data => Object.assign(state.session, data)}},
    contextMenus: {create: menu => {state.menu = menu;}, onClicked: event("select")},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"selection.js"),"utf8"), {chrome, URL, crypto});
  state.install();
  return state;
}

test("Gemini selection goes into session storage and never into the URL", async () => {
  const app = extension();
  const text = "请复查这个方案。<tag>\n?query#hash";
  assert.equal(app.menu.documentUrlPatterns[0], "https://gemini.google.com/*");
  await app.select({menuItemId:app.menu.id, pageUrl:"https://gemini.google.com/app/123", selectionText:text});
  const url = new URL(app.opened[0]);
  assert.equal(url.pathname, "/index.html");
  assert.equal(url.search, "");
  assert.match(url.hash, /^#[0-9a-f-]{36}$/);
  assert.equal(app.session[url.hash.slice(1)], text);
});

test("Other pages and unrelated context menu items do nothing", async () => {
  const app = extension();
  await app.select({menuItemId:app.menu.id, pageUrl:"https://gemini.google.com.example.org/"});
  await app.select({menuItemId:0});
  assert.equal(app.opened.length,0);
  await app.icon();
  assert.equal(app.opened[0],"chrome-extension://example/index.html");
});
