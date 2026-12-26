"use strict";
const $ = (id) => document.getElementById(id);
const extension = location.protocol === "chrome-extension:";
const origin = extension ? "http://127.0.0.1:47291" : location.origin;
let token = "";
let info = null;
let patch = null;
let patchId = null;
let fileView = null;
let canContinue = false;
let parentId = null;
let lastSent = "";
let checking = false;
let running = false;
let activeRun = null;
let stopping = false;
let generation = 0;
let pendingSelection = "";
let rejectedSelection = false;
let selectionSource = null;
let returnTarget = null;
let inserting = false;
let pickup = null;
let recoveryId = null;
let viewed = null;
let forward = [];
let replyEdited = false;
const isRunId = (s) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
let chinese = navigator.language.toLowerCase().startsWith("zh");
const t = (en, zh) => (chinese ? zh : en);

// Only UI labels are translated. Leave the brief, reply and patch untouched.
function label(id, en, zh) {
  const el = $(id);
  el.dataset.en = en;
  el.dataset.zh = zh;
  el.textContent = t(en, zh);
}

function localize() {
  document.documentElement.lang = t("en", "zh-CN");
  $("language").textContent = t("中文", "English");
  for (const el of document.querySelectorAll("[data-zh]")) {
    el.dataset.en ??= el.textContent;
    el.textContent = t(el.dataset.en, el.dataset.zh);
  }
  if (!info) $("repo").textContent = t("Local desk", "本机工作台");
  $("brief").placeholder = t(
    "What should Codex do in this snapshot?",
    "希望 Codex 在这个临时副本中做什么？",
  );
  $("diff").setAttribute("aria-label", t("Patch preview", "补丁预览"));
  $("round").setAttribute("aria-label", t("This round", "仅本轮"));
  if (fileView) describeScope();
  update();
}
$("language").onclick = () => {
  chinese = !chinese;
  localize();
};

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
    throw new Error(
      t(
        "Cannot reach the local relay. Check the terminal and reconnect.",
        "无法连接本机服务。请检查终端并重新连接。",
      ),
    );
  }
  if (!res.ok) {
    const message = (await res.json()).error;
    const errors = {
      "Use the pairing key printed by this relay.": "请使用当前终端显示的配对密钥。",
      "The revision changed. Refresh and check the new revision.":
        "提交版本已改变。请先保存任务文本，再重新连接核对版本。",
      "Result unavailable. The relay keeps the four most recent runs.":
        "结果已不可用。服务只保留最近四次任务。",
      "A run is already in progress.": "已有任务正在运行，请稍后再试。",
      "That run is no longer active.": "这次任务已经结束。",
      "A patch check is in progress.": "正在检查其他补丁，请稍后再试。",
      "Prior patch unavailable. No task started.": "上次的补丁已不可用。本轮任务未启动。",
      "That patch belongs to a different commit.": "该补丁对应另一提交，无法继续修改。",
      "Check the local repository and relay.": "请检查本机仓库与服务。",
    };
    const err = new Error(
      chinese && Object.hasOwn(errors, message)
        ? errors[message]
        : message || t("Relay request failed.", "本机请求失败。"),
    );
    err.status = res.status;
    throw err;
  }
  return raw ? res.blob() : res.json();
}

function update() {
  const length = $("brief").value.length;
  const rejected = rejectedSelection && !length;
  $("limit").hidden = !rejected && length <= 16000;
  $("limit").textContent = rejected
    ? t(
        "Selection over 16,000 characters. Nothing imported. Select less or paste here.",
        "选文超过 16,000 字符，未导入。请缩短选区，或在这里粘贴。",
      )
    : t(
        "Shorten the brief to 16,000 characters before sending.",
        "请将任务缩短至 16,000 字符以内再发送。",
      );
  const eligible = extension && selectionSource && parentId && !running && !inserting && !length;
  if (pickup && !eligible) cancelPickup();
  $("pickup").hidden = !eligible;
  $("listening").hidden = !pickup?.ready;
  $("receive").textContent = pickup
    ? t("Cancel waiting", "取消等待")
    : t("Receive next Gemini selection", "接收下一段选文");
  $("count").textContent = length.toLocaleString() + " / 16,000";
  $("run").disabled = running || inserting || !$("brief").value.trim() || length > 16000;
  const canStop = !!(running && activeRun && info?.canCancel);
  $("run").hidden = canStop;
  $("cancel").hidden = !canStop;
  $("cancel").disabled = stopping || !canStop;
  $("cancel").textContent = stopping
    ? t("Stopping…", "正在停止…")
    : t("Stop run", "停止任务") + (canStop ? " · " + activeRun.slice(0, 8) : "");
  $("mode").disabled = running || !!parentId;
  $("continuation").hidden = !parentId;
  $("hint").hidden = !!parentId;
  $("detach").disabled = running;
  $("brief").readOnly = running || !!info?.demo;
  $("reset").disabled = running || inserting;
  $("disconnect").disabled = inserting;
  $("reply").readOnly = running || inserting;
  $("recover").hidden = running || !(recoveryId || (info?.hasResult && !selectionSource));
  $("recover").textContent = recoveryId
    ? t("Recover this tab’s run · ", "恢复当前标签页的任务 · ") + recoveryId.slice(0, 8)
    : t("Load latest run from this relay", "查看本机服务的最新任务");
  const before = viewed?.parent,
    after = forward.at(-1);
  $("history").hidden = (!before && !after) || !!parentId;
  $("previous").hidden = !before;
  $("newer").hidden = !after;
  $("previous").disabled = $("newer").disabled = running || inserting || checking;
  if (before)
    $("previous").textContent = t("← Previous run · ", "← 上一轮 · ") + before.slice(0, 8);
  if (after) $("newer").textContent = t("Newer run · ", "下一轮 · ") + after.slice(0, 8) + " →";
  $("copy").disabled = running || !$("reply").value.trim();
  $("copy").textContent = returnTarget
    ? t("Copy reply", "复制回复")
    : t("Copy reply for Gemini", "复制回复给 Gemini");
  $("draft").disabled = $("copy").disabled || inserting;
  $("draft").hidden = $("draftnotice").hidden = !returnTarget || $("replybox").hidden;
  $("difftab").disabled = !patch;
  $("download").disabled = !patch || !$("round").hidden;
  $("check").disabled = !patchId || running || checking;
  $("continue").hidden = !canContinue || !!parentId || $("diff").hidden;
  $("continue").disabled = running || inserting || checking;
  $("run").textContent = running
    ? t("Working…", "处理中…")
    : parentId
      ? info?.demo
        ? t("Run second example", "运行第二轮示例")
        : t("Send follow-up to Codex", "发送本轮修改给 Codex")
      : info?.demo
        ? t("Run example", "运行示例")
        : t("Send to Codex", "发送给 Codex");
}

function showDiff(on, round = false) {
  $("replytab").setAttribute("aria-pressed", String(!on && !round));
  $("difftab").setAttribute("aria-pressed", String(on));
  $("roundtab").setAttribute("aria-pressed", String(round));
  $("empty").hidden = on || round || !!viewed;
  $("replybox").hidden = on || round || !viewed;
  $("diff").hidden = !on;
  $("files").hidden = !on || !fileView || fileView.files.length < 2;
  $("scope").hidden = !on || !fileView;
  $("roundhint").hidden = $("round").hidden = !round;
  $("download").disabled = !patch || round;
  $("preflight").hidden = !on || !patchId;
  $("continue").hidden = !on || !canContinue || !!parentId;
  $("draft").hidden = $("draftnotice").hidden = !returnTarget || $("replybox").hidden;
}

function clearResult() {
  viewed = null;
  forward = [];
  replyEdited = false;
  returnTarget = null;
  label("draftnotice", "", "");
  patch = null;
  patchId = null;
  fileView = null;
  $("file").replaceChildren();
  $("scope").textContent = "";
  canContinue = false;
  parentId = null;
  lastSent = "";
  $("patchnotice").hidden = true;
  if (info?.demo) $("brief").value = info.example;
  checking = false;
  label("outcome", "", "");
  $("reply").value = "";
  label("meta", "", "");
  $("diff").replaceChildren();
  $("roundtab").hidden = true;
  $("round").replaceChildren();
  label("roundhint", "", "");
  $("error").textContent = "";
  showDiff(false);
  update();
}

// Navigation is over the complete downloaded Git diff, before preview limits.
// Paths are opaque display text. Never use them as filesystem or API arguments.
function indexPatch(text) {
  const files = [];
  let count = 0;
  for (const match of text.matchAll(/^diff --git /gm)) {
    count++;
    if (count > 501) continue;
    if (files.length) files.at(-1).end = match.index;
    if (count === 501) continue;
    const start = match.index;
    const head = text
      .slice(start, start + 1024)
      .split("\n", 1)[0]
      .slice(11);
    const middle = head.indexOf(" b/");
    const name =
      head.startsWith("a/") && middle >= 2 && head.slice(2, middle) === head.slice(middle + 3)
        ? head.slice(2, middle)
        : head;
    files.push({ start, end: text.length, name });
  }
  return { text, files, count, containsBinary: /^GIT binary patch$/m.test(text) };
}

function describeScope() {
  const { all, files, count, binary, short, selected } = fileView;
  all.textContent = t("Combined patch", "合并补丁") + " · " + count;
  const note = [];
  if (selected)
    note.push(
      t(
        "Single file preview. All actions use the combined patch.",
        "只预览这个文件。检查、保存和后续修改仍使用整个补丁。",
      ),
    );
  if (count > files.length)
    note.push(t("Only the first 500 files are listed.", "列表仅显示前 500 个文件。"));
  if (binary)
    note.push(
      t("Binary data hidden. Inspect the original patch.", "二进制数据已折叠，请核查原补丁。"),
    );
  else if (fileView.containsBinary)
    note.push(t("Another file contains binary changes.", "其他文件中含二进制改动。"));
  if (short)
    note.push(
      t(
        "Preview shortened. Save the patch to read it in full.",
        "预览已截断，请保存补丁查看全文。",
      ),
    );
  $("scope").className = fileView.containsBinary || short || count > files.length ? "warn" : "";
  $("scope").textContent = note.join(" ");
}

function showFile() {
  if (!fileView) return;
  const item = fileView.files[Number($("file").value) - 1];
  fileView.selected = !!item;
  const raw = item ? fileView.text.slice(item.start, item.end) : fileView.text;
  // Git encodes each binary body up to the next unindented file header.
  const shown = raw.replace(
    /^GIT binary patch\n[\s\S]*?(?=^diff --git |(?![\s\S]))/gm,
    "GIT binary patch\n",
  );
  fileView.binary = /^GIT binary patch$/m.test(raw);
  fileView.short = shown.length > 80000 || shown.split("\n", 1601).length > 1600;
  preview(shown);
  describeScope();
}

function loadFiles(text) {
  fileView = indexPatch(text);
  fileView.all = document.createElement("option");
  const { files, all } = fileView;
  all.value = "0";
  $("file").replaceChildren(all);
  files.forEach((file, i) => {
    const option = document.createElement("option");
    option.value = String(i + 1);
    option.textContent = i + 1 + " · " + file.name;
    $("file").append(option);
  });
  $("file").value = "0";
  showFile();
}
$("file").onchange = showFile;

function preview(text, target = "diff") {
  const frag = document.createDocumentFragment();
  for (const line of text.slice(0, 80000).split("\n").slice(0, 1600)) {
    const span = document.createElement("span");
    span.textContent = line;
    if (line.startsWith("+")) span.className = "add";
    if (line.startsWith("-")) span.className = "del";
    if (line.startsWith("@@")) span.className = "hunk";
    frag.append(span);
  }
  $(target).replaceChildren(frag);
  $(target).scrollTop = $(target).scrollLeft = 0;
}

async function readPatch(id) {
  const data = await ask("/patch/" + id, null, true);
  return { data, text: await data.text() };
}

async function watch(state, epoch, prepared = null) {
  const id = state.id;
  while (state.status === "running") {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Missing run reference.");
    activeRun = id;
    stopping = stopping || !!state.stopping;
    if (stopping) label("status", "Stopping…", "正在停止…");
    else label("status", "Running", "运行中");
    running = true;
    update();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    if (epoch !== generation) return;
    state = await ask("/result/" + id);
    if (epoch !== generation) return;
    if (id !== state.id) throw new Error("Relay returned an unexpected run. Reconnect and retry.");
  }
  activeRun = null;
  stopping = false;
  update();
  const parent = isRunId(state.parent) && id !== state.parent ? state.parent : null;
  if (state.status === "cancelled" || state.status === "failed") {
    // Neither failure nor cancellation should leave the previous patch stranded.
    recoveryId = parent;
    rememberJob(recoveryId);
    info.hasResult = false;
    $("error").textContent = state.status === "failed" ? state.error : "";
    if (state.status === "failed") label("status", "Failed", "任务失败");
    else label("status", "Stopped", "已停止");
    if (recoveryId)
      label(
        "meta",
        "No result saved. Recover the earlier patch below if still available.",
        "本轮结果已丢弃。可尝试恢复上轮补丁。",
      );
    else if (state.status === "cancelled")
      label(
        "meta",
        "This run was stopped. No reply or patch was saved.",
        "本轮任务已停止，没有保留回复或补丁。",
      );
    return;
  }
  if (state.status === "done") {
    const suffix = id.slice(0, 8) + " · " + state.mode + " · " + state.base.slice(0, 10);
    let summary = "Run " + suffix,
      zh = "任务 " + suffix;
    if (state.parent) {
      summary += " · based on " + state.parent.slice(0, 8);
      zh += " · 基于 " + state.parent.slice(0, 8);
      if (state.round === null) {
        summary += " · round comparison unavailable";
        zh += " · 无法对比本轮修改";
      }
    }
    if (state.patchBytes) {
      const { data, text } = prepared ?? (await readPatch(id));
      if (epoch !== generation) return;
      patch = data;
      patchId = id;
      if (info.demo) label("check", "Check against sample", "检查示例补丁");
      else label("check", "Check against checkout", "在原仓库检查补丁");
      const moved = !info.demo && info.base !== state.base;
      canContinue =
        !!info.canContinue &&
        !!info.allowPatch &&
        !moved &&
        state.mode === "patch" &&
        (!info.demo || (!!info.nextExample && !state.parent));
      $("outcome").className = moved ? "warn" : "";
      if (moved)
        label(
          "outcome",
          "This result is for a different commit. Check the current HEAD.",
          "结果对应另一提交。请核对当前 HEAD。",
        );
      else
        label(
          "outcome",
          "Run a local Git check without applying anything.",
          "只在本机检查，不应用补丁。",
        );
      loadFiles(text);
      summary += " · " + patch.size.toLocaleString() + " bytes";
      zh += " · " + patch.size.toLocaleString() + " 字节";
      if (fileView.short) {
        summary += " · combined preview shortened";
        zh += " · 合并预览已截断";
      }
    }
    if (state.parent && state.round?.text) {
      const parent = state.parent.slice(0, 8);
      $("roundtab").hidden = false;
      preview(state.round.text, "round");
      label(
        "roundhint",
        "Compared with " +
          parent +
          ". " +
          (state.round.shortened ? "Preview shortened. " : "") +
          (patch
            ? "Use Changes to check and save the combined patch."
            : "No combined patch to save."),
        "与 " +
          parent +
          " 对比。" +
          (state.round.shortened ? "预览已截断。" : "") +
          (patch ? "请到「代码改动」检查并保存合并补丁。" : "没有可保存的合并补丁。"),
      );
    }
    viewed = { id, base: state.base, parent };
    $("reply").value = state.reply;
    label("meta", summary, zh);
    recoveryId = null;
    if (state.mode === "patch" && (!patch || state.samePatch)) {
      $("patchnotice").hidden = false;
      if (state.samePatch) {
        label("status", "Unchanged", "补丁未变化");
        label(
          "patchnotice",
          "The saved patch is identical to the previous one. Check the reply before treating the follow-up as complete.",
          "本轮补丁与上轮完全一致。请核对回复，确认是否执行了本轮修改。",
        );
      } else if (state.parent) {
        label("status", "No net changes", "未保留改动");
        label(
          "patchnotice",
          "The result matches the original commit. The earlier patch is no longer in this result.",
          "结果已回到原提交。本轮没有保留上轮补丁的改动。",
        );
      } else {
        label("status", "No patch", "没有补丁");
        label(
          "patchnotice",
          "Git found no changes from the base commit. Check the reply and test CLI access with python smoke_cli.py --check-tools.",
          "Git 未检测到相对原提交的改动。请核对回复，可运行 python smoke_cli.py --check-tools 检查命令执行权限。",
        );
      }
    } else label("status", "Complete", "已完成");
    showDiff(false);
  } else {
    label("status", "Ready", "就绪");
  }
}

// Walk only this patch chain. Fetch the requested result and all patch bytes
// before replacing the visible run, since either can expire during navigation.
async function switchRun(newer) {
  const id = newer ? forward.at(-1) : viewed?.parent;
  if (!viewed || !isRunId(id) || running || inserting || checking || parentId) return;
  if (
    replyEdited &&
    !confirm(
      t(
        "Changing runs discards your edits to this reply. Continue?",
        "切换任务将丢弃对当前回复的编辑。继续吗？",
      ),
    )
  )
    return;
  const epoch = generation;
  running = true;
  update();
  try {
    const state = await ask("/result/" + id);
    if (epoch !== generation) return;
    if (
      state.id !== id ||
      state.status !== "done" ||
      state.mode !== "patch" ||
      state.base !== viewed.base ||
      typeof state.reply !== "string" ||
      !Number.isSafeInteger(state.patchBytes) ||
      state.patchBytes < 0 ||
      (newer ? state.parent !== viewed.id : !state.patchBytes)
    )
      throw new Error(
        t("Cannot verify this run. Current result kept.", "无法核对这次任务，已保留当前结果。"),
      );
    const prepared = state.patchBytes ? await readPatch(id) : null;
    if (epoch !== generation) return;
    if (prepared && prepared.data.size !== state.patchBytes)
      throw new Error(t("Incomplete patch. Current result kept.", "补丁不完整，已保留当前结果。"));
    const trail = newer ? forward.slice(0, -1) : [...forward, viewed.id].slice(-3);
    clearResult();
    forward = trail;
    rememberJob(id);
    await watch(state, epoch, prepared);
  } catch (err) {
    if (epoch === generation) $("error").textContent = err.message;
  } finally {
    if (epoch === generation) {
      running = false;
      update();
    }
  }
}
$("previous").onclick = () => switchRun(false);
$("newer").onclick = () => switchRun(true);

async function withRun(action, source = null, expectedId = null, sent = "") {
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
    lastSent = sent;
    recoveryId = result.id || null;
    rememberJob(recoveryId);
    await watch(result, epoch);
    if (epoch === generation && source && $("reply").value && result.id) {
      returnTarget = source;
      label(
        "draftnotice",
        "Insert draft shares the editable reply with the original Gemini chat. Review it here first. You still press Send in Gemini.",
        "填入草稿会将当前回复交给原 Gemini 网页。请先检查内容，最后仍需在 Gemini 手动发送。",
      );
    }
  } catch (err) {
    if (epoch !== generation) return;
    if (err.status === 404) {
      recoveryId = null;
      rememberJob(null);
    }
    label("status", "Check relay", "请检查本机服务");
    $("error").textContent = err.message;
    showDiff(false);
  } finally {
    if (epoch === generation) {
      running = false;
      activeRun = null;
      stopping = false;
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
    const fromSelection = (!!pendingSelection || rejectedSelection) && !info.demo;
    pendingSelection = "";
    if (!fromSelection || rejectedSelection) selectionSource = null;
    if (info.demo) rejectedSelection = false;
    $("patchmode").disabled = !info.allowPatch;
    $("mode").value = info.demo ? "patch" : "review";
    $("reset").hidden = info.demo;
    if (info.demo) {
      label(
        "privacy",
        "Only the built-in sample runs. Switch modes to compare outcomes.",
        "仅运行内置示例。切换运行方式可以对比结果。",
      );
      label(
        "hint",
        "A short sample plan for a two-line Python function.",
        "这个示例让一段 Python 函数处理空白姓名。",
      );
    } else {
      label(
        "privacy",
        "Codex can read committed files and receives this text. Only use a trusted repository.",
        "Codex 会收到这段文字，也可以读取已提交的文件。请只选择可信仓库。",
      );
      label(
        "hint",
        "Edit your selection or paste a plan before sending.",
        "发送前可编辑从 Gemini 带来的选区，也可直接粘贴方案。",
      );
    }
    recoveryId = !fromSelection && info.hasResult ? savedJob() : null;
    if (!recoveryId) rememberJob(null);
    if (fromSelection) info.hasResult = false;
    clearResult();
    label("status", "Ready", "就绪");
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
  activeRun = null;
  stopping = false;
  token = "";
  info = null;
  rejectedSelection = false;
  selectionSource = null;
  recoveryId = null;
  rememberJob(null);
  $("repo").textContent = t("Local desk", "本机工作台");
  $("brief").value = "";
  clearResult();
  $("desk").hidden = $("disconnect").hidden = true;
  $("pair").hidden = false;
  if (extension) await chrome.storage.session.remove("relayKey");
};
$("reset").onclick = () => {
  rejectedSelection = false;
  $("brief").value = "";
  selectionSource = null;
  returnTarget = null;
  update();
  $("brief").focus();
};
$("continue").onclick = () => {
  if ($("continue").hidden || $("continue").disabled || !patchId || !canContinue) return;
  parentId = patchId;
  const short = parentId.slice(0, 8);
  label("basedon", "Using patch " + short, "沿用补丁 " + short);
  $("mode").value = "patch";
  if (info.demo) $("brief").value = info.nextExample;
  else if ($("brief").value === lastSent) $("brief").value = "";
  update();
  $("brief").focus();
};
$("detach").onclick = () => {
  if (running || !parentId) return;
  rejectedSelection = false;
  parentId = null;
  if (info.demo) $("brief").value = info.example;
  else if (!$("brief").value) $("brief").value = lastSent;
  update();
};
$("brief").oninput = () => {
  rejectedSelection = false;
  update();
};
$("reply").oninput = () => {
  replyEdited = true;
  update();
};

function cancelPickup() {
  if (pickup) clearTimeout(pickup.timer);
  pickup = null;
}

$("receive").onclick = async () => {
  if ($("pickup").hidden) return;
  if (pickup) {
    cancelPickup();
    update();
    return;
  }
  const slot = { ticket: crypto.randomUUID(), from: selectionSource.tabId };
  pickup = slot;
  update();
  try {
    const tab = await chrome.tabs.getCurrent();
    if (pickup !== slot) return;
    if (!Number.isInteger(tab?.id)) throw Error();
    slot.tabId = tab.id;
    slot.until = Date.now() + 600000;
    const { ticket, from, until } = slot;
    // Only the latest request can receive. No chat URL, text, or patch is
    // needed in this slot. An abandoned ticket alone cannot accept anything.
    await chrome.storage.session.set({ waiting: { ticket, from, until } });
    if (pickup !== slot) return;
    slot.ready = true;
    slot.timer = setTimeout(() => {
      if (pickup === slot) {
        cancelPickup();
        update();
      }
    }, 600000);
  } catch {
    if (pickup !== slot) return;
    cancelPickup();
    $("error").textContent = t(
      "Could not wait for a selection. Paste the text here.",
      "无法等待选文，请直接粘贴文字。",
    );
  }
  update();
};

if (extension) {
  chrome.storage.onChanged.addListener(({ waiting }, area) => {
    if (
      area === "session" &&
      waiting &&
      pickup?.ready &&
      waiting.newValue?.ticket !== pickup.ticket
    ) {
      cancelPickup();
      update();
    }
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.type !== "briefpatch-selection") return;
    if (!pickup?.ready || pickup.ticket !== message.ticket || Date.now() >= pickup.until) return;
    if (
      !selectionSource ||
      selectionSource.tabId !== message.source?.tabId ||
      selectionSource.href !== message.source.href ||
      !parentId ||
      running ||
      inserting ||
      $("brief").value ||
      (!message.tooLong && (typeof message.text !== "string" || !message.text.trim()))
    )
      return;
    const { ticket, tabId } = pickup;
    rejectedSelection = !!message.tooLong || message.text.length > 16000;
    if (!rejectedSelection) {
      cancelPickup();
      $("brief").value = message.text;
    }
    update();
    respond({ ticket, tabId });
    $("brief").focus();
  });
}
$("cancel").onclick = async () => {
  if (!running || !activeRun || stopping || !info?.canCancel) return;
  const id = activeRun,
    epoch = generation;
  if (
    !confirm(
      t(
        "Stop run " +
          id.slice(0, 8) +
          " and discard this round? This cannot recall data already sent or undo usage.",
        "停止任务 " +
          id.slice(0, 8) +
          " 并丢弃本轮结果？已发送的内容无法撤回，已消耗的额度不会恢复。",
      ),
    )
  )
    return;
  stopping = true;
  $("error").textContent = "";
  label("status", "Stopping…", "正在停止…");
  update();
  try {
    const accepted = await ask("/cancel", { id });
    if (accepted.id !== id || !accepted.stopping)
      throw new Error(t("Stop request not confirmed.", "未确认停止请求。"));
  } catch (error) {
    if (epoch !== generation || id !== activeRun) return;
    // Keep polling. Completion can win the race with the stop request.
    if (error.status === 409) return;
    $("error").textContent = error.message;
    stopping = false;
    label("status", "Running", "运行中");
    update();
  }
};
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
      parentId
        ? t(
            "Use patch " +
              parentId.slice(0, 8) +
              " in a fresh copy? Only continue if you trust its full contents. Save your edits before replacing this result.",
            "在新副本中沿用补丁 " +
              parentId.slice(0, 8) +
              "？请确认已检查并信任补丁全文，且已保存当前编辑。继续会替换本页结果。",
          )
        : t(
            "Start a new run? Save the current patch or edits first. This will replace the result in this tab.",
            "开始新任务会覆盖当前结果。请先保存补丁和编辑过的回复。继续吗？",
          ),
    )
  )
    return;
  const data = { brief: $("brief").value, mode: $("mode").value, base: info.base };
  if (parentId) data.parent = parentId;
  return withRun(() => ask("/run", data), info.demo ? null : selectionSource, null, data.brief);
};
$("draft").onclick = async () => {
  if (!extension || !returnTarget || inserting || running || $("replybox").hidden) return;
  const target = returnTarget;
  const reply = $("reply").value;
  if (
    !reply.trim() ||
    !confirm(
      t(
        "Share the visible reply with the original Gemini tab as an unsent draft?",
        "将当前显示的回复作为未发送的草稿填入原 Gemini 标签页？",
      ),
    )
  )
    return;
  inserting = true;
  update();
  try {
    const message = await returnDraft(target, reply);
    if (returnTarget === target) label("draftnotice", ...message);
  } finally {
    inserting = false;
    update();
  }
};
$("difftab").onclick = () => showDiff(true);
$("roundtab").onclick = () => {
  if (!$("roundtab").hidden) showDiff(false, true);
};
$("replytab").onclick = () => showDiff(false);
$("check").onclick = async () => {
  if (!patchId || checking || running) return;
  const id = patchId,
    current = patch;
  checking = true;
  update();
  $("outcome").className = "";
  label("outcome", "Checking…", "正在检查…");
  try {
    const result = await ask("/check/" + id);
    if (patch !== current) return;
    const messages = {
      clean: [
        "Git check passed. Review before applying. No files changed.",
        "Git 检查通过，未改动文件。应用前请审查补丁。",
      ],
      dirty: [
        "Git check passed with local changes present. Review those changes first.",
        "Git 检查通过，但有本地改动。请先核对这些改动。",
      ],
      moved: [
        "HEAD changed. Return to the base commit in a clean checkout or run again.",
        "HEAD 已变化。请使用对应提交的干净副本，或基于新版本重跑。",
      ],
      crlf: [
        "Only the check with automatic line-ending conversion passed. Inspect local changes and run git apply --check in your own terminal.",
        "只在启用自动换行转换的检查中通过。请核对本地改动，并在自己的终端运行 git apply --check。",
      ],
      reverse: [
        "Only the reverse check passed. The changes may already be present. Inspect the files before applying again.",
        "只有反向检查通过。可能已经应用了这份补丁，请先核对文件，避免重复操作。",
      ],
      rejected: [
        "Git could not verify this patch. Inspect the checkout for conflicts.",
        "Git 检查未通过。请检查原仓库是否有冲突。",
      ],
    };
    if (result.id !== id || !Object.hasOwn(messages, result.check))
      throw new Error("Unexpected check result. Verify manually.");
    $("outcome").className = result.check === "clean" ? "" : "warn";
    label("outcome", ...messages[result.check]);
  } catch (error) {
    if (patch !== current) return;
    $("outcome").className = "warn";
    label("outcome", error.message, error.message);
  } finally {
    if (patch === current) {
      checking = false;
      update();
    }
  }
};
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("reply").value);
    $("copy").textContent = t("Copied", "已复制");
  } catch {
    showDiff(false);
    $("reply").select();
    $("error").textContent = t(
      "The browser blocked clipboard access. Copy the selected text manually.",
      "浏览器阻止了剪贴板操作。请手动复制选中的文字。",
    );
  }
};
$("download").onclick = () => {
  if (!patch || !$("round").hidden) return;
  const url = URL.createObjectURL(patch);
  const link = document.createElement("a");
  link.href = url;
  link.download = "briefpatch-" + patchId.slice(0, 8) + ".patch";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

async function restore() {
  if (!extension) return;
  const id = location.hash.slice(1);
  if (/^[0-9a-f-]{36}$/.test(id)) {
    const entry = (await chrome.storage.session.get(id))[id];
    rejectedSelection = !!entry?.tooLong;
    pendingSelection = entry?.text || "";
    selectionSource = entry?.source || null;
    await chrome.storage.session.remove(id);
    history.replaceState(null, "", location.pathname);
  }
  const { relayKey } = await chrome.storage.session.get("relayKey");
  if (relayKey) await pair(relayKey);
}
localize();
restore();
