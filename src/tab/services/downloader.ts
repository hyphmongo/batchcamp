import { Effect } from "effect";
import type browser from "webextension-polyfill";

import { track } from "@/shared/analytics";
import { parseDate, parseYear } from "@/shared/date-utils";
import { addBreadcrumb, captureError } from "@/shared/error-handler";
import {
  applyTemplate,
  isFilenameTemplateEnabled,
  stripArtistPrefix,
} from "@/shared/filename-utils";
import { toError } from "@/shared/to-error";
import { DEFAULT_FILENAME_TEMPLATE } from "@/storage";
import { useStore } from "@/tab/store";
import type { Download, ItemStatus } from "@/types";
import { browserAdapter } from "./browser-adapter";
import {
  browserDownloadClient,
  type DownloadClient,
  type DownloadError,
  type DownloadFailure,
  isEncodingPending,
  tryDownload,
} from "./download-client";
import { finalizeBytes } from "./download-progress";
import { canLookUpDownloads } from "./download-support";
import { sanitizePath } from "./downloader-utils";
import { parse } from "./parser";
import { queryStatDownload, type StatOutcome } from "./statdownload";

const reportableError = (failure: DownloadFailure): Error =>
  failure._tag === "DownloadError" ? failure.cause : failure;

const carryOnWith =
  <A>(fallback: A, failedStep: string) =>
  (failure: DownloadFailure): Effect.Effect<A> =>
    Effect.sync(() => {
      addBreadcrumb({
        message: `Carried on after ${failedStep} failed`,
        data: { reason: reportableError(failure).message },
        level: "warning",
      });
      return fallback;
    });

const POLL_INTERVAL_MS = 30_000;
const STALL_TIMEOUT_MS = 10 * 60_000;

const createStallDetector = (browserId: number) => {
  let lastBytes = -1;
  let stalledFor = 0;

  return (item: browser.Downloads.DownloadItem): boolean => {
    const bytes = item.bytesReceived ?? 0;
    if (
      bytes > lastBytes ||
      item.paused ||
      isBrowserIdPausedByUser(browserId)
    ) {
      lastBytes = bytes;
      stalledFor = 0;
      return false;
    }
    stalledFor += POLL_INTERVAL_MS;
    return stalledFor >= STALL_TIMEOUT_MS;
  };
};

const waitForDeferredDownload = (
  idPromise: Promise<number>,
): Promise<browser.Downloads.StringDelta> =>
  new Promise((resolve, reject) => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: (() => void) | null = null;
    let settled = false;

    const cleanup = () => {
      settled = true;
      if (pollTimer) {
        clearInterval(pollTimer);
      }
      if (unsubscribe) {
        unsubscribe();
      }
    };

    idPromise
      .then((id) => {
        if (settled) {
          return;
        }

        const hasStalled = createStallDetector(id);

        const checkState = async (treatMissingAsError: boolean) => {
          if (settled) {
            return;
          }
          try {
            const results = await browserAdapter.downloads.search({ id });
            const first = results[0];
            if (!first) {
              if (treatMissingAsError) {
                cleanup();
                reject(new Error(`Download ${id} no longer exists`));
              }
              return;
            }
            if (first.state !== "in_progress") {
              cleanup();
              resolve({ current: first.state, previous: "in_progress" });
              return;
            }

            if (hasStalled(first)) {
              cleanup();
              reject(
                new Error(`Download ${id} stalled at ${first.bytesReceived}`),
              );
            }
          } catch {
            if (treatMissingAsError) {
              cleanup();
              reject(new Error(`Download ${id} search failed`));
            }
          }
        };

        unsubscribe = browserAdapter.events.onDownloadChanged.subscribe(
          (delta) => {
            if (delta.id !== id || !delta.state) {
              return;
            }
            if (delta.state.current === "in_progress") {
              return;
            }
            cleanup();
            resolve(delta.state);
          },
        );

        if (!canLookUpDownloads) {
          return;
        }

        pollTimer = setInterval(() => {
          void checkState(true);
        }, POLL_INTERVAL_MS);

        void checkState(false);
      })
      .catch((error) => {
        cleanup();
        reject(error);
      });
  });

export const downloadCoverArt = (
  client: DownloadClient,
  dl: Download,
  filenameBase: string,
): Effect.Effect<void> => {
  if (!dl.artUrl) {
    return Effect.void;
  }

  const artUrl = dl.artUrl;
  const artFilename = sanitizePath(`${filenameBase}.jpg`);

  return client.startDownload({ url: artUrl, filename: artFilename }).pipe(
    Effect.asVoid,
    Effect.catch((failure) =>
      Effect.sync(() => {
        captureError(
          reportableError(failure),
          { art: { url: artUrl, filename: artFilename } },
          { operation: "download_cover_art" },
        );
      }),
    ),
  );
};

const buildTemplateData = (dl: Download, format: string) => ({
  artist: dl.artist,
  title: stripArtistPrefix(dl.title, dl.artist),
  year: parseYear(dl.date),
  date: parseDate(dl.date),
  format,
});

const buildCustomFilename = (
  client: DownloadClient,
  dl: Download,
  template: string,
  format: string,
) => {
  const base = applyTemplate(template, buildTemplateData(dl, format));
  return client
    .inferFilenameExtension(dl.url)
    .pipe(Effect.map((ext) => sanitizePath(`${base}${ext}`)));
};

const MAX_AUTO_RETRIES = 3;
const BACKOFF_BASE_MS = 5000;

const isItemPausedByUser = (downloadId: string): boolean => {
  const itemId = useStore.getState().downloadToItemId[downloadId];
  if (!itemId) {
    return false;
  }
  return useStore.getState().pausedItemIds.has(itemId);
};

const isBrowserIdPausedByUser = (browserId: number): boolean => {
  const itemId = useStore.getState().browserIdToItemId[browserId];
  if (!itemId) {
    return false;
  }
  return useStore.getState().pausedItemIds.has(itemId);
};

const attemptResume = Effect.fnUntraced(
  function* (browserId: number) {
    const results = yield* tryDownload(() =>
      browserAdapter.downloads.search({ id: browserId }),
    );
    const first = results[0];
    if (!first?.canResume) {
      return false;
    }
    if (isBrowserIdPausedByUser(browserId)) {
      return false;
    }
    yield* tryDownload(() => browserAdapter.downloads.resume(browserId));
    return true;
  },
  Effect.catchTag("DownloadError", carryOnWith(false, "resuming the download")),
);

const MIN_PLAUSIBLE_BYTES = 64 * 1024;

export const savedBytesArePlausible = (
  item: browser.Downloads.DownloadItem | undefined,
  dl: Download,
): boolean => {
  if (!item) {
    return true;
  }
  if (item.exists === false) {
    return false;
  }
  const reported = [item.fileSize, item.totalBytes, item.bytesReceived].filter(
    (value): value is number => value != null && value >= 0,
  );

  if (reported.length === 0) {
    return true;
  }

  const received = Math.max(...reported);
  if (received <= 0) {
    return false;
  }
  if (dl.sizeMb && dl.sizeMb > 0) {
    return received >= dl.sizeMb * 1024 * 1024 * 0.5;
  }
  return received >= MIN_PLAUSIBLE_BYTES;
};

const verifySavedFile = (
  downloadId: number,
  dl: Download,
): Effect.Effect<boolean> =>
  tryDownload(() => browserAdapter.downloads.search({ id: downloadId })).pipe(
    Effect.map((results) => {
      const item = results[0];
      const plausible = savedBytesArePlausible(item, dl);
      if (!item) {
        track("download_completion_unverified", { reason: "record_missing" });
      } else if (!plausible) {
        track("download_verify_rejected", {
          reason: item.exists === false ? "file_missing" : "implausible_size",
        });
      }
      return plausible;
    }),
    Effect.tapError(() =>
      Effect.sync(() => {
        track("download_completion_unverified", { reason: "search_failed" });
      }),
    ),
    Effect.catchTag(
      "DownloadError",
      carryOnWith(true, "checking the saved file"),
    ),
  );

const verifiedCompletion = Effect.fnUntraced(function* (
  downloadId: number,
  dl: Download,
  state: browser.Downloads.StringDelta,
): Effect.fn.Return<ItemStatus | null> {
  if (state.current === "interrupted") {
    return null;
  }
  return (yield* verifySavedFile(downloadId, dl)) ? "completed" : null;
});

const diagnoseInterrupt = (
  dl: Download,
  encoding: boolean,
  interruptReason: string | undefined,
): Effect.Effect<void> =>
  tryDownload(() => queryStatDownload(dl.url)).pipe(
    Effect.catchTag("DownloadError", () =>
      Effect.succeed<StatOutcome>({ _tag: "Unreadable" }),
    ),
    Effect.flatMap((outcome) =>
      Effect.sync(() => {
        const detail = {
          verdict: outcome._tag,
          errortype:
            outcome._tag === "Rejected" ? outcome.errortype : undefined,
          encoding,
          interruptReason,
          format: dl.format,
        };
        track("interrupt_diagnosis", detail);
        addBreadcrumb({
          message: "Asked bandcamp why the download was interrupted",
          data: detail,
          level: "info",
        });
      }),
    ),
  );

const readInterruptReason = (
  downloadId: number,
): Effect.Effect<string | undefined> =>
  tryDownload(() => browserAdapter.downloads.search({ id: downloadId })).pipe(
    Effect.map((results) => results[0]?.error ?? undefined),
    Effect.catchTag(
      "DownloadError",
      carryOnWith(undefined, "reading the interrupt reason"),
    ),
  );

const startAndAwait = Effect.fnUntraced(function* (
  client: DownloadClient,
  awaitCompletion: AwaitCompletion,
  dl: Download,
  filename?: string,
) {
  const browserId = yield* client.startDownload({ url: dl.url, filename });
  useStore.getState().updateDownloadBrowserId(dl.id, browserId);
  const state = yield* awaitCompletion(Promise.resolve(browserId));
  return { browserId, state };
});

const retryInterruptedDownload = Effect.fnUntraced(function* (
  client: DownloadClient,
  awaitCompletion: AwaitCompletion,
  originalBrowserId: number,
  dl: Download,
  customFilename?: string,
): Effect.fn.Return<ItemStatus> {
  for (let attempt = 0; attempt < MAX_AUTO_RETRIES; attempt++) {
    const backoff = BACKOFF_BASE_MS * 2 ** attempt;

    addBreadcrumb({
      message: `Auto-retrying download (attempt ${attempt + 1}/${MAX_AUTO_RETRIES}, backoff ${backoff}ms)`,
      data: { originalBrowserId, url: dl.url },
      level: "info",
    });

    yield* Effect.sleep(`${backoff} millis`);

    if (useStore.getState().downloadToItemId[dl.id] == null) {
      return "failed";
    }

    if (attempt === 0) {
      const resumed = yield* attemptResume(originalBrowserId);
      if (resumed) {
        const state = yield* awaitCompletion(
          Promise.resolve(originalBrowserId),
        ).pipe(Effect.catch(carryOnWith(null, "the resumed download")));
        if (state) {
          const status = yield* verifiedCompletion(
            originalBrowserId,
            dl,
            state,
          );
          if (status) {
            return status;
          }
        }
        continue;
      }
    }

    const outcome = yield* startAndAwait(
      client,
      awaitCompletion,
      dl,
      customFilename,
    ).pipe(Effect.catch(carryOnWith(null, "a download retry")));

    if (outcome) {
      const status = yield* verifiedCompletion(
        outcome.browserId,
        dl,
        outcome.state,
      );
      if (status) {
        return status;
      }
    }
  }

  return "failed";
});

export type AwaitCompletion = (
  idPromise: Promise<number>,
) => Effect.Effect<browser.Downloads.StringDelta, DownloadError>;

const defaultAwaitCompletion: AwaitCompletion = (idPromise) =>
  tryDownload(() => waitForDeferredDownload(idPromise));

export type RegenerateUrl = (dl: Download) => Promise<string | null>;

const regenerateAndDownload = Effect.fnUntraced(
  function* (
    client: DownloadClient,
    awaitCompletion: AwaitCompletion,
    regenerate: RegenerateUrl,
    dl: Download,
    customFilename?: string,
  ): Effect.fn.Return<ItemStatus, DownloadFailure> {
    const freshUrl = yield* tryDownload(() => regenerate(dl));
    if (!freshUrl || freshUrl === dl.url) {
      return "failed";
    }
    if (useStore.getState().downloadToItemId[dl.id] == null) {
      return "failed";
    }

    addBreadcrumb({
      message: "Regenerated download link after persistent failure",
      data: { id: dl.id },
      level: "info",
    });

    const freshDl: Download = { ...dl, url: freshUrl };
    const { browserId, state } = yield* startAndAwait(
      client,
      awaitCompletion,
      freshDl,
      customFilename,
    );
    return (yield* verifiedCompletion(browserId, freshDl, state)) ?? "failed";
  },
  Effect.catch(
    carryOnWith<ItemStatus>("failed", "downloading from a fresh link"),
  ),
);

const downloadItem = Effect.fnUntraced(function* (
  client: DownloadClient,
  awaitCompletion: AwaitCompletion,
  dl: Download,
  regenerate?: RegenerateUrl,
): Effect.fn.Return<ItemStatus, DownloadFailure> {
  const config = useStore.getState().config;
  const templateEnabled = isFilenameTemplateEnabled(config);

  if (config.downloadArtwork) {
    const artTemplate = templateEnabled
      ? config.filenameTemplate
      : DEFAULT_FILENAME_TEMPLATE;
    const data = buildTemplateData(dl, dl.format);
    const filenameBase = applyTemplate(artTemplate, data);
    yield* downloadCoverArt(client, dl, filenameBase);
  }

  const customFilename = templateEnabled
    ? yield* buildCustomFilename(
        client,
        dl,
        config.filenameTemplate,
        dl.format,
      ).pipe(
        Effect.catchTag(
          "DownloadError",
          carryOnWith(undefined, "building the custom filename"),
        ),
      )
    : undefined;

  const downloadId = yield* client.startDownload({
    url: dl.url,
    filename: customFilename,
  });

  useStore.getState().updateDownloadBrowserId(dl.id, downloadId);

  let state = yield* awaitCompletion(Promise.resolve(downloadId));

  while (state.current === "interrupted" && isItemPausedByUser(dl.id)) {
    yield* Effect.sleep("1 second");
    state = yield* awaitCompletion(Promise.resolve(downloadId));
  }

  let interruptReason: string | undefined;

  if (state.current !== "interrupted") {
    const status = yield* verifiedCompletion(downloadId, dl, state);
    if (status === "completed") {
      if (dl.sizeMb) {
        const progressKey =
          useStore.getState().downloadToItemId[dl.id] ?? dl.id;
        finalizeBytes(progressKey, dl.sizeMb * 1024 * 1024);
      }
      return "completed";
    }
    addBreadcrumb({
      message:
        "Download reported complete but the saved file is implausibly small; retrying",
      data: { url: dl.url, id: dl.id },
      level: "warning",
    });
  } else {
    interruptReason = yield* readInterruptReason(downloadId);
    addBreadcrumb({
      message: `Download interrupted: ${interruptReason ?? "unknown"}`,
      data: { url: dl.url, id: dl.id },
      level: "warning",
    });

    const encoding = yield* isEncodingPending(dl.url);

    yield* diagnoseInterrupt(dl, encoding, interruptReason);

    if (encoding) {
      addBreadcrumb({
        message: "Interrupted because Bandcamp is still encoding; will retry",
        data: { url: dl.url, id: dl.id },
        level: "info",
      });
      return "preparing";
    }
  }

  if (useStore.getState().downloadToItemId[dl.id] == null) {
    return "failed";
  }

  const retried = yield* retryInterruptedDownload(
    client,
    awaitCompletion,
    downloadId,
    dl,
    customFilename,
  );

  const finalStatus =
    retried === "completed" || !regenerate
      ? retried
      : yield* regenerateAndDownload(
          client,
          awaitCompletion,
          regenerate,
          dl,
          customFilename,
        );

  if (finalStatus === "failed" && interruptReason) {
    captureError(
      new Error(`Download failed: ${interruptReason}`),
      { download: { id: dl.id, url: dl.url, reason: interruptReason } },
      {
        operation: "download_interrupted",
        interrupt_reason: interruptReason,
      },
      ["download-interrupted", interruptReason],
    );
  }

  return finalStatus;
});

const reportDownloadFailure = (dl: Download, cause: Error): ItemStatus => {
  captureError(
    cause,
    { download: { id: dl.id, url: dl.url } },
    { operation: "download_file" },
  );
  return "failed";
};

export const createDownloader =
  (
    client: DownloadClient,
    awaitCompletion: AwaitCompletion = defaultAwaitCompletion,
    regenerate?: RegenerateUrl,
  ) =>
  (dl: Download): Promise<ItemStatus> =>
    downloadItem(client, awaitCompletion, dl, regenerate).pipe(
      Effect.catchTags({
        EncodingIncompleteError: () => Effect.succeed<ItemStatus>("preparing"),
        FilenameRateLimitError: () =>
          Effect.succeed<ItemStatus>("rate_limited"),
        DownloadError: ({ cause }) =>
          Effect.sync(() => reportDownloadFailure(dl, cause)),
      }),
      Effect.catchDefect((defect) =>
        Effect.sync(() => reportDownloadFailure(dl, toError(defect))),
      ),
      Effect.runPromise,
    );

const regenerateDownloadUrl: RegenerateUrl = async (dl) => {
  const state = useStore.getState();
  const itemId = state.downloadToItemId[dl.id];
  if (!itemId) {
    return null;
  }
  const item = state.items.get(itemId);
  if (!item?.url) {
    return null;
  }

  const result = await parse({
    url: item.url,
    format: dl.format,
    itemId: item.itemId,
  });
  if (result.kind !== "downloads") {
    return null;
  }

  const match = result.downloads.find((d) => d.id === dl.id);
  return match && match.url !== dl.url ? match.url : null;
};

export const download = (dl: Download): Promise<ItemStatus> =>
  createDownloader(
    browserDownloadClient,
    defaultAwaitCompletion,
    regenerateDownloadUrl,
  )(dl);
