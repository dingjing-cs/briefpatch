const menu = "briefpatch-gemini";
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: menu,
    title: "Review in BriefPatch",
    contexts: ["selection"],
    documentUrlPatterns: ["https://gemini.google.com/*"],
  });
});

async function openDesk(text, source = null) {
  const url = new URL(chrome.runtime.getURL("index.html"));
  if (text) {
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ [id]: { text: text.slice(0, 16001), source } });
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
