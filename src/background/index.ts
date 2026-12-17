import browser from "webextension-polyfill";
import { parseMessage } from "@/messages";
import { initAnalytics, track } from "@/shared/analytics";
import { addBreadcrumb, captureError } from "@/shared/error-handler";
import { initSentry } from "@/shared/sentry";
import { backgroundStore as store } from "@/storage";
import type { Item } from "@/types";
import { createFilenameRouter } from "./filename-router";
import { findManagedTab } from "./managed-tab-finder";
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

let managedTabLock: Promise<unknown> = Promise.resolve();

const withManagedTabLock = <T>(task: () => Promise<T>): Promise<T> => {
  const run = managedTabLock.then(task);
  managedTabLock = run.catch(() => {});
  return run;
};

const handleTabRemoved = async (tabId: number) => {
  try {
    const storage = await store.get();

    if (tabId === storage.tabId) {
      await store.set({ tabId: null });
      setDownloadShelfEnabled(true);
    }
  } catch (error) {
    captureError(error, { tab: { tabId } }, { operation: "tab_removed" });
  }
};

browser.tabs.onRemoved.addListener((tabId: number) =>
  withManagedTabLock(() => handleTabRemoved(tabId)),
);

const DELIVERY_BREADCRUMB = "handle_new_items";
const STORAGE_RETRY_DELAY_MS = 1000;
const MAX_FOCUS_ATTEMPTS = 5;
const FOCUS_RETRY_DELAY_MS = 200;

const errorName = (error: unknown): string =>
  error instanceof Error && error.name.length > 0 ? error.name : "unknown";

const mergeItems = (existing: Item[], incoming: Item[]): Item[] => {
  const merged = new Map(existing.map((item) => [item.id, item]));
  for (const item of incoming) {
    merged.set(item.id, item);
  }
  return [...merged.values()];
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

/** Runs a focus step, retrying briefly and then giving up without an error. */
const retryFocus = async (focus: () => Promise<unknown>): Promise<void> => {
  for (let attempt = 1; attempt <= MAX_FOCUS_ATTEMPTS; attempt++) {
    try {
      await focus();
      return;
    } catch (error) {
      addBreadcrumb({
        category: "focus_managed_tab",
        message: "Focusing the managed tab failed",
        level: "warning",
        data: { attempt, error_name: errorName(error) },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, FOCUS_RETRY_DELAY_MS));
  }
};

const openTabForItems = async () => {
  addBreadcrumb({
    category: DELIVERY_BREADCRUMB,
    message: "Opening fresh managed tab",
    level: "info",
  });
  await createManagedTab("./src/tab/index.html");
};

const handleNewItems = async (
  incoming: Item[],
  source?: string,
  senderTabId?: number,
) => {
  try {
    track("items_received", {
      count: incoming.length,
      source: source ?? "unknown",
    });
    setDownloadShelfEnabled(false);

    const tabId = await findManagedTab(senderTabId);
    const storage = await store.get();
    const items = mergeItems(storage.items, incoming);
    addBreadcrumb({
      category: DELIVERY_BREADCRUMB,
      message: "Persisting merged batch",
      level: "info",
      data: {
        incoming: incoming.length,
        merged: items.length,
        hasManagedTab: tabId != null,
      },
    });
    await persistItems(items);

    if (tabId == null) {
      await openTabForItems();
      return;
    }

    try {
      await browser.tabs.sendMessage(tabId, {
        type: "send-items-to-tab",
        items,
      });
    } catch (deliveryError) {
      addBreadcrumb({
        category: DELIVERY_BREADCRUMB,
        message: "Managed tab went away during delivery",
        level: "warning",
        data: { error_name: errorName(deliveryError) },
      });
      await store.set({ tabId: null });
      await openTabForItems();
      return;
    }
    await retryFocus(() => browser.tabs.update(tabId, { active: true }));
  } catch (error) {
    setDownloadShelfEnabled(true);
    captureError(
      error,
      {
        items: { count: incoming.length },
      },
      { operation: "handle_new_items", error_name: errorName(error) },
    );
  }
};

const findTabForOpenedPage = async (
  senderTabId?: number,
): Promise<number | null> => {
  const { tabId } = await store.get();
  if (tabId != null && tabId === senderTabId) {
    return tabId;
  }
  const managedTabId = await findManagedTab();
  if (managedTabId != null || senderTabId == null) {
    return managedTabId;
  }
  await store.set({ tabId: senderTabId });
  return senderTabId;
};

const handleNewTabOpened = async (senderTabId?: number) => {
  try {
    const tabId = await findTabForOpenedPage(senderTabId);
    const { items } = await store.get();

    if (tabId != null && items.length > 0) {
      await browser.tabs.sendMessage(tabId, {
        type: "send-items-to-tab",
        items,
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

const revealSettings = async (tabId: number): Promise<boolean> => {
  try {
    await browser.tabs.sendMessage(tabId, { type: "show-settings" });
  } catch {
    return false;
  }
  await retryFocus(async () => {
    const tab = await browser.tabs.update(tabId, { active: true });
    if (tab?.windowId != null) {
      await browser.windows?.update(tab.windowId, { focused: true });
    }
  });
  return true;
};

const openOrFocusTab = async () => {
  try {
    const tabId = await findManagedTab();
    if (tabId != null && (await revealSettings(tabId))) {
      return;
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
  actionApi.onClicked.addListener(() => withManagedTabLock(openOrFocusTab));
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
      return withManagedTabLock(() =>
        handleNewItems(message.items, message.source, sender.tab?.id),
      );
    }

    if (message.type === "tab-opened") {
      return withManagedTabLock(() => handleNewTabOpened(sender.tab?.id));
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
