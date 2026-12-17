import { Data, Effect, Schedule } from "effect";

import { track } from "@/shared/analytics";
import { addBreadcrumb, captureError } from "@/shared/error-handler";
import { makeItemId } from "@/shared/id";
import { toError } from "@/shared/to-error";
import type { ZodError } from "@/shared/zod";
import { useStore } from "@/tab/store";
import type { Download, Format } from "@/types";
import {
  clearedForTakeoff,
  rateLimited,
  releaseProbe,
  succeeded,
} from "./rate-limit-gate";
import {
  bandcampPageSchema,
  type DigitalItem,
  digitalItemSchema,
} from "./schema";

export type ParseInput = { url: string; format?: Format; itemId?: string };

export class ParseError extends Data.TaggedError("ParseError")<{
  readonly cause: Error;
  readonly issues?: readonly string[];
}> {}

class FetchError extends Data.TaggedError("FetchError")<{
  readonly cause: Error;
}> {}

class HttpError extends Data.TaggedError("HttpError")<{
  readonly cause: Error;
  readonly status: number;
}> {}

type ParseFailure = ParseError | FetchError | HttpError;

const UNIT_TO_MB = {
  kb: 1 / 1024,
  mb: 1,
  gb: 1024,
  tb: 1024 * 1024,
};

export const parseSizeMb = (sizeStr?: string | null): number | undefined => {
  if (!sizeStr) {
    return;
  }
  const value = Number.parseFloat(sizeStr);
  if (!Number.isFinite(value)) {
    return;
  }
  const unit = (sizeStr.toLowerCase().match(/([kmgt]b)\s*$/)?.[1] ??
    "mb") as keyof typeof UNIT_TO_MB;
  return value * UNIT_TO_MB[unit];
};

const extractDataBlob = (html: string): string | null =>
  new DOMParser()
    .parseFromString(html, "text/html")
    .getElementById("pagedata")
    ?.getAttribute("data-blob") ?? null;

const parseBlob = (input: string | null): Effect.Effect<unknown, ParseError> =>
  input === null
    ? Effect.fail(
        new ParseError({ cause: new Error("could not find pagedata blob") }),
      )
    : Effect.try({
        try: (): unknown => JSON.parse(input),
        catch: (cause) => new ParseError({ cause: toError(cause) }),
      });

const issueStrings = (error: ZodError): string[] =>
  error.issues.map((issue) =>
    issue.path.length > 0
      ? `${issue.path.join(".")}: ${issue.message}`
      : issue.message,
  );

const formatZodIssues = (error: ZodError): string =>
  issueStrings(error).join(", ");

const buildDownload = (
  parsed: DigitalItem,
  format: Format,
): Download | null => {
  const formatDownload = parsed.downloads?.[format];
  if (!formatDownload) {
    return null;
  }
  return {
    id: makeItemId(parsed.bandcampId, format),
    title: parsed.title,
    artist: parsed.artist,
    date: parsed.package_release_date ?? parsed.purchased,
    artUrl: parsed.art_id
      ? `https://f4.bcbits.com/img/a${parsed.art_id}_10.jpg`
      : undefined,
    sizeMb: parseSizeMb(formatDownload.size_mb),
    url: formatDownload.url,
    progress: 0,
    format,
  };
};

export type PageOutcome =
  | { readonly _tag: "Downloads"; readonly downloads: Download[] }
  | { readonly _tag: "Unverified" };

const parseItems = (
  items: readonly unknown[],
): { parsed: DigitalItem[]; invalidIssues: string[] } => {
  const parsed: DigitalItem[] = [];
  const invalidIssues: string[] = [];
  for (const [index, raw] of items.entries()) {
    const result = digitalItemSchema.safeParse(raw);
    if (!result.success) {
      const issues = formatZodIssues(result.error);
      invalidIssues.push(`item ${index}: ${issues}`);
      addBreadcrumb({
        message: "Skipped a digital item that failed validation",
        data: { index, issues },
        level: "warning",
      });
      continue;
    }
    parsed.push(result.data);
  }
  return { parsed, invalidIssues };
};

const driftError = (issues: string[]): ParseError =>
  new ParseError({
    cause: new Error(
      `no downloads produced; ${issues.length} item(s) failed validation: ${issues.join("; ")}`,
    ),
    issues,
  });

export const parsePage = Effect.fnUntraced(function* (
  data: unknown,
  format: Format,
  itemId?: string,
): Effect.fn.Return<PageOutcome, ParseError> {
  const page = bandcampPageSchema.safeParse(data);
  if (!page.success) {
    return yield* new ParseError({
      cause: new Error(formatZodIssues(page.error)),
      issues: issueStrings(page.error),
    });
  }

  const { parsed: allParsed, invalidIssues } = parseItems(
    page.data.digital_items,
  );
  const parsed =
    itemId === undefined
      ? allParsed
      : allParsed.filter((item) => item.bandcampId === itemId);
  const downloads = parsed.flatMap((item) => {
    const download = buildDownload(item, format);
    return download ? [download] : [];
  });
  if (invalidIssues.length > 0) {
    track("parse_drift", {
      skipped: invalidIssues.length,
      recovered: downloads.length,
    });
  }
  if (downloads.length > 0) {
    return { _tag: "Downloads", downloads };
  }

  const unverified =
    page.data.identities?.fan?.verified === false &&
    allParsed.every((item) => !item.downloads);
  if (unverified) {
    return { _tag: "Unverified" };
  }

  if (invalidIssues.length > 0) {
    return yield* driftError(invalidIssues);
  }

  return { _tag: "Downloads", downloads: [] };
});

const FETCH_TIMEOUT = "45 seconds";

const tryFetch = <T>(attempt: () => Promise<T>) =>
  Effect.tryPromise({
    try: attempt,
    catch: (cause) => new FetchError({ cause: toError(cause) }),
  });

const fetchItemHtml = Effect.fnUntraced(
  function* (url: string) {
    const signal = yield* Effect.abortSignal;
    const response = yield* tryFetch(() => fetch(url, { signal }));
    if (!response.ok) {
      return yield* new HttpError({
        cause: new Error(`bandcamp responded ${response.status}`),
        status: response.status,
      });
    }
    return yield* tryFetch(() => response.text());
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: FETCH_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new FetchError({
          cause: new Error(`bandcamp did not respond within ${FETCH_TIMEOUT}`),
        }),
      ),
  }),
);

const PAGE_RETRIES = 3;

const mayPassOnItsOwn = (error: FetchError | HttpError): boolean =>
  error._tag === "FetchError" || error.status >= 500;

const parseItemPage = Effect.fnUntraced(function* (
  item: ParseInput,
  format: Format,
): Effect.fn.Return<PageOutcome, ParseFailure> {
  const html = yield* fetchItemHtml(item.url).pipe(
    Effect.retry({
      times: PAGE_RETRIES,
      schedule: Schedule.exponential("5 seconds"),
      while: mayPassOnItsOwn,
    }),
  );
  const data = yield* parseBlob(extractDataBlob(html));
  return yield* parsePage(data, format, item.itemId);
});

export type ParseResult =
  | { kind: "downloads"; downloads: Download[] }
  | { kind: "unverified" }
  | { kind: "rateLimited" }
  | { kind: "failed" };

let forcedRateLimits = 0;

export const __forceRateLimit = (count: number): void => {
  forcedRateLimits = count;
};

const isRateLimited = (error: ParseFailure): boolean =>
  error._tag === "HttpError" && error.status === 429;

const reportParseFailure = (
  item: ParseInput,
  format: Format,
  error: ParseFailure,
): void => {
  if (isRateLimited(error)) {
    track("rate_limited", { format });
    addBreadcrumb({
      message: "Bandcamp rate limited (429); retrying",
      data: { format },
      level: "warning",
    });
    return;
  }
  if (error._tag === "HttpError" && error.status === 404) {
    addBreadcrumb({
      message: "Bandcamp item page returned 404 (expired or removed)",
      data: { url: item.url, format },
      level: "warning",
    });
    return;
  }
  const isParseError = error._tag === "ParseError";
  captureError(
    error.cause,
    {
      parser: {
        url: item.url,
        format,
        issues: isParseError ? error.issues : undefined,
      },
    },
    { operation: "parse_bandcamp_data" },
    isParseError ? ["parse-bandcamp-data"] : undefined,
  );
};

export const parse = async (item: ParseInput): Promise<ParseResult> => {
  const format = item.format ?? useStore.getState().config?.format ?? "mp3-320";

  if (import.meta.env.DEV && forcedRateLimits > 0) {
    forcedRateLimits -= 1;
    track("rate_limited", { format });
    return { kind: "rateLimited" };
  }

  await clearedForTakeoff();

  try {
    return await Effect.runPromise(
      parseItemPage(item, format).pipe(
        Effect.map((outcome): ParseResult => {
          succeeded();

          if (outcome._tag === "Unverified") {
            return { kind: "unverified" };
          }
          return outcome.downloads.length > 0
            ? { kind: "downloads", downloads: outcome.downloads }
            : { kind: "failed" };
        }),
        Effect.catch((error) =>
          Effect.sync((): ParseResult => {
            reportParseFailure(item, format, error);

            if (!isRateLimited(error)) {
              succeeded();
              return { kind: "failed" };
            }

            rateLimited();
            return { kind: "rateLimited" };
          }),
        ),
        Effect.catchDefect((defect) =>
          Effect.sync((): ParseResult => {
            captureError(
              toError(defect),
              { parser: { url: item.url, format } },
              { operation: "parse_bandcamp_data" },
            );
            succeeded();
            return { kind: "failed" };
          }),
        ),
      ),
    );
  } finally {
    releaseProbe();
  }
};
