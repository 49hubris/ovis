/**
 * The files the built-in browser kept in this run of the app, as the page's right
 * panel lists them (src/lib/desktopBrowser.ts): newest first, at most MAX_RESULTS, and where each
 * was kept, which only main reads (to show a finished one in its folder).
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserProfile } from "./browserTabs.ts";

export interface BrowserResult {
  id: string;
  kind: "download" | "screenshot";
  name: string;
  /** ms since the epoch */
  at: number;
  bytes: number | null;
  done: boolean;
  tab: number | null;
  profile: BrowserProfile;
}

export const MAX_RESULTS = 50;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

export class BrowserResults {
  private kept: { result: BrowserResult; path: string }[] = [];
  private screenshots = 0;

  /** Keep a bounded copy of the agent's actual capture, not another capture of the tab. */
  async keepScreenshot(folder: string, tab: number, data: string, format: unknown): Promise<boolean> {
    if (this.screenshots >= MAX_RESULTS || data.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4) return false;
    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0 || bytes.length > MAX_SCREENSHOT_BYTES) return false;
    const extension = format === "jpeg" ? "jpg" : format === "webp" ? "webp" : "png";
    const id = randomUUID();
    const name = `Screenshot-${id.slice(0, 8)}.${extension}`;
    const path = join(folder, `${id}.${extension}`);
    this.screenshots++;
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    } catch {
      // The capture was successful even if the app could not keep a second copy.
      return false;
    }
    this.add({ id, kind: "screenshot", name, at: Date.now(), bytes: bytes.length, done: true, tab, profile: "agent" }, path);
    return true;
  }

  add(result: BrowserResult, path: string): void {
    this.kept.unshift({ result, path });
    this.kept.splice(MAX_RESULTS);
  }

  finish(id: string, bytes: number): void {
    const entry = this.kept.find(({ result }) => result.id === id);
    if (entry) entry.result = { ...entry.result, done: true, bytes };
  }

  /** a download that failed or was cancelled leaves the list; one already pushed out of it changes nothing */
  drop(id: string): void {
    this.kept = this.kept.filter(({ result }) => result.id !== id);
  }

  list(): BrowserResult[] {
    return this.kept.map(({ result }) => result);
  }

  path(id: string): string | null {
    const entry = this.kept.find(({ result }) => result.id === id);
    return entry?.result.done ? entry.path : null;
  }
}
