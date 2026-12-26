// Exercise the desk's real event handlers without a browser or a model.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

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
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    addEventListener(type, fn) {
      this["on" + type] = fn;
    },
    querySelector: () => ({ disabled: false }),
  };
}

async function open(routes, { selection = true, saved = "", wire, tabId = 31, entry } = {}) {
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
    [selectionId]: entry ?? { text: sample, source: { href: topic, tabId: 7 } },
  };
  if (wire) await wire.session.set(data);
  const ctx = {
    crypto,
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
      runtime: {
        id: "example",
        onMessage: { addListener: (fn) => wire?.messages.push(fn) },
      },
      tabs: { getCurrent: async () => ({ id: tabId }) },
      storage: {
        onChanged: { addListener: (fn) => wire?.changes.push(fn) },
        session: wire?.session ?? {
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
    setTimeout: (fn, ms) => (ms === 600000 ? wire?.timers.push(fn) : queueMicrotask(fn)),
    clearTimeout() {},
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

function blockedPoll() {
  let started, finish;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  return {
    ready,
    finish,
    handler: () => {
      started();
      return pending;
    },
  };
}

test("stop requires confirmation, targets only the viewed run and never delivers late text", async () => {
  const poll = blockedPoll();
  const { el, ctx, calls, stored, insertions } = await open({
    "/info": { ...info, canCancel: true },
    "/run": running,
    ["/result/" + id]: poll.handler,
    "/cancel": (opts) => {
      assert.equal(opts.method, "POST");
      assert.deepEqual(JSON.parse(opts.body), { id });
      return { ...running, stopping: true };
    },
  });
  const task = el.run.onclick();
  await poll.ready;
  assert.equal(el.cancel.hidden, false);
  assert.equal(el.run.hidden, true);
  ctx.confirm = () => false;
  await el.cancel.onclick();
  assert.equal(calls.includes("/cancel"), false);
  ctx.confirm = (message) => {
    assert.ok(message.includes(id.slice(0, 8)));
    return true;
  };
  await el.cancel.onclick();
  el.language.onclick();
  assert.equal(el.cancel.disabled, true);
  assert.match(el.cancel.textContent, /正在停止/);
  await el.cancel.onclick();
  assert.equal(calls.filter((r) => r === "/cancel").length, 1);
  poll.finish({ ...result, status: "cancelled" });
  await task;
  assert.equal(el.status.textContent, "已停止");
  assert.equal(el.reply.value, "");
  assert.equal(el.cancel.hidden, true);
  assert.equal(el.run.hidden, false);
  assert.equal(el.run.disabled, false);
  assert.equal(el.draft.hidden, true);
  assert.equal(el.brief.value, sample);
  assert.equal(stored.size, 0);
  assert.equal(insertions.length, 0);
  assert.equal(calls.includes("/patch/" + id), false);
});

test("a stopped follow-up can recover its parent for review but never inserts a draft", async () => {
  const { el, stored, calls } = await open(
    {
      "/info": { ...info, canCancel: true },
      ["/result/" + id]: { ...running, status: "cancelled", parent: other },
      ["/result/" + other]: { ...result, id: other },
      ["/patch/" + other]: "parent",
    },
    { selection: false, saved: id },
  );
  await el.recover.onclick();
  assert.equal(el.status.textContent, "Stopped");
  assert.deepEqual([...stored.values()], [other]);
  assert.equal(el.recover.hidden, false);
  assert.equal(calls.includes("/result/" + other), false);
  await el.recover.onclick();
  assert.equal(el.reply.value, result.reply);
  assert.equal(el.download.disabled, false);
  assert.equal(el.draft.hidden, true);
  assert.equal(calls.includes("/run"), false);
});

test("a failed follow-up keeps the parent ID, never the failed job or another tab's reply", async () => {
  const { el, stored, calls } = await open({
    "/run": { ...running, id: other, parent: id },
    ["/result/" + other]: {
      ...running,
      id: other,
      parent: id,
      status: "failed",
      error: "Tool unavailable",
    },
    ["/result/" + id]: result,
    ["/patch/" + id]: "patch!",
  });
  await el.run.onclick();
  assert.equal(el.status.textContent, "Failed");
  assert.equal(el.error.textContent, "Tool unavailable");
  assert.equal(el.recover.hidden, false);
  assert.deepEqual([...stored.values()], [id]);
  assert.ok(!calls.includes("/result/" + id));
  await el.recover.onclick();
  assert.equal(el.reply.value, result.reply);
  assert.equal(el.download.disabled, false);
  assert.equal(el.draft.hidden, true);
  assert.deepEqual(calls, ["/info", "/run", "/result/" + other, "/result/" + id, "/patch/" + id]);
});

test("failed first runs never offer a different latest run", async () => {
  const { el, stored } = await open(
    { "/run": { ...running, status: "failed", error: "Failed" } },
    { selection: false },
  );
  el.brief.value = sample;
  el.brief.oninput();
  await el.run.onclick();
  assert.equal(el.recover.hidden, true);
  assert.equal(el.history.hidden, true);
  assert.equal(stored.size, 0);
});

test("failed or late stop requests cannot replace a completed result", async () => {
  const poll = blockedPoll(),
    response = blockedPoll();
  let failed = false;
  const { el, calls } = await open({
    "/info": { ...info, canCancel: true },
    "/run": running,
    ["/result/" + id]: poll.handler,
    ["/patch/" + id]: "patch!",
    "/cancel": () => {
      if (!failed) {
        failed = true;
        throw Error("disconnected");
      }
      return response.handler();
    },
  });
  const task = el.run.onclick();
  await poll.ready;
  await el.cancel.onclick();
  assert.match(el.error.textContent, /Cannot reach/);
  assert.equal(el.cancel.disabled, false);
  const request = el.cancel.onclick();
  await response.ready;
  poll.finish(result);
  await task;
  response.finish(new Response(JSON.stringify({ error: "too late" }), { status: 409 }));
  await request;
  assert.equal(el.status.textContent, "Complete");
  assert.equal(el.reply.value, "First run");
  assert.equal(el.error.textContent, "");
  assert.equal(calls.filter((r) => r === "/run").length, 1);
});

test("a pending stop from another desk is displayed without resubmitting it", async () => {
  const poll = blockedPoll();
  const { el, calls } = await open(
    {
      "/info": { ...info, canCancel: true },
      "/latest": { ...running, stopping: true },
      ["/result/" + id]: poll.handler,
    },
    { selection: false },
  );
  const task = el.recover.onclick();
  await poll.ready;
  assert.equal(el.cancel.disabled, true);
  assert.match(el.status.textContent, /Stopping/);
  await el.cancel.onclick();
  assert.equal(calls.includes("/cancel"), false);
  poll.finish({ ...running, status: "cancelled" });
  await task;
  assert.equal(el.status.textContent, "Stopped");
  assert.equal(el.draft.hidden, true);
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
    ["crlf", /line-ending conversion/],
    ["reverse", /already be present/],
    ["rejected", /could not verify/],
    ["unknown", /Unexpected/],
  ]) {
    routes[route] = { id, check };
    await el.check.onclick();
    assert.match(el.outcome.textContent, expected);
    if (["crlf", "reverse"].includes(check)) assert.equal(el.outcome.className, "warn");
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

function sliceOfDiff(el) {
  return el.diff.children[0].children.map((line) => line.textContent).join("\n");
}

test("read a later file beyond both preview limits without filtering the download", async () => {
  const second = "diff --git a/new test.js b/new test.js\n+trailing change\n";
  const first = "diff --git a/large b/large\n" + ("+" + "x".repeat(55) + "\n").repeat(2000);
  const text = first + second;
  const { el, ctx, calls } = await open({
    "/run": { ...result, patchBytes: text.length },
    ["/patch/" + id]: text,
  });
  await el.run.onclick();
  assert.equal(el.files.hidden, true);
  el.difftab.onclick();
  assert.equal(el.files.hidden, false);
  assert.equal(el.file.children.length, 3);
  assert.equal(el.file.children[2].textContent, "2 · new test.js");
  assert.match(el.scope.textContent, /shortened/);
  assert.doesNotMatch(sliceOfDiff(el), /trailing/);
  el.file.value = "2";
  el.file.onchange();
  assert.equal(sliceOfDiff(el), second);
  assert.match(el.scope.textContent, /combined patch/);
  assert.doesNotMatch(el.scope.textContent, /shortened/);
  el.language.onclick();
  assert.match(el.scope.textContent, /整个补丁/);
  assert.equal(el.file.value, "2");
  el.replytab.onclick();
  assert.equal(el.scope.hidden, true);
  el.difftab.onclick();
  assert.equal(sliceOfDiff(el), second);
  let saved;
  ctx.URL = {
    createObjectURL: (blob) => {
      saved = blob;
      return "blob:fixture";
    },
    revokeObjectURL() {},
  };
  ctx.document.createElement = () => ({ click() {} });
  el.download.onclick();
  assert.equal(await saved.text(), text);
  assert.deepEqual(calls, ["/info", "/run", "/patch/" + id]);
  await el.disconnect.onclick();
  assert.equal(el.files.hidden, true);
  assert.equal(el.file.children.length, 0);
});

test("fold binary payloads and keep user text that resembles a Git marker", async () => {
  const part =
    "diff --git a/logo b/logo\nGIT binary patch\nliteral 3\n" + "raw".repeat(40000) + "\n\n";
  const next = "diff --git a/a b/a\n+diff --git a/a b/b\n+GIT binary patch\n+hello\n";
  const text = part + next;
  const { el } = await open({
    "/run": { ...result, patchBytes: text.length },
    ["/patch/" + id]: text,
  });
  await el.run.onclick();
  el.difftab.onclick();
  assert.equal(el.file.children.length, 3);
  assert.match(el.scope.textContent, /Binary/);
  assert.doesNotMatch(sliceOfDiff(el), /raw/);
  assert.ok(sliceOfDiff(el).endsWith(next));
  el.file.value = "1";
  el.file.onchange();
  assert.equal(sliceOfDiff(el), "diff --git a/logo b/logo\nGIT binary patch\n");
  el.file.value = "2";
  el.file.onchange();
  assert.match(el.scope.textContent, /Another file contains binary/);
  assert.equal(sliceOfDiff(el), next);
});

test("limit the menu and stop its final preview before any unlisted file", async () => {
  const text = Array.from(
    { length: 505 },
    (_, i) => "diff --git a/" + i + " b/" + i + "\n+" + i + "\n",
  ).join("");
  const { el } = await open({
    "/run": { ...result, patchBytes: text.length },
    ["/patch/" + id]: text,
  });
  await el.run.onclick();
  el.difftab.onclick();
  assert.equal(el.file.children.length, 501);
  assert.match(el.file.children[0].textContent, /505/);
  assert.match(el.scope.textContent, /500/);
  el.file.value = "500";
  el.file.onchange();
  assert.equal(sliceOfDiff(el), "diff --git a/499 b/499\n+499\n");
});

test("This round only shows the difference and never changes the patch being saved", async () => {
  const routes = {
    "/run": {
      ...result,
      id: other,
      parent: id,
      round: { text: "-removed\n+this round", shortened: true },
    },
    ["/patch/" + other]: "combined",
  };
  const { el, insertions } = await open(routes);
  await el.run.onclick();
  assert.equal(el.roundtab.hidden, false);
  el.reply.value = "my edit";
  el.roundtab.onclick();
  assert.equal(el.round.hidden, false);
  assert.deepEqual(
    el.round.children[0].children.map((s) => s.textContent),
    ["-removed", "+this round"],
  );
  assert.equal(el.diff.hidden, true);
  assert.equal(el.continue.hidden, true);
  assert.equal(el.preflight.hidden, true);
  assert.equal(el.download.disabled, true);
  assert.match(el.roundhint.textContent, /shortened/);
  el.language.onclick();
  assert.equal(el.download.disabled, true);
  assert.match(el.roundhint.textContent, /预览已截断/);
  el.difftab.onclick();
  assert.equal(el.round.hidden, true);
  assert.equal(el.download.disabled, false);
  assert.equal(el.diff.children[0].children[0].textContent, "combined");
  assert.equal(el.continue.hidden, false);
  assert.equal(el.reply.value, "my edit");
  assert.deepEqual(insertions, []);
  el.reset.onclick();
  assert.equal(el.roundtab.hidden, false);
  await el.disconnect.onclick();
  assert.equal(el.roundtab.hidden, true);
  assert.equal(el.round.children.length, 0);
});

test("Reverting a previous patch can be reviewed when the final patch is empty", async () => {
  const { el, calls } = await open({
    "/run": {
      ...result,
      parent: other,
      patchBytes: 0,
      round: { text: "-old fix", shortened: false },
    },
  });
  await el.run.onclick();
  assert.equal(el.status.textContent, "No net changes");
  assert.match(el.patchnotice.textContent, /earlier patch/);
  el.roundtab.onclick();
  assert.equal(el.round.hidden, false);
  assert.equal(el.download.disabled, true);
  assert.equal(el.difftab.disabled, true);
  assert.match(el.roundhint.textContent, /No combined patch/);
  assert.equal(
    calls.some((route) => route.startsWith("/patch/")),
    false,
  );
});

test("navigating a four-run chain fetches only the named results and never fills a draft", async () => {
  const ids = [id, other, "3e".repeat(16), "fe".repeat(16)];
  const routes = {};
  const states = ids.map((key, i) => {
    const state = {
      ...result,
      id: key,
      reply: "reply " + i,
      patchBytes: 2,
      ...(i ? { parent: ids[i - 1] } : {}),
    };
    routes["/result/" + key] = state;
    routes["/patch/" + key] = "p" + i;
    return state;
  });
  routes["/run"] = states[3];
  const { el, calls, stored, insertions, ctx } = await open(routes);
  await el.run.onclick();
  assert.equal(el.draft.hidden, false);
  assert.equal(el.newer.hidden, true);
  el.reply.value = "edited";
  el.reply.oninput();
  ctx.confirm = () => false;
  await el.previous.onclick();
  assert.equal(el.reply.value, "edited");
  assert.equal(calls.length, 3);
  ctx.confirm = () => true;
  for (const [step, i] of [2, 1, 0, 1, 2, 3].entries()) {
    const button = step < 3 ? el.previous : el.newer;
    assert.equal(button.hidden, false);
    assert.ok(button.textContent.includes(ids[i].slice(0, 8)));
    await button.onclick();
    assert.equal(el.reply.value, "reply " + i);
    assert.equal(el.draft.hidden, true);
    assert.equal(el.download.disabled, false);
    assert.equal(el.previous.hidden, i === 0);
    assert.equal(el.newer.hidden, i === 3);
    assert.deepEqual([...stored.values()], [ids[i]]);
    await el.draft.onclick();
    assert.deepEqual(calls.slice(-2), ["/result/" + ids[i], "/patch/" + ids[i]]);
  }
  assert.equal(calls.filter((c) => c === "/run").length, 1);
  assert.ok(!calls.includes("/latest"));
  assert.deepEqual(insertions, []);
  el.language.onclick();
  assert.match(el.previous.textContent, /上一轮/);
});

test("a reverted patch can be inspected in both directions before a new branch is chosen", async () => {
  const latest = { ...result, id: other, parent: id, patchBytes: 0, reply: "Reverted" };
  const routes = {
    "/run": latest,
    ["/result/" + id]: result,
    ["/patch/" + id]: "patch!",
    ["/result/" + other]: latest,
  };
  const { el, calls } = await open(routes);
  await el.run.onclick();
  assert.equal(el.download.disabled, true);
  await el.previous.onclick();
  assert.equal(el.download.disabled, false);
  await el.newer.onclick();
  assert.equal(el.download.disabled, true);
  assert.equal(el.status.textContent, "No net changes");
  assert.ok(!calls.includes("/patch/" + other));
  await el.previous.onclick();
  el.difftab.onclick();
  el.continue.onclick();
  assert.equal(el.history.hidden, true);
  el.brief.value = "Use another approach";
  el.brief.oninput();
  let body;
  routes["/run"] = (request) => {
    body = JSON.parse(request.body);
    return { ...latest, id: "8b".repeat(16), reply: "Branched" };
  };
  await el.run.onclick();
  assert.deepEqual(body, { brief: "Use another approach", mode: "patch", base, parent: id });
  assert.equal(el.newer.hidden, true);
  assert.equal(el.reply.value, "Branched");
});

test("a stale, mismatched or partial parent leaves the active result, draft and patch intact", async () => {
  const expired = () => new Response(JSON.stringify({ error: "Expired" }), { status: 404 });
  const routes = { "/run": { ...result, id: other, parent: id }, ["/patch/" + other]: "latest" };
  const { el, stored, insertions, calls } = await open(routes);
  await el.run.onclick();
  el.reply.value = "my draft";
  el.reply.oninput();
  for (const [state, blob] of [
    [expired(), null],
    [{ ...result, id: other }, null],
    [{ ...result, base: "0".repeat(40) }, null],
    [{ ...result, status: "running" }, null],
    [result, expired()],
    [result, "short"],
  ]) {
    routes["/result/" + id] = state;
    routes["/patch/" + id] = blob;
    await el.previous.onclick();
    assert.ok(el.error.textContent);
    assert.equal(el.download.disabled, false);
    assert.equal(el.reply.value, "my draft");
    assert.equal(el.draft.hidden, false);
    assert.deepEqual([...stored.values()], [other]);
  }
  assert.equal(calls.filter((p) => p === "/patch/" + id).length, 2);
  assert.equal(calls.includes("/latest"), false);
  assert.equal(insertions.length, 0);
});

test("disconnect discards delayed history reads and the temporary forward path", async () => {
  let resolve, started;
  const ready = new Promise((r) => (started = r));
  const { el, stored } = await open({
    "/run": { ...result, id: other, parent: id },
    ["/patch/" + other]: "latest",
    ["/result/" + id]: result,
    ["/patch/" + id]: () =>
      new Promise((r) => {
        resolve = r;
        started();
      }),
  });
  await el.run.onclick();
  const back = el.previous.onclick();
  await ready;
  assert.equal(el.run.disabled, true);
  await el.disconnect.onclick();
  resolve("patch!");
  await back;
  assert.equal(el.history.hidden, true);
  assert.equal(el.download.disabled, true);
  assert.equal(el.reply.value, "");
  assert.equal(stored.size, 0);
});

test("a cleared editable reply stays editable after looking at a diff", async () => {
  const { el } = await open({ "/run": result, ["/patch/" + id]: "patch!" });
  await el.run.onclick();
  el.reply.value = "";
  el.reply.oninput();
  el.difftab.onclick();
  el.replytab.onclick();
  assert.equal(el.replybox.hidden, false);
  assert.equal(el.draft.disabled, true);
  assert.equal(el.copy.disabled, true);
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

// Run the actual context-menu worker and desk against a shared mock of
// Chrome's session storage and extension-only, first-response message bus.
function wireDesks() {
  const data = {},
    messages = [],
    changes = [],
    timers = [],
    opened = [],
    focused = [];
  const session = {
    async get(key) {
      return { [key]: data[key] };
    },
    async remove(key) {
      delete data[key];
    },
    async set(entries) {
      Object.assign(data, entries);
      for (const [key, newValue] of Object.entries(entries))
        changes.forEach((fn) => fn({ [key]: { newValue } }, "session"));
    },
  };
  let click;
  const chrome = {
    action: { onClicked: { addListener() {} } },
    contextMenus: {
      onClicked: {
        addListener(fn) {
          click = fn;
        },
      },
    },
    runtime: {
      onInstalled: { addListener() {} },
      getURL: (name) => "chrome-extension://example/" + name,
      async sendMessage(message) {
        let answer;
        for (const fn of messages)
          fn(message, { id: "example" }, (value) => {
            answer ??= value;
          });
        if (!answer) throw Error("No matching receiver");
        return answer;
      },
    },
    tabs: {
      async create({ url }) {
        opened.push(data[new URL(url).hash.slice(1)]);
      },
      async update(tab, options) {
        assert.equal(options.active, true);
        focused.push(tab);
      },
    },
    storage: { session },
  };
  vm.runInNewContext(read("selection.js"), { chrome, URL, crypto });
  const select = (selectionText, pageUrl = topic, tab = 7) =>
    click({ menuItemId: "briefpatch-gemini", pageUrl, selectionText }, { id: tab });
  return { data, messages, changes, timers, opened, focused, session, select, chrome };
}

async function readyToReceive(wire, tabId = 31) {
  const sent = [];
  const app = await open(
    {
      "/run": (opts) => {
        sent.push(JSON.parse(opts.body));
        return sent.length === 1 ? result : { ...result, id: other, parent: id };
      },
      ["/patch/" + id]: "patch!",
      ["/patch/" + other]: "both!",
    },
    { wire, tabId },
  );
  const { el } = app;
  el.mode.value = "patch";
  await el.run.onclick();
  el.difftab.onclick();
  assert.equal(el.pickup.hidden, true);
  el.continue.onclick();
  assert.equal(el.pickup.hidden, false);
  await el.receive.onclick();
  assert.equal(el.listening.hidden, false);
  return { ...app, sent };
}

test("One Gemini selection goes to the waiting desk without submitting a job", async () => {
  const wire = wireDesks();
  const { el, sent, insertions } = await readyToReceive(wire);
  assert.deepEqual(Object.keys(wire.data.waiting).sort(), ["from", "ticket", "until"]);
  el.language.onclick();
  assert.equal(el.receive.textContent, "取消等待");
  el.reply.value = "An edited reply";
  await wire.select("Another thread", topic + "2");
  await wire.select("Another tab", topic, 8);
  await wire.select("Another URL", topic + "?mode=other");
  assert.equal(el.brief.value, "");
  assert.equal(wire.opened.length, 3);
  await wire.select("补充测试\n<a>");
  assert.equal(el.brief.value, "补充测试\n<a>");
  assert.equal(el.reply.value, "An edited reply");
  assert.equal(el.pickup.hidden, true);
  assert.deepEqual(wire.focused, [31]);
  assert.equal(sent.length, 1);
  await wire.select("Next task");
  assert.equal(wire.opened.at(-1).text, "Next task");
  assert.equal(el.brief.value, "补充测试\n<a>");
  await el.run.onclick();
  assert.deepEqual(sent[1], { brief: "补充测试\n<a>", base, mode: "patch", parent: id });
  assert.deepEqual(insertions, []);
});

test("Cancelled, edited, expired and abandoned requests fall back to a fresh tab", async () => {
  for (const action of [
    "cancel",
    "type",
    "silent",
    "detach",
    "timer",
    "expired",
    "closed",
    "clear",
    "disconnect",
  ]) {
    const wire = wireDesks();
    const { el, sent } = await readyToReceive(wire);
    if (action === "cancel") await el.receive.onclick();
    if (action === "type" || action === "silent") el.brief.value = "Local work";
    if (action === "type") el.brief.oninput();
    if (action === "detach") el.detach.onclick();
    if (action === "timer") wire.timers[0]();
    if (action === "expired") wire.data.waiting.until = Date.now() - 1;
    if (action === "closed") wire.messages.length = 0;
    if (action === "clear") el.reset.onclick();
    if (action === "disconnect") await el.disconnect.onclick();
    const before = el.brief.value;
    await wire.select("Should not replace local work");
    assert.equal(wire.opened.length, 1, action);
    assert.equal(el.brief.value, before, action);
    assert.deepEqual(wire.focused, []);
    assert.equal(sent.length, 1);
  }
});

test("Only the most recently armed desk receives a selection, once", async () => {
  const wire = wireDesks();
  const first = await readyToReceive(wire, 31);
  const second = await readyToReceive(wire, 32);
  assert.equal(first.el.listening.hidden, true);
  wire.timers[0]();
  await Promise.all([wire.select("First"), wire.select("Second")]);
  assert.equal(first.el.brief.value, "");
  assert.equal(second.el.brief.value, "First");
  assert.equal(wire.opened[0].text, "Second");
  assert.deepEqual(wire.focused, [32]);
});

test("An oversized selection does not deliver a prefix or consume the waiting slot", async () => {
  const wire = wireDesks();
  const { el } = await readyToReceive(wire);
  wire.chrome.tabs.update = async () => {
    throw Error("No focus");
  };
  await wire.select("x".repeat(17000));
  assert.equal(el.brief.value, "");
  assert.equal(el.run.disabled, true);
  assert.equal(el.limit.hidden, false);
  assert.equal(el.listening.hidden, false);
  await wire.select("x".repeat(16000));
  assert.equal(el.brief.value.length, 16000);
  assert.equal(el.limit.hidden, true);
  assert.equal(el.listening.hidden, true);
  assert.deepEqual(wire.opened, []);
});

test("An oversized first selection stays out of storage. A long paste can be edited intact", async () => {
  const wire = wireDesks();
  const long = "密".repeat(16000) + "尾";
  await wire.select(long);
  const [entry] = wire.opened;
  assert.ok(entry.tooLong);
  assert.equal(entry.text, undefined);
  const { el, calls } = await open({}, { entry });
  assert.equal(el.brief.value, "");
  assert.equal(el.recover.hidden, true);
  assert.equal(el.limit.hidden, false);
  assert.equal(el.run.disabled, true);
  el.brief.value = long;
  el.brief.oninput();
  await el.run.onclick();
  assert.equal(el.brief.value, long);
  assert.equal(el.limit.hidden, false);
  assert.deepEqual(calls, ["/info"]);
  el.brief.value = long.slice(1000);
  el.brief.oninput();
  assert.equal(el.run.disabled, false);
  assert.equal(el.limit.hidden, true);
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
