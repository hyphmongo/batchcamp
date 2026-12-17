import { fireEvent, render, screen } from "@testing-library/react";
import type PQueue from "p-queue";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  makePurchasesPage,
  mountInBody,
  resetContentDom,
} from "@/content/__tests__/dom-fixtures";
import { configurationStore } from "@/storage";
import {
  makeQueue,
  onboardedConfig,
  setupJourneyHarness,
  teardownJourneyHarness,
} from "@/tab/__tests__/journey-fixtures";
import type { TestHarness } from "@/tab/__tests__/test-harness";
import { Downloads } from "@/tab/components/Downloads";
import { useConfig } from "@/tab/hooks/useConfig";
import type { DownloadItem } from "@/tab/services/browser-adapter";
import { resetGate } from "@/tab/services/rate-limit-gate";
import { useStore } from "@/tab/store";
import { createHandOffBrowser } from "./hand-off-browser";

const extension = vi.hoisted(() => {
  const api = { ...globalThis.chrome } as Record<string, unknown>;
  Object.assign(globalThis, { browser: api });
  return api;
});

vi.mock("@/shared/sentry", () => ({
  initSentry: vi.fn(),
  setCrashReportsEnabled: vi.fn(),
}));
vi.mock("@/shared/analytics", () => ({
  initAnalytics: vi.fn(),
  setAnalyticsEnabled: vi.fn(),
  track: vi.fn(),
}));
vi.mock("@/shared/error-handler", () => ({
  addBreadcrumb: vi.fn(),
  captureError: vi.fn(),
}));

const SECOND = 1000;
const NINE_MB = 9 * 1024 * 1024;

let harness: TestHarness;
let batchcampPage: { unmount: () => void } | undefined;

const BatchcampPage = ({ queue }: { queue: PQueue }) => {
  const { config, isLoading } = useConfig();
  return isLoading ? null : <Downloads config={config} queue={queue} />;
};

const browser = createHandOffBrowser({
  open: (tabId) => {
    harness.adapter.runtime.sendMessage = (message) =>
      browser.toBackground(message, tabId);
    useStore.setState(useStore.getInitialState(), true);
    batchcampPage = render(<BatchcampPage queue={makeQueue()} />);
  },
  close: () => {
    batchcampPage?.unmount();
    batchcampPage = undefined;
  },
  receive: (message) => harness.emitMessage(message),
});

Object.assign(extension, browser.api);
await import("@/background/index");
await import("@/content/index");

const run = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const orderPage = (url: string) => {
  const id = new URL(url).searchParams.get("sale");
  const page = document.createElement("div");
  page.id = "pagedata";
  page.setAttribute(
    "data-blob",
    JSON.stringify({
      digital_items: [
        {
          item_id: Number(id),
          title: `Release ${id}`,
          artist: "Northline",
          downloads: Object.fromEntries(
            ["mp3-320", "flac"].map((format) => [
              format,
              {
                url: `https://p4.bcbits.com/download/album/${id}/${format}`,
                size_mb: "9MB",
              },
            ]),
          ),
        },
      ],
    }),
  );
  return new Response(page.outerHTML);
};

const openPurchases = async (
  ids: string[],
  config: Partial<typeof onboardedConfig> = {},
) => {
  await configurationStore.set({ ...onboardedConfig, ...config });
  const { root, items } = makePurchasesPage(
    ids.map((id) => ({
      id,
      title: `Release ${id}`,
      artist: "Northline",
      href: `https://bandcamp.com/download?sale=${id}`,
    })),
  );
  mountInBody(root);
  return items;
};

const loadContentScript = async () => {
  document.dispatchEvent(new Event("DOMContentLoaded"));
  await run(SECOND);
};

const checkbox = (id: string) =>
  screen.queryByLabelText<HTMLInputElement>(`Select item ${id} for download`);

const tick = (id: string) => act(async () => checkbox(id)?.click());

const ticked = (...ids: string[]) =>
  ids.filter((id) => checkbox(id)?.checked === true);

const clickButton = (name: RegExp) =>
  act(async () => screen.getByRole("button", { name }).click());

const clickDownload = () => clickButton(/^Download \d+ releases?$/);

const clickStart = () => clickButton(/start download/i);

const saved = () =>
  harness.recorded.downloads
    .map(({ url }) => url.split("/album/")[1] ?? url)
    .sort();

beforeEach(() => {
  vi.useFakeTimers();
  resetGate();
  harness = setupJourneyHarness();
  harness.adapter.downloads.search = async ({ id }) => {
    const url =
      id == null ? undefined : harness.recorded.downloads[id - 1]?.url;
    return url
      ? [{ id, url, state: "complete", fileSize: NINE_MB } as DownloadItem]
      : [];
  };
  vi.stubGlobal("fetch", async (url: string) => orderPage(url));
});

afterEach(async () => {
  browser.reset();
  await run(20 * SECOND);
  batchcampPage?.unmount();
  batchcampPage = undefined;
  resetContentDom();
  teardownJourneyHarness();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a download click", () => {
  it("saves the ticked releases and clears the ticks", async () => {
    await openPurchases(["1", "2"]);
    await loadContentScript();
    await tick("1");
    await tick("2");

    await clickDownload();
    await run(20 * SECOND);

    expect(saved()).toEqual(["1/mp3-320", "2/mp3-320"]);
    expect(ticked("1", "2")).toEqual([]);
  });
});

describe("a batch that is waiting for setup", () => {
  it("is still there after the tab is closed and opened again", async () => {
    await openPurchases(["1"], { hasOnboarded: false });
    await loadContentScript();
    await tick("1");
    await clickDownload();
    await run(5 * SECOND);

    await act(async () => browser.closeTab());
    await run(SECOND);
    await act(async () => browser.clickToolbar());
    await run(5 * SECOND);
    await clickStart();
    await run(20 * SECOND);

    expect(saved()).toEqual(["1/mp3-320"]);
  });

  it("is not saved twice when the tab is opened again after Start", async () => {
    await openPurchases(["1"], { hasOnboarded: false });
    await loadContentScript();
    await tick("1");
    await clickDownload();
    await run(5 * SECOND);
    await clickStart();
    await run(20 * SECOND);

    await act(async () => browser.closeTab());
    await run(SECOND);
    await act(async () => browser.clickToolbar());
    await run(20 * SECOND);

    expect(saved()).toEqual(["1/mp3-320"]);
  });

  it("keeps the format picked in setup when another release arrives", async () => {
    await openPurchases(["1", "2"], { hasOnboarded: false });
    await loadContentScript();
    await tick("1");
    await clickDownload();
    await run(5 * SECOND);
    fireEvent.change(screen.getByLabelText("Format"), {
      target: { value: "flac" },
    });
    await run(SECOND);

    await tick("2");
    await clickDownload();
    await run(5 * SECOND);
    await clickStart();
    await run(20 * SECOND);

    expect(saved()).toEqual(["1/flac", "2/flac"]);
  });

  it("takes the last format picked for a release that is already waiting", async () => {
    await openPurchases(["1"], { hasOnboarded: false });
    await loadContentScript();
    await tick("1");
    await clickDownload();
    await run(5 * SECOND);

    await tick("1");
    await act(async () =>
      screen.getByRole("menuitem", { name: "FLAC", hidden: true }).click(),
    );
    await run(5 * SECOND);
    await clickStart();
    await run(20 * SECOND);

    expect(new Set(saved())).toEqual(new Set(["1/flac"]));
  });
});
