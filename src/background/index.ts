import browser from "webextension-polyfill";
import { parseMessage } from "@/messages";
import { initAnalytics, track } from "@/shared/analytics";
import { addBreadcrumb, captureError } from "@/shared/error-handler";
import { initSentry } from "@/shared/sentry";
import { backgroundStore as store } from "@/storage";
import type { Item } from "@/types";
import { createFilenameRouter } from "./filename-router";
import { createManagedTab } from "./tab-manager";

void initSentry("background");
void initAnalytics("background");

const setDownloadShelfEnabled = (enabled: boolean) => {
  if (typeof chrome !== "undefined" && chrome.downloads?.setUiOptions) {
    void Promise.resolve(chrome.downloads.setUiOptions({ enabled })).catch(
      () => {},
    );
  }
};

browser.tabs.onRemoved.addListener(async (tabId: number) => {
  try {
    const storage = await store.get();

    if (tabId === storage.tabId) {
      await store.set({ tabId: null, items: [] });
      setDownloadShelfEnabled(true);
    }
  } catch (error) {
    captureError(error, { tab: { tabId } }, { operation: "tab_removed" });
  }
});

let handleNewItemsLock: Promise<void> = Promise.resolve();

const DELIVERY_BREADCRUMB = "handle_new_items";
const STORAGE_RETRY_DELAY_MS = 1000;

const errorName = (error: unknown): string =>
  error instanceof Error && error.name.length > 0 ? error.name : "unknown";

const mergeItems = (existing: Item[], incoming: Item[]): Item[] => {
  const seen = new Set(existing.map((item) => item.id));
  return [...existing, ...incoming.filter((item) => !seen.has(item.id))];
};

const persistItems = async (items: Item[]): Promise<void> => {
  try {
    await store.set({ items });
  } catch (error) {
    addBreadcrumb({
      category: DELIVERY_BREADCRUMB,
      message: "Persisting merged batch failed; retrying",
      level: "warning",
      data: { error_name: errorName(error) },
    });
    await new Promise((resolve) => setTimeout(resolve, STORAGE_RETRY_DELAY_MS));
    await store.set({ items });
  }
};

const handleNewItems = async (incoming: Item[], source?: string) => {
  const releaseLock = handleNewItemsLock;
  let release: () => void;
  handleNewItemsLock = new Promise((r) => {
    release = r;
  });
  await releaseLock;
  try {
    track("items_received", {
      count: incoming.length,
      source: source ?? "unknown",
    });
    setDownloadShelfEnabled(false);

    const storage = await store.get();
    let tabId = storage.tabId;

    let tabExists = false;
    try {
      if (tabId) {
        await browser.tabs.get(tabId);
        tabExists = true;
      }
    } catch {
      tabId = null;
    }

    const items = mergeItems(storage.items, incoming);
    addBreadcrumb({
      category: DELIVERY_BREADCRUMB,
      message: "Persisting merged batch",
      level: "info",
      data: {
        incoming: incoming.length,
        merged: items.length,
        hadStoredTab: storage.tabId != null,
        tabExists,
      },
    });
    await persistItems(items);

    if (!tabId) {
      addBreadcrumb({
        category: DELIVERY_BREADCRUMB,
        message: "Opening fresh managed tab",
        level: "info",
      });
      await createManagedTab("./src/tab/index.html");
    } else {
      try {
        await browser.tabs.sendMessage(tabId, {
          type: "send-items-to-tab",
          items,
        });
        await browser.tabs.update(tabId, { active: true });
      } catch (deliveryError) {
        addBreadcrumb({
          category: DELIVERY_BREADCRUMB,
          message: "Existing tab did not respond; attempting recovery",
          level: "warning",
          data: { error_name: errorName(deliveryError) },
        });
        try {
          const tab = await browser.tabs.get(tabId);
          if (tab.discarded) {
            await browser.tabs.reload(tabId);
          }
          await browser.tabs.update(tabId, { active: true });
        } catch (recoveryError) {
          addBreadcrumb({
            category: DELIVERY_BREADCRUMB,
            message: "Tab recovery failed; opening fresh managed tab",
            level: "warning",
            data: { error_name: errorName(recoveryError) },
          });
          await store.set({ tabId: null });
          await createManagedTab("./src/tab/index.html");
        }
      }
    }
  } catch (error) {
    setDownloadShelfEnabled(true);
    captureError(
      error,
      {
        items: { count: incoming.length },
      },
      { operation: "handle_new_items", error_name: errorName(error) },
    );
  } finally {
    release!();
  }
};

const handleNewTabOpened = async (senderTabId?: number) => {
  try {
    const storage = await store.get();
    let tabId = storage.tabId;

    if (!tabId && senderTabId != null) {
      tabId = senderTabId;
      await store.set({ tabId });
    }

    if (tabId && storage.items.length > 0) {
      await browser.tabs.sendMessage(tabId, {
        type: "send-items-to-tab",
        items: storage.items,
      });
    }
  } catch (error) {
    captureError(error, {}, { operation: "handle_tab_opened" });
  }

  return true;
};

const filenameRouter = createFilenameRouter();

if (typeof chrome !== "undefined" && chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) =>
    filenameRouter.route({ url: item.url, filename: item.filename }, suggest),
  );
}

const openOrFocusTab = async () => {
  try {
    const storage = await store.get();
    let tabId = storage.tabId;

    if (tabId) {
      try {
        const tab = await browser.tabs.get(tabId);
        await browser.tabs.update(tabId, { active: true });
        if (tab.windowId != null) {
          await browser.windows?.update(tab.windowId, { focused: true });
        }
        try {
          await browser.tabs.sendMessage(tabId, { type: "show-settings" });
        } catch {}
        return;
      } catch {
        tabId = null;
      }
    }

    await createManagedTab("./src/tab/index.html#settings");
  } catch (error) {
    captureError(error, {}, { operation: "open_or_focus_tab" });
  }
};

type ActionApi = {
  onClicked: {
    addListener: (callback: () => void) => void;
  };
};
type WithActionApi = {
  action?: ActionApi;
  browserAction?: ActionApi;
};
const { action, browserAction } = browser as typeof browser & WithActionApi;
const actionApi = action ?? browserAction;
if (actionApi?.onClicked) {
  actionApi.onClicked.addListener(openOrFocusTab);
}

browser.runtime.onMessage.addListener(
  (rawMessage: unknown, sender: browser.Runtime.MessageSender) => {
    const message = parseMessage(rawMessage);
    if (!message) {
      return;
    }

    if (message.type === "register-filename") {
      filenameRouter.register(message.url, message.filename);
      return;
    }

    if (message.type === "unregister-filename") {
      filenameRouter.unregister(message.url);
      return;
    }

    if (message.type === "send-items-to-background") {
      return handleNewItems(message.items, message.source);
    }

    if (message.type === "tab-opened") {
      return handleNewTabOpened(sender.tab?.id);
    }

    if (message.type === "track-content-event") {
      track(message.event, message.properties);
      return;
    }

    if (message.type === "items-delivered") {
      return store.set({ items: [] }).catch((error) => {
        captureError(error, {}, { operation: "items_delivered" });
      });
    }

    return;
  },
);
