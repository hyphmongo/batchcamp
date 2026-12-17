import browser from "webextension-polyfill";

import { backgroundStore as store } from "@/storage";

const PROBE_INTERVAL_MS = 100;
const MAX_PROBES = 30;
const MAX_SETTLED_PROBES = 10;

const answersAsBatchcamp = async (tabId: number): Promise<boolean> => {
  try {
    await browser.tabs.sendMessage(tabId, { type: "tab-opened" });
    return true;
  } catch {
    return false;
  }
};

const getTab = async (tabId: number): Promise<browser.Tabs.Tab | null> => {
  try {
    return await browser.tabs.get(tabId);
  } catch {
    return null;
  }
};

const showsWebsite = (tab: browser.Tabs.Tab): boolean =>
  /^https?:/.test(tab.url ?? "");

/** Waits for a tab to answer as batchcamp, waking it first if it is discarded. */
const holdsBatchcamp = async (tabId: number): Promise<boolean> => {
  let settledProbes = 0;
  let woken = false;

  for (let probe = 0; probe < MAX_PROBES; probe++) {
    if (await answersAsBatchcamp(tabId)) {
      return true;
    }

    const tab = await getTab(tabId);
    if (!tab || showsWebsite(tab)) {
      return false;
    }

    if (tab.discarded && !woken) {
      woken = true;
      await browser.tabs.reload(tabId);
    } else if (tab.status !== "loading") {
      settledProbes++;
    }
    if (settledProbes >= MAX_SETTLED_PROBES) {
      return false;
    }

    await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
  }

  return false;
};

/**
 * Returns the stored tab while it holds batchcamp, and forgets it otherwise.
 * A download click sent from the stored tab means it holds a Bandcamp page.
 */
export const findManagedTab = async (
  clickedTabId?: number,
): Promise<number | null> => {
  const { tabId } = await store.get();
  if (tabId == null) {
    return null;
  }
  if (tabId !== clickedTabId && (await holdsBatchcamp(tabId))) {
    return tabId;
  }
  await store.set({ tabId: null });
  return null;
};
