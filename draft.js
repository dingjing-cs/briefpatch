"use strict";

// Chrome serializes this single function into the original tab's isolated world.
// There is deliberately no click, submit, keyboard event, or background observer.
async function insertGeminiDraft(expectedUrl, text) {
  if (
    location.origin !== "https://gemini.google.com" ||
    location.href !== expectedUrl ||
    !/^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+\/?$/.test(location.pathname)
  ) {
    return "moved";
  }
  if (!text.trim()) return "empty";
  const selector = [
    'rich-textarea [contenteditable="true"]',
    'input-area-v2 [contenteditable="true"][role="textbox"]',
    "input-area-v2 textarea",
    "rich-textarea textarea",
  ].join(",");
  function usable(el) {
    if (
      el.closest(
        '[aria-hidden="true"],[inert],[hidden],[aria-disabled="true"],[aria-readonly="true"]',
      ) ||
      el.matches(":disabled") ||
      el.readOnly ||
      (el.tagName !== "TEXTAREA" && !el.isContentEditable) ||
      ![...el.getClientRects()].some((r) => r.width > 0 && r.height > 0)
    )
      return false;
    if (typeof el.checkVisibility === "function")
      return el.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
        contentVisibilityAuto: true,
      });
    for (let node = el; node; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (
        style.visibility !== "visible" ||
        style.opacity === "0" ||
        style.contentVisibility === "hidden"
      )
        return false;
    }
    return true;
  }
  function onlyEditor() {
    const fields = [...document.querySelectorAll(selector)].filter(usable);
    return fields.length === 1 ? fields[0] : null;
  }
  const field = onlyEditor();
  if (!field) return "unavailable";
  const plain = field.tagName === "TEXTAREA";
  const fits = () => !plain || field.maxLength < 0 || text.length <= field.maxLength;
  function empty() {
    if (plain) return field.value === "";
    // Accept one editor placeholder. Multiple blank paragraphs can be a real draft.
    if (field.textContent || field.querySelector('[contenteditable="false"]')) return false;
    const nodes = field.childNodes;
    if (!nodes.length) return true;
    if (nodes.length !== 1) return false;
    const first = nodes[0];
    return (
      first.nodeName === "BR" ||
      (first.nodeName === "P" &&
        (!first.childNodes.length ||
          (first.childNodes.length === 1 && first.firstChild.nodeName === "BR")))
    );
  }
  const ready = () =>
    location.href === expectedUrl &&
    field.isConnected &&
    document.activeElement === field &&
    onlyEditor() === field &&
    fits() &&
    empty();
  if (!empty()) return "occupied";
  if (!fits()) return "length";
  field.focus();
  if (!ready()) return "changed";
  if (plain) {
    field.setRangeText(text, 0, field.value.length, "end");
    field.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text,
      }),
    );
  } else {
    const selection = window.getSelection();
    if (!selection) return "unavailable";
    const range = document.createRange();
    const paragraph = field.querySelector(":scope > p:only-child");
    range.selectNodeContents(paragraph || field);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    if (!ready() || !selection.isCollapsed || !field.contains(selection.anchorNode))
      return "changed";
    // Keep the editor's native undo behavior. Never insert HTML or replace a draft.
    document.execCommand("insertText", false, text);
  }
  // Let pending editor mutations run before claiming success. Never retry a write.
  await Promise.resolve();
  if (location.href !== expectedUrl || !field.isConnected || onlyEditor() !== field) return "check";
  const normalized = (s) => s.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ");
  // Paragraph editors encode one logical line per <p>. Chromium's innerText
  // adds blank lines between paragraphs, including each empty placeholder.
  const blocks = Array.from(field.childNodes || []);
  const lines =
    blocks.length > 0 &&
    blocks.every(
      (node) =>
        node.nodeName === "P" &&
        (!node.querySelector("br") ||
          (node.childNodes.length === 1 && node.firstChild.nodeName === "BR")),
    );
  const visible = plain
    ? field.value
    : lines
      ? blocks.map((node) => node.textContent).join("\n")
      : field.innerText;
  return normalized(visible) === normalized(text) ? "inserted" : "check";
}

async function returnDraft(source, text) {
  const notes = {
    moved: ["The original Gemini thread changed.", "原 Gemini 对话已变化。"],
    changed: ["The page changed while the editor was opening.", "定位输入框时页面发生了变化。"],
    unavailable: [
      "Could not identify a single empty Gemini editor.",
      "无法确定唯一的 Gemini 空白输入框。",
    ],
    occupied: ["The Gemini editor already contains a draft.", "Gemini 输入框已有草稿。"],
    length: ["The reply exceeds this editor's length limit.", "回复超出输入框的长度限制。"],
    empty: ["The reply is empty.", "回复为空。"],
  };
  let result;
  try {
    const values = await chrome.scripting.executeScript({
      target: { tabId: source.tabId },
      func: insertGeminiDraft,
      args: [source.href, text],
    });
    result = values[0]?.result;
  } catch {
    return [
      "Cannot access the original tab. Check it before copying the reply.",
      "无法访问原标签页。请先检查原对话，再手动复制回复。",
    ];
  }
  if (result !== "inserted") {
    if (Object.hasOwn(notes, result)) {
      const [en, zh] = notes[result];
      return [en + " Use Copy reply and paste it manually.", zh + "请复制回复并手动粘贴。"];
    }
    return [
      "Check the Gemini editor before trying again. The insertion could not be verified.",
      "无法确认填入结果，重试前请先查看 Gemini 输入框。",
    ];
  }
  try {
    await chrome.tabs.update(source.tabId, { active: true });
  } catch {
    return [
      "The draft was inserted. Switch to the original Gemini tab to review it.",
      "草稿已填入，请切回原 Gemini 标签页核对。",
    ];
  }
  return [
    "Draft inserted. Review it in Gemini before sending.",
    "草稿已填入，请在 Gemini 中核对后手动发送。",
  ];
}
