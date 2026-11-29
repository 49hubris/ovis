import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import type { DesktopBrowserTab } from "../lib/desktopBrowser.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { BrowserPanel } from "./BrowserPanel.tsx";

let asked: unknown[][] = [];
let page: Page;
const saved: Record<string, unknown> = {};

beforeEach(() => {
  asked = [];
  page = openPage();
  const scope = globalThis as Record<string, unknown>;
  const dom = page.window as unknown as Record<string, unknown>;
  for (const name of ["MutationObserver", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"]) saved[name] = scope[name];
  for (const name of ["MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"]) scope[name] = dom[name];
  scope["ResizeObserver"] = class { observe() {} disconnect() {} };
  (window as Window & { ovisBrowser?: unknown }).ovisBrowser = {
    current: async () => ({ tabs: [], results: [] }),
    onChange: () => () => {},
    close: () => {},
    show: (id: number) => asked.push(["show", id]),
    hide: () => asked.push(["hide"]),
    hold: (id: number, held: boolean) => asked.push(["hold", id, held]),
    freeze: async () => { asked.push(["freeze"]); return "data:image/png;base64,AAAA"; },
  };
});

afterEach(async () => {
  await page.close();
  Object.assign(globalThis, saved);
});

const tab = (id: number, profile: "mine" | "agent", held: boolean): DesktopBrowserTab =>
  ({ id, profile, address: "https://a.example/", title: "A", loading: false, canGoBack: false, canGoForward: false, held, owner: profile === "agent" ? "p1" : null });

async function show(shown: DesktopBrowserTab | null, covered = false) {
  await page.render(<SettingsProvider><BrowserPanel tab={shown} covered={covered} onOpened={() => {}} onClose={() => {}} /></SettingsProvider>);
  await act(async () => {});
}

it("gives an agent's tab the person held back to the agent when another tab is shown", async () => {
  await show(tab(1, "agent", true));
  asked = [];
  await show(tab(2, "mine", false));
  expect(asked.filter(([what]) => what === "hold")).toEqual([["hold", 1, false]]);
});

it("pictures a covered tab before it is hidden, so its place shows it as it was", async () => {
  await show(tab(1, "agent", false));
  asked = [];
  await show(tab(1, "agent", false), true);
  // freeze() pictures the shown tab and hides it itself: a hide first would leave it nothing to picture
  expect(asked).toEqual([["freeze"]]);
  expect(page.one(".browser-panel-still").getAttribute("src")).toBe("data:image/png;base64,AAAA");
});
