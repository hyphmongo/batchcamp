import { Data, Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { captureError } from "@/shared/error-handler";
import type { Configuration } from "@/storage";
import { onboardedConfig } from "@/tab/__tests__/journey-fixtures";
import { createTestHarness } from "@/tab/__tests__/test-harness";
import {
  type DownloadItem,
  resetBrowserAdapter,
  setBrowserAdapter,
} from "@/tab/services/browser-adapter";
import {
  browserDownloadClient,
  type DownloadClient,
  DownloadError,
  FilenameRateLimitError,
} from "@/tab/services/download-client";

vi.mock("@/shared/error-handler", () => ({
  captureError: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

vi.mock("@/shared/analytics", () => ({ track: vi.fn() }));

import { track } from "@/shared/analytics";

import {
  dropProgress,
  getProgress,
  resetProgress,
} from "@/tab/services/download-progress";
import {
  type AwaitCompletion,
  createDownloader,
  savedBytesArePlausible,
} from "@/tab/services/downloader";
import { useStore } from "@/tab/store";
import type { Download } from "@/types";

class AwaitFailed extends Data.TaggedError("AwaitFailed")<
  Record<never, never>
> {}

type Call = { url: string; filename?: string };

const makeRecordingClient = (overrides: Partial<DownloadClient> = {}) => {
  const calls: Call[] = [];
  const client: DownloadClient = {
    startDownload: ({ url, filename }) =>
      Effect.sync(() => {
        calls.push({ url, filename });
        return 1;
      }),
    inferFilenameExtension: () => Effect.succeed(".zip"),
    ...overrides,
  };
  return { client, calls };
};

const immediateCompletion = () =>
  Effect.succeed({ current: "complete", previous: "in_progress" });

const baseConfig: Configuration = { ...onboardedConfig, downloadArtwork: true };

const setConfig = (overrides: Partial<Configuration> = {}) => {
  useStore.setState({ config: { ...baseConfig, ...overrides } });
};

const makeDownload = (overrides: Partial<Download> = {}): Download => ({
  id: "dl-1",
  url: "https://bandcamp.com/download/track?token=abc",
  artist: "Joy Orbison",
  title: "Hyph Mngo",
  artUrl: "https://f4.bcbits.com/img/a123456_10.jpg",
  format: "mp3-320",
  progress: 0,
  ...overrides,
});

const ZIP_URL = "https://bandcamp.com/download/track?token=abc";
const ART_URL = "https://f4.bcbits.com/img/a123456_10.jpg";

const findCallForUrl = (calls: Call[], url: string) =>
  calls.find((c) => c.url === url);

beforeEach(() => {
  setConfig();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ status: 206, headers: { get: () => null } }),
  );
  useStore.setState({
    items: new Map(),
    browserIdToItemId: {},
    downloadToItemId: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("download() — sustained rate limiting", () => {
  it("returns rate_limited (no Sentry capture) when the filename probe is rate limited", async () => {
    vi.mocked(captureError).mockClear();
    setConfig({ downloadArtwork: false });
    const { client } = makeRecordingClient({
      startDownload: () => Effect.fail(new FilenameRateLimitError()),
    });
    const download = createDownloader(client, immediateCompletion);

    const status = await download(makeDownload());

    expect(status).toBe("rate_limited");
    expect(captureError).not.toHaveBeenCalled();
  });

  it("does not re-probe when the templated filename build is rate limited", async () => {
    vi.mocked(captureError).mockClear();
    setConfig({ filenameTemplateEnabled: true, downloadArtwork: false });
    const { client, calls } = makeRecordingClient({
      inferFilenameExtension: () => Effect.fail(new FilenameRateLimitError()),
    });
    const download = createDownloader(client, immediateCompletion);

    const status = await download(makeDownload());

    expect(status).toBe("rate_limited");
    expect(calls).toHaveLength(0);
    expect(captureError).not.toHaveBeenCalled();
  });
});

describe("download() — zip filename per template", () => {
  it("template enabled: zip is requested with the templated filename", async () => {
    setConfig({ filenameTemplateEnabled: true });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload());

    expect(findCallForUrl(calls, ZIP_URL)?.filename).toBe(
      "Joy Orbison - Hyph Mngo.zip",
    );
  });

  it("template {format} reflects the item's actual format, not the settings default", async () => {
    setConfig({
      filenameTemplateEnabled: true,
      format: "mp3-320",
      filenameTemplate: "{artist} - {title} [{format}]",
    });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload({ format: "flac" }));

    expect(findCallForUrl(calls, ZIP_URL)?.filename).toBe(
      "Joy Orbison - Hyph Mngo [flac].zip",
    );
  });

  it("template disabled: zip is requested without a filename (server name wins)", async () => {
    setConfig({ filenameTemplateEnabled: false });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload());

    expect(findCallForUrl(calls, ZIP_URL)?.filename).toBeUndefined();
  });

  it("template enabled: zip extension comes from the client's inferFilenameExtension", async () => {
    setConfig({ filenameTemplateEnabled: true });
    const calls: Call[] = [];
    const flacClient: DownloadClient = {
      startDownload: ({ url, filename }) =>
        Effect.sync(() => {
          calls.push({ url, filename });
          return 1;
        }),
      inferFilenameExtension: () => Effect.succeed(".flac"),
    };
    const download = createDownloader(flacClient, immediateCompletion);

    await download(makeDownload());

    expect(findCallForUrl(calls, ZIP_URL)?.filename).toBe(
      "Joy Orbison - Hyph Mngo.flac",
    );
  });
});

describe("download() — art ↔ zip filename matching", () => {
  it("template enabled: zip and art share the same templated base", async () => {
    setConfig({ filenameTemplateEnabled: true, downloadArtwork: true });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload());

    expect(findCallForUrl(calls, ZIP_URL)?.filename).toBe(
      "Joy Orbison - Hyph Mngo.zip",
    );
    expect(findCallForUrl(calls, ART_URL)?.filename).toBe(
      "Joy Orbison - Hyph Mngo.jpg",
    );
  });

  it("does not download art when downloadArtwork is false", async () => {
    setConfig({ filenameTemplateEnabled: true, downloadArtwork: false });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload());

    expect(findCallForUrl(calls, ART_URL)).toBeUndefined();
  });

  it("ignores a custom template for art naming while the template feature is disabled", async () => {
    setConfig({
      filenameTemplateEnabled: false,
      downloadArtwork: true,
      filenameTemplate: "music/{artist}/{title}",
    });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload());

    expect(findCallForUrl(calls, ART_URL)?.filename).toBe(
      "Joy Orbison - Hyph Mngo.jpg",
    );
  });
});

describe("download() — client errors surface as failed status", () => {
  it("client error on zip surfaces as a failed status, not a thrown promise", async () => {
    setConfig({ filenameTemplateEnabled: false });
    const client: DownloadClient = {
      startDownload: () =>
        Effect.fail(new DownloadError({ cause: new Error("network error") })),
      inferFilenameExtension: () => Effect.succeed(".zip"),
    };
    const download = createDownloader(client, immediateCompletion);

    await expect(download(makeDownload())).resolves.toBe("failed");
  });
});

describe("download() — unexpected throws surface as failed status", () => {
  const unexpected = () => {
    throw new TypeError("unexpected");
  };

  beforeEach(() => {
    vi.mocked(captureError).mockClear();
    setConfig({ downloadArtwork: false });
  });

  it("fails the item when the client throws instead of rejecting", async () => {
    const { client } = makeRecordingClient({ startDownload: unexpected });

    await expect(
      createDownloader(client, immediateCompletion)(makeDownload()),
    ).resolves.toBe("failed");
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it("fails the item and reports the error when our own bookkeeping throws", async () => {
    const original = useStore.getState().updateDownloadBrowserId;
    useStore.setState({ updateDownloadBrowserId: unexpected });
    const { client } = makeRecordingClient();

    const result = createDownloader(
      client,
      immediateCompletion,
    )(makeDownload()).finally(() =>
      useStore.setState({ updateDownloadBrowserId: original }),
    );

    await expect(result).resolves.toBe("failed");
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({ name: "TypeError", message: "unexpected" }),
      expect.anything(),
      { operation: "download_file" },
    );
  });
});

describe("download() — progress keyed by store item id", () => {
  beforeEach(() => {
    resetProgress();
  });
  afterEach(() => {
    resetProgress();
  });

  it("reports completion bytes under the resolved store item id, not the download id", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "track:mp3-320": "item-9" } });
    const { client } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    await download(makeDownload({ id: "track:mp3-320", sizeMb: 10 }));

    expect(getProgress().bytesReceived).toBe(10 * 1024 * 1024);

    dropProgress("item-9");

    expect(getProgress().bytesReceived).toBe(0);
  });
});

describe("download() — completion before the change subscription", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetBrowserAdapter();
  });

  it("resolves promptly when the download already completed (no 30s poll wait)", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.resolveDownloadIds([1]);
    harness.setSearchResults([
      {
        id: 1,
        state: "complete",
        bytesReceived: 5 * 1024 * 1024,
        totalBytes: 5 * 1024 * 1024,
        url: "https://x",
        filename: "f",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);

    const download = createDownloader(browserDownloadClient);
    let settled: string | null = null;
    void download(makeDownload()).then((s) => {
      settled = s;
    });

    await vi.advanceTimersByTimeAsync(50);

    expect(settled).toBe("completed");
  });

  it("tolerates a download missing from search before its first event", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.resolveDownloadIds([5]);
    harness.setSearchResults([]);
    setBrowserAdapter(harness.adapter);

    const download = createDownloader(browserDownloadClient);
    let settled: string | null = null;
    void download(makeDownload()).then((s) => {
      settled = s;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBeNull();

    harness.emitDownloadChanged({
      id: 5,
      state: { current: "complete", previous: "in_progress" },
    });
    await vi.advanceTimersByTimeAsync(50);

    expect(settled).toBe("completed");
  });

  it("unsubscribes from download events once settled", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.resolveDownloadIds([6]);
    harness.setSearchResults([]);
    setBrowserAdapter(harness.adapter);

    const download = createDownloader(browserDownloadClient);
    let settled: string | null = null;
    void download(makeDownload()).then((s) => {
      settled = s;
    });
    await vi.advanceTimersByTimeAsync(100);
    harness.emitDownloadChanged({
      id: 6,
      state: { current: "complete", previous: "in_progress" },
    });
    await vi.advanceTimersByTimeAsync(50);

    expect(settled).toBe("completed");
    expect(harness.subscriberCounts.onDownloadChanged()).toBe(0);
  });

  it("fails when the browser download disappears before completing", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.resolveDownloadIds([5]);
    harness.setSearchResults([]);
    setBrowserAdapter(harness.adapter);

    const download = createDownloader(browserDownloadClient);
    let settled: string | null = null;
    void download(makeDownload()).then((s) => {
      settled = s;
    });

    await vi.advanceTimersByTimeAsync(31_000);

    expect(settled).toBe("failed");
  });
});

describe("download() — interrupted retry state machine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetBrowserAdapter();
  });

  const alwaysInterrupted: AwaitCompletion = () =>
    Effect.succeed({ current: "interrupted", previous: "in_progress" });

  it("treats a completed-but-empty file as failed and retries the link", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "complete",
        canResume: false,
        bytesReceived: 0,
        totalBytes: 0,
        url: "https://x",
        filename: "weird-uuid",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });

    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    const result = download(makeDownload({ sizeMb: 12 }));
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("failed");
    expect(calls.length).toBeGreaterThan(1);
  });

  it("reports an interrupt caused by an unfinished encode as preparing, not failed", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 503, headers: { get: () => null } }),
    );

    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("preparing");
    expect(calls).toHaveLength(1);
  });

  it("records what bandcamp said about the link, so we learn why interrupts happen", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    vi.mocked(track).mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          url.includes("/statdownload/")
            ? {
                text: async () =>
                  'Downloads.statResult({"result":"err","errortype":"ExpirationError"})',
              }
            : { status: 503, headers: { get: () => null } },
        ),
      ),
    );

    const { client } = makeRecordingClient();
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);
    await result;

    const diagnosis = vi
      .mocked(track)
      .mock.calls.find(([name]) => name === "interrupt_diagnosis");

    expect(diagnosis?.[1]).toMatchObject({
      verdict: "Rejected",
      errortype: "ExpirationError",
      encoding: true,
    });
  });

  it("regenerates the link after same-link retries are exhausted, then completes", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });

    let usedFreshUrl = false;
    const client: DownloadClient = {
      startDownload: ({ url }) =>
        Effect.sync(() => {
          if (url === "https://fresh") {
            usedFreshUrl = true;
          }
          return 1;
        }),
      inferFilenameExtension: () => Effect.succeed(".zip"),
    };
    const completion: AwaitCompletion = () =>
      Effect.succeed({
        current: usedFreshUrl ? "complete" : "interrupted",
        previous: "in_progress",
      });
    const regenerate = vi.fn(async () => "https://fresh");

    const download = createDownloader(client, completion, regenerate);
    const result = download(makeDownload({ sizeMb: 12 }));
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("completed");
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(usedFreshUrl).toBe(true);
  });

  it("stays failed when the link cannot be regenerated", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    const { client } = makeRecordingClient();
    const regenerate = vi.fn(async () => null);

    const download = createDownloader(client, alwaysInterrupted, regenerate);
    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("failed");
    expect(regenerate).toHaveBeenCalledTimes(1);
  });

  it("retries up to MAX_AUTO_RETRIES on interrupted, then returns 'failed'", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("failed");
    expect(calls).toHaveLength(4);
  });

  it("returns 'completed' as soon as a retry attempt succeeds", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    let attempt = 0;
    const flakyCompletion: AwaitCompletion = () => {
      attempt += 1;
      if (attempt < 3) {
        return Effect.succeed({
          current: "interrupted",
          previous: "in_progress",
        });
      }
      return Effect.succeed({
        current: "complete",
        previous: "in_progress",
      });
    };
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, flakyCompletion);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("completed");
    expect(calls).toHaveLength(3);
  });

  it("does NOT auto-retry while the user has paused the item; awaits next state change", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      pausedItemIds: new Set(["item-1"]),
    });

    let attempt = 0;
    const pauseThenResumeCompletion: AwaitCompletion = () => {
      attempt += 1;
      if (attempt === 1) {
        return Effect.succeed({
          current: "interrupted",
          previous: "in_progress",
        });
      }
      useStore.setState({ pausedItemIds: new Set() });
      return Effect.succeed({
        current: "complete",
        previous: "in_progress",
      });
    };

    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, pauseThenResumeCompletion);

    const result = download(makeDownload());

    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("completed");
    expect(calls).toHaveLength(1);
    expect(attempt).toBe(2);
  });

  it("attemptResume skips browser resume when the user has paused mid-retry", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    const originalSearch = harness.adapter.downloads.search;
    harness.adapter.downloads.search = async () => {
      useStore.setState({ pausedItemIds: new Set(["item-1"]) });
      return [
        {
          id: 1,
          state: "interrupted" as const,
          canResume: true,
          bytesReceived: 0,
          totalBytes: 0,
          url: "https://x",
          filename: "f",
          startTime: "0",
        } as unknown as Awaited<ReturnType<typeof originalSearch>>[number],
      ];
    };
    setBrowserAdapter(harness.adapter);

    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      browserIdToItemId: { 1: "item-1" },
      pausedItemIds: new Set(),
    });

    const { client } = makeRecordingClient();
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);
    await result;

    expect(harness.recorded.resume).toEqual([]);

    resetBrowserAdapter();
  });

  it("does not auto-retry once the item has been cancelled (removed from store)", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      pausedItemIds: new Set(),
    });

    let attempt = 0;
    const cancelledThenInterrupted: AwaitCompletion = () => {
      attempt += 1;
      if (attempt === 1) {
        useStore.setState({ downloadToItemId: {} });
      }
      return Effect.succeed({
        current: "interrupted",
        previous: "in_progress",
      });
    };

    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, cancelledThenInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("failed");
    expect(calls).toHaveLength(1);
  });

  it("starts a fresh download when the interrupted one cannot resume", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "interrupted",
        canResume: false,
        bytesReceived: 5 * 1024 * 1024,
        totalBytes: 5 * 1024 * 1024,
        url: "https://x",
        filename: "f",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      browserIdToItemId: { 1: "item-1" },
      pausedItemIds: new Set(),
    });

    let awaitCalls = 0;
    const interruptedOnce: AwaitCompletion = () => {
      awaitCalls += 1;
      return Effect.succeed({
        current: awaitCalls < 2 ? "interrupted" : "complete",
        previous: "in_progress",
      });
    };
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, interruptedOnce);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("completed");
    expect(harness.recorded.resume).toEqual([]);
    expect(calls).toHaveLength(2);

    resetBrowserAdapter();
  });

  it("waits the full exponential backoff between retries", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, alwaysInterrupted);

    void download(makeDownload());
    await vi.advanceTimersByTimeAsync(4_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(3);
  });

  it("backs off while a paused download stays interrupted instead of re-polling continuously", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      pausedItemIds: new Set(["item-1"]),
    });

    let calls = 0;
    const pausedSnapshot: AwaitCompletion = () => {
      calls += 1;
      const paused = useStore.getState().pausedItemIds.size > 0;
      return Effect.promise(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({
                current: paused ? "interrupted" : "complete",
                previous: "in_progress",
              });
            }, 10);
          }),
      );
    };

    const { client } = makeRecordingClient();
    const download = createDownloader(client, pausedSnapshot);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBeLessThan(50);

    useStore.setState({ pausedItemIds: new Set() });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toBe("completed");
  });

  it("registers each retry's browser id so cancel and pause target the live download", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const dl = makeDownload();
    useStore.setState({
      items: new Map([
        [
          "item-1",
          { id: "item-1", status: "downloading", title: "T", download: dl },
        ],
      ]),
      downloadToItemId: { "dl-1": "item-1" },
      browserIdToItemId: {},
      pausedItemIds: new Set(),
    });

    let nextId = 0;
    const calls: Call[] = [];
    const client: DownloadClient = {
      startDownload: ({ url, filename }) =>
        Effect.sync(() => {
          calls.push({ url, filename });
          nextId += 1;
          return nextId;
        }),
      inferFilenameExtension: () => Effect.succeed(".zip"),
    };
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(dl);
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(result).resolves.toBe("failed");
    expect(calls).toHaveLength(4);
    expect(useStore.getState().browserIdToItemId).toHaveProperty("4", "item-1");
  });

  it("does not start a new download in the same attempt after a successful resume", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "interrupted",
        canResume: true,
        bytesReceived: 0,
        totalBytes: 0,
        url: "https://x",
        filename: "f",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      browserIdToItemId: { 1: "item-1" },
      pausedItemIds: new Set(),
    });

    let awaitCalls = 0;
    const failingAfterResume: AwaitCompletion = () => {
      awaitCalls += 1;
      if (awaitCalls === 1) {
        return Effect.succeed({
          current: "interrupted",
          previous: "in_progress",
        });
      }
      return Effect.tryPromise({
        try: () => Promise.reject(new AwaitFailed()),
        catch: () => new AwaitFailed(),
      }) as unknown as ReturnType<AwaitCompletion>;
    };

    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, failingAfterResume);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(result).resolves.toBe("failed");
    expect(harness.recorded.resume).toEqual([1]);
    expect(calls).toHaveLength(3);

    resetBrowserAdapter();
  });

  it("stops retrying when the item is cancelled between attempts", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      pausedItemIds: new Set(),
    });

    let awaitCalls = 0;
    const cancelDuringRetry: AwaitCompletion = () => {
      awaitCalls += 1;
      if (awaitCalls === 2) {
        useStore.setState({ downloadToItemId: {} });
      }
      return Effect.succeed({
        current: "interrupted",
        previous: "in_progress",
      });
    };

    const { client, calls } = makeRecordingClient();
    const download = createDownloader(client, cancelDuringRetry);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(result).resolves.toBe("failed");
    expect(calls).toHaveLength(2);
  });

  it("treats a thrown error during retry as an interrupted attempt and keeps retrying", async () => {
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    useStore.setState({ downloadToItemId: { "dl-1": "item-1" } });
    let attempt = 0;
    const calls: Call[] = [];
    const client: DownloadClient = {
      startDownload: Effect.fnUntraced(function* ({ url, filename }) {
        attempt += 1;
        calls.push({ url, filename });
        if (attempt === 2) {
          return yield* new DownloadError({
            cause: new Error("transient network error"),
          });
        }
        return attempt;
      }),
      inferFilenameExtension: () => Effect.succeed(".zip"),
    };
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("failed");
    expect(calls).toHaveLength(4);
  });

  it("captures the interrupt reason to Sentry when retries are exhausted", async () => {
    vi.mocked(captureError).mockClear();
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "interrupted",
        canResume: false,
        error: "FILE_NO_SPACE",
        bytesReceived: 0,
        totalBytes: 0,
        url: "https://x",
        filename: "f",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      browserIdToItemId: { 1: "item-1" },
      pausedItemIds: new Set(),
    });

    const { client } = makeRecordingClient();
    const download = createDownloader(client, alwaysInterrupted);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        download: expect.objectContaining({ reason: "FILE_NO_SPACE" }),
      }),
      expect.objectContaining({
        operation: "download_interrupted",
        interrupt_reason: "FILE_NO_SPACE",
      }),
      ["download-interrupted", "FILE_NO_SPACE"],
    );
  });

  it("does not capture an interrupt reason when a retry ultimately succeeds", async () => {
    vi.mocked(captureError).mockClear();
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "interrupted",
        canResume: false,
        error: "NETWORK_FAILED",
        bytesReceived: 5 * 1024 * 1024,
        totalBytes: 5 * 1024 * 1024,
        url: "https://x",
        filename: "f",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    useStore.setState({
      downloadToItemId: { "dl-1": "item-1" },
      browserIdToItemId: { 1: "item-1" },
      pausedItemIds: new Set(),
    });

    let attempt = 0;
    const interruptedThenComplete: AwaitCompletion = () => {
      attempt += 1;
      return Effect.succeed({
        current: attempt < 2 ? "interrupted" : "complete",
        previous: "in_progress",
      });
    };
    const { client } = makeRecordingClient();
    const download = createDownloader(client, interruptedThenComplete);

    const result = download(makeDownload());
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(result).resolves.toBe("completed");
    expect(captureError).not.toHaveBeenCalled();
  });
});

describe("savedBytesArePlausible", () => {
  it("rejects a zero-byte file", () => {
    expect(
      savedBytesArePlausible(
        { bytesReceived: 0 } as DownloadItem,
        makeDownload({ sizeMb: 10 }),
      ),
    ).toBe(false);
  });

  it("rejects a file far below the expected size", () => {
    expect(
      savedBytesArePlausible(
        { bytesReceived: 2000 } as DownloadItem,
        makeDownload({ sizeMb: 10 }),
      ),
    ).toBe(false);
  });

  it("accepts a file near the expected size", () => {
    expect(
      savedBytesArePlausible(
        { bytesReceived: 10 * 1024 * 1024 } as DownloadItem,
        makeDownload({ sizeMb: 10 }),
      ),
    ).toBe(true);
  });

  it("uses an absolute floor when the expected size is unknown", () => {
    const dl = makeDownload({ sizeMb: undefined });
    expect(
      savedBytesArePlausible({ bytesReceived: 10 } as DownloadItem, dl),
    ).toBe(false);
    expect(
      savedBytesArePlausible(
        { bytesReceived: 5 * 1024 * 1024 } as DownloadItem,
        dl,
      ),
    ).toBe(true);
  });

  it("assumes plausible when the download cannot be found", () => {
    expect(savedBytesArePlausible(undefined, makeDownload())).toBe(true);
  });

  it("does not call a file implausible just because firefox reports its size as unknown", () => {
    const dl = makeDownload({ sizeMb: 11.2 });

    expect(
      savedBytesArePlausible(
        {
          bytesReceived: -1,
          fileSize: -1,
          totalBytes: -1,
          exists: true,
        } as DownloadItem,
        dl,
      ),
    ).toBe(true);
  });

  it("still rejects a download that genuinely saved nothing", () => {
    expect(
      savedBytesArePlausible(
        { bytesReceived: 0, fileSize: 0, totalBytes: 0 } as DownloadItem,
        makeDownload({ sizeMb: 11.2 }),
      ),
    ).toBe(false);
  });

  it("accepts a completed Firefox download whose bytesReceived lags the final fileSize", () => {
    expect(
      savedBytesArePlausible(
        {
          bytesReceived: 3 * 1024 * 1024,
          fileSize: 11_738_187,
          totalBytes: 11_738_187,
        } as DownloadItem,
        makeDownload({ sizeMb: 11.2 }),
      ),
    ).toBe(true);
  });

  it("still rejects a tiny error-page response reported as complete", () => {
    expect(
      savedBytesArePlausible(
        {
          bytesReceived: 2000,
          fileSize: 2000,
          totalBytes: 2000,
        } as DownloadItem,
        makeDownload({ sizeMb: 11.2 }),
      ),
    ).toBe(false);
  });

  it("rejects a plausibly-sized download the browser reports no longer exists", () => {
    expect(
      savedBytesArePlausible(
        {
          bytesReceived: 10 * 1024 * 1024,
          fileSize: 10 * 1024 * 1024,
          totalBytes: 10 * 1024 * 1024,
          exists: false,
        } as DownloadItem,
        makeDownload({ sizeMb: 10 }),
      ),
    ).toBe(false);
  });
});

describe("verification telemetry (strict correctness)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(track).mockClear();
    setConfig({ downloadArtwork: false, filenameTemplateEnabled: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    resetBrowserAdapter();
  });

  it("flags a completion it cannot verify because the download record is missing", async () => {
    const harness = createTestHarness();
    harness.setSearchResults([]);
    setBrowserAdapter(harness.adapter);
    const { client } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    void download(makeDownload());
    await vi.advanceTimersByTimeAsync(50);

    expect(track).toHaveBeenCalledWith("download_completion_unverified", {
      reason: "record_missing",
    });
  });

  it("flags a rejected completion when the saved file is implausibly small", async () => {
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "complete",
        bytesReceived: 2000,
        exists: true,
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    const { client } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    void download(makeDownload({ sizeMb: 10 }));
    await vi.advanceTimersByTimeAsync(50);

    expect(track).toHaveBeenCalledWith("download_verify_rejected", {
      reason: "implausible_size",
    });
  });

  it("flags a rejected completion when the browser reports the file no longer exists", async () => {
    const harness = createTestHarness();
    harness.setSearchResults([
      {
        id: 1,
        state: "complete",
        bytesReceived: 10 * 1024 * 1024,
        totalBytes: 10 * 1024 * 1024,
        exists: false,
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);
    const { client } = makeRecordingClient();
    const download = createDownloader(client, immediateCompletion);

    void download(makeDownload({ sizeMb: 10 }));
    await vi.advanceTimersByTimeAsync(50);

    expect(track).toHaveBeenCalledWith("download_verify_rejected", {
      reason: "file_missing",
    });
  });
});

describe("a download that stops making progress", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetBrowserAdapter();
  });

  it("gives up instead of holding its queue slot forever", async () => {
    vi.useFakeTimers();
    setConfig({ filenameTemplateEnabled: false, downloadArtwork: false });
    const harness = createTestHarness();
    harness.resolveDownloadIds([1]);
    harness.setSearchResults([
      {
        id: 1,
        state: "in_progress",
        bytesReceived: 1024,
        totalBytes: 50 * 1024 * 1024,
        url: "https://x",
        filename: "f",
      } as unknown as DownloadItem,
    ]);
    setBrowserAdapter(harness.adapter);

    const download = createDownloader(browserDownloadClient);
    let settled: string | null = null;
    void download(makeDownload()).then((status) => {
      settled = status;
    });

    await vi.advanceTimersByTimeAsync(20 * 60_000);

    expect(settled).toBe("failed");
  });
});
