import {
  BrowserClient,
  type BrowserOptions,
  defaultStackParser,
  type ErrorEvent,
  getDefaultIntegrations,
  init,
  makeFetchTransport,
  Scope,
  setTag,
  setUser,
} from "@sentry/browser";
import browser from "webextension-polyfill";

import { configurationStore } from "@/storage";

import { browserName, browserVersion } from "./browser-info";
import {
  isDataCollectionGranted,
  watchDataCollection,
} from "./data-collection";
import { getInstallId } from "./install-id";
import { scrubUrls } from "./sanitize";

const DSN =
  "https://e745cbdff7424075b8bbb1bd27a480cf@o1332246.ingest.sentry.io/6596634";

const DENIED_KEYS = { deny: ["forwarded", "-ip", "remote-", "via", "-user"] };

const DATA_COLLECTION: BrowserOptions["dataCollection"] = {
  userInfo: false,
  cookies: false,
  httpHeaders: DENIED_KEYS,
  httpBodies: [],
  urlQueryParams: DENIED_KEYS,
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
};

type SentryContext = "tab" | "popup" | "content" | "background";

const GLOBAL_STATE_INTEGRATIONS = [
  "BrowserApiErrors",
  "BrowserSession",
  "Breadcrumbs",
  "Console",
  "ConversationId",
  "GlobalHandlers",
  "FunctionToString",
];

const rewriteExtensionUrls = (event: ErrorEvent): ErrorEvent => {
  for (const exception of event.exception?.values ?? []) {
    for (const frame of exception.stacktrace?.frames ?? []) {
      if (frame.filename) {
        frame.filename = frame.filename.replace(
          /^(chrome|moz)-extension:\/\/[^/]+\//,
          "~/",
        );
      }
    }
  }
  return event;
};

export const sanitizeEvent = (event: ErrorEvent): ErrorEvent => {
  const rewritten = rewriteExtensionUrls(event);
  if (rewritten.user) {
    rewritten.user.ip_address = undefined;
  }
  return scrubUrls(rewritten) as ErrorEvent;
};

let crashReportsEnabled = true;
let configCrashEnabled = true;
let dataGranted = true;

const applyCrashReportsEnabled = () => {
  crashReportsEnabled = configCrashEnabled && dataGranted;
};

export const setCrashReportsEnabled = (enabled: boolean) => {
  configCrashEnabled = enabled;
  applyCrashReportsEnabled();
};

const beforeSend = (event: ErrorEvent): ErrorEvent | null =>
  crashReportsEnabled ? sanitizeEvent(event) : null;

let contentScope: Scope | null = null;

export const getContentScope = () => contentScope;

const initContentSentry = (installId: string) => {
  const integrations = getDefaultIntegrations({}).filter(
    (i) => !GLOBAL_STATE_INTEGRATIONS.includes(i.name),
  );

  const client = new BrowserClient({
    dsn: DSN,
    transport: makeFetchTransport,
    stackParser: defaultStackParser,
    integrations,
    dataCollection: DATA_COLLECTION,
    beforeSend,
    release: `batchcamp@${browser.runtime.getManifest().version}`,
    environment:
      import.meta.env.MODE === "production" ? "production" : "development",
  });

  contentScope = new Scope();
  contentScope.setClient(client);
  client.init();

  const scope = contentScope;
  scope.setUser({ id: installId });
  applyContextTags((key, value) => scope.setTag(key, value), "content");
};

const applyContextTags = (
  set: (key: string, value: string) => void,
  context: SentryContext,
) => {
  set("context", context);
  set("browser", browserName);
  set("browser_version", browserVersion);
  set("extension_version", browser.runtime.getManifest().version);
};

const initIsolatedSentry = (context: SentryContext, installId: string) => {
  init({
    dsn: DSN,
    dataCollection: DATA_COLLECTION,
    beforeSend,
    release: `batchcamp@${browser.runtime.getManifest().version}`,
    environment:
      import.meta.env.MODE === "production" ? "production" : "development",
  });

  setUser({ id: installId });
  applyContextTags(setTag, context);
};

export const initSentry = async (context: SentryContext) => {
  try {
    configCrashEnabled = (await configurationStore.get()).crashReportsEnabled;
    dataGranted = await isDataCollectionGranted();
    applyCrashReportsEnabled();
    configurationStore.watch((config) => {
      setCrashReportsEnabled(config.crashReportsEnabled);
    });
    watchDataCollection((granted) => {
      dataGranted = granted;
      applyCrashReportsEnabled();
    });

    const installId = await getInstallId();

    if (context === "content") {
      initContentSentry(installId);
    } else {
      initIsolatedSentry(context, installId);
    }
  } catch {}
};
