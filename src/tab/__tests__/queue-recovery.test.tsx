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
  startDownloadFlow,
  stopDownloadFlow,
} from "./download-flow";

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
