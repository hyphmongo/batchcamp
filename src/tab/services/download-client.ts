import { Data, Duration, Effect, Schedule } from "effect";

import { isFirefox } from "@/shared/browser-info";
import { addBreadcrumb } from "@/shared/error-handler";
import { toError } from "@/shared/to-error";
import { browserAdapter } from "./browser-adapter";
import {
  parseContentDispositionFilename,
  sanitizeFilename,
} from "./downloader-utils";

type StartDownloadOptions = {
  url: string;
  filename?: string;
};

export class FilenameRateLimitError extends Data.TaggedError(
  "FilenameRateLimitError",
) {
  override readonly message = "rate limited while resolving filename";
}

export class EncodingIncompleteError extends Data.TaggedError(
  "EncodingIncompleteError",
) {
  override readonly message = "bandcamp is still encoding this format";
}

export class DownloadError extends Data.TaggedError("DownloadError")<{
  readonly cause: Error;
}> {}

export type DownloadFailure =
  | DownloadError
  | EncodingIncompleteError
  | FilenameRateLimitError;

export const tryDownload = <T>(attempt: () => Promise<T>) =>
  Effect.tryPromise({
    try: attempt,
    catch: (cause) => new DownloadError({ cause: toError(cause) }),
  });

export interface DownloadClient {
  startDownload(
    opts: StartDownloadOptions,
  ): Effect.Effect<number, DownloadFailure>;
  inferFilenameExtension(url: string): Effect.Effect<string, DownloadFailure>;
}

const ENCODING_STATUS = 503;
export const ENCODING_DEADLINE_MS = 60_000;

const encodingSchedule = Schedule.min([
  Schedule.exponential(Duration.seconds(1)),
  Schedule.spaced(Duration.seconds(8)),
]).pipe(Schedule.upTo({ duration: Duration.millis(ENCODING_DEADLINE_MS) }));

const probe = (link: string, signal: AbortSignal) =>
  tryDownload(() =>
    fetch(link, {
      signal,
      method: "GET",
      headers: { Range: "bytes=0-0" },
    }),
  ).pipe(Effect.retry({ times: 1 }));

type Probe = Awaited<ReturnType<typeof fetch>>;

const isEncoding = (response: Probe) => response.status === ENCODING_STATUS;

class StillEncoding extends Data.TaggedError("StillEncoding")<{
  readonly response: Probe;
}> {}

const probeUntilReady = (link: string, signal: AbortSignal) =>
  probe(link, signal).pipe(
    Effect.filterOrFail(
      (response) => !isEncoding(response),
      (response) => new StillEncoding({ response }),
    ),
    Effect.retry({
      schedule: encodingSchedule,
      while: (error) => error._tag === "StillEncoding",
    }),
    Effect.catchTag("StillEncoding", ({ response }) =>
      Effect.succeed(response),
    ),
  );

const requestFilenameHeaders = Effect.fnUntraced(function* (link: string) {
  const signal = yield* Effect.abortSignal;
  const response = yield* probeUntilReady(link, signal);
  const needsFullResponse =
    !response.headers.get("content-disposition") && response.status === 206;

  return needsFullResponse
    ? yield* tryDownload(() => fetch(link, { signal, method: "GET" }))
    : response;
}, Effect.scoped);

export const isEncodingPending = Effect.fnUntraced(
  function* (link: string) {
    const signal = yield* Effect.abortSignal;
    return isEncoding(yield* probe(link, signal));
  },
  Effect.scoped,
  Effect.catchTag("DownloadError", () => Effect.succeed(false)),
);

const fetchServerFilename = Effect.fnUntraced(function* (link: string) {
  const response = yield* requestFilenameHeaders(link);

  const header = response.headers.get("content-disposition");
  if (!header) {
    const encoding = isEncoding(response);
    addBreadcrumb({
      message: encoding
        ? "Still encoding when we stopped polling; will retry later"
        : "Filename probe missing content-disposition (rate limited); will retry",
      data: {
        url: link,
        status: response.status,
        contentType: response.headers.get("content-type"),
      },
      level: "warning",
    });
    return yield* encoding
      ? new EncodingIncompleteError()
      : new FilenameRateLimitError();
  }

  const filename = yield* Effect.try({
    try: () => parseContentDispositionFilename(header),
    catch: (cause) => new DownloadError({ cause: toError(cause) }),
  });
  if (!filename) {
    addBreadcrumb({
      message: "Could not parse filename from content-disposition",
      data: { header },
      level: "error",
    });
    return yield* new DownloadError({
      cause: new Error(
        "could not parse filename from content disposition header",
      ),
    });
  }

  return sanitizeFilename(filename);
});

const inferExtensionFromServer = Effect.fnUntraced(function* (url: string) {
  const filename = yield* fetchServerFilename(url);
  const parts = filename.split(".");
  return parts.length > 1 ? `.${parts.pop()}` : ".zip";
});

const reSanitizeIllegalChars = (filename: string): string =>
  filename
    .split("/")
    .map((segment) => segment.replace(/[^a-zA-Z0-9._\- ]/g, "_"))
    .join("/");

export const chromeDownloadClient: DownloadClient = {
  startDownload: Effect.fnUntraced(function* ({ url, filename }) {
    const start = tryDownload(() => browserAdapter.downloads.download({ url }));
    if (!filename) {
      return yield* start;
    }

    yield* tryDownload(() =>
      browserAdapter.runtime.sendMessage({
        type: "register-filename",
        url,
        filename,
      }),
    );
    return yield* start.pipe(
      Effect.tapError(() =>
        tryDownload(() =>
          browserAdapter.runtime.sendMessage({
            type: "unregister-filename",
            url,
          }),
        ),
      ),
    );
  }),
  inferFilenameExtension: inferExtensionFromServer,
};

const startFirefoxDownload = (url: string, filename: string) =>
  tryDownload(() =>
    browserAdapter.downloads.download({
      url,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    }),
  );

const hasIllegalCharacters = (error: DownloadError): boolean =>
  error.cause.message.includes("illegal characters");

export const firefoxDownloadClient: DownloadClient = {
  startDownload: Effect.fnUntraced(function* ({ url, filename }) {
    const resolved = filename ?? (yield* fetchServerFilename(url));

    return yield* startFirefoxDownload(url, resolved).pipe(
      Effect.catchIf(hasIllegalCharacters, () => {
        const fallback = reSanitizeIllegalChars(resolved);
        addBreadcrumb({
          message: "Firefox filename re-sanitized due to illegal characters",
          data: { original: resolved, fallback },
          level: "warning",
        });
        return startFirefoxDownload(url, fallback);
      }),
    );
  }),
  inferFilenameExtension: inferExtensionFromServer,
};

export const browserDownloadClient: DownloadClient = isFirefox
  ? firefoxDownloadClient
  : chromeDownloadClient;
