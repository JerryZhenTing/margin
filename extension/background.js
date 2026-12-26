// Service worker: opens the side panel and forwards browser-level gestures
// (toolbar click, context menus, keyboard commands) to it.
//
// The side panel may not be loaded when a gesture arrives, so requests are
// parked in chrome.storage.session under `pendingAction`; the panel reads the
// key on startup and watches it for changes.

const MENU_ASK = 'margin-ask-selection';
const MENU_LOAD_LINK = 'margin-load-link';
const MENU_LOAD_PAGE = 'margin-load-page';

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ASK,
      title: 'Ask Margin about “%s”',
      contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: MENU_LOAD_LINK,
      title: 'Read this link with Margin',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: MENU_LOAD_PAGE,
      title: 'Read this page with Margin',
      contexts: ['page', 'frame'],
    });
  });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

function park(action, tab) {
  // `at` makes every write distinct so storage.onChanged always fires;
  // `windowId` lets only the panel in the right window act on it.
  return chrome.storage.session.set({ pendingAction: { ...action, windowId: tab?.windowId, at: Date.now() } });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  // sidePanel.open() must run synchronously inside the user gesture.
  if (tab?.windowId != null) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  if (info.menuItemId === MENU_ASK && info.selectionText) {
    park({ type: 'ask-selection', text: info.selectionText }, tab);
  } else if (info.menuItemId === MENU_LOAD_LINK && info.linkUrl) {
    park({ type: 'load-url', url: info.linkUrl }, tab);
  } else if (info.menuItemId === MENU_LOAD_PAGE) {
    park({ type: 'load-tab' }, tab);
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-voice') return;
  if (tab?.windowId != null) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  park({ type: 'toggle-voice' }, tab);
});
