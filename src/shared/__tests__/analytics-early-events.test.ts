import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Configuration } from "@/storage";

const mocks = vi.hoisted(() => ({
  watchers: [] as Array<(value: Configuration) => void>,
  dataWatchers: [] as Array<(granted: boolean) => void>,
  configGet: vi.fn(),
  dataGranted: vi.fn(),
  installId: vi.fn(),
  init: vi.fn(),
  capture: vi.fn(),
}));

vi.mock("@/storage", () => ({
  configurationStore: {
    get: mocks.configGet,
    watch: (callback: (value: Configuration) => void) => {
      mocks.watchers.push(callback);
      return () => {};
    },
  },
}));

vi.mock("@/shared/data-collection", () => ({
  isDataCollectionGranted: mocks.dataGranted,
  watchDataCollection: (callback: (granted: boolean) => void) => {
    mocks.dataWatchers.push(callback);
  },
}));

vi.mock("@/shared/install-id", () => ({ getInstallId: mocks.installId }));

vi.mock("posthog-js/dist/module.no-external", () => ({
  PostHog: class {
    init = mocks.init;
    register = vi.fn();
    capture = mocks.capture;
    opt_out_capturing = vi.fn();
    opt_in_capturing = vi.fn();
  },
}));

vi.mock("webextension-polyfill", () => ({
  default: { runtime: { getManifest: () => ({ version: "2.0.0" }) } },
}));

const loadAnalytics = () => {
  vi.resetModules();
  return import("@/shared/analytics");
};

const changeConfig = (config: Partial<Configuration>) => {
  for (const watcher of mocks.watchers) {
    watcher(config as Configuration);
  }
};

const changeConsent = (granted: boolean) => {
  for (const watcher of mocks.dataWatchers) {
    watcher(granted);
  }
};

const overfillBuffer = (
  track: Awaited<ReturnType<typeof loadAnalytics>>["track"],
) => {
  for (let i = 0; i < 1000; i++) {
    track("early", { i });
  }
};

const optInAndTrackLater = async (
  analytics: Awaited<ReturnType<typeof loadAnalytics>>,
) => {
  analytics.setAnalyticsEnabled(true);
  await vi.waitFor(() => {
    expect(mocks.init).toHaveBeenCalled();
  });
  analytics.track("later");
};

beforeEach(() => {
  mocks.watchers.length = 0;
  mocks.dataWatchers.length = 0;
  mocks.configGet.mockReset().mockResolvedValue({ analyticsEnabled: true });
  mocks.dataGranted.mockReset().mockResolvedValue(true);
  mocks.installId.mockReset().mockResolvedValue("install-id");
  mocks.init.mockReset();
  mocks.capture.mockReset();
});

describe("events tracked before analytics is ready", () => {
  it("sends them in order, once, when the client exists", async () => {
    const { initAnalytics, track } = await loadAnalytics();

    track("first", { count: 1 });
    const ready = initAnalytics("tab");
    track("second");
    await ready;
    track("third");

    expect(mocks.capture.mock.calls).toEqual([
      ["first", { count: 1 }],
      ["second", undefined],
      ["third", undefined],
    ]);
  });

  it("discards them when analytics is off, even after a later opt-in", async () => {
    mocks.configGet.mockResolvedValue({ analyticsEnabled: false });
    const analytics = await loadAnalytics();

    analytics.track("early");
    await analytics.initAnalytics("tab");
    analytics.track("while off");
    await optInAndTrackLater(analytics);

    expect(mocks.capture.mock.calls).toEqual([["later", undefined]]);
  });

  it("discards them when data collection is not granted", async () => {
    mocks.dataGranted.mockResolvedValue(false);
    const { initAnalytics, track } = await loadAnalytics();

    track("early");
    await initAnalytics("tab");

    expect(mocks.init).not.toHaveBeenCalled();
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it("discards them when the user opts out while the client is being created", async () => {
    let resolveInstallId: (id: string) => void = () => {};
    mocks.installId.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveInstallId = resolve;
      }),
    );
    const analytics = await loadAnalytics();

    analytics.track("early");
    const ready = analytics.initAnalytics("tab");
    await vi.waitFor(() => {
      expect(mocks.installId).toHaveBeenCalled();
    });
    changeConfig({ analyticsEnabled: false });
    resolveInstallId("install-id");
    await ready;

    expect(mocks.init).not.toHaveBeenCalled();
    await optInAndTrackLater(analytics);
    expect(mocks.capture.mock.calls).toEqual([["later", undefined]]);
  });

  it("holds a bounded number of events", async () => {
    const { initAnalytics, track } = await loadAnalytics();

    overfillBuffer(track);
    await initAnalytics("tab");
    track("later");

    expect(mocks.capture).toHaveBeenCalledTimes(101);
    expect(mocks.capture).toHaveBeenNthCalledWith(1, "early", { i: 0 });
    expect(mocks.capture).toHaveBeenLastCalledWith("later", undefined);
  });

  it.each([
    ["analytics is off", { analyticsEnabled: false }, true],
    ["consent is missing", { analyticsEnabled: true }, false],
    ["both are off", { analyticsEnabled: false }, false],
  ])("sends none of a full buffer when %s", async (_label, config, granted) => {
    mocks.configGet.mockResolvedValue(config);
    mocks.dataGranted.mockResolvedValue(granted);
    const { initAnalytics, track } = await loadAnalytics();

    overfillBuffer(track);
    await initAnalytics("tab");
    track("later");

    expect(mocks.init).not.toHaveBeenCalled();
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it("sends only new events when consent is given later", async () => {
    mocks.dataGranted.mockResolvedValue(false);
    const { initAnalytics, track } = await loadAnalytics();

    track("early");
    await initAnalytics("tab");
    changeConsent(true);
    await vi.waitFor(() => {
      expect(mocks.init).toHaveBeenCalled();
    });
    track("later");

    expect(mocks.capture.mock.calls).toEqual([["later", undefined]]);
  });

  it("discards them when consent is withdrawn while the client is being created", async () => {
    mocks.installId.mockImplementationOnce(async () => {
      changeConsent(false);
      return "install-id";
    });
    const { initAnalytics, track } = await loadAnalytics();

    track("early");
    await initAnalytics("tab");

    expect(mocks.init).not.toHaveBeenCalled();
    expect(mocks.capture).not.toHaveBeenCalled();
  });
});
