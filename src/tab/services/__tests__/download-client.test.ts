import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";

import {
  chromeDownloadClient,
  ENCODING_DEADLINE_MS,
  EncodingIncompleteError,
  FilenameRateLimitError,
  firefoxDownloadClient,
  isEncodingPending,
} from "@/tab/services/download-client";

const ALBUM_URL = "https://popplers5.bandcamp.com/download/album?enc=flac";

const downloadMock = browser.downloads.download as ReturnType<typeof vi.fn>;
const sendMessageMock = browser.runtime.sendMessage as ReturnType<typeof vi.fn>;

const stubFetch = (contentDisposition: string | null) => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      headers: { get: () => contentDisposition },
      status: 200,
    }),
  );
};

beforeEach(() => {
  downloadMock.mockReset();
  sendMessageMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chromeDownloadClient.inferFilenameExtension", () => {
  it("derives the real extension from the server (a single track is not a .zip)", async () => {
    stubFetch('attachment; filename="Joy Orbison - Hyph Mngo.mp3"');

    const ext = await Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://bandcamp.com/download/track?token=abc",
      ),
    );

    expect(ext).toBe(".mp3");
  });

  it("probes only the first byte instead of downloading the file to read headers", async () => {
    stubFetch('attachment; filename="track.mp3"');

    await Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://bandcamp.com/download/track?token=abc",
      ),
    );

    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const init = fetchMock.mock.calls[0]?.[1] as {
      headers?: Record<string, string>;
    };
    expect(init.headers?.Range).toBe("bytes=0-0");
  });

  it("falls back to a full GET when a ranged response omits content-disposition", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ headers: { get: () => null }, status: 206 })
      .mockResolvedValue({
        headers: { get: () => 'attachment; filename="track.flac"' },
        status: 200,
      });
    vi.stubGlobal("fetch", fetchMock);

    const ext = await Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://bandcamp.com/download/track?token=abc",
      ),
    );

    expect(ext).toBe(".flac");
    const secondInit = fetchMock.mock.calls[1]?.[1] as {
      headers?: Record<string, string>;
    };
    expect(secondInit.headers?.Range).toBeUndefined();
  });

  it("waits out a 503 while Bandcamp encodes the format, then succeeds", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ status: 503, headers: { get: () => null } })
      .mockResolvedValueOnce({
        status: 200,
        headers: { get: () => 'attachment; filename="track.flac"' },
      });
    vi.stubGlobal("fetch", fetchMock);

    const pending = Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://popplers5.bandcamp.com/download/track?enc=flac",
      ),
    );

    await vi.advanceTimersByTimeAsync(1000);

    await expect(pending).resolves.toBe(".flac");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("keeps polling a slow encode well past the first few seconds", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      status: 503,
      headers: { get: () => null },
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://popplers5.bandcamp.com/download/album?enc=flac",
      ),
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(
      EncodingIncompleteError,
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(5);

    await vi.advanceTimersByTimeAsync(ENCODING_DEADLINE_MS);
    await assertion;
    vi.useRealTimers();
  });

  it("polls an unfinished encode at 1, 2, 4 and then every 8 seconds until a minute has passed", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const polledAt: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        polledAt.push((Date.now() - start) / 1000);
        return { status: 503, headers: { get: () => null } };
      }),
    );

    const pending = Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(ALBUM_URL),
    );
    const assertion = expect(pending).rejects.toMatchObject({
      name: "EncodingIncompleteError",
      message: "bandcamp is still encoding this format",
    });
    await vi.advanceTimersByTimeAsync(2 * ENCODING_DEADLINE_MS);
    await assertion;

    expect(polledAt).toEqual([0, 1, 3, 7, 15, 23, 31, 39, 47, 55, 63]);
    vi.useRealTimers();
  });

  it("gives up on an unreachable server after one retry", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      Effect.runPromise(chromeDownloadClient.inferFilenameExtension(ALBUM_URL)),
    ).rejects.toBeInstanceOf(Error);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects when the full response cannot be fetched either", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({ headers: { get: () => null }, status: 206 })
        .mockRejectedValue(new Error("offline")),
    );

    await expect(
      Effect.runPromise(chromeDownloadClient.inferFilenameExtension(ALBUM_URL)),
    ).rejects.toBeInstanceOf(Error);
  });

  it("drops the full response once its headers are read, so the file is not fetched twice", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        signals.push(init.signal ?? undefined);
        const ranged = signals.length === 1;
        return {
          status: ranged ? 206 : 200,
          headers: {
            get: () => (ranged ? null : 'attachment; filename="track.flac"'),
          },
        };
      }),
    );

    await Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(ALBUM_URL),
    );

    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
  });

  it("throws a rate-limit error on a 429 so the store can retry later", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ headers: { get: () => null }, status: 429 }),
    );

    await expect(
      Effect.runPromise(
        chromeDownloadClient.inferFilenameExtension(
          "https://bandcamp.com/download/track?token=abc",
        ),
      ),
    ).rejects.toBeInstanceOf(FilenameRateLimitError);
  });

  it("treats a 200 with no content-disposition (throttle page) as a retryable rate limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ headers: { get: () => null }, status: 200 }),
    );

    await expect(
      Effect.runPromise(
        chromeDownloadClient.inferFilenameExtension(
          "https://bandcamp.com/download/track?token=abc",
        ),
      ),
    ).rejects.toBeInstanceOf(FilenameRateLimitError);
  });

  it("retries the header probe once after a transient network error", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("network hiccup"))
      .mockResolvedValue({
        headers: { get: () => 'attachment; filename="track.mp3"' },
        status: 200,
      });
    vi.stubGlobal("fetch", fetchMock);

    const ext = await Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://bandcamp.com/download/track?token=abc",
      ),
    );

    expect(ext).toBe(".mp3");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails in a way the download can recover from when the filename is badly encoded", async () => {
    stubFetch("attachment; filename*=UTF-8''100%.zip");

    await expect(
      Effect.runPromise(
        Effect.flip(chromeDownloadClient.inferFilenameExtension(ALBUM_URL)),
      ),
    ).resolves.toMatchObject({ _tag: "DownloadError" });
  });

  it("derives .zip for an album download", async () => {
    stubFetch('attachment; filename="Album.zip"');

    const ext = await Effect.runPromise(
      chromeDownloadClient.inferFilenameExtension(
        "https://bandcamp.com/download/album?token=abc",
      ),
    );

    expect(ext).toBe(".zip");
  });
});

describe("isEncodingPending", () => {
  it("reports a 503 as an encode still in progress", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 503, headers: { get: () => null } }),
    );

    await expect(Effect.runPromise(isEncodingPending(ALBUM_URL))).resolves.toBe(
      true,
    );
  });

  it("reports a ready link as not encoding", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 206, headers: { get: () => null } }),
    );

    await expect(Effect.runPromise(isEncodingPending(ALBUM_URL))).resolves.toBe(
      false,
    );
  });

  it("answers without polling, leaving the wait to the retry schedule", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ status: 503, headers: { get: () => null } });
    vi.stubGlobal("fetch", fetchMock);

    await Effect.runPromise(isEncodingPending(ALBUM_URL));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("blames something other than encoding when the probe itself fails twice", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(Effect.runPromise(isEncodingPending(ALBUM_URL))).resolves.toBe(
      false,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("chromeDownloadClient filename rollback", () => {
  it("unregisters the custom filename when the download fails to start", async () => {
    downloadMock.mockRejectedValueOnce(new Error("blocked by policy"));
    sendMessageMock.mockResolvedValue(undefined);

    await expect(
      Effect.runPromise(
        chromeDownloadClient.startDownload({
          url: "https://bandcamp.com/download/album?token=abc",
          filename: "Album.zip",
        }),
      ),
    ).rejects.toHaveProperty("cause.message", "blocked by policy");

    expect(sendMessageMock).toHaveBeenNthCalledWith(1, {
      type: "register-filename",
      url: "https://bandcamp.com/download/album?token=abc",
      filename: "Album.zip",
    });
    expect(sendMessageMock).toHaveBeenNthCalledWith(2, {
      type: "unregister-filename",
      url: "https://bandcamp.com/download/album?token=abc",
    });
  });
});

describe("firefoxDownloadClient save prompt", () => {
  it("saves straight to the downloads folder even when Firefox is set to always ask", async () => {
    downloadMock.mockResolvedValue(1);

    await Effect.runPromise(
      firefoxDownloadClient.startDownload({
        url: ALBUM_URL,
        filename: "Joy Orbison/Hyph Mngo.zip",
      }),
    );

    expect(downloadMock).toHaveBeenCalledWith(
      expect.objectContaining({ saveAs: false }),
    );
  });

  it("still skips the prompt when retrying with a re-sanitized filename", async () => {
    downloadMock.mockRejectedValueOnce(
      new Error("illegal characters in filename"),
    );
    downloadMock.mockResolvedValueOnce(2);

    await Effect.runPromise(
      firefoxDownloadClient.startDownload({
        url: ALBUM_URL,
        filename: "Björk/Vespertine.zip",
      }),
    );

    expect(downloadMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ saveAs: false }),
    );
  });
});

describe("firefoxDownloadClient illegal-character fallback", () => {
  it("preserves subdirectories when re-sanitizing illegal characters", async () => {
    downloadMock.mockRejectedValueOnce(
      new Error("illegal characters in filename"),
    );
    downloadMock.mockResolvedValueOnce(2);

    await Effect.runPromise(
      firefoxDownloadClient.startDownload({
        url: "https://bandcamp.com/download/album?token=abc",
        filename: "Björk/Vespertine.zip",
      }),
    );

    expect(downloadMock).toHaveBeenCalledTimes(2);
    const fallbackCall = downloadMock.mock.calls[1]?.[0] as {
      filename: string;
    };
    expect(fallbackCall.filename).toBe("Bj_rk/Vespertine.zip");
  });
});
