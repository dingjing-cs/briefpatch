const menu = "briefpatch-gemini";
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: menu,
    title: "Review in BriefPatch",
    contexts: ["selection"],
    documentUrlPatterns: ["https://gemini.google.com/*"],
  });
});

// An opt-in is valid for one empty follow-up. A closed or busy desk must
// never swallow the selection. The normal destination is always a new tab.
async function deliverFollowUp(entry) {
  try {
    const { waiting } = await chrome.storage.session.get("waiting");
    if (!waiting || waiting.until <= Date.now() || waiting.from !== entry.source.tabId)
      return false;
    const answer = await chrome.runtime.sendMessage({
      type: "briefpatch-selection",
      ticket: waiting.ticket,
      ...entry,
    });
    if (answer?.ticket !== waiting.ticket || !Number.isInteger(answer.tabId)) return false;
    // A focus failure after acknowledgement should not duplicate the selection.
    try {
      await chrome.tabs.update(answer.tabId, { active: true });
    } catch {}
    return true;
  } catch {
    return false;
  }
}

async function openDesk(text, source = null) {
  const url = new URL(chrome.runtime.getURL("index.html"));
  if (text) {
    const entry = text.length > 16000 ? { tooLong: true, source } : { text, source };
    if (source && (await deliverFollowUp(entry))) return;
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ [id]: entry });
    url.hash = id;
    try {
      await chrome.tabs.create({ url: url.href });
    } catch (error) {
      await chrome.storage.session.remove(id);
      throw error;
    }
    return;
  }
  await chrome.tabs.create({ url: url.href });
}

chrome.action.onClicked.addListener(() => openDesk());
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== menu || !info.pageUrl || info.frameId > 0) return;
  const page = new URL(info.pageUrl);
  if (page.origin !== "https://gemini.google.com") return;
  const thread = /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+\/?$/.test(page.pathname);
  const source =
    thread && Number.isInteger(tab?.id) && tab.id >= 0 ? { tabId: tab.id, href: page.href } : null;
  return openDesk(info.selectionText, source);
});
