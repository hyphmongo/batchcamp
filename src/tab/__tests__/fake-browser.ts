import type { DownloadDelta } from "@/tab/services/browser-adapter";

type Listener = (message: unknown, sender: unknown) => unknown;

export type SavedFile = {
  state: "complete" | "interrupted" | "in_progress";
  error?: string;
  fileSize?: number;
};

type BrowserDownload = SavedFile & {
  id: number;
  url: string;
  exists: boolean;
  canResume: boolean;
  paused: boolean;
  bytesReceived: number;
  totalBytes: number;
};

const TAB_ID = 7;
const BANDCAMP_TAB_ID = 1;
const NINE_MB = 9 * 1024 * 1024;

export const completeFile: SavedFile = {
  state: "complete",
  fileSize: NINE_MB,
};

const backgroundListeners: Listener[] = [];
const tabListeners: Listener[] = [];
const changeListeners: Array<(delta: DownloadDelta) => void> = [];
let backgroundIsLoaded = false;

let records: BrowserDownload[] = [];
let startedDownloads: { id: number; url: string }[] = [];
let openTabs = new Set<number>();
let saveFile: (url: string, browserId: number) => SavedFile;
let canSearch = true;
let downloadMs = 1000;

const without = <T>(list: T[], entry: T) => {
  const index = list.indexOf(entry);
  if (index >= 0) {
    list.splice(index, 1);
  }
};

const settle = (record: BrowserDownload, file: SavedFile) => {
  if (record.state !== "in_progress" || file.state === "in_progress") {
    return;
  }
  Object.assign(record, file, {
    bytesReceived: file.fileSize ?? 0,
    totalBytes: file.fileSize ?? -1,
  });
  for (const listener of [...changeListeners]) {
    listener({
      id: record.id,
      state: { previous: "in_progress", current: file.state },
    });
  }
};

const requireControl = () => {
  if (!canSearch) {
    throw new Error("Not implemented");
  }
};

const downloads = {
  download: async ({ url }: { url: string }) => {
    const id = startedDownloads.length + 1;
    const record: BrowserDownload = {
      id,
      url,
      state: "in_progress",
      exists: true,
      canResume: false,
      paused: false,
      bytesReceived: 0,
      totalBytes: -1,
    };
    startedDownloads.push({ id, url });
    records.push(record);
    setTimeout(() => settle(record, saveFile(url, id)), downloadMs);
    return id;
  },
  search: async ({ id, state }: { id?: number; state?: string }) => {
    requireControl();
    return records
      .filter((record) => id === undefined || record.id === id)
      .filter((record) => state === undefined || record.state === state)
      .map((record) => ({ ...record }));
  },
  pause: async () => requireControl(),
  resume: async () => requireControl(),
  cancel: async (id: number) => {
    requireControl();
    for (const record of records.filter((entry) => entry.id === id)) {
      settle(record, { state: "interrupted", error: "USER_CANCELED" });
    }
  },
  show: async () => requireControl(),
  removeFile: async (id: number) => {
    requireControl();
    for (const record of records.filter((entry) => entry.id === id)) {
      record.exists = false;
    }
  },
  erase: async ({ id }: { id: number }) => {
    requireControl();
    records = records.filter((record) => record.id !== id);
    return [id];
  },
  onChanged: {
    addListener: (listener: (delta: DownloadDelta) => void) =>
      changeListeners.push(listener),
    removeListener: (listener: (delta: DownloadDelta) => void) =>
      without(changeListeners, listener),
  },
};

const deliver = async (
  listeners: Listener[],
  message: unknown,
  senderTabId: number,
) => {
  const copy = structuredClone(message);
  await Promise.all(
    listeners.map((listener) => listener(copy, { tab: { id: senderTabId } })),
  );
};

const senderOf = ({ type }: { type: string }): number =>
  type === "send-items-to-background" ? BANDCAMP_TAB_ID : TAB_ID;

const ignored = { addListener: () => {}, removeListener: () => {} };

const fakeBrowser = {
  storage: chrome.storage,
  downloads,
  runtime: {
    id: "test-extension",
    getManifest: () => ({ manifest_version: 3 }),
    onMessage: {
      addListener: (listener: Listener) =>
        (backgroundIsLoaded ? tabListeners : backgroundListeners).push(
          listener,
        ),
      removeListener: (listener: Listener) => without(tabListeners, listener),
    },
    onInstalled: ignored,
    getURL: (path: string) => path,
    sendMessage: (message: { type: string }) =>
      deliver(backgroundListeners, message, senderOf(message)),
  },
  tabs: {
    onRemoved: ignored,
    query: async () => [],
    create: async () => {
      openTabs.add(TAB_ID);
      return { id: TAB_ID };
    },
    get: async (id: number) => {
      if (!openTabs.has(id)) {
        throw new Error("No tab");
      }
      return { id };
    },
    update: async () => ({ id: TAB_ID }),
    reload: async () => {},
    sendMessage: (_id: number, message: unknown) =>
      deliver(tabListeners, message, TAB_ID),
  },
  windows: { WINDOW_ID_CURRENT: -2, update: async () => {} },
  action: { onClicked: ignored },
};

Object.assign(globalThis, { browser: fakeBrowser });

export const loadBackground = async () => {
  await import("@/background/index");
  backgroundIsLoaded = true;
};

export const browserControl = {
  reset: () => {
    records = [];
    startedDownloads = [];
    openTabs = new Set();
    saveFile = () => completeFile;
    canSearch = true;
    downloadMs = 1000;
  },
  savesFiles: (save: (url: string, browserId: number) => SavedFile) => {
    saveFile = save;
  },
  downloadsTake: (ms: number) => {
    downloadMs = ms;
  },
  cannotSearch: () => {
    canSearch = false;
  },
  startedUrls: () => startedDownloads.map(({ url }) => url),
  filesOnDisk: () =>
    records.filter((record) => record.state === "complete" && record.exists)
      .length,
};
