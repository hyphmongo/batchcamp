import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  bandcamp,
  downloadOrders,
  MINUTE,
  openPurchases,
  orderPage,
  respond,
  rowStatuses,
  run,
  SECOND,
  startDownloadFlow,
  stopDownloadFlow,
} from "./download-flow";
import { browserControl } from "./fake-browser";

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
