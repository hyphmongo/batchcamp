import type PQueue from "p-queue";
import { useEffect, useRef } from "react";
import { parseMessage } from "@/messages";
import { track } from "@/shared/analytics";
import { captureError } from "@/shared/error-handler";
import { makeItemId } from "@/shared/id";
import { pendingItemsSelector, resolvedItemsSelector } from "@/tab/selectors";
import { browserAdapter } from "@/tab/services/browser-adapter";
import { download } from "@/tab/services/downloader";
import { parse } from "@/tab/services/parser";
import { useStore } from "@/tab/store";
import { type Item, isResolvedItem } from "@/types";

interface DownloadContext {
  queue: PQueue;
}

const PARSE_PRIORITY = 0;
const DOWNLOAD_PRIORITY = 1;

type QueueableItem = Item & { url: string };

const resolvePendingItem = async (item: QueueableItem) => {
  if (!useStore.getState().items.has(item.id)) {
    return;
  }

  const {
    updateItemStatus,
    updateItemWithSingleDownload,
    updateItemWithMultipleDownloads,
    scheduleRetry,
    setAccountUnverified,
  } = useStore.getState();

  updateItemStatus(item.id, "resolving");

  const result = await parse(item);

  if (result.kind === "rateLimited") {
    scheduleRetry(item.id, "rate_limited");
    return;
  }

  if (result.kind === "unverified") {
    if (!useStore.getState().accountUnverified) {
      track("account_unverified");
    }
    setAccountUnverified(true);
    updateItemStatus(item.id, "pending");
    return;
  }

  if (result.kind === "failed") {
    updateItemStatus(item.id, "failed");
    return;
  }

  const { downloads } = result;
  if (downloads.length === 1 && downloads[0]) {
    updateItemWithSingleDownload(item.id, downloads[0]);
  } else {
    track("multi_download_release", { count: downloads.length });
    updateItemWithMultipleDownloads(item.id, downloads);
  }
};

const queuePendingItems = (queue: PQueue, pendingItems: Item[]) => {
  if (!useStore.getState().config.hasOnboarded) {
    return;
  }

  const toQueue = pendingItems.filter(
    (item): item is QueueableItem => item.url != null,
  );
  if (toQueue.length === 0) {
    return;
  }

  const { batchUpdateItemStatuses } = useStore.getState();

  batchUpdateItemStatuses(
    toQueue.map((item) => item.id),
    "queued",
  );

  for (const item of toQueue) {
    void queue.add(() => resolvePendingItem(item), {
      priority: PARSE_PRIORITY,
    });
  }
};

const confirmDelivery = () =>
  browserAdapter.runtime.sendMessage({ type: "items-delivered" });

export const useDownloadMessageListener = ({ queue }: DownloadContext) => {
  const heldForSetup = useRef(new Set<string>());

  useEffect(() => {
    const handler = (rawMessage: unknown) => {
      const message = parseMessage(rawMessage);
      if (message?.type !== "send-items-to-tab") {
        return;
      }
      void (async () => {
        try {
          const state = useStore.getState();
          const heldKey = (item: Item) =>
            makeItemId(item.id, item.format ?? state.config.format);
          const items = message.items.filter(
            (item) => !heldForSetup.current.has(heldKey(item)),
          );
          const pickedFormat = items.find((item) => item.format)?.format;
          if (
            pickedFormat &&
            !state.config.hasOnboarded &&
            pickedFormat !== state.config.format
          ) {
            state.setConfig({ ...state.config, format: pickedFormat });
          }
          track("download_batch_started", {
            count: items.length,
            format: useStore.getState().config.format,
          });
          useStore.getState().addPendingItems(items);
          if (useStore.getState().config.hasOnboarded) {
            await confirmDelivery();
            return;
          }
          for (const item of items) {
            heldForSetup.current.add(heldKey(item));
          }
        } catch (error) {
          captureError(
            error,
            {},
            { operation: "receive_items_from_background" },
          );
        }
      })();
    };

    const unsubscribe = browserAdapter.events.onMessage.subscribe(handler);

    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const unsubscribePending = useStore.subscribe(
      pendingItemsSelector,
      (pendingItems) => {
        queuePendingItems(queue, pendingItems);
      },
    );

    const unsubscribeOnboarded = useStore.subscribe(
      (state) => state.config.hasOnboarded,
      (hasOnboarded) => {
        if (hasOnboarded) {
          queuePendingItems(queue, pendingItemsSelector(useStore.getState()));
          heldForSetup.current.clear();
          confirmDelivery().catch((error) => {
            captureError(error, {}, { operation: "confirm_delivery" });
          });
        }
      },
    );

    const unsubscribeResolved = useStore.subscribe(
      resolvedItemsSelector,
      (resolvedItems) => {
        const toQueue = resolvedItems.filter(
          (item) => item.status === "resolved",
        );
        if (toQueue.length === 0) {
          return;
        }

        const { batchUpdateItemStatuses, updateItemStatus, scheduleRetry } =
          useStore.getState();

        batchUpdateItemStatuses(
          toQueue.map((item) => item.id),
          "queued",
        );

        for (const item of toQueue) {
          if (isResolvedItem(item)) {
            void queue.add(
              async () => {
                const storeItem = useStore.getState().items.get(item.id);

                if (!storeItem) {
                  return;
                }

                const status = await download(item.download);
                if (status === "rate_limited" || status === "preparing") {
                  scheduleRetry(item.id, status);
                  return;
                }
                track("download_completed", {
                  status,
                  sizeMb: item.download.sizeMb,
                  format: item.download.format,
                });
                updateItemStatus(item.id, status);
              },
              { priority: DOWNLOAD_PRIORITY },
            );
          }
        }
      },
    );

    return () => {
      unsubscribePending();
      unsubscribeOnboarded();
      unsubscribeResolved();
    };
  }, [queue]);
};
