import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Item } from "@/types";
import { createFakeBrowser } from "./fake-browser";

const mocks = vi.hoisted(() => ({
  browser: {} as Record<string, unknown>,
  captureError: vi.fn(),
  stored: { tabId: null, items: [] } as {
    tabId: number | null;
    items: unknown[];
  },
}));

vi.mock("webextension-polyfill", () => ({ default: mocks.browser }));
vi.mock("@/storage", () => ({
  backgroundStore: {
    get: async () => mocks.stored,
    set: async (value: Partial<typeof mocks.stored>) => {
      await Promise.resolve();
      mocks.stored = { ...mocks.stored, ...value };
    },
  },
}));
vi.mock("@/shared/sentry", () => ({ initSentry: vi.fn() }));
vi.mock("@/shared/analytics", () => ({
  initAnalytics: vi.fn(),
  track: vi.fn(),
}));
vi.mock("@/shared/error-handler", () => ({
  captureError: mocks.captureError,
  addBreadcrumb: vi.fn(),
}));

const fake = createFakeBrowser();
Object.defineProperties(
  mocks.browser,
  Object.getOwnPropertyDescriptors(fake.api),
);
await import("@/background/index");

const MANAGED = 7;
const SECOND = 9;
const BANDCAMP = 12;

const settle = () => vi.advanceTimersByTimeAsync(10_000);

const queuedItem = (id: string): Item => ({
  id,
  title: `Album ${id}`,
  status: "pending",
  url: `https://bandcamp.com/download?id=${id}`,
});

const openManagedTab = async () => {
  fake.openBatchcamp(MANAGED);
  await settle();
};

const navigateManagedTab = async (
  page: "batchcamp" | "bandcamp" | "other site",
) => {
  fake.navigate(MANAGED, page);
  await settle();
};

const expectOneTabShowing = (...albums: string[]) => {
  const [tab, ...others] = fake.batchcampTabs();
  expect(others).toEqual([]);
  expect([...(tab?.albums ?? [])].sort()).toEqual(albums);
  expect(fake.activeTabId()).toBe(tab?.id);
  expect(mocks.stored).toEqual({ tabId: tab?.id, items: [] });
  expect(fake.deliveries()).toEqual(albums);
  expect(mocks.captureError).not.toHaveBeenCalled();
};

const expectSettingsInFront = () => {
  const front = fake
    .batchcampTabs()
    .find((tab) => tab.id === fake.activeTabId());
  expect(front?.showsSettings).toBe(true);
};

beforeEach(() => {
  vi.useFakeTimers();
  fake.reset();
  mocks.stored = { tabId: null, items: [] };
  mocks.captureError.mockReset();
  fake.addTab(BANDCAMP, "bandcamp");
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ["with the windows API", () => {}],
  ["without the windows API", fake.removeWindowsApi],
])("download clicks %s", (_label, prepare) => {
  beforeEach(prepare);

  it("shows every album when the user clicks repeatedly in the navigated tab", async () => {
    await openManagedTab();
    await navigateManagedTab("bandcamp");

    for (const id of ["a", "b", "c"]) {
      void fake.clickDownload(MANAGED, id);
    }
    await settle();

    expectOneTabShowing("a", "b", "c");
    expect(fake.pageIn(MANAGED)).toBe("bandcamp");
  });

  it("shows every album when the user clicks repeatedly in another tab", async () => {
    await openManagedTab();
    await navigateManagedTab("other site");

    for (const id of ["a", "b", "c"]) {
      void fake.clickDownload(BANDCAMP, id);
    }
    await settle();

    expectOneTabShowing("a", "b", "c");
    expect(fake.pageIn(MANAGED)).toBe("other site");
  });

  it("shows every album of two clicks made while a fresh tab opens", async () => {
    void fake.clickDownload(BANDCAMP, "a");
    await vi.advanceTimersByTimeAsync(50);
    void fake.clickDownload(BANDCAMP, "b");
    void fake.clickDownload(BANDCAMP, "c");
    await settle();

    expectOneTabShowing("a", "b", "c");
  });

  it.each([false, true])(
    "leaves an unrelated tab alone after a browser restart (discarded: %s)",
    async (discarded) => {
      mocks.stored = { tabId: MANAGED, items: [] };
      fake.addTab(MANAGED, "other site", { discarded });

      void fake.clickDownload(BANDCAMP, "a");
      await settle();

      expectOneTabShowing("a");
      expect(fake.pageIn(MANAGED)).toBe("other site");
    },
  );

  it("uses the first tab again after the user navigates and goes back", async () => {
    await openManagedTab();
    void fake.clickDownload(BANDCAMP, "a");
    await settle();
    await navigateManagedTab("other site");
    await navigateManagedTab("batchcamp");

    void fake.clickDownload(BANDCAMP, "b");
    await settle();

    expect(fake.batchcampTabs().map((tab) => tab.id)).toEqual([MANAGED]);
    expect(fake.activeTabId()).toBe(MANAGED);
    expect(fake.deliveries()).toEqual(["a", "b"]);
  });

  it("uses the first tab when the user goes back just after clicking", async () => {
    await openManagedTab();
    await navigateManagedTab("other site");

    void fake.clickDownload(BANDCAMP, "a");
    await vi.advanceTimersByTimeAsync(300);
    await navigateManagedTab("batchcamp");

    expectOneTabShowing("a");
    expect(fake.activeTabId()).toBe(MANAGED);
  });

  it("shows the album when the tab closes between the check and the delivery", async () => {
    await openManagedTab();
    fake.closeBeforeMessage(MANAGED, "send-items-to-tab");

    void fake.clickDownload(BANDCAMP, "a");
    await settle();

    expectOneTabShowing("a");
  });

  it("shows an album once when it is delivered again", async () => {
    await openManagedTab();

    void fake.clickDownload(BANDCAMP, "a");
    void fake.clickDownload(BANDCAMP, "a", "b");
    await settle();
    void fake.clickDownload(BANDCAMP, "a");
    await settle();

    expectOneTabShowing("a", "b");
  });
});

describe.each([
  ["briefly", 1, MANAGED],
  ["for good", Number.POSITIVE_INFINITY, BANDCAMP],
])("focusing the batchcamp tab fails %s", (_label, failures, frontTab) => {
  beforeEach(async () => {
    await openManagedTab();
    fake.addTab(BANDCAMP, "bandcamp");
    fake.failFocus(failures);
  });

  const expectOnlyManagedTab = () => {
    expect(fake.batchcampTabs().map((tab) => tab.id)).toEqual([MANAGED]);
    expect(mocks.stored).toEqual({ tabId: MANAGED, items: [] });
    expect(fake.activeTabId()).toBe(frontTab);
    expect(mocks.captureError).not.toHaveBeenCalled();
  };

  it("keeps a delivered download click in the same tab", async () => {
    void fake.clickDownload(BANDCAMP, "a");
    await settle();

    expectOnlyManagedTab();
    expect(fake.deliveries()).toEqual(["a"]);
  });

  it("keeps settings opened from the toolbar in the same tab", async () => {
    void fake.clickToolbar();
    await settle();

    expectOnlyManagedTab();
    expect(fake.batchcampTabs()[0]?.showsSettings).toBe(true);
  });
});

describe("a second batchcamp tab opening while albums are queued", () => {
  it("receives them when the first tab was navigated away", async () => {
    mocks.stored = { tabId: MANAGED, items: [queuedItem("a")] };
    fake.addTab(MANAGED, "other site");

    fake.openBatchcamp(SECOND);
    await settle();

    expectOneTabShowing("a");
    expect(fake.activeTabId()).toBe(SECOND);
  });

  it("does not start them twice when the first tab is alive", async () => {
    mocks.stored = { tabId: MANAGED, items: [queuedItem("a")] };
    fake.addTab(MANAGED, "batchcamp");

    fake.openBatchcamp(SECOND);
    await settle();

    expect(fake.deliveries()).toEqual(["a"]);
    expect(mocks.stored).toEqual({ tabId: MANAGED, items: [] });
  });

  it("does not start them twice when both tabs open together", async () => {
    void fake.clickDownload(BANDCAMP, "a");
    await vi.advanceTimersByTimeAsync(10);
    fake.openBatchcamp(SECOND);
    await settle();

    expect(fake.deliveries()).toEqual(["a"]);
    expect(mocks.stored.items).toEqual([]);
  });
});

describe.each([
  ["with the windows API", () => {}],
  ["without the windows API", fake.removeWindowsApi],
])("toolbar clicks %s", (_label, prepare) => {
  beforeEach(prepare);

  it.each(["bandcamp", "other site"] as const)(
    "open settings in one fresh tab when the first tab shows %s",
    async (page) => {
      await openManagedTab();
      await navigateManagedTab(page);

      void fake.clickToolbar();
      void fake.clickToolbar();
      await settle();

      expectOneTabShowing();
      expectSettingsInFront();
      expect(fake.pageIn(MANAGED)).toBe(page);
    },
  );

  it("open settings in a fresh tab when the stored id is unrelated after a restart", async () => {
    mocks.stored = { tabId: MANAGED, items: [] };
    fake.addTab(MANAGED, "other site", { discarded: true });

    void fake.clickToolbar();
    await settle();

    expectOneTabShowing();
    expectSettingsInFront();
    expect(fake.pageIn(MANAGED)).toBe("other site");
  });

  it("open settings in the first tab after the user goes back", async () => {
    await openManagedTab();
    await navigateManagedTab("other site");
    await navigateManagedTab("batchcamp");

    void fake.clickToolbar();
    await settle();

    expectOneTabShowing();
    expectSettingsInFront();
    expect(fake.activeTabId()).toBe(MANAGED);
  });

  it("open settings in a fresh tab when the first closes after the check", async () => {
    await openManagedTab();
    fake.closeBeforeMessage(MANAGED, "show-settings");

    void fake.clickToolbar();
    await settle();

    expectOneTabShowing();
    expectSettingsInFront();
  });

  it("reuse the fresh tab a download click is still opening", async () => {
    void fake.clickDownload(BANDCAMP, "a");
    await vi.advanceTimersByTimeAsync(50);
    void fake.clickToolbar();
    await settle();

    expectOneTabShowing("a");
  });

  it("open settings in the second tab once it has taken over", async () => {
    mocks.stored = { tabId: MANAGED, items: [queuedItem("a")] };
    fake.addTab(MANAGED, "other site");
    fake.openBatchcamp(SECOND);
    await settle();

    void fake.clickToolbar();
    await settle();

    expectOneTabShowing("a");
    expectSettingsInFront();
    expect(fake.activeTabId()).toBe(SECOND);
  });
});
