import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0",
  });
});

import { captureError } from "@/shared/error-handler";
import {
  buttonInTab,
  downloadOrders,
  openPurchases,
  openRowMenu,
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

beforeEach(() => {
  startDownloadFlow();
  vi.mocked(captureError).mockClear();
  browserControl.cannotSearch();
  browserControl.downloadsTake(45 * SECOND);
});
afterEach(stopDownloadFlow);

describe("Firefox for Android, where the browser cannot look up its downloads", () => {
  it("finishes a file that takes longer than 30 seconds", async () => {
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(40 * SECOND);
    expect(rowStatuses()).toEqual(["downloading, 0%"]);
    await run(20 * SECOND);

    expect(rowStatuses()).toEqual(["done"]);
    expect(browserControl.startedUrls()).toHaveLength(1);
  });

  it("offers no pause or cancel", async () => {
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(10 * SECOND);

    expect(rowStatuses()).toEqual(["downloading, 0%"]);
    expect(buttonInTab("Pause downloads")).toBeNull();
    expect(await openRowMenu("Release 11")).toEqual(["Copy Bandcamp URL"]);
  });

  it("reports no errors while a file downloads", async () => {
    await openPurchases(["1"]);

    await downloadOrders("1");
    await run(60 * SECOND);

    expect(rowStatuses()).toEqual(["done"]);
    expect(captureError).not.toHaveBeenCalled();
  });
});
