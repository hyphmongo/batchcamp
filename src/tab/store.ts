import { enableMapSet, produce } from "immer";
import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";

import { track } from "@/shared/analytics";
import { captureError } from "@/shared/error-handler";
import { makeItemId, releaseIdOf } from "@/shared/id";
import {
  type Configuration,
  configurationStore,
  DEFAULT_CONFIG,
  downloadHistoryStore,
  migrateLegacyStorage,
} from "@/storage";
import { browserAdapter } from "@/tab/services/browser-adapter";
import {
  addToDownloadHistory,
  countHistoryIds,
  loadHistoryCache,
  resetHistoryCache,
} from "@/tab/services/download-history";
import { dropProgress } from "@/tab/services/download-progress";
import {
  planRetry,
  type RetryReason,
  type RetryState,
} from "@/tab/services/rate-limit";
import {
  type Download,
  type Format,
  type Item,
  type ItemStatus,
  isResolvedItem,
  type ResolvedItem,
} from "@/types";

enableMapSet();

export interface State {
  config: Configuration;
  configInitialized: boolean;
  initializeConfig: () => Promise<void>;
  setConfig: (config: Configuration) => void;

  items: Map<string, Item>;
  addPendingItems: (items: Item[]) => void;
  applyFormatToPending: (format: Format) => void;
  batchUpdateItemStatuses: (ids: string[], status: ItemStatus) => void;
  updateItemStatus: (id: string, status: ItemStatus) => void;
  updateItemWithSingleDownload: (id: string, download: Download) => void;
  updateItemWithMultipleDownloads: (id: string, downloads: Download[]) => void;
  updateDownloadBrowserId: (id: string, downloadId?: number) => void;
  updateItemDownloadProgress: (id: string, progress: number) => void;

  rateLimitRetries: Map<string, RetryState>;
  scheduleRetry: (id: string, reason: RetryReason) => void;

  progress: Record<string, number>;
  releaseCompletion: Record<string, { expected: number; done: Set<string> }>;

  downloadToItemId: Record<string, string>;
  browserIdToItemId: Record<number, string>;
  pausedItemIds: Set<string>;
  setItemPaused: (id: string, paused: boolean) => void;
  downloadsPaused: boolean;
  setDownloadsPaused: (paused: boolean) => void;
  accountUnverified: boolean;
  setAccountUnverified: (value: boolean) => void;
  retryDownload: (id: string) => void;
  retryAllFailed: () => void;
  cancelDownload: (id: string) => Promise<void>;
  clearAllCompleted: () => void;

  downloadHistoryCount: number;
  historyCleared: boolean;
  initializeDownloadHistory: () => () => void;
  clearDownloadHistory: () => void;
}

const reportRetryOutcome = (
  retry: RetryState | undefined,
  status: ItemStatus,
) => {
  if (!retry || (status !== "completed" && status !== "failed")) {
    return;
  }
  track("retry_resolved", {
    reason: retry.reason,
    attempt: retry.attempt,
    waitedMs: Date.now() - retry.startedAt,
    outcome: status,
  });
};

const orderIdOf = (id: string): string => id.split(":").slice(0, 2).join(":");

const isSplitFromOrder = (id: string): boolean => orderIdOf(id) !== id;

const splitIdsByOrder = (ids: Iterable<string>): Map<string, string[]> => {
  const byOrder = new Map<string, string[]>();
  for (const id of ids) {
    if (isSplitFromOrder(id)) {
      const orderId = orderIdOf(id);
      byOrder.set(orderId, [...(byOrder.get(orderId) ?? []), id]);
    }
  }
  return byOrder;
};

const recordDownloadHistory = (id: string) => {
  void addToDownloadHistory(id).then((count) => {
    if (count != null) {
      useStore.setState({ downloadHistoryCount: count, historyCleared: false });
    }
  });
};

const markReleaseComplete = (draft: State, id: string): boolean => {
  const entry = draft.releaseCompletion[releaseIdOf(id)];
  if (!entry) {
    return true;
  }
  entry.done.add(id);
  return entry.done.size >= entry.expected;
};

const detachDownloadIndexes = (draft: State, item: ResolvedItem) => {
  delete draft.downloadToItemId[item.download.id];
  delete draft.progress[item.id];
  if (item.download.browserId != null) {
    delete draft.browserIdToItemId[item.download.browserId];
  }
};

const requeueItemForRetry = (draft: State, id: string) => {
  const item = draft.items.get(id);
  if (!item) {
    return;
  }
  draft.pausedItemIds.delete(id);
  if (isResolvedItem(item)) {
    if (item.download.browserId != null) {
      delete draft.browserIdToItemId[item.download.browserId];
    }
    item.download.progress = 0;
    item.download.browserId = undefined;
    delete draft.progress[id];
    if (item.url) {
      delete draft.downloadToItemId[item.download.id];
      item.status = "pending";
    } else {
      item.status = "resolved";
    }
  } else {
    item.status = "pending";
  }
};

const requeueFailedSplits = (
  draft: State,
  splitIds: string[],
  url: string | undefined,
) => {
  for (const id of splitIds) {
    const split = draft.items.get(id);
    if (split?.status === "failed") {
      split.url = url ?? split.url;
      requeueItemForRetry(draft, id);
    }
  }
};

export const useStore = create<State>()(
  subscribeWithSelector((set, get) => ({
    config: DEFAULT_CONFIG,
    configInitialized: false,
    downloadHistoryCount: 0,
    historyCleared: false,
    initializeDownloadHistory: () => {
      loadHistoryCache()
        .then((cache) => set({ downloadHistoryCount: cache.size }))
        .catch((error) => {
          captureError(error, {}, { operation: "load_history_count" });
        });

      const unwatch = downloadHistoryStore.watch(({ downloadedIds }) => {
        const count = countHistoryIds(downloadedIds ?? []);
        set((state) => ({
          downloadHistoryCount: count,
          historyCleared: count > 0 ? false : state.historyCleared,
        }));
      });

      return () => unwatch();
    },
    clearDownloadHistory: () => {
      resetHistoryCache();
      downloadHistoryStore.set({ downloadedIds: [] }).catch((error) => {
        captureError(error, {}, { operation: "clear_history" });
      });
      set({ downloadHistoryCount: 0, historyCleared: true });
    },
    items: new Map<string, Item>([]),
    progress: {},
    releaseCompletion: {},
    downloadToItemId: {},
    browserIdToItemId: {},
    rateLimitRetries: new Map<string, RetryState>(),
    scheduleRetry: (id, reason) => {
      if (!get().items.has(id)) {
        return;
      }

      const plan = planRetry(get().rateLimitRetries.get(id), Date.now(), {
        reason,
      });

      set(
        produce((draft: State) => {
          const item = draft.items.get(id);
          if (item) {
            item.status = reason;
          }
          draft.rateLimitRetries.set(id, {
            attempt: plan.attempt,
            startedAt: plan.startedAt,
            reason,
          });
        }),
      );

      setTimeout(() => {
        set(
          produce((draft: State) => {
            const item = draft.items.get(id);
            if (item && item.status === reason) {
              requeueItemForRetry(draft, id);
            }
          }),
        );
      }, plan.delayMs);
    },
    pausedItemIds: new Set<string>(),
    downloadsPaused: false,
    setDownloadsPaused: (paused) => set({ downloadsPaused: paused }),
    accountUnverified: false,
    setAccountUnverified: (value) => set({ accountUnverified: value }),
    setItemPaused: (id, paused) =>
      set(
        produce((draft: State) => {
          if (paused) {
            draft.pausedItemIds.add(id);
          } else {
            draft.pausedItemIds.delete(id);
          }
        }),
      ),
    initializeConfig: async () => {
      if (!get().configInitialized) {
        try {
          await migrateLegacyStorage();
          const savedConfig = await configurationStore.get();

          set(
            produce((draft: State) => {
              draft.config = { ...DEFAULT_CONFIG, ...savedConfig };
              draft.configInitialized = true;
            }),
          );

          configurationStore.watch((updated) => {
            get().setConfig({ ...DEFAULT_CONFIG, ...updated });
          });
        } catch (error) {
          captureError(error, {}, { operation: "initialize_config" });
          set(
            produce((draft: State) => {
              draft.configInitialized = true;
            }),
          );
        }
      }
    },
    setConfig: (config) =>
      set(
        produce((draft: State) => {
          draft.config = config;
        }),
      ),
    addPendingItems: (items) =>
      set(
        produce((draft: State) => {
          const fallbackFormat = get().config.format;
          const splitIds = splitIdsByOrder(get().items.keys());
          for (const item of items) {
            const format = item.format ?? fallbackFormat;
            const compositeId = makeItemId(item.id, format);
            const alreadySplit = splitIds.get(compositeId);
            if (alreadySplit) {
              requeueFailedSplits(draft, alreadySplit, item.url);
              continue;
            }
            const existing = draft.items.get(compositeId);
            if (existing && existing.status !== "failed") {
              continue;
            }
            if (existing && isResolvedItem(existing)) {
              detachDownloadIndexes(draft, existing);
            }
            draft.pausedItemIds.delete(compositeId);
            draft.items.set(compositeId, {
              ...item,
              id: compositeId,
              status: "pending",
              format,
            });
          }
        }),
      ),
    applyFormatToPending: (format) =>
      set(
        produce((draft: State) => {
          for (const [id, item] of Array.from(draft.items.entries())) {
            if (
              item.format === format ||
              item.status === "completed" ||
              item.status === "downloading"
            ) {
              continue;
            }
            const newId = makeItemId(releaseIdOf(id), format);
            draft.items.delete(id);
            draft.items.set(newId, {
              ...item,
              id: newId,
              status: "pending",
              format,
            });
          }
        }),
      ),
    batchUpdateItemStatuses: (ids, status) =>
      set(
        produce((draft: State) => {
          for (const id of ids) {
            const item = draft.items.get(id);
            if (item) {
              item.status = status;
            }
          }
        }),
      ),
    updateItemStatus: (id, status) => {
      let releaseComplete = false;
      reportRetryOutcome(get().rateLimitRetries.get(id), status);
      set(
        produce((draft: State) => {
          const item = draft.items.get(id);

          if (!item) {
            return;
          }

          item.status = status;

          if (status === "failed" || status === "completed") {
            draft.rateLimitRetries.delete(id);
          }

          if (status === "completed" && isResolvedItem(item)) {
            item.download.progress = 100;
            detachDownloadIndexes(draft, item);
          }

          if (status === "completed") {
            releaseComplete = markReleaseComplete(draft, id);
          }
        }),
      );

      if (status === "completed" && get().items.has(id) && releaseComplete) {
        recordDownloadHistory(id);
      }
    },

    updateItemWithSingleDownload: (id, download) =>
      set(
        produce((draft: State) => {
          const item = draft.items.get(id);

          if (!item) {
            return;
          }

          const updated: ResolvedItem = {
            ...item,
            status: "resolved",
            download: download,
          };

          draft.items.set(id, updated);
          draft.downloadToItemId[download.id] = item.id;
          draft.rateLimitRetries.delete(id);
          if (!isSplitFromOrder(id)) {
            delete draft.releaseCompletion[releaseIdOf(id)];
          }
        }),
      ),
    updateItemWithMultipleDownloads: (id, downloads) =>
      set(
        produce((draft: State) => {
          const item = draft.items.get(id);

          if (!item) {
            return;
          }

          draft.items.delete(id);
          draft.pausedItemIds.delete(id);
          delete draft.progress[id];

          const uniqueDownloads = downloads.filter(
            (download, index) =>
              downloads.findIndex((d) => d.id === download.id) === index,
          );
          draft.releaseCompletion[releaseIdOf(id)] = {
            expected: uniqueDownloads.length,
            done: new Set<string>(),
          };
          for (const [index, download] of uniqueDownloads.entries()) {
            const splitId = `${id}:${index}`;
            draft.items.set(splitId, {
              id: splitId,
              title: download.title,
              status: "resolved",
              format: download.format,
              url: item.url,
              itemId: releaseIdOf(download.id),
              download,
            });
            draft.downloadToItemId[download.id] = splitId;
          }
        }),
      ),

    updateDownloadBrowserId: (id, browserId) =>
      set(
        produce((draft: State) => {
          if (draft.downloadToItemId[id]) {
            const itemId = draft.downloadToItemId[id];
            const item = draft.items.get(itemId);

            if (item && isResolvedItem(item)) {
              item.status = "downloading";
              item.download.browserId = browserId;
              if (browserId != null) {
                draft.browserIdToItemId[browserId] = itemId;
              }
            }
          }
        }),
      ),
    updateItemDownloadProgress: (id, progress) =>
      set((state) => {
        if (state.progress[id] === progress) {
          return state;
        }
        return { progress: { ...state.progress, [id]: progress } };
      }),
    retryDownload: (id) =>
      set(
        produce((draft: State) => {
          const item = draft.items.get(id);

          if (item?.status !== "failed") {
            return;
          }

          requeueItemForRetry(draft, id);
        }),
      ),
    retryAllFailed: () => {
      const failedIds = Array.from(get().items.values())
        .filter((item) => item.status === "failed")
        .map((item) => item.id);
      for (const id of failedIds) {
        get().retryDownload(id);
      }
    },
    clearAllCompleted: () => {
      const toDelete: string[] = [];
      set(
        produce((draft: State) => {
          for (const [id, item] of draft.items.entries()) {
            if (item.status === "completed") {
              toDelete.push(id);
              if (isResolvedItem(item)) {
                detachDownloadIndexes(draft, item);
              }
            }
          }
          for (const id of toDelete) {
            draft.items.delete(id);
            draft.pausedItemIds.delete(id);
          }
        }),
      );
      for (const id of toDelete) {
        dropProgress(id);
      }
    },
    cancelDownload: async (id) => {
      const cancel = async (id: string) => {
        const item = get().items.get(id);

        if (item && isResolvedItem(item) && item.download.browserId != null) {
          try {
            const existingDownloads = await browserAdapter.downloads.search({
              id: item.download.browserId,
              state: "in_progress",
            });

            const download = existingDownloads[0];

            if (download) {
              await browserAdapter.downloads.cancel(download.id);
            }
          } catch (error) {
            captureError(
              error,
              { download: { id: item.download.browserId } },
              { operation: "download_cancellation" },
            );
          }
        }
      };

      const item = get().items.get(id);

      if (!item) {
        return;
      }

      if (isResolvedItem(item)) {
        await cancel(id);
      }

      set(
        produce((draft: State) => {
          const item = draft.items.get(id);

          if (!item) {
            return;
          }

          draft.items.delete(id);
          draft.pausedItemIds.delete(id);
          draft.rateLimitRetries.delete(id);

          if (isResolvedItem(item)) {
            detachDownloadIndexes(draft, item);
          }
        }),
      );

      if (isResolvedItem(item)) {
        dropProgress(id);
      }
    },
  })),
);
