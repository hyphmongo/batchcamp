type Listener = (...args: never[]) => unknown;
type Message = { type: string };
type TabState = "loading" | "ready";

interface BatchcampPage {
  open: (tabId: number) => void;
  close: () => void;
  receive: (message: Message) => void;
}

const LOAD_MS = 250;
const BANDCAMP_TAB = 1;

/** An in-memory browser that opens, closes and messages one real batchcamp page. */
export const createHandOffBrowser = (page: BatchcampPage) => {
  const tabs = new Map<number, TabState>();
  const listeners: Record<"message" | "removed" | "clicked", Listener | null> =
    { message: null, removed: null, clicked: null };
  let nextId = 100;

  const slot = (name: keyof typeof listeners) => ({
    addListener: (listener: Listener) => {
      listeners[name] = listener;
    },
    removeListener: () => {},
  });

  const emit = (name: keyof typeof listeners, ...args: unknown[]) =>
    (listeners[name] as ((...values: unknown[]) => unknown) | null)?.(...args);

  const toBackground = async (message: unknown, tabId: number) =>
    emit("message", structuredClone(message), { tab: { id: tabId } });

  const mustGet = (id: number): TabState => {
    const state = tabs.get(id);
    if (!state) {
      throw new Error(`No tab with id: ${id}`);
    }
    return state;
  };

  return {
    api: {
      tabs: {
        onRemoved: slot("removed"),
        get: async (id: number) => ({
          id,
          status: mustGet(id) === "loading" ? "loading" : "complete",
        }),
        query: async () => [{ id: BANDCAMP_TAB, index: 0 }],
        create: async () => {
          const id = nextId++;
          tabs.set(id, "loading");
          setTimeout(() => {
            if (tabs.has(id)) {
              tabs.set(id, "ready");
              page.open(id);
            }
          }, LOAD_MS);
          return { id, index: 1 };
        },
        update: async (id: number) => {
          mustGet(id);
          return { id, windowId: 1 };
        },
        reload: async () => {},
        sendMessage: async (id: number, message: Message) => {
          const state = mustGet(id);
          if (state === "loading") {
            throw new Error("Receiving end does not exist.");
          }
          page.receive(structuredClone(message));
        },
      },
      windows: { update: async () => ({}) },
      runtime: {
        id: "test-extension",
        onMessage: slot("message"),
        getURL: (path: string) => `chrome-extension://batchcamp/${path}`,
        getManifest: () => ({ version: "0.0.0" }),
        sendMessage: (message: unknown) => toBackground(message, BANDCAMP_TAB),
      },
      action: { onClicked: slot("clicked") },
    },
    toBackground,
    clickToolbar: () => emit("clicked"),
    closeTab: () => {
      for (const id of tabs.keys()) {
        tabs.delete(id);
        page.close();
        void emit("removed", id);
      }
    },
    reset: () => {
      tabs.clear();
    },
  };
};
