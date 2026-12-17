import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Item } from "@/types";

const mocks = vi.hoisted(() => ({
  onMessageListener: {
    current: null as ((message: unknown, sender: unknown) => unknown) | null,
  },
  onRemovedListener: {
    current: null as ((tabId: number) => unknown) | null,
  },
  onClickedListener: {
    current: null as (() => unknown) | null,
  },
  tabsGet: vi.fn(),
  tabsSendMessage: vi.fn(),
  tabsUpdate: vi.fn(),
  tabsReload: vi.fn(),
  windowsUpdate: vi.fn(),
  windowsApi: { current: undefined as object | undefined },
  storeGet: vi.fn(),
  storeSet: vi.fn(),
  createManagedTab: vi.fn(),
  captureError: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

vi.mock("webextension-polyfill", () => ({
  default: {
    tabs: {
      onRemoved: {
        addListener: (listener: (tabId: number) => unknown) => {
          mocks.onRemovedListener.current = listener;
        },
      },
      get: mocks.tabsGet,
      sendMessage: mocks.tabsSendMessage,
      update: mocks.tabsUpdate,
      reload: mocks.tabsReload,
    },
    get windows() {
      return mocks.windowsApi.current;
    },
    runtime: {
      onMessage: {
        addListener: (
          listener: (message: unknown, sender: unknown) => unknown,
        ) => {
          mocks.onMessageListener.current = listener;
        },
      },
    },
    action: {
      onClicked: {
        addListener: (listener: () => unknown) => {
          mocks.onClickedListener.current = listener;
        },
      },
    },
  },
}));

vi.mock("@/storage", () => ({
  backgroundStore: { get: mocks.storeGet, set: mocks.storeSet },
}));

vi.mock("@/shared/sentry", () => ({ initSentry: vi.fn() }));
vi.mock("@/shared/analytics", () => ({
  initAnalytics: vi.fn(),
  track: vi.fn(),
}));
vi.mock("@/shared/error-handler", () => ({
  captureError: mocks.captureError,
  addBreadcrumb: mocks.addBreadcrumb,
}));
vi.mock("@/background/tab-manager", () => ({
  createManagedTab: mocks.createManagedTab,
}));

const setUiOptions = vi.fn();
(globalThis as { chrome?: unknown }).chrome = {
  downloads: { setUiOptions },
};

await import("@/background/index");

const dispatch = (message: unknown, sender: unknown = {}) =>
  mocks.onMessageListener.current?.(message, sender);

const makeItem = (id: string): Item => ({
  id,
  title: `Item ${id}`,
  status: "pending",
  url: `https://bandcamp.com/track/${id}`,
  format: "mp3-320",
});

const RECEIVER_MISSING = new Error(
  "Could not establish connection. Receiving end does not exist.",
);

const answerOnlyFrom = (...tabIds: number[]) => {
  mocks.tabsSendMessage.mockImplementation(async (tabId: number) => {
    if (!tabIds.includes(tabId)) {
      throw RECEIVER_MISSING;
    }
  });
};

const useStatefulStore = (initial: { tabId: number | null; items: Item[] }) => {
  let state = initial;
  mocks.storeGet.mockImplementation(async () => state);
  mocks.storeSet.mockImplementation(async (value: Partial<typeof state>) => {
    state = { ...state, ...value };
  });
  mocks.createManagedTab.mockImplementation(async () => {
    state = { ...state, tabId: 20 };
    return 20;
  });
  return { current: () => state };
};

const withoutRealDelays = async (action: () => unknown) => {
  vi.useFakeTimers();
  try {
    const result = action();
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
  } finally {
    vi.useRealTimers();
  }
};

beforeEach(() => {
  mocks.storeGet.mockReset().mockResolvedValue({ tabId: null, items: [] });
  mocks.storeSet.mockReset().mockResolvedValue(undefined);
  mocks.tabsGet.mockReset().mockRejectedValue(new Error("no tab"));
  mocks.tabsSendMessage.mockReset().mockResolvedValue(undefined);
  mocks.tabsUpdate.mockReset().mockResolvedValue(undefined);
  mocks.tabsReload.mockReset().mockResolvedValue(undefined);
  mocks.windowsUpdate.mockReset().mockResolvedValue(undefined);
  mocks.windowsApi.current = { update: mocks.windowsUpdate };
  mocks.createManagedTab.mockReset().mockResolvedValue(undefined);
  mocks.captureError.mockReset();
  mocks.addBreadcrumb.mockReset();
  setUiOptions.mockReset().mockResolvedValue(undefined);
});

describe("background item delivery", () => {
  it("keeps stored items after sending them to an existing tab", async () => {
    const item = makeItem("a");
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsUpdate.mockResolvedValue({ id: 7, windowId: 3 });

    await dispatch({ type: "send-items-to-background", items: [item] });

    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(7, {
      type: "send-items-to-tab",
      items: [item],
    });
    expect(mocks.storeSet).not.toHaveBeenCalledWith({ items: [] });
    expect(mocks.windowsUpdate).not.toHaveBeenCalled();
  });

  it("keeps stored items after answering tab-opened", async () => {
    const item = makeItem("a");
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [item] });

    await dispatch({ type: "tab-opened" });

    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(7, {
      type: "send-items-to-tab",
      items: [item],
    });
    expect(mocks.storeSet).not.toHaveBeenCalledWith({ items: [] });
  });

  it("adopts the sender tab when tab-opened arrives with no stored tabId", async () => {
    const item = makeItem("a");
    mocks.storeGet.mockResolvedValue({ tabId: null, items: [item] });

    await dispatch({ type: "tab-opened" }, { tab: { id: 9 } });

    expect(mocks.storeSet).toHaveBeenCalledWith({ tabId: 9 });
    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(9, {
      type: "send-items-to-tab",
      items: [item],
    });
  });

  it("clears stored items when the tab acknowledges delivery", async () => {
    await dispatch({ type: "items-delivered" });

    expect(mocks.storeSet).toHaveBeenCalledWith({ items: [] });
  });

  it("merges a new batch with undelivered items instead of overwriting", async () => {
    const undelivered = makeItem("a");
    const incoming = makeItem("b");
    mocks.storeGet.mockResolvedValue({ tabId: null, items: [undelivered] });

    await dispatch({ type: "send-items-to-background", items: [incoming] });

    expect(mocks.storeSet).toHaveBeenCalledWith({
      items: [undelivered, incoming],
    });
    expect(mocks.createManagedTab).toHaveBeenCalled();
  });

  it("re-enables the download shelf when opening the managed tab fails", async () => {
    mocks.createManagedTab.mockRejectedValue(new Error("tab create failed"));

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(setUiOptions).toHaveBeenCalledWith({ enabled: false });
    expect(setUiOptions).toHaveBeenLastCalledWith({ enabled: true });
  });

  it("tags the terminal failure with the error name for triage", async () => {
    const failure = new Error("Tabs cannot be edited right now");
    failure.name = "TabDragError";
    mocks.createManagedTab.mockRejectedValue(failure);

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(mocks.captureError).toHaveBeenCalledWith(
      failure,
      { items: { count: 1 } },
      { operation: "handle_new_items", error_name: "TabDragError" },
    );
  });

  it("leaves a breadcrumb trail describing the delivery path before it fails", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: null, items: [makeItem("a")] });
    mocks.storeSet.mockRejectedValue(new Error("storage unavailable"));

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("b")],
    });

    expect(mocks.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "handle_new_items",
        message: "Persisting merged batch",
        data: expect.objectContaining({ incoming: 1, merged: 2 }),
      }),
    );
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.any(Error),
      { items: { count: 1 } },
      expect.objectContaining({ operation: "handle_new_items" }),
    );
  });

  it("retries a transient items write and still opens the tab", async () => {
    mocks.storeSet
      .mockRejectedValueOnce(new Error("transient storage error"))
      .mockResolvedValue(undefined);

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(mocks.storeSet).toHaveBeenCalledTimes(2);
    expect(mocks.createManagedTab).toHaveBeenCalledWith("./src/tab/index.html");
    expect(mocks.captureError).not.toHaveBeenCalled();
  });

  it("reports the items write only after the retry also fails", async () => {
    mocks.storeSet.mockRejectedValue(new Error("storage unavailable"));

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(mocks.storeSet).toHaveBeenCalledTimes(2);
    expect(mocks.createManagedTab).not.toHaveBeenCalled();
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.any(Error),
      { items: { count: 1 } },
      expect.objectContaining({ operation: "handle_new_items" }),
    );
  });

  it("keeps the shelf hidden when delivery to the managed tab succeeds", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7 });

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(setUiOptions).toHaveBeenLastCalledWith({ enabled: false });
  });

  it("survives the shelf API rejecting (another extension owns it)", async () => {
    setUiOptions.mockRejectedValue(new Error("shelf owned elsewhere"));
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7 });

    await expect(
      dispatch({ type: "send-items-to-background", items: [makeItem("a")] }),
    ).resolves.toBeUndefined();
  });

  it("wakes a discarded managed tab and refocuses it instead of dropping the tabId", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7, discarded: true });
    mocks.tabsSendMessage.mockRejectedValueOnce(RECEIVER_MISSING);

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(mocks.tabsReload).toHaveBeenCalledExactlyOnceWith(7);
    expect(mocks.tabsUpdate).toHaveBeenCalledWith(7, { active: true });
    expect(mocks.storeSet).not.toHaveBeenCalledWith({ tabId: null });
    expect(mocks.createManagedTab).not.toHaveBeenCalled();
    expect(mocks.captureError).not.toHaveBeenCalled();
  });

  it("refocuses a still-loading managed tab without reloading it", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({
      id: 7,
      discarded: false,
      status: "loading",
    });
    mocks.tabsSendMessage.mockRejectedValueOnce(RECEIVER_MISSING);

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(mocks.tabsReload).not.toHaveBeenCalled();
    expect(mocks.tabsUpdate).toHaveBeenCalledWith(7, { active: true });
    expect(mocks.createManagedTab).not.toHaveBeenCalled();
    expect(mocks.captureError).not.toHaveBeenCalled();
  });

  it("opens a fresh tab when the managed tab vanished mid-delivery", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsGet
      .mockResolvedValueOnce({ id: 7 })
      .mockRejectedValue(new Error("no tab"));
    mocks.tabsSendMessage.mockRejectedValue(RECEIVER_MISSING);

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a")],
    });

    expect(mocks.storeSet).toHaveBeenCalledWith({ tabId: null });
    expect(mocks.createManagedTab).toHaveBeenCalledWith("./src/tab/index.html");
  });

  it("does not duplicate an undelivered item resent in a new batch", async () => {
    const undelivered = makeItem("a");
    mocks.storeGet.mockResolvedValue({ tabId: null, items: [undelivered] });

    await dispatch({
      type: "send-items-to-background",
      items: [makeItem("a"), makeItem("b")],
    });

    expect(mocks.storeSet).toHaveBeenCalledWith({
      items: [undelivered, makeItem("b")],
    });
  });

  it("ignores a malformed runtime message", async () => {
    await dispatch({ type: "bogus" });

    expect(mocks.storeSet).not.toHaveBeenCalled();
    expect(mocks.tabsSendMessage).not.toHaveBeenCalled();
    expect(mocks.createManagedTab).not.toHaveBeenCalled();
  });
});

describe("managed tab navigated to another page", () => {
  const clickDownload = (senderTabId: number) =>
    dispatch(
      { type: "send-items-to-background", items: [makeItem("a")] },
      { tab: { id: senderTabId } },
    );

  const expectFreshTabOnly = () => {
    expect(mocks.createManagedTab).toHaveBeenCalledExactlyOnceWith(
      "./src/tab/index.html",
    );
    expect(mocks.tabsUpdate).not.toHaveBeenCalled();
    expect(mocks.captureError).not.toHaveBeenCalled();
  };

  it.each([
    ["has finished loading", { status: "complete" }],
    ["never finishes loading", { status: "loading" }],
  ])("opens a fresh tab when the other page %s", async (_label, tab) => {
    const store = useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7, ...tab });
    answerOnlyFrom();

    await withoutRealDelays(() => clickDownload(12));

    expectFreshTabOnly();
    expect(mocks.tabsReload).not.toHaveBeenCalled();
    expect(store.current()).toEqual({ tabId: 20, items: [makeItem("a")] });
  });

  it("opens a fresh tab at once when the click comes from the stored tab", async () => {
    useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7, status: "loading" });
    answerOnlyFrom();

    await clickDownload(7);

    expectFreshTabOnly();
    expect(mocks.tabsGet).not.toHaveBeenCalled();
  });

  it("opens a fresh tab at once when the stored tab shows a Bandcamp page", async () => {
    useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({
      id: 7,
      status: "loading",
      url: "https://bandcamp.com/about",
    });
    answerOnlyFrom();

    await clickDownload(12);

    expectFreshTabOnly();
    expect(mocks.tabsGet).toHaveBeenCalledOnce();
  });

  it("opens a fresh tab when a woken tab turns out to hold another page", async () => {
    useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet
      .mockResolvedValueOnce({ id: 7, discarded: true })
      .mockResolvedValue({ id: 7, discarded: false, status: "complete" });
    answerOnlyFrom();

    await withoutRealDelays(() => clickDownload(12));

    expectFreshTabOnly();
  });

  it("does not hand a fresh tab items that were delivered while it was deciding", async () => {
    const store = useStatefulStore({ tabId: 7, items: [makeItem("old")] });
    mocks.tabsGet.mockResolvedValue({ id: 7, status: "complete" });
    answerOnlyFrom();

    await withoutRealDelays(() => {
      const click = clickDownload(12);
      setTimeout(() => dispatch({ type: "items-delivered" }), 50);
      return click;
    });

    expect(store.current().items).toEqual([makeItem("a")]);
  });

  it("opens one tab when the toolbar icon is clicked during a download click", async () => {
    useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7, status: "complete" });
    answerOnlyFrom(20);

    await withoutRealDelays(() =>
      Promise.all([clickDownload(12), mocks.onClickedListener.current?.()]),
    );

    expect(mocks.createManagedTab).toHaveBeenCalledOnce();
  });

  it("delivers to a newly opened batchcamp page and follows it", async () => {
    const store = useStatefulStore({ tabId: 7, items: [makeItem("a")] });
    mocks.tabsGet.mockResolvedValue({ id: 7, status: "complete" });
    answerOnlyFrom(9);

    await withoutRealDelays(() =>
      dispatch({ type: "tab-opened" }, { tab: { id: 9 } }),
    );

    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(9, {
      type: "send-items-to-tab",
      items: [makeItem("a")],
    });
    expect(store.current().tabId).toBe(9);
    expect(mocks.captureError).not.toHaveBeenCalled();
  });

  it("follows a newly opened batchcamp page when nothing is waiting", async () => {
    const store = useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7, status: "complete" });
    answerOnlyFrom(9);

    await withoutRealDelays(() =>
      dispatch({ type: "tab-opened" }, { tab: { id: 9 } }),
    );

    expect(store.current().tabId).toBe(9);
  });

  it("keeps the stored tab while it still answers", async () => {
    const store = useStatefulStore({ tabId: 7, items: [makeItem("a")] });
    answerOnlyFrom(7, 9);

    await dispatch({ type: "tab-opened" }, { tab: { id: 9 } });

    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(7, {
      type: "send-items-to-tab",
      items: [makeItem("a")],
    });
    expect(store.current().tabId).toBe(7);
  });
});

describe("managed tab lifecycle", () => {
  const removeTab = (tabId: number) => mocks.onRemovedListener.current?.(tabId);

  it("clears the stored tab and items when the managed tab is closed", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [makeItem("a")] });

    await removeTab(7);

    expect(mocks.storeSet).toHaveBeenCalledWith({ tabId: null, items: [] });
    expect(setUiOptions).toHaveBeenCalledWith({ enabled: true });
  });

  it("ignores closure of an unrelated tab", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });

    await removeTab(99);

    expect(mocks.storeSet).not.toHaveBeenCalled();
  });

  it("reports, rather than throws, when shutdown breaks the store access", async () => {
    mocks.storeGet.mockRejectedValue(
      new Error("The browser is shutting down."),
    );

    await expect(removeTab(7)).resolves.toBeUndefined();

    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.any(Error),
      { tab: { tabId: 7 } },
      { operation: "tab_removed" },
    );
  });
});

describe("toolbar action opens settings", () => {
  const clickAction = () => mocks.onClickedListener.current?.();

  it("focuses the existing tab and reveals settings", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsUpdate.mockResolvedValue({ id: 7, windowId: 3 });

    await clickAction();

    expect(mocks.tabsUpdate).toHaveBeenCalledWith(7, { active: true });
    expect(mocks.windowsUpdate).toHaveBeenCalledWith(3, { focused: true });
    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(7, {
      type: "show-settings",
    });
    expect(mocks.createManagedTab).not.toHaveBeenCalled();
  });

  it("reveals settings in the existing tab where the windows API is missing", async () => {
    mocks.windowsApi.current = undefined;
    mocks.storeGet.mockResolvedValue({ tabId: 7, items: [] });
    mocks.tabsUpdate.mockResolvedValue({ id: 7, windowId: 3 });

    await clickAction();

    expect(mocks.tabsUpdate).toHaveBeenCalledWith(7, { active: true });
    expect(mocks.tabsSendMessage).toHaveBeenCalledWith(7, {
      type: "show-settings",
    });
    expect(mocks.createManagedTab).not.toHaveBeenCalled();
  });

  it("opens a new settings tab when the stored tab holds another page", async () => {
    useStatefulStore({ tabId: 7, items: [] });
    mocks.tabsGet.mockResolvedValue({ id: 7, windowId: 3, status: "complete" });
    answerOnlyFrom();

    await withoutRealDelays(clickAction);

    expect(mocks.createManagedTab).toHaveBeenCalledExactlyOnceWith(
      "./src/tab/index.html#settings",
    );
    expect(mocks.tabsUpdate).not.toHaveBeenCalled();
    expect(mocks.windowsUpdate).not.toHaveBeenCalled();
  });

  it("opens a new settings tab when none exists", async () => {
    mocks.storeGet.mockResolvedValue({ tabId: null, items: [] });

    await clickAction();

    expect(mocks.createManagedTab).toHaveBeenCalledWith(
      "./src/tab/index.html#settings",
    );
  });
});
