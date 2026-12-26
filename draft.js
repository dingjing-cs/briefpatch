"use strict";

// Chrome serializes this single function into the original tab's isolated world.
// There is deliberately no click, submit, keyboard event, or background observer.
function insertGeminiDraft(expectedUrl, text) {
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
  const fields = [...document.querySelectorAll(selector)].filter(
    (el) =>
      el.getClientRects().length > 0 &&
      !el.closest('[aria-hidden="true"],[inert]') &&
      !el.disabled &&
      !el.readOnly &&
      el.getAttribute("aria-disabled") !== "true",
  );
  if (fields.length !== 1) return "unavailable";
  const field = fields[0];
  const plain = field.tagName === "TEXTAREA";
  const read = () => (plain ? field.value : field.textContent);
  const empty = () => !read() && !field.querySelector('img,video,audio,[contenteditable="false"]');
  if (!empty()) return "occupied";
  field.focus();
  if (
    location.href !== expectedUrl ||
    !field.isConnected ||
    !empty() ||
    document.activeElement !== field
  )
    return "changed";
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
    if (!field.isContentEditable) return "unavailable";
    const selection = window.getSelection();
    if (!selection) return "unavailable";
    const range = document.createRange();
    const paragraph = field.querySelector(":scope > p:only-child");
    range.selectNodeContents(paragraph || field);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    // Keep the editor's native undo behavior. Never insert HTML or replace a draft.
    document.execCommand("insertText", false, text);
  }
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
  const fallback = "Use Copy reply and paste it manually.";
  const notes = {
    moved: "The original Gemini thread changed.",
    changed: "The page changed while the editor was opening.",
    unavailable: "Could not identify a single empty Gemini editor.",
    occupied: "The Gemini editor already contains a draft.",
    empty: "The reply is empty.",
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
    return "Cannot access the original tab. Check it before copying the reply.";
  }
  if (result !== "inserted") {
    return notes[result]
      ? notes[result] + " " + fallback
      : "Check the Gemini editor before trying again. The insertion could not be verified.";
  }
  try {
    await chrome.tabs.update(source.tabId, { active: true });
  } catch {
    return "The draft was inserted. Switch to the original Gemini tab to review it.";
  }
  return "Draft inserted. Review it in Gemini before sending.";
}
