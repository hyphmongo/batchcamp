type Page = "batchcamp" | "bandcamp" | "other site";
type Listener = (...args: never[]) => unknown;

interface FakeTab {
  id: number;
  page: Page;
  status: "loading" | "complete";
  discarded: boolean;
  albums: string[];
  showsSettings: boolean;
}

interface FakeMessage {
  type: string;
  items?: { id: string }[];
}

const LOAD_MS = 250;
const ACKNOWLEDGE_MS = 5;

/** An in-memory browser whose batchcamp pages receive albums like the real tab. */
export const createFakeBrowser = () => {
  const tabs = new Map<number, FakeTab>();
  const deliveries: string[] = [];
  const listeners: Record<"message" | "removed" | "clicked", Listener | null> =
    { message: null, removed: null, clicked: null };
  let nextId = 100;
  let activeId: number | null = null;
  let hasWindows = true;
  let focusFailures = 0;
  let beforeMessage: ((tabId: number, message: FakeMessage) => void) | null =
    null;

  const emit = (name: keyof typeof listeners, ...args: unknown[]) =>
    (listeners[name] as ((...values: unknown[]) => unknown) | null)?.(...args);

  const mustGet = (id: number): FakeTab => {
    const tab = tabs.get(id);
    if (!tab) {
      throw new Error(`No tab with id: ${id}`);
    }
    return tab;
  };

  const describeTab = (tab: FakeTab) => ({
    id: tab.id,
    index: 0,
    windowId: 1,
    status: tab.status,
    discarded: tab.discarded,
    ...(tab.page === "bandcamp" ? { url: "https://bandcamp.com/about" } : {}),
  });

  const load = (tab: FakeTab, page: Page, showsSettings = false) => {
    Object.assign(tab, {
      page,
      showsSettings,
      status: "loading",
      discarded: false,
      albums: [],
    });
    setTimeout(() => {
      if (tabs.get(tab.id) !== tab || tab.page !== page) {
        return;
      }
      tab.status = "complete";
      if (page === "batchcamp") {
        emit("message", { type: "tab-opened" }, { tab: { id: tab.id } });
      }
    }, LOAD_MS);
  };

  const addTab = (id: number, page: Page, overrides: Partial<FakeTab> = {}) => {
    tabs.set(id, {
      id,
      page,
      status: "complete",
      discarded: false,
      albums: [],
      showsSettings: false,
      ...overrides,
    });
    activeId = id;
  };

  const receive = (tab: FakeTab, message: FakeMessage) => {
    if (message.type === "show-settings") {
      tab.showsSettings = true;
    }
    if (message.type !== "send-items-to-tab") {
      return;
    }
    for (const { id } of message.items ?? []) {
      if (!tab.albums.includes(id)) {
        tab.albums.push(id);
        deliveries.push(id);
      }
    }
    setTimeout(
      () =>
        emit("message", { type: "items-delivered" }, { tab: { id: tab.id } }),
      ACKNOWLEDGE_MS,
    );
  };

  const closeTab = (id: number) => {
    tabs.delete(id);
    void emit("removed", id);
  };

  const listenerSlot = (name: keyof typeof listeners) => ({
    addListener: (listener: Listener) => {
      listeners[name] = listener;
    },
  });

  return {
    api: {
      tabs: {
        onRemoved: listenerSlot("removed"),
        get: async (id: number) => describeTab(mustGet(id)),
        query: async () =>
          [...tabs.values()]
            .filter((tab) => tab.id === activeId)
            .map(describeTab),
        create: async ({ url }: { url: string }) => {
          const id = nextId++;
          addTab(id, "batchcamp");
          load(mustGet(id), "batchcamp", url.endsWith("#settings"));
          return describeTab(mustGet(id));
        },
        update: async (id: number, { active }: { active?: boolean }) => {
          const tab = mustGet(id);
          if (active) {
            if (focusFailures > 0) {
              focusFailures--;
              throw new Error("Tabs cannot be edited right now");
            }
            activeId = id;
          }
          return describeTab(tab);
        },
        reload: async (id: number) => {
          const tab = mustGet(id);
          load(tab, tab.page);
        },
        sendMessage: async (id: number, message: FakeMessage) => {
          beforeMessage?.(id, message);
          const tab = tabs.get(id);
          const listening =
            tab?.page === "batchcamp" &&
            tab.status === "complete" &&
            !tab.discarded;
          if (!tab || !listening) {
            throw new Error("Receiving end does not exist.");
          }
          receive(tab, message);
        },
      },
      get windows() {
        return hasWindows ? { update: async () => ({}) } : undefined;
      },
      runtime: {
        onMessage: listenerSlot("message"),
        getURL: (path: string) => `chrome-extension://batchcamp/${path}`,
      },
      action: { onClicked: listenerSlot("clicked") },
    },
    reset: () => {
      tabs.clear();
      deliveries.length = 0;
      activeId = null;
      hasWindows = true;
      focusFailures = 0;
      beforeMessage = null;
    },
    addTab,
    openBatchcamp: (id: number) => {
      addTab(id, "batchcamp");
      load(mustGet(id), "batchcamp");
    },
    navigate: (id: number, page: Page) => load(mustGet(id), page),
    removeWindowsApi: () => {
      hasWindows = false;
    },
    failFocus: (times: number) => {
      focusFailures = times;
    },
    closeBeforeMessage: (id: number, type: string) => {
      beforeMessage = (tabId, message) => {
        if (tabId === id && message.type === type && tabs.has(id)) {
          closeTab(id);
        }
      };
    },
    clickDownload: (fromTabId: number, ...ids: string[]) => {
      const items = ids.map((id) => ({
        id,
        title: `Album ${id}`,
        status: "pending",
        url: `https://bandcamp.com/download?id=${id}`,
      }));
      return emit(
        "message",
        { type: "send-items-to-background", items },
        { tab: { id: fromTabId } },
      );
    },
    clickToolbar: () => emit("clicked"),
    batchcampTabs: () =>
      [...tabs.values()].filter((tab) => tab.page === "batchcamp"),
    pageIn: (id: number) => tabs.get(id)?.page,
    activeTabId: () => activeId,
    deliveries: () => [...deliveries].sort(),
  };
};
