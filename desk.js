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
let recoveryId = null;

function rememberJob(id) {
  // Only keep a reference in this tab. Never persist the brief or reply.
  try {
    if (id) sessionStorage.setItem("briefpatch-run", id);
    else sessionStorage.removeItem("briefpatch-run");
  } catch {
    // In-memory polling still works in browsers with storage disabled.
  }
}

function savedJob() {
  try {
    const id = sessionStorage.getItem("briefpatch-run");
    if (/^[a-f0-9]{32}$/.test(id)) return id;
  } catch {}
  return null;
}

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
  if (!res.ok) {
    const err = new Error((await res.json()).error || "Relay request failed.");
    err.status = res.status;
    throw err;
  }
  return raw ? res.blob() : res.json();
}

function update() {
  const length = $("brief").value.length;
  $("count").textContent = length.toLocaleString() + " / 16,000";
  $("run").disabled = running || inserting || !$("brief").value.trim() || length > 16000;
  $("mode").disabled = running;
  $("brief").readOnly = running || !!info?.demo;
  $("reset").disabled = running || inserting;
  $("disconnect").disabled = inserting;
  $("reply").readOnly = running || inserting;
  $("recover").hidden = running || !(recoveryId || (info?.hasResult && !selectionSource));
  $("recover").textContent = recoveryId
    ? "Recover this tab’s run · " + recoveryId.slice(0, 8)
    : "Load latest run from this relay";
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
    state = await ask("/result/" + id);
    if (epoch !== generation) return;
    if (id !== state.id) throw new Error("Relay returned an unexpected run. Reconnect and retry.");
  }
  if (state.status === "failed") {
    recoveryId = null;
    rememberJob(null);
    throw new Error(state.error);
  }
  if (state.status === "done") {
    let summary = "Run " + id.slice(0, 8) + " · " + state.mode + " · " + state.base.slice(0, 10);
    if (state.patchBytes) {
      const data = await ask("/patch/" + id, null, true);
      const text = await data.text();
      if (epoch !== generation) return;
      patch = data;
      preview(text);
      summary += " · " + patch.size.toLocaleString() + " bytes";
      if (text.length > 80000 || text.split("\n").length > 1600) summary += " · preview shortened";
    }
    $("reply").value = state.reply;
    $("meta").textContent = summary;
    recoveryId = null;
    $("status").textContent = "Complete";
    showDiff(false);
  } else {
    $("status").textContent = "Ready";
  }
}

async function withRun(action, source = null, expectedId = null) {
  const epoch = generation;
  running = true;
  update();
  try {
    const result = await action();
    if (epoch !== generation) return;
    if (expectedId && expectedId !== result.id)
      throw new Error("Unexpected result. Check the relay.");
    // Preserve the displayed reply and edits until the server accepts the new job.
    clearResult();
    recoveryId = result.id || null;
    rememberJob(recoveryId);
    await watch(result, epoch);
    if (epoch === generation && source && $("reply").value && result.id) {
      returnTarget = source;
      $("draftnotice").textContent =
        "Insert draft shares the editable reply with the original Gemini chat. Review it here first. You still press Send in Gemini.";
    }
  } catch (err) {
    if (epoch !== generation) return;
    if (err.status === 404) {
      recoveryId = null;
      rememberJob(null);
    }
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
    recoveryId = !fromSelection && info.hasResult ? savedJob() : null;
    if (!recoveryId) rememberJob(null);
    if (fromSelection) info.hasResult = false;
    clearResult();
    $("status").textContent = "Ready";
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
  recoveryId = null;
  rememberJob(null);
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
$("recover").onclick = () => {
  if (running || !info || $("recover").hidden) return;
  const id = recoveryId;
  // Recovery is for reading and downloading. It never re-enables tab insertion.
  return withRun(() => ask(id ? "/result/" + id : "/latest"), null, id);
};
$("run").onclick = () => {
  if (running || inserting || $("run").disabled) return;
  if (
    ($("reply").value || patch || recoveryId) &&
    !confirm(
      "Start a new run? Save the current patch or edits first. This will replace the result in this tab.",
    )
  )
    return;
  const data = { brief: $("brief").value, mode: $("mode").value, base: info.base };
  return withRun(() => ask("/run", data), info.demo ? null : selectionSource);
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
