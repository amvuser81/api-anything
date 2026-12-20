/* Background service worker: side panel behavior, tab screenshots, and page-stop routing. */
(() => {
  "use strict";

  let panelPort = null;

  function enablePanelOnAction() {
    try {
      if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
        chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
      }
    } catch (_) {
      // Older Chrome builds ignore this; the popup-less action still opens the side panel manually.
    }
  }

  enablePanelOnAction();

  chrome.runtime.onInstalled.addListener(() => {
    enablePanelOnAction();
    // Inject the content script into tabs that were already open before the extension loaded.
    chrome.tabs.query({ url: ["http://*/*", "https://*/*"] }, (tabs) => {
      for (const tab of tabs) {
        if (typeof tab.id === "number") {
          chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
        }
      }
    });
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "sidepanel") return;
    panelPort = port;
    port.onDisconnect.addListener(() => {
      if (panelPort === port) panelPort = null;
    });
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return undefined;

    if (msg.type === "AA_PING") {
      sendResponse({ ok: true });
      return undefined;
    }

    if (msg.type === "AA_CAPTURE_TAB") {
      const windowId = Number.isInteger(msg.windowId) ? msg.windowId : undefined;
      chrome.tabs
        .captureVisibleTab(windowId, { format: "png" })
        .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
        .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
      return true;
    }

    if (msg.type === "AA_OPEN_TAB") {
      chrome.tabs
        .create({ url: String(msg.url || "about:blank"), active: true })
        .then((tab) => sendResponse({ ok: true, tabId: tab.id }))
        .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
      return true;
    }

    if (msg.type === "AA_PAGE_STOP") {
      if (panelPort) {
        try {
          panelPort.postMessage({ type: "AA_STOP_FROM_PAGE" });
        } catch (_) {
          // the side panel may have closed
        }
      }
      sendResponse({ ok: true });
      return undefined;
    }

    return undefined;
  });
})();
