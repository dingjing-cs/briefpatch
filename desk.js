"use strict";
const $ = (id) => document.getElementById(id);
const extension = location.protocol === "chrome-extension:";
const origin = extension ? "http://127.0.0.1:47291" : location.origin;
let token = "";
let info = null;
let patch = null;
let running = false;
let generation = 0;
let pendingSelection = "";
let selectionSource = null;
let returnTarget = null;
let inserting = false;

async function ask(path, body, raw = false) {
  const opts = {
    headers: { Authorization: "Bearer " + token },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  };
  if (body) {
    opts.method = "POST";
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(origin + path, opts);
  } catch {
    throw new Error("Cannot reach the local relay. Check the terminal and reconnect.");
  }
  if (!res.ok) throw new Error((await res.json()).error || "Relay request failed.");
  return raw ? res.blob() : res.json();
}

function update() {
  const length = $("brief").value.length;
  $("count").textContent = length.toLocaleString() + " / 16,000";
  $("run").disabled = running || !$("brief").value.trim() || length > 16000;
  $("mode").disabled = running;
  $("brief").readOnly = running || !!info?.demo;
  $("reset").disabled = running;
  $("copy").disabled = running || !$("reply").value.trim();
  $("copy").textContent = returnTarget ? "Copy reply" : "Copy reply for Gemini";
  $("draft").disabled = $("copy").disabled || inserting;
  $("draft").hidden = $("draftnotice").hidden = !returnTarget || $("replybox").hidden;
  $("download").disabled = $("difftab").disabled = !patch;
  $("run").textContent = running ? "Working…" : info?.demo ? "Run example" : "Send to Codex";
}

function showDiff(on) {
  $("replytab").setAttribute("aria-pressed", String(!on));
  $("difftab").setAttribute("aria-pressed", String(on));
  $("empty").hidden = on || !!$("reply").value;
  $("replybox").hidden = on || !$("reply").value;
  $("diff").hidden = !on;
  $("draft").hidden = $("draftnotice").hidden = !returnTarget || $("replybox").hidden;
}

function clearResult() {
  returnTarget = null;
  $("draftnotice").textContent = "";
  patch = null;
  $("reply").value = "";
  $("meta").textContent = "";
  $("diff").replaceChildren();
  $("error").textContent = "";
  showDiff(false);
  update();
}

function preview(text) {
  const frag = document.createDocumentFragment();
  for (const line of text.slice(0, 80000).split("\n").slice(0, 1600)) {
    const span = document.createElement("span");
    span.textContent = line;
    if (line.startsWith("+")) span.className = "add";
    if (line.startsWith("-")) span.className = "del";
    if (line.startsWith("@@")) span.className = "hunk";
    frag.append(span);
  }
  $("diff").replaceChildren(frag);
}

async function watch(state, epoch) {
  const id = state.id;
  while (state.status === "running") {
    $("status").textContent = "Running";
    running = true;
    update();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    if (epoch !== generation) return;
    state = await ask("/latest");
    if (epoch !== generation) return;
    if (id !== state.id) throw new Error("Another run replaced this result. Reconnect to see it.");
  }
  if (state.status === "failed") throw new Error(state.error);
  if (state.status === "done") {
    $("reply").value = state.reply;
    $("meta").textContent = "Latest run · " + state.mode + " · " + state.base.slice(0, 10);
    if (state.patchBytes) {
      const data = await ask("/patch/" + id, null, true);
      const text = await data.text();
      if (epoch !== generation) return;
      patch = data;
      preview(text);
      $("meta").textContent += " · " + patch.size.toLocaleString() + " bytes";
      if (text.length > 80000 || text.split("\n").length > 1600)
        $("meta").textContent += " · preview shortened";
    }
    $("status").textContent = "Complete";
    showDiff(false);
  } else {
    $("status").textContent = "Ready";
  }
}

async function withRun(action, source = null) {
  const epoch = generation;
  running = true;
  update();
  try {
    const result = await action();
    if (epoch === generation) await watch(result, epoch);
    if (epoch === generation && source && $("reply").value) {
      returnTarget = source;
      $("draftnotice").textContent =
        "Insert draft shares the editable reply with the original Gemini chat. Review it here first. You still press Send in Gemini.";
    }
  } catch (err) {
    if (epoch !== generation) return;
    $("status").textContent = "Check relay";
    $("error").textContent = err.message;
    showDiff(false);
  } finally {
    if (epoch === generation) {
      running = false;
      update();
    }
  }
}

async function pair(key) {
  $("pairerror").textContent = "";
  $("pair").querySelector("button").disabled = true;
  try {
    token = key.trim();
    info = await ask("/info");
    if (extension) await chrome.storage.session.set({ relayKey: token });
    $("key").value = "";
    $("pair").hidden = true;
    $("disconnect").hidden = $("desk").hidden = false;
    $("repo").textContent = info.project + " @ " + info.base.slice(0, 10);
    $("notice").hidden = !info.demo;
    $("brief").value = info.demo ? info.example : pendingSelection;
    const fromSelection = !!pendingSelection && !info.demo;
    pendingSelection = "";
    if (!fromSelection) selectionSource = null;
    $("patchmode").disabled = !info.allowPatch;
    $("mode").value = info.demo ? "patch" : "review";
    $("reset").hidden = info.demo;
    $("privacy").textContent = info.demo
      ? "Only the built-in sample runs. Switch modes to compare outcomes."
      : "Codex can read committed files and receives this text. Only use a trusted repository.";
    $("hint").textContent = info.demo
      ? "A short sample plan for a two-line Python function."
      : "Edit your selection or paste a plan before sending.";
    clearResult();
    // Keep an unrelated answer out of the desk opened for this selection.
    if (fromSelection) $("status").textContent = "Ready";
    else await withRun(() => ask("/latest"));
  } catch (err) {
    token = "";
    $("pairerror").textContent = err.message;
    if (extension) await chrome.storage.session.remove("relayKey");
  } finally {
    $("pair").querySelector("button").disabled = false;
  }
}

$("pair").addEventListener("submit", (e) => {
  e.preventDefault();
  pair($("key").value);
});
$("disconnect").onclick = async () => {
  generation++;
  running = false;
  token = "";
  info = null;
  selectionSource = null;
  $("repo").textContent = "Local desk";
  $("brief").value = "";
  clearResult();
  $("desk").hidden = $("disconnect").hidden = true;
  $("pair").hidden = false;
  if (extension) await chrome.storage.session.remove("relayKey");
};
$("reset").onclick = () => {
  $("brief").value = "";
  selectionSource = null;
  returnTarget = null;
  update();
  $("brief").focus();
};
$("brief").oninput = $("reply").oninput = update;
$("run").onclick = () => {
  if (running) return;
  if (
    ($("reply").value || patch) &&
    !confirm("Replace the latest result? Save any patch or edits first.")
  )
    return;
  clearResult();
  const data = { brief: $("brief").value, mode: $("mode").value, base: info.base };
  withRun(() => ask("/run", data), info.demo ? null : selectionSource);
};
$("draft").onclick = async () => {
  if (!extension || !returnTarget || inserting || running || $("replybox").hidden) return;
  const target = returnTarget;
  const reply = $("reply").value;
  if (
    !reply.trim() ||
    !confirm("Share the visible reply with the original Gemini tab as an unsent draft?")
  )
    return;
  inserting = true;
  update();
  try {
    const message = await returnDraft(target, reply);
    if (returnTarget === target) $("draftnotice").textContent = message;
  } finally {
    inserting = false;
    update();
  }
};
$("difftab").onclick = () => showDiff(true);
$("replytab").onclick = () => showDiff(false);
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("reply").value);
    $("copy").textContent = "Copied";
  } catch {
    showDiff(false);
    $("reply").select();
    $("error").textContent =
      "The browser blocked clipboard access. Copy the selected text manually.";
  }
};
$("download").onclick = () => {
  const url = URL.createObjectURL(patch);
  const link = document.createElement("a");
  link.href = url;
  link.download = "briefpatch.patch";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

async function restore() {
  if (!extension) return;
  const id = location.hash.slice(1);
  if (/^[0-9a-f-]{36}$/.test(id)) {
    const entry = (await chrome.storage.session.get(id))[id];
    pendingSelection = entry?.text || "";
    selectionSource = entry?.source || null;
    await chrome.storage.session.remove(id);
    history.replaceState(null, "", location.pathname);
  }
  const { relayKey } = await chrome.storage.session.get("relayKey");
  if (relayKey) await pair(relayKey);
}
restore();
