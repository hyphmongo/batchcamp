import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  bandcamp,
  downloadOrders,
  MINUTE,
  namedFile,
  openPurchases,
  orderPage,
  pressInTab,
  respond,
  rowStatuses,
  run,
  SECOND,
  serialOf,
  startDownloadFlow,
  stopDownloadFlow,
} from "./download-flow";
import { browserControl, completeFile } from "./fake-browser";

vi.mock("@/shared/analytics", () => ({
  initAnalytics: vi.fn(),
  setAnalyticsEnabled: vi.fn(),
  track: vi.fn(),
}));
vi.mock("@/shared/sentry", () => ({
  initSentry: vi.fn(),
  setCrashReportsEnabled: vi.fn(),
}));
vi.mock("@/shared/error-handler", () => ({
  addBreadcrumb: vi.fn(),
  captureError: vi.fn(),
}));

beforeEach(startDownloadFlow);
afterEach(stopDownloadFlow);

const pageFailures = {
  "the connection drops": () => Promise.reject(new TypeError("offline")),
  "the server answers 503": async () => respond(503),
  "no answer ever comes": () => new Promise<never>(() => {}),
};

describe("a bandcamp page that fails", () => {
  it.each(Object.entries(pageFailures))(
    "is asked again when %s once",
    async (_name, fail) => {
      bandcamp.answersPages((_url, serial) =>
        serial === 1 ? fail() : Promise.resolve(orderPage([11], serial)),
      );
      await openPurchases(["1"]);

      await downloadOrders("1");
      await run(5 * MINUTE);

      expect(rowStatuses()).toEqual(["done"]);
    },
  );

  it("ends as failed when bandcamp never recovers", async () => {
    bandcamp.answersPages(pageFailures["the server answers 503"]);
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(60 * MINUTE);

    expect(rowStatuses()).toEqual(["failed"]);
    expect(bandcamp.pageRequestCount()).toBe(4);
  });

  it("is not asked again when the page is gone", async () => {
    bandcamp.answersPages(async () => respond(404));
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(5 * MINUTE);

    expect(rowStatuses()).toEqual(["failed"]);
    expect(bandcamp.pageRequestCount()).toBe(1);
  });
});

describe("clicking download again for the same order", () => {
  it("downloads it when it had failed", async () => {
    bandcamp.answersPages(async (_url, serial) =>
      serial === 1 ? respond(404) : orderPage([11], serial),
    );
    await openPurchases(["1"]);
    await downloadOrders("1");
    await run(MINUTE);
    expect(rowStatuses()).toEqual(["failed"]);

    await downloadOrders("1");
    await run(MINUTE);

    expect(rowStatuses()).toEqual(["done"]);
  });

  it.each([
    ["is still running", SECOND / 2],
    ["is done", MINUTE],
  ])("does not download it twice when it %s", async (_name, waited) => {
    await openPurchases(["1"]);
    await downloadOrders("1");
    await run(waited);

    await downloadOrders("1");
    await run(MINUTE);

    expect(rowStatuses()).toEqual(["done"]);
    expect(browserControl.startedUrls()).toHaveLength(1);
  });
});

describe("an order with several releases whose links have expired", () => {
  const firstLinksAreExpired = () =>
    browserControl.savesFiles((url) =>
      serialOf(url) === 1
        ? { state: "interrupted", error: "SERVER_FORBIDDEN" }
        : completeFile,
    );

  it("gets a fresh link for each release", async () => {
    bandcamp.answersPages(async (_url, serial) => orderPage([11, 12], serial));
    firstLinksAreExpired();
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(5 * MINUTE);

    expect(rowStatuses()).toEqual(["done", "done"]);
  });

  it("gets fresh links when the file names come from a template", async () => {
    bandcamp.answersPages(async (_url, serial) => orderPage([11, 12], serial));
    bandcamp.answersFiles(async (url) =>
      serialOf(url) === 1 ? respond(403) : namedFile,
    );
    await openPurchases(["1"], { filenameTemplateEnabled: true });

    await downloadOrders("1");
    await run(5 * MINUTE);

    expect(rowStatuses()).toEqual(["done", "done"]);
  });

  it("gets fresh links from the retry button without splitting the order again", async () => {
    bandcamp.answersPages(async (_url, serial) =>
      serial > 1 && serial < 4 ? respond(404) : orderPage([11, 12], serial),
    );
    firstLinksAreExpired();
    await openPurchases(["1"]);
    await downloadOrders("1");
    await run(5 * MINUTE);
    expect(rowStatuses()).toEqual(["failed", "failed"]);

    await pressInTab("Retry failed");
    await run(5 * MINUTE);

    expect(rowStatuses()).toEqual(["done", "done"]);
  });
});

describe("sending an order with several releases again", () => {
  it("does not download the releases twice", async () => {
    bandcamp.answersPages(async (_url, serial) => orderPage([11, 12], serial));
    await openPurchases(["1"]);
    await downloadOrders("1");
    await run(MINUTE);

    await downloadOrders("1");
    await run(MINUTE);

    expect(rowStatuses()).toEqual(["done", "done"]);
    expect(browserControl.startedUrls()).toHaveLength(2);
  });

  it("downloads only the release that failed", async () => {
    let refused = true;
    bandcamp.answersPages(async (_url, serial) => orderPage([11, 12], serial));
    browserControl.savesFiles((url) =>
      refused && url.includes("/12?")
        ? { state: "interrupted", error: "SERVER_FORBIDDEN" }
        : completeFile,
    );
    await openPurchases(["1"]);
    await downloadOrders("1");
    await run(5 * MINUTE);
    expect(rowStatuses()).toEqual(["done", "failed"]);
    refused = false;

    await downloadOrders("1");
    await run(MINUTE);

    expect(rowStatuses()).toEqual(["done", "done"]);
    expect(
      browserControl.startedUrls().filter((url) => url.includes("/11?")),
    ).toHaveLength(1);
  });
});

describe("a browser that stops answering about its downloads", () => {
  it("marks the album as failed", async () => {
    browserControl.cannotSearch();
    browserControl.downloadsTake(45 * SECOND);
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(MINUTE);

    expect(rowStatuses()).toEqual(["failed"]);
  });
});
