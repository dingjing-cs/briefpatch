const menu = "briefpatch-gemini";
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: menu,
    title: "Review in BriefPatch",
    contexts: ["selection"],
    documentUrlPatterns: ["https://gemini.google.com/*"],
  });
});

async function openDesk(text) {
  const url = new URL(chrome.runtime.getURL("index.html"));
  if (text) {
    const id = crypto.randomUUID();
    await chrome.storage.session.set({[id]: text.slice(0, 16001)});
    url.hash = id;
  }
  await chrome.tabs.create({url: url.href});
}

chrome.action.onClicked.addListener(() => openDesk());
chrome.contextMenus.onClicked.addListener(info => {
  if (info.menuItemId === menu && new URL(info.pageUrl).origin === "https://gemini.google.com") {
    return openDesk(info.selectionText);
  }
});
