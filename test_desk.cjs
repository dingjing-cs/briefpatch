// Exercise the desk's real event handlers without a browser or a model.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (name) => fs.readFileSync(path.join(__dirname, name), "utf8");
const id = "8a".repeat(16);
const other = "68".repeat(16);
const base = "1".repeat(40);
const topic = "https://gemini.google.com/app/original";
const sample = "示例计划";
const info = { base, project: "sample", allowPatch: true, hasResult: true, canContinue: true };
const running = { id, mode: "patch", status: "running", base };
const result = { ...running, status: "done", reply: "First run", patchBytes: 6 };

function element() {
  return {
    hidden: false,
    value: "",
    textContent: "",
    disabled: false,
    dataset: {},
    setAttribute() {},
    focus() {},
    append() {},
    replaceChildren() {},
    addEventListener(type, fn) {
      this["on" + type] = fn;
    },
    querySelector: () => ({ disabled: false }),
  };
}

async function open(routes, { selection = true, saved = "" } = {}) {
  const el = {};
  for (const match of read("index.html").matchAll(/<[^>]*\bid="([\w-]+)"[^>]*>/g)) {
    el[match[1]] = element();
    el[match[1]].hidden = match[0].includes(" hidden");
  }
  const calls = [],
    insertions = [];
  const stored = new Map(saved ? [["briefpatch-run", saved]] : []);
  const selectionId = "a".repeat(36);
  const data = {
    relayKey: "fixture",
    [selectionId]: { text: sample, source: { href: topic, tabId: 7 } },
  };
  const ctx = {
    AbortSignal,
    navigator: { language: "en-US" },
    document: {
      documentElement: {},
      querySelectorAll: () => Object.values(el).filter((x) => x.dataset.zh !== undefined),
      getElementById: (k) => el[k],
      createDocumentFragment: element,
      createElement: element,
    },
    location: {
      protocol: "chrome-extension:",
      hash: selection ? "#" + selectionId : "",
      pathname: "/index.html",
    },
    history: { replaceState() {} },
    chrome: {
      storage: {
        session: {
          async get(k) {
            return { [k]: data[k] };
          },
          async remove(k) {
            delete data[k];
          },
          async set(item) {
            Object.assign(data, item);
          },
        },
      },
    },
    sessionStorage: {
      getItem: (k) => stored.get(k),
      setItem: (k, v) => stored.set(k, v),
      removeItem: (k) => stored.delete(k),
    },
    setTimeout: (fn) => queueMicrotask(fn),
    confirm: () => true,
    returnDraft: async (source, text) => {
      insertions.push({ source, text });
      return ["Inserted", "已填入"];
    },
    fetch: async (url, opts) => {
      const route = new URL(url).pathname;
      calls.push(route);
      assert.equal(opts.credentials, "omit");
      const handler = routes[route] ?? (route === "/info" ? info : null);
      if (!handler) throw Error("Missing fixture: " + route);
      const body = typeof handler === "function" ? await handler(opts) : handler;
      if (body instanceof Response) return body;
      return new Response(typeof body === "string" ? body : JSON.stringify(body));
    },
  };
  await vm.runInNewContext(read("desk.js"), ctx);
  return { el, calls, insertions, stored, ctx };
}

test("A Gemini selection is isolated from another window's latest result", async () => {
  const { el, calls, insertions } = await open({
    "/latest": { ...result, id: other, reply: "Different reply" },
    "/run": running,
    ["/result/" + id]: result,
    ["/patch/" + id]: "patch!",
  });
  assert.equal(el.brief.value, sample);
  assert.deepEqual(calls, ["/info"]);
  assert.equal(el.draft.hidden, true);
  await el.run.onclick();
  assert.deepEqual(calls, ["/info", "/run", "/result/" + id, "/patch/" + id]);
  assert.equal(el.reply.value, "First run");
  assert.equal(el.download.disabled, false);
  el.difftab.onclick();
  await el.draft.onclick();
  assert.equal(insertions.length, 0);
  el.replytab.onclick();
  el.reply.value = "Edited reply";
  await el.draft.onclick();
  assert.deepEqual(insertions, [{ source: { href: topic, tabId: 7 }, text: "Edited reply" }]);
  el.language.onclick();
  assert.equal(el.draftnotice.textContent, "已填入");
});

test("A dropped poll can be resumed without submitting another task or sharing a result", async () => {
  let dropped = true;
  const { el, calls, stored, insertions } = await open({
    "/run": running,
    ["/result/" + id]: () => {
      if (dropped) throw Error("Offline");
      return result;
    },
    ["/patch/" + id]: "patch!",
  });
  await el.run.onclick();
  assert.equal(el.recover.hidden, false);
  assert.equal(el.draft.hidden, true);
  assert.deepEqual([...stored.values()], [id]);
  dropped = false;
  await el.recover.onclick();
  assert.equal(el.reply.value, result.reply);
  assert.equal(el.draft.hidden, true);
  await el.draft.onclick();
  assert.equal(insertions.length, 0);
  assert.equal(calls.filter((path) => path === "/run").length, 1);
});

test("A rejected second run keeps the edited answer and downloaded patch in the desk", async () => {
  const routes = { "/run": result, ["/patch/" + id]: "patch!" };
  const { el } = await open(routes);
  await el.run.onclick();
  el.reply.value = "Unsaved edits";
  routes["/run"] = new Response(JSON.stringify({ error: "Already busy" }), { status: 409 });
  await el.run.onclick();
  assert.equal(el.reply.value, "Unsaved edits");
  assert.equal(el.download.disabled, false);
  assert.match(el.error.textContent, /Already busy/);
});

test("Unexpected IDs and expired results never fall back to the latest reply automatically", async () => {
  const routes = { ["/result/" + id]: { ...result, id: other } };
  const { el, calls, stored } = await open(routes, { selection: false, saved: id });
  assert.equal(el.recover.hidden, false);
  await el.recover.onclick();
  assert.match(el.error.textContent, /Unexpected/);
  assert.equal(el.reply.value, "");
  routes["/result/" + id] = new Response(JSON.stringify({ error: "Expired" }), { status: 404 });
  await el.recover.onclick();
  assert.equal(stored.size, 0);
  assert.equal(el.reply.value, "");
  assert.equal(calls.includes("/latest"), false);
});

test("Disconnect during the run ignores the late reply and clears recovery state", async () => {
  let finish, ready;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  const { el, stored } = await open({
    "/run": running,
    ["/result/" + id]: () =>
      new Promise((resolve) => {
        finish = resolve;
        ready();
      }),
  });
  const pending = el.run.onclick();
  await started;
  await el.disconnect.onclick();
  finish(result);
  await pending;
  assert.equal(el.desk.hidden, true);
  assert.equal(el.reply.value, "");
  assert.equal(el.draft.hidden, true);
  assert.equal(stored.size, 0);
});

test("Patch checks are on demand, scoped to the run and never modify the reply", async () => {
  const route = "/check/" + id;
  const routes = { "/run": result, ["/patch/" + id]: "patch!" };
  const { el, calls } = await open(routes);
  await el.run.onclick();
  assert.equal(el.preflight.hidden, true);
  el.difftab.onclick();
  assert.equal(el.preflight.hidden, false);
  assert.equal(calls.includes(route), false);
  for (const [check, expected] of [
    ["clean", /passed/],
    ["moved", /HEAD changed/],
    ["dirty", /local changes/],
    ["rejected", /could not verify/],
    ["unknown", /Unexpected/],
  ]) {
    routes[route] = { id, check };
    await el.check.onclick();
    assert.match(el.outcome.textContent, expected);
    assert.equal(el.reply.value, result.reply);
    assert.equal(el.download.disabled, false);
  }
  routes[route] = { id: other, check: "clean" };
  await el.check.onclick();
  assert.match(el.outcome.textContent, /Unexpected/);
  assert.equal(calls.filter((x) => x === "/run").length, 1);
});

test("A delayed check cannot label the next patch", async () => {
  let release;
  const routes = {
    "/run": result,
    ["/patch/" + id]: "patch!",
    ["/check/" + id]: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  };
  const { el } = await open(routes);
  await el.run.onclick();
  el.difftab.onclick();
  const waiting = el.check.onclick();
  assert.equal(el.check.disabled, true);
  routes["/run"] = { ...result, id: other, reply: "Second run" };
  routes["/patch/" + other] = "other!";
  await el.run.onclick();
  release({ id, check: "clean" });
  await waiting;
  el.difftab.onclick();
  assert.equal(el.reply.value, "Second run");
  assert.doesNotMatch(el.outcome.textContent, /passed/);
  assert.equal(el.check.disabled, false);
});

test("Continuing a patch requires consent and passes just an ID and the new instruction", async () => {
  const sent = [];
  const { el, ctx, insertions } = await open({
    "/run": (opts) => {
      sent.push(JSON.parse(opts.body));
      return sent.length === 1 ? result : { ...result, parent: id, id: other, reply: "Added test" };
    },
    ["/patch/" + id]: "patch!",
    ["/patch/" + other]: "both!",
  });
  el.mode.value = "patch";
  await el.run.onclick();
  assert.equal(el.continue.hidden, true);
  el.difftab.onclick();
  assert.equal(el.continue.hidden, false);
  el.continue.onclick();
  assert.equal(el.brief.value, "");
  assert.equal(el.run.disabled, true);
  assert.equal(el.mode.disabled, true);
  assert.equal(el.continuation.hidden, false);
  assert.ok(el.basedon.textContent.includes(id.slice(0, 8)));
  el.language.onclick();
  assert.ok(el.basedon.textContent.includes("沿用"));
  el.brief.value = "Add a test";
  el.brief.oninput();
  ctx.confirm = (text) => {
    assert.ok(text.includes(id.slice(0, 8)));
    return false;
  };
  await el.run.onclick();
  assert.equal(sent.length, 1);
  assert.equal(el.continuation.hidden, false);
  ctx.confirm = () => true;
  await el.run.onclick();
  assert.deepEqual(sent, [
    { brief: sample, mode: "patch", base },
    { brief: "Add a test", mode: "patch", base, parent: id },
  ]);
  assert.equal(el.continuation.hidden, true);
  assert.equal(el.mode.disabled, false);
  assert.ok(el.meta.textContent.includes(id.slice(0, 8)));
  assert.equal(insertions.length, 0);
});

test("Detaching, expiry and a new task cannot accidentally carry a previous patch", async () => {
  const sent = [];
  const { el } = await open({
    "/run": (opts) => {
      sent.push(JSON.parse(opts.body));
      if (sent.length === 2)
        return new Response(
          JSON.stringify({ error: "Prior patch unavailable. No task started." }),
          { status: 409 },
        );
      return result;
    },
    ["/patch/" + id]: "patch!",
  });
  await el.run.onclick();
  el.difftab.onclick();
  el.continue.onclick();
  el.detach.onclick();
  assert.equal(el.brief.value, sample);
  el.brief.value = "Revised instruction";
  el.continue.onclick();
  assert.equal(el.brief.value, "Revised instruction");
  await el.run.onclick();
  assert.match(el.error.textContent, /unavailable/);
  assert.equal(el.download.disabled, false);
  assert.equal(el.continuation.hidden, false);
  el.detach.onclick();
  await el.run.onclick();
  assert.equal(sent[1].parent, id);
  assert.equal(sent[2].parent, undefined);
  assert.equal(sent[2].brief, "Revised instruction");
});

test("A restored patch from another commit is download-only", async () => {
  const { el } = await open(
    {
      ["/result/" + id]: { ...result, base: "2".repeat(40) },
      ["/patch/" + id]: "patch!",
    },
    { selection: false, saved: id },
  );
  await el.recover.onclick();
  el.difftab.onclick();
  assert.equal(el.continue.hidden, true);
  el.continue.onclick();
  assert.equal(el.continuation.hidden, true);
  assert.equal(el.download.disabled, false);
});

test("Two-round demo restores the first task and does not offer a third", async () => {
  let step = 0;
  const { el } = await open({
    "/info": { ...info, demo: true, base: "demo", example: "Fix", nextExample: "Test" },
    "/run": () => (++step === 1 ? result : { ...result, parent: id, id: other }),
    ["/patch/" + id]: "patch!",
    ["/patch/" + other]: "both!",
  });
  await el.run.onclick();
  el.difftab.onclick();
  el.continue.onclick();
  assert.equal(el.brief.value, "Test");
  await el.run.onclick();
  el.difftab.onclick();
  assert.equal(el.continue.hidden, true);
  assert.equal(el.brief.value, "Fix");
  assert.equal(el.draft.hidden, true);
});

test("A completed message does not imply a new patch was created", async () => {
  const routes = {
    "/run": { ...result, patchBytes: 0 },
    ["/patch/" + id]: "patch!",
  };
  const { el } = await open(routes);
  await el.run.onclick();
  assert.equal(el.status.textContent, "No patch");
  assert.match(el.patchnotice.textContent, /check-tools/);
  assert.equal(el.download.disabled, true);
  routes["/run"] = { ...result, parent: other, samePatch: true };
  await el.run.onclick();
  assert.equal(el.status.textContent, "Unchanged");
  assert.equal(el.download.disabled, false);
  assert.equal(el.patchnotice.hidden, false);
  routes["/run"] = result;
  await el.run.onclick();
  assert.equal(el.patchnotice.hidden, true);
});

test("Language switching preserves edited content and patch verification", async () => {
  const { el, ctx } = await open({
    "/run": result,
    ["/patch/" + id]: "patch!",
    ["/check/" + id]: { id, check: "dirty" },
  });
  el.language.onclick();
  assert.equal(ctx.document.documentElement.lang, "zh-CN");
  assert.equal(el.run.textContent, "发送给 Codex");
  assert.equal(el.brief.value, sample);
  await el.run.onclick();
  el.reply.value = "本人编辑过的 reply";
  el.difftab.onclick();
  await el.check.onclick();
  assert.match(el.outcome.textContent, /本地改动/);
  el.language.onclick();
  assert.equal(el.status.textContent, "Complete");
  assert.match(el.outcome.textContent, /local changes/);
  assert.equal(el.reply.value, "本人编辑过的 reply");
  assert.equal(el.download.disabled, false);
  assert.equal(el.diff.hidden, false);
});
