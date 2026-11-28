import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";

import type { WorkspaceInfo, WorktreeCleanupEntry, WorktreeCleanupInspection, WorktreeCleanupResult } from "../../shared/protocol.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { classifyCleanupEntry, formatDiskBytes } from "./WorktreeCleanupPanel.tsx";
import { WorktreeRequestDialog } from "./WorktreeDialog.tsx";

const repository = (id: string): WorkspaceInfo => ({
  workspace_id: id,
  label: id,
  active_tab_id: `${id}:t1`,
  number: 1,
  pane_count: 1,
  tab_count: 1,
  agent_status: "idle",
  focused: false,
  worktree: { repo_key: id, repo_name: id, repo_root: `/work/${id}`, checkout_path: `/work/${id}`, is_linked_worktree: false },
});

function makeEntry(overrides: Partial<WorktreeCleanupEntry> & { path: string; branch: string | null }): WorktreeCleanupEntry {
  return {
    label: overrides.branch ?? "wt",
    is_linked_worktree: true,
    is_bare: false,
    is_detached: false,
    is_prunable: false,
    open_workspace_id: null,
    dirty_files: 0,
    unmerged_commits: 0,
    merged: true,
    upstream_gone: false,
    last_commit_at: "2026-11-28T00:00:00Z",
    active_agents: 0,
    ...overrides,
  };
}

describe("classifyCleanupEntry and formatDiskBytes", () => {
  it("protects main checkouts, active-agent checkouts, and the currently viewed workspace", () => {
    expect(classifyCleanupEntry(makeEntry({ path: "/repo", branch: "main", is_linked_worktree: false }))).toBe("locked");
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/busy", branch: "feat/busy", open_workspace_id: "w2", active_agents: 1 }))).toBe("locked");
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/current", branch: "feat/current", open_workspace_id: "w3" }), "w3")).toBe("locked");
  });

  it("marks closed clean checkouts, prunable checkouts, and gone-upstream open idle checkouts as safe", () => {
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/merged", branch: "feat/merged", open_workspace_id: null }))).toBe("safe");
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/missing", branch: "feat/missing", is_prunable: true, merged: false }))).toBe("safe");
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/gone-open", branch: "feat/gone", open_workspace_id: "w4", upstream_gone: true }))).toBe("safe");
  });

  it("puts dirty, unmerged, and freshly opened clean checkouts into review", () => {
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/dirty", branch: "feat/dirty", dirty_files: 2 }))).toBe("review");
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/ahead", branch: "feat/ahead", unmerged_commits: 1, merged: false }))).toBe("review");
    expect(classifyCleanupEntry(makeEntry({ path: "/wt/fresh-open", branch: "feat/fresh", open_workspace_id: "w5", upstream_gone: false }))).toBe("review");
  });

  it("formats disk byte counts predictably", () => {
    expect(formatDiskBytes(0)).toBe("0 B");
    expect(formatDiskBytes(512 * 1024)).toBe("512 KB");
    expect(formatDiskBytes(468 * 1024 * 1024)).toBe("468 MB");
    expect(formatDiskBytes(1540 * 1024 * 1024)).toBe("1.50 GB");
  });
});

describe("WorktreeCleanupPanel inside WorktreeDialog", () => {
  let page: Page;
  const browserGlobals = ["HTMLElement"] as const;
  const savedBrowserGlobals = new Map(browserGlobals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let postedBodies: unknown[];

  const inspectionFixture: WorktreeCleanupInspection = {
    repositories: [
      {
        repo_key: "ovis",
        repo_name: "ovis",
        repo_root: "/work/ovis",
        source_workspace_id: "ovis",
        default_branch: "main",
        worktrees: [
          makeEntry({ path: "/work/ovis", branch: "main", is_linked_worktree: false, open_workspace_id: "ovis" }),
          makeEntry({ path: "/wt/merged-1", branch: "feat/merged-1", git_id: "g1" }),
          makeEntry({ path: "/wt/prunable-1", branch: "feat/prunable-1", is_prunable: true, merged: false }),
          makeEntry({ path: "/wt/dirty-1", branch: "feat/dirty-1", dirty_files: 3, merged: false }),
          makeEntry({ path: "/wt/busy-1", branch: "feat/busy-1", open_workspace_id: "w-busy", active_agents: 1 }),
        ],
      },
    ],
  };

  beforeEach(() => {
    page = openPage("http://ovis.test/");
    postedBodies = [];
    for (const key of browserGlobals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: page.window[key] });
    Object.defineProperties(page.window, {
      requestAnimationFrame: { configurable: true, value: () => 1 },
      cancelAnimationFrame: { configurable: true, value: () => {} },
    });
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input, "http://ovis.test/");
      if (url.pathname === "/api/workspace/directories") {
        return Response.json({ path: "/work", home: "/work", directories: [] });
      }
      if (url.pathname === "/api/worktree/list") {
        return Response.json({
          source: { repo_key: "ovis", repo_name: "ovis", repo_root: "/work/ovis", source_checkout_path: "/work/ovis", source_workspace_id: "ovis" },
          worktrees: inspectionFixture.repositories[0]!.worktrees,
        });
      }
      if (url.pathname === "/api/worktree/cleanup" && (!init?.method || init.method === "GET")) {
        return Response.json(inspectionFixture);
      }
      if (url.pathname === "/api/worktree/cleanup/sizes") {
        return Response.json({
          sizes: {
            "/work/ovis": 1200 * 1024 * 1024,
            "/wt/merged-1": 480 * 1024 * 1024,
            "/wt/prunable-1": 0,
            "/wt/dirty-1": 320 * 1024 * 1024,
            "/wt/busy-1": 500 * 1024 * 1024,
          },
        });
      }
      if (url.pathname === "/api/worktree/cleanup" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { targets: Array<{ path: string }> };
        postedBodies.push(parsed);
        const result: WorktreeCleanupResult = {
          outcomes: parsed.targets.map((target) => ({ path: target.path, ok: true, branch_deleted: true })),
        };
        return Response.json(result);
      }
      return Response.json({});
    }, { preconnect: globalThis.fetch.preconnect }));
  });

  afterEach(async () => {
    await page.close();
    for (const [key, descriptor] of savedBrowserGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    mock.restore();
  });

  it("pre-selects only safe items, locks active checkouts, and escalates to Force delete when a dirty item is checked", async () => {
    await page.render(
      <SettingsProvider>
        <WorktreeRequestDialog
          request={{ machineId: "local", machineName: "home-server", workspace: repository("ovis"), mode: "cleanup" }}
          onClose={() => undefined}
          onOpened={() => undefined}
          onOpenPane={() => undefined}
        />
      </SettingsProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.querySelector("h2")?.textContent).toBe("Clean up worktrees · ovis · home-server");

    const checkboxes = [...document.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')];
    expect(checkboxes).toHaveLength(3);
    // Safe items: merged-1 + prunable-1 checked; dirty-1 unchecked
    expect(checkboxes.map((el) => el.getAttribute("aria-checked"))).toEqual(["true", "true", "false"]);
    expect(document.querySelector(".worktree-force-banner")).toBeNull();

    const deleteBtn = document.querySelector<HTMLButtonElement>(".worktree-cleanup-footer .btn-danger")!;
    expect(deleteBtn.textContent).toBe("Delete 2 (480 MB)");

    // Checking the dirty worktree shows the force warning and updates the action button
    await act(async () => {
      checkboxes[2]!.click();
    });
    expect(document.querySelector(".worktree-force-banner")?.textContent).toContain("uncommitted or unmerged changes");
    expect(deleteBtn.textContent).toBe("Force delete 3 (800 MB)");

    // Submitting sends force:true only on the dirty worktree and includes delete_merged_branches
    await act(async () => {
      deleteBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postedBodies).toEqual([
      {
        delete_merged_branches: true,
        targets: [
          { workspace_id: "ovis", path: "/wt/merged-1", expected_git_id: "g1" },
          { workspace_id: "ovis", path: "/wt/prunable-1" },
          { workspace_id: "ovis", path: "/wt/dirty-1", force: true },
        ],
      },
    ]);
  });

  it("lets Open worktree… switch straight into Clean up worktrees…", async () => {
    await page.render(
      <SettingsProvider>
        <WorktreeRequestDialog
          request={{ machineId: "local", machineName: "home-server", workspace: repository("ovis"), mode: "open" }}
          onClose={() => undefined}
          onOpened={() => undefined}
          onOpenPane={() => undefined}
        />
      </SettingsProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.querySelector("h2")?.textContent).toBe("Open worktree · ovis · home-server");
    const switchBtn = document.querySelector<HTMLButtonElement>(".modal-footer-leading");
    expect(switchBtn?.textContent).toBe("Clean up worktrees…");

    await act(async () => {
      switchBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector("h2")?.textContent).toBe("Clean up worktrees · ovis · home-server");
  });
});
