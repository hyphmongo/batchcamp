import {
  type CaptureResult,
  PostHog,
} from "posthog-js/dist/module.no-external";
import browser from "webextension-polyfill";

import { configurationStore } from "@/storage";

import { browserName, browserVersion } from "./browser-info";
import {
  isDataCollectionGranted,
  watchDataCollection,
} from "./data-collection";
import { getInstallId } from "./install-id";
import { scrubUrls } from "./sanitize";

const API_KEY = "phc_r2UNPMJpq77KRYvcp8ZqjQLWxseY6xKFPmJX89dv6bgV";
const API_HOST = "https://eu.i.posthog.com";

type AnalyticsContext = "tab" | "background";

type AnalyticsEvent = { name: string; properties?: Record<string, unknown> };

const MAX_EARLY_EVENTS = 100;

let client: PostHog | null = null;
let earlyEvents: AnalyticsEvent[] | null = [];

const sanitizeEvent = (event: CaptureResult | null): CaptureResult | null => {
  if (!event) {
    return null;
  }
  if (event.properties) {
    event.properties = scrubUrls(event.properties) as Record<string, unknown>;
  }
  if (event.$set) {
    event.$set = scrubUrls(event.$set) as Record<string, unknown>;
  }
  if (event.$set_once) {
    event.$set_once = scrubUrls(event.$set_once) as Record<string, unknown>;
  }
  return event;
};

let activeContext: AnalyticsContext = "tab";
let appliedEnabled: boolean | null = null;
let configEnabled = true;
let dataGranted = true;

const createClient = async (context: AnalyticsContext) => {
  const isTab = context === "tab";
  const distinctID = await getInstallId();
  if (!appliedEnabled) {
    return;
  }

  const posthog = new PostHog();
  posthog.init(API_KEY, {
    api_host: API_HOST,
    persistence: isTab ? "localStorage" : "memory",
    autocapture: isTab,
    capture_pageview: isTab,
    capture_pageleave: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_external_dependency_loading: true,
    enable_heatmaps: false,
    capture_performance: false,
    capture_dead_clicks: false,
    respect_dnt: true,
    opt_out_useragent_filter: true,
    mask_all_text: true,
    mask_all_element_attributes: true,
    person_profiles: "never",
    before_send: sanitizeEvent,
    debug: import.meta.env.DEV,
    bootstrap: { distinctID },
  });

  posthog.register({
    context,
    browser: browserName,
    browser_version: browserVersion,
    extension_version: browser.runtime.getManifest().version,
  });

  client = posthog;
  sendEarlyEvents();
};

export const initAnalytics = async (context: AnalyticsContext) => {
  try {
    activeContext = context;
    configEnabled = (await configurationStore.get()).analyticsEnabled;
    dataGranted = await isDataCollectionGranted();
    const enabled = configEnabled && dataGranted;
    appliedEnabled = enabled;
    configurationStore.watch((config) => {
      setAnalyticsEnabled(config.analyticsEnabled);
    });
    watchDataCollection((granted) => {
      dataGranted = granted;
      applyAnalyticsEnabled();
    });
    if (!enabled) {
      return;
    }
    await createClient(context);
  } catch (error) {
    console.error("[analytics] init failed", error);
  } finally {
    earlyEvents = null;
  }
};

export const track = (event: string, properties?: Record<string, unknown>) => {
  if (!client) {
    if (earlyEvents && earlyEvents.length < MAX_EARLY_EVENTS) {
      earlyEvents.push({ name: event, properties });
    }
    return;
  }
  try {
    client.capture(event, properties);
  } catch (error) {
    console.error("[analytics] capture failed", event, error);
  }
};

const sendEarlyEvents = () => {
  const events = earlyEvents ?? [];
  earlyEvents = null;
  for (const { name, properties } of events) {
    track(name, properties);
  }
};

const applyAnalyticsEnabled = (optInEvent?: AnalyticsEvent) => {
  const enabled = configEnabled && dataGranted;
  if (appliedEnabled === enabled) {
    return;
  }
  appliedEnabled = enabled;
  if (!enabled) {
    earlyEvents = null;
    client?.opt_out_capturing();
    return;
  }
  void (async () => {
    try {
      if (!client) {
        await createClient(activeContext);
      }
      client?.opt_in_capturing(
        optInEvent
          ? {
              captureEventName: optInEvent.name,
              captureProperties: optInEvent.properties,
            }
          : { captureEventName: false },
      );
    } catch (error) {
      console.error("[analytics] enable failed", error);
    }
  })();
};

export const setAnalyticsEnabled = (
  enabled: boolean,
  optInEvent?: AnalyticsEvent,
) => {
  configEnabled = enabled;
  applyAnalyticsEnabled(optInEvent);
};
