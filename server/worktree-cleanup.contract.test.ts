import "../scripts/test-herdr.ts";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { workspaceClose, workspaceCreate, worktreeCreate } from "./herdr/client.ts";
import type { WorktreeCleanupInspection, WorktreeCleanupResult, WorktreeCleanupSizes } from "../shared/protocol.ts";

describe("worktree cleanup contract", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ovis-wt-cleanup-")));
  const stateDir = join(root, "state");
  const repoDir = join(root, "repo");
  const wtMergedDir = join(root, "wt-merged");
  const wtDirtyDir = join(root, "wt-dirty");
  const wtPrunableDir = join(root, "wt-prunable");
  const wtOpenDir = join(root, "wt-open");
  let server: ReturnType<typeof createServer>;
  let baseUrl = "";
  const createdWorkspaces: string[] = [];

  const runGit = (cwd: string, ...args: string[]) => {
    const res = spawnSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
    return res.stdout.trim();
  };

  beforeAll(async () => {
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "base\n");
    runGit(repoDir, "add", "README.md");
    runGit(repoDir, "commit", "-q", "-m", "initial");

    // 1. Merged closed linked worktree
    runGit(repoDir, "worktree", "add", "-q", "-b", "feat/merged", wtMergedDir, "main");
    writeFileSync(join(wtMergedDir, "merged.txt"), "merged feature\n");
    runGit(wtMergedDir, "add", "merged.txt");
    runGit(wtMergedDir, "commit", "-q", "-m", "add merged.txt");
    runGit(repoDir, "merge", "--no-ff", "-q", "feat/merged", "-m", "Merge feat/merged");

    // 2. Dirty closed linked worktree
    runGit(repoDir, "worktree", "add", "-q", "-b", "feat/dirty", wtDirtyDir, "main");
    writeFileSync(join(wtDirtyDir, "untracked.txt"), "unsaved work\n");

    // 3. Prunable linked worktree (directory deleted behind git's back)
    runGit(repoDir, "worktree", "add", "-q", "-b", "feat/prunable", wtPrunableDir, "main");
    rmSync(wtPrunableDir, { recursive: true, force: true });

    server = createServer({ port: 0, stateDir, alertTiming: { short: 0, long: 0, longTurn: 0 }, pushLoopbackHttp: true });
    baseUrl = `http://127.0.0.1:${server.port}`;

    const mainWs = await workspaceCreate({ cwd: repoDir, label: "cleanup-contract-repo" });
    createdWorkspaces.push(mainWs.workspace.workspace_id);

    // 4. Open linked worktree via herdr
    const openedWt = await worktreeCreate({ workspaceId: mainWs.workspace.workspace_id, branch: "feat/open-idle", path: wtOpenDir });
    createdWorkspaces.push(openedWt.workspace.workspace_id);
  });

  afterAll(async () => {
    for (const id of [...createdWorkspaces].reverse()) {
      await workspaceClose(id, undefined, true).catch(() => undefined);
    }
    server?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it("inspects worktrees, measures disk sizes, refuses dirty removal without force, and cleans up merged + prunable + forced checkouts", async () => {
    const workspaceId = createdWorkspaces[0]!;

    const inspectRes = await fetch(`${baseUrl}/api/worktree/cleanup?workspace_id=${encodeURIComponent(workspaceId)}`);
    expect(inspectRes.status).toBe(200);
    const inspection = (await inspectRes.json()) as WorktreeCleanupInspection;
    expect(inspection.repositories).toHaveLength(1);
    const repo = inspection.repositories[0]!;
    expect(repo.default_branch).toBe("main");

    const byBranch = new Map(repo.worktrees.map((wt) => [wt.branch, wt]));
    expect(byBranch.get("main")?.is_linked_worktree).toBe(false);
    expect(byBranch.get("feat/merged")).toMatchObject({
      is_linked_worktree: true,
      dirty_files: 0,
      unmerged_commits: 0,
      merged: true,
      open_workspace_id: null,
    });
    expect(byBranch.get("feat/dirty")).toMatchObject({
      is_linked_worktree: true,
      dirty_files: 1,
      open_workspace_id: null,
    });
    expect(byBranch.get("feat/prunable")?.is_prunable).toBe(true);
    expect(byBranch.get("feat/open-idle")?.open_workspace_id).toBe(createdWorkspaces[1]!);

    // Disk sizes endpoint returns positive bytes for on-disk checkouts and 0 for prunable
    const sizesRes = await fetch(`${baseUrl}/api/worktree/cleanup/sizes?workspace_id=${encodeURIComponent(workspaceId)}`);
    expect(sizesRes.status).toBe(200);
    const { sizes } = (await sizesRes.json()) as WorktreeCleanupSizes;
    expect(sizes[byBranch.get("feat/merged")!.path]).toBeGreaterThan(0);
    expect(sizes[byBranch.get("feat/prunable")!.path]).toBe(0);

    // Dirty worktree without force is refused, while main checkout is always refused
    const refusedRes = await fetch(`${baseUrl}/api/worktree/cleanup`, {
      method: "POST",
      headers: { origin: baseUrl, "x-herdr-machine": "1", "content-type": "application/json" },
      body: JSON.stringify({
        targets: [
          { workspace_id: workspaceId, path: repoDir, force: true },
          { workspace_id: workspaceId, path: wtDirtyDir, force: false },
        ],
      }),
    });
    expect(refusedRes.status).toBe(200);
    const refused = (await refusedRes.json()) as WorktreeCleanupResult;
    expect(refused.outcomes.map((o) => [o.ok, o.error?.code])).toEqual([
      [false, "not_linked_worktree"],
      [false, "dirty_worktree_requires_force"],
    ]);
    expect(existsSync(wtDirtyDir)).toBe(true);

    // Batch cleanup removes merged + prunable + open-idle + forced dirty, and deletes merged local branches
    const cleanRes = await fetch(`${baseUrl}/api/worktree/cleanup`, {
      method: "POST",
      headers: { origin: baseUrl, "x-herdr-machine": "1", "content-type": "application/json" },
      body: JSON.stringify({
        delete_merged_branches: true,
        targets: [
          { workspace_id: workspaceId, path: wtMergedDir, expected_git_id: byBranch.get("feat/merged")!.git_id },
          { workspace_id: workspaceId, path: byBranch.get("feat/prunable")!.path },
          { workspace_id: workspaceId, path: wtOpenDir },
          { workspace_id: workspaceId, path: wtDirtyDir, force: true },
        ],
      }),
    });
    expect(cleanRes.status).toBe(200);
    const cleaned = (await cleanRes.json()) as WorktreeCleanupResult;
    expect(cleaned.outcomes.every((o) => o.ok)).toBe(true);
    expect(cleaned.outcomes[0]?.branch_deleted).toBe(true);
    expect(cleaned.outcomes[1]?.pruned).toBe(true);
    expect(cleaned.outcomes[3]?.forced).toBe(true);

    expect(existsSync(wtMergedDir)).toBe(false);
    expect(existsSync(wtOpenDir)).toBe(false);
    expect(existsSync(wtDirtyDir)).toBe(false);

    // Verify `feat/merged` local branch was deleted by `git branch -d`
    const branchesAfter = runGit(repoDir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
    expect(branchesAfter).not.toContain("feat/merged");
  });
});
