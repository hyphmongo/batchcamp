import "./fake-browser";

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { act } from "react";
import { vi } from "vitest";

import {
  makePurchasesPage,
  mountInBody,
  resetContentDom,
} from "@/content/__tests__/dom-fixtures";
import { setupPurchasesPage } from "@/content/pages/purchases";
import { type Configuration, configurationStore } from "@/storage";
import { Downloads } from "@/tab/components/Downloads";
import { useConfig } from "@/tab/hooks/useConfig";
import { useQueue } from "@/tab/hooks/useQueue";
import { resetGate } from "@/tab/services/rate-limit-gate";
import { useStore } from "@/tab/store";
import { browserControl, loadBackground } from "./fake-browser";
import { onboardedConfig } from "./journey-fixtures";

await loadBackground();

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

type FakeResponse = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  headers: { get: (name: string) => string | null };
};

type PageAnswer = (url: string, serial: number) => Promise<FakeResponse>;
type FileAnswer = (url: string) => Promise<FakeResponse>;

export const respond = (
  status: number,
  body = "",
  headers: Record<string, string> = {},
): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
  headers: { get: (name) => headers[name] ?? null },
});

export const orderPage = (
  releaseIds: number[],
  serial: number,
): FakeResponse => {
  const page = document.createElement("div");
  page.id = "pagedata";
  page.setAttribute(
    "data-blob",
    JSON.stringify({
      digital_items: releaseIds.map((id) => ({
        item_id: id,
        title: `Release ${id}`,
        artist: "Northline",
        downloads: {
          "mp3-320": {
            url: `https://p4.bcbits.com/download/album/${id}?serial=${serial}`,
            size_mb: "9MB",
          },
        },
      })),
    }),
  );
  return respond(200, page.outerHTML);
};

export const namedFile = respond(206, "", {
  "content-disposition": 'attachment; filename="Release.zip"',
});

export const serialOf = (url: string) =>
  Number(new URL(url).searchParams.get("serial"));

let pageRequests: string[] = [];
let answerPage: PageAnswer;
let answerFile: FileAnswer;

export const bandcamp = {
  answersPages: (answer: PageAnswer) => {
    answerPage = answer;
  },
  answersFiles: (answer: FileAnswer) => {
    answerFile = answer;
  },
  pageRequestCount: () => pageRequests.length,
};

const initialState = useStore.getState();

const Tab = () => {
  const { config } = useConfig();
  const queue = useQueue();
  return <Downloads config={config} queue={queue} />;
};

export const run = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

export const startDownloadFlow = () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  resetGate();
  browserControl.reset();
  useStore.setState(initialState, true);
  pageRequests = [];
  answerPage = async (_url, serial) => orderPage([11], serial);
  answerFile = async () => namedFile;
  vi.stubGlobal("fetch", (url: string) => {
    if (url.startsWith("https://bandcamp.com/")) {
      pageRequests.push(url);
      return answerPage(url, pageRequests.length);
    }
    return answerFile(url);
  });
};

export const stopDownloadFlow = () => {
  cleanup();
  resetContentDom();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
};

export const openPurchases = async (
  orders: string[],
  config: Partial<Configuration> = {},
) => {
  await configurationStore.set({ ...onboardedConfig, ...config });
  mountInBody(
    makePurchasesPage(
      orders.map((id) => ({
        id,
        title: `Order ${id}`,
        href: `https://bandcamp.com/download?sale=${id}`,
        artUrl: "",
      })),
    ).root,
  );
  setupPurchasesPage();
};

const checkbox = (id: string) => {
  const input = document.querySelector<HTMLInputElement>(
    `.bc-checkbox[data-id="${id}"]`,
  );
  if (!input) {
    throw new Error(`no checkbox for order ${id}`);
  }
  return input;
};

export const downloadOrders = async (...ids: string[]) => {
  for (const id of ids) {
    if (checkbox(id).checked) {
      fireEvent.click(checkbox(id));
    }
    fireEvent.click(checkbox(id));
  }
  fireEvent.click(
    screen.getByRole("button", { name: /^download \d+ releases?$/i }),
  );
  await run(SECOND / 10);
  if (!screen.queryByTestId("batchcamp-tab")) {
    render(
      <div data-testid="batchcamp-tab">
        <Tab />
      </div>,
    );
  }
  await run(SECOND / 10);
};

const tab = () => within(screen.getByTestId("batchcamp-tab"));

export const rowStatuses = () =>
  tab()
    .queryAllByLabelText(/^Status: /)
    .map((row) => row.getAttribute("aria-label")?.replace("Status: ", ""));

export const pressInTab = async (name: string) => {
  fireEvent.click(tab().getByRole("button", { name }));
  await run(0);
};

export const buttonInTab = (name: string) =>
  tab().queryByRole("button", { name });

export const openRowMenu = async (title: string) => {
  const name = `Actions for ${title}`;
  await pressInTab(name);
  return within(screen.getByRole("menu", { name }))
    .queryAllByRole("menuitem")
    .map((action) => action.textContent);
};
