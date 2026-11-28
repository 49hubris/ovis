/**
 * Worktree cleanup inspection, disk-size measurement, and batch removal.
 *
 * Inspection (`GET /api/worktree/cleanup`) runs fast read-only git checks (`GIT_OPTIONAL_LOCKS=0`,
 * `GIT_NO_LAZY_FETCH=1`) so the dialog opens immediately without waiting on directory walks.
 * Disk sizes (`GET /api/worktree/cleanup/sizes`) are measured only for checkout paths returned by
 * `worktreeList` for the requested workspace(s), never arbitrary caller-supplied paths.
 * Removal (`POST /api/worktree/cleanup`) routes open workspaces through `worktreeRemove` so herdr
 * closes the workspace cleanly alongside its checkout, prunes missing checkouts with
 * `git worktree prune`, removes closed linked checkouts with `git worktree remove`, and optionally
 * deletes merged local branches with `git branch -d` (never `-D`).
 */
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  MAX_CLEANUP_TARGETS,
  MAX_INVENTORY_WORKSPACES,
  type WorktreeCleanupEntry,
  type WorktreeCleanupInspection,
  type WorktreeCleanupItemOutcome,
  type WorktreeCleanupRepository,
  type WorktreeCleanupResult,
  type WorktreeCleanupSizes,
  type WorktreeCleanupTarget,
} from "../shared/workspace-lifecycle.ts";
import type { HerdrPane, ServerMessage, SessionSnapshot } from "../shared/protocol.ts";
import { HerdrError, sessionSnapshot, workspaceClose, worktreeList, worktreeRemove, type WorktreeSourceInfo } from "./herdr/client.ts";
import type { WorktreeInfo } from "./herdr/worktree-info.ts";
import { git, gitDirIdentity, gitEnvironment, realPath } from "./herdr-core/worktrees.ts";
import { badRequest, errorResponse, isJsonObject, jsonResponse, readJsonObject, requestFault, wordedHeaders } from "./http.ts";

const GIT_READ_TIMEOUT_MS = 8_000;
const DU_TIMEOUT_MS = 12_000;
const SIZES_BUDGET_MS = 25_000;
const CONCURRENCY = 4;

async function gitRead(cwd: string, args: string[], timeoutMs = GIT_READ_TIMEOUT_MS): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["git", "-C", cwd, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: gitEnvironment({ optionalLocks: true, noLazyFetch: true }),
    });
  } catch {
    return { ok: false, stdout: "", stderr: "git unavailable" };
  }
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: exit === 0, stdout, stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}

async function mapPool<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

interface BranchUpstreamInfo {
  gone: boolean;
  aheadUpstream: number;
}

async function readBranchUpstreams(repoRoot: string): Promise<Map<string, BranchUpstreamInfo>> {
  const map = new Map<string, BranchUpstreamInfo>();
  const out = await gitRead(repoRoot, ["for-each-ref", "--format=%(refname:short)\t%(upstream:track)", "refs/heads"]);
  if (!out.ok) return map;
  for (const line of out.stdout.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const branch = line.slice(0, tab);
    const track = line.slice(tab + 1);
    const gone = track.includes("[gone]");
    const aheadMatch = /\bahead (\d+)/u.exec(track);
    map.set(branch, { gone, aheadUpstream: aheadMatch ? Number(aheadMatch[1]) : 0 });
  }
  return map;
}

async function resolveDefaultRef(repoRoot: string): Promise<{ ref: string; branch: string } | null> {
  const sym = await gitRead(repoRoot, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const symRef = sym.stdout.trim();
  if (sym.ok && symRef !== "") {
    const verify = await gitRead(repoRoot, ["rev-parse", "--verify", "--quiet", `${symRef}^{commit}`]);
    if (verify.ok) {
      return { ref: symRef, branch: symRef.replace(/^refs\/remotes\/origin\//u, "") };
    }
  }
  const candidates: Array<[string, string]> = [
    ["refs/remotes/origin/main", "main"],
    ["refs/remotes/origin/master", "master"],
    ["refs/heads/main", "main"],
    ["refs/heads/master", "master"],
  ];
  for (const [ref, branch] of candidates) {
    const verify = await gitRead(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (verify.ok) return { ref, branch };
  }
  const headBranch = await gitRead(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const verifyHead = await gitRead(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (verifyHead.ok) {
    return { ref: "HEAD", branch: headBranch.stdout.trim() || "HEAD" };
  }
  return null;
}

function countActiveAgents(panes: readonly HerdrPane[], workspaceId: string | null): number {
  if (!workspaceId) return 0;
  let count = 0;
  for (const pane of panes) {
    if (pane.workspace_id !== workspaceId) continue;
    if (
      pane.agent_status === "working"
      || pane.agent_status === "blocked"
      || pane.background_wait === true
      || (pane.background_tasks ?? 0) > 0
    ) {
      count += 1;
    }
  }
  return count;
}

async function readCheckoutGitId(checkoutPath: string): Promise<string | null> {
  const res = await gitRead(checkoutPath, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  const dir = res.stdout.trim().split("\n")[0];
  return res.ok && dir && isAbsolute(dir) ? gitDirIdentity(realPath(dir)) : null;
}

async function inspectCheckoutGitState(
  checkout: WorktreeInfo,
  defaultRef: string | null,
  upstreams: ReadonlyMap<string, BranchUpstreamInfo>,
): Promise<{
  git_id: string | null;
  dirty_files: number;
  unmerged_commits: number;
  merged: boolean;
  upstream_gone: boolean;
  last_commit_at: string | null;
}> {
  const upstream = checkout.branch ? upstreams.get(checkout.branch) : undefined;
  const upstreamGone = Boolean(upstream?.gone);
  if (checkout.is_prunable || checkout.is_bare) {
    return { git_id: null, dirty_files: 0, unmerged_commits: 0, merged: false, upstream_gone: upstreamGone, last_commit_at: null };
  }
  if (!checkout.is_linked_worktree) {
    const log = await gitRead(checkout.path, ["log", "-1", "--format=%cI", "HEAD"]);
    return {
      git_id: null,
      dirty_files: 0,
      unmerged_commits: 0,
      merged: false,
      upstream_gone: upstreamGone,
      last_commit_at: log.ok && log.stdout.trim() ? log.stdout.trim() : null,
    };
  }

  const [gitId, status, log] = await Promise.all([
    readCheckoutGitId(checkout.path),
    gitRead(checkout.path, ["status", "--porcelain", "--untracked-files=normal"]),
    gitRead(checkout.path, ["log", "-1", "--format=%cI", "HEAD"]),
  ]);
  const dirtyFiles = status.ok ? status.stdout.split("\n").filter((line) => line.length > 0).length : 0;
  const lastCommitAt = log.ok && log.stdout.trim() !== "" ? log.stdout.trim() : null;

  let unmergedCommits = 0;
  let merged = false;
  if (defaultRef !== null) {
    const [cherry, counts] = await Promise.all([
      gitRead(checkout.path, ["cherry", defaultRef, "HEAD"]),
      gitRead(checkout.path, ["rev-list", "--left-right", "--count", `${defaultRef}...HEAD`]),
    ]);
    if (cherry.ok) {
      let plus = 0;
      let minus = 0;
      for (const line of cherry.stdout.split("\n")) {
        if (line.startsWith("+ ")) plus += 1;
        else if (line.startsWith("- ")) minus += 1;
      }
      unmergedCommits = plus;
      const parts = counts.ok ? counts.stdout.trim().split(/\s+/u).map(Number) : [0, 0];
      const behindBase = parts[0] ?? 0;
      const aheadBase = parts[1] ?? 0;
      merged = plus === 0 && (minus > 0 || upstreamGone || (aheadBase === 0 && behindBase > 0));
    } else if (counts.ok) {
      const parts = counts.stdout.trim().split(/\s+/u).map(Number);
      unmergedCommits = parts[1] ?? 0;
      merged = unmergedCommits === 0 && upstreamGone;
    }
  }

  return {
    git_id: gitId,
    dirty_files: dirtyFiles,
    unmerged_commits: unmergedCommits,
    merged,
    upstream_gone: upstreamGone,
    last_commit_at: lastCommitAt,
  };
}

interface ListedRepo {
  workspaceId: string;
  source: WorktreeSourceInfo;
  worktrees: WorktreeInfo[];
}

async function listTargetRepositories(
  snapshot: SessionSnapshot,
  workspaceId: string,
  all: boolean,
  signal?: AbortSignal,
): Promise<ListedRepo[]> {
  if (!all) {
    const listing = await worktreeList(workspaceId);
    return [{ workspaceId: listing.source.source_workspace_id ?? workspaceId, source: listing.source, worktrees: listing.worktrees }];
  }
  const candidates: string[] = [];
  const seenRepoKeys = new Set<string>();
  // Prefer main-checkout workspaces first so herdr need not redirect linked ones
  const ordered = [
    ...snapshot.workspaces.filter((ws) => ws.worktree && !ws.worktree.is_linked_worktree),
    ...snapshot.workspaces.filter((ws) => ws.worktree?.is_linked_worktree),
    ...snapshot.workspaces.filter((ws) => !ws.worktree),
  ];
  for (const ws of ordered) {
    if (candidates.length >= MAX_INVENTORY_WORKSPACES) break;
    if (ws.worktree?.repo_key) {
      if (seenRepoKeys.has(ws.worktree.repo_key)) continue;
      seenRepoKeys.add(ws.worktree.repo_key);
    }
    candidates.push(ws.workspace_id);
  }
  const repos: ListedRepo[] = [];
  const listedRepoKeys = new Set<string>();
  for (const id of candidates) {
    if (signal?.aborted) break;
    try {
      const listing = await worktreeList(id);
      if (listedRepoKeys.has(listing.source.repo_key)) continue;
      listedRepoKeys.add(listing.source.repo_key);
      repos.push({ workspaceId: listing.source.source_workspace_id ?? id, source: listing.source, worktrees: listing.worktrees });
    } catch {
      // Non-git workspaces in `all=1` mode are skipped quietly
    }
  }
  return repos;
}

export async function inspectWorktreeCleanup(
  workspaceId: string,
  all: boolean,
  signal?: AbortSignal,
): Promise<WorktreeCleanupInspection> {
  const snapshot = await sessionSnapshot();
  const listed = await listTargetRepositories(snapshot, workspaceId, all, signal);
  const repositories: WorktreeCleanupRepository[] = [];

  for (const repo of listed) {
    if (signal?.aborted) break;
    const [defaultInfo, upstreams] = await Promise.all([
      resolveDefaultRef(repo.source.repo_root),
      readBranchUpstreams(repo.source.repo_root),
    ]);
    const states = await mapPool(repo.worktrees, CONCURRENCY, (wt) =>
      inspectCheckoutGitState(wt, defaultInfo?.ref ?? null, upstreams),
    );
    const entries: WorktreeCleanupEntry[] = repo.worktrees.map((wt, idx) => ({
      ...wt,
      open_workspace_id: wt.open_workspace_id ?? null,
      ...states[idx]!,
      active_agents: countActiveAgents(snapshot.panes, wt.open_workspace_id ?? null),
    }));
    repositories.push({
      repo_key: repo.source.repo_key,
      repo_name: repo.source.repo_name,
      repo_root: repo.source.repo_root,
      source_workspace_id: repo.workspaceId,
      default_branch: defaultInfo?.branch ?? null,
      worktrees: entries,
    });
  }

  return { repositories };
}

async function walkDirectoryBytes(root: string, deadline: number): Promise<number | null> {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    if (Date.now() > deadline) return null;
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += (await lstat(full)).size;
        } catch {
          // Concurrent file deletions inside an active build directory are harmless
        }
      }
    }
  }
  return total;
}

export async function measureDirectoryBytes(checkoutPath: string, deadline: number): Promise<number | null> {
  if (!isAbsolute(checkoutPath) || Date.now() > deadline) return null;
  if (process.platform !== "win32") {
    try {
      const proc = Bun.spawn(["du", "-sk", checkoutPath], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const remaining = Math.max(500, Math.min(DU_TIMEOUT_MS, deadline - Date.now()));
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, remaining);
      try {
        const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        if (!timedOut) {
          const lines = stdout.trim().split("\n").filter(Boolean);
          const last = lines.at(-1) ?? "";
          const match = /^(\d+)\t/u.exec(last);
          if (match) return Number(match[1]) * 1024;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall back to stat walk when `du` cannot run
    }
  }
  return walkDirectoryBytes(checkoutPath, deadline);
}

export async function measureWorktreeSizes(
  workspaceId: string,
  all: boolean,
  signal?: AbortSignal,
): Promise<WorktreeCleanupSizes> {
  const snapshot = await sessionSnapshot();
  const listed = await listTargetRepositories(snapshot, workspaceId, all, signal);
  const paths = new Map<string, boolean>();
  for (const repo of listed) {
    for (const wt of repo.worktrees) {
      paths.set(wt.path, wt.is_prunable || wt.is_bare);
    }
  }
  const deadline = Date.now() + SIZES_BUDGET_MS;
  const sizes: Record<string, number | null> = {};
  const entries = [...paths.entries()];
  await mapPool(entries, CONCURRENCY, async ([path, empty]) => {
    if (signal?.aborted) {
      sizes[path] = null;
      return;
    }
    if (empty) {
      sizes[path] = 0;
      return;
    }
    sizes[path] = await measureDirectoryBytes(path, deadline);
  });
  return { sizes };
}

export async function executeWorktreeCleanup(
  targets: readonly WorktreeCleanupTarget[],
  deleteMergedBranches: boolean,
): Promise<{ result: WorktreeCleanupResult; changed: boolean }> {
  const snapshot = await sessionSnapshot();
  const listingsByWorkspace = new Map<string, { source: WorktreeSourceInfo; worktrees: WorktreeInfo[] }>();
  const defaultRefsByRepo = new Map<string, string | null>();
  const upstreamsByRepo = new Map<string, Map<string, BranchUpstreamInfo>>();

  const outcomes: WorktreeCleanupItemOutcome[] = [];
  const removedPathsByRepo = new Map<string, Set<string>>();
  let changed = false;

  for (const target of targets) {
    let listing = listingsByWorkspace.get(target.workspace_id);
    if (!listing) {
      try {
        listing = await worktreeList(target.workspace_id);
        listingsByWorkspace.set(target.workspace_id, listing);
      } catch (error) {
        const fault = requestFault(error, "worktree_remove_failed");
        outcomes.push({ path: target.path, ok: false, error: fault });
        continue;
      }
    }

    const repoRootReal = realPath(listing.source.repo_root);
    const targetReal = realPath(target.path);
    const entry = listing.worktrees.find((wt) => wt.path === target.path || realPath(wt.path) === targetReal);
    if (!entry) {
      outcomes.push({ path: target.path, ok: false, error: { code: "worktree_not_found", message: "the worktree checkout was not found" } });
      continue;
    }
    if (!entry.is_linked_worktree || entry.is_bare || realPath(entry.path) === repoRootReal) {
      outcomes.push({ path: target.path, ok: false, error: { code: "not_linked_worktree", message: "the repository's main checkout cannot be removed" } });
      continue;
    }
    const openWorkspaceId = entry.open_workspace_id ?? null;
    if (countActiveAgents(snapshot.panes, openWorkspaceId) > 0) {
      outcomes.push({ path: target.path, ok: false, error: { code: "worktree_in_use", message: "an agent is currently active in this worktree" } });
      continue;
    }

    if (!entry.is_prunable && typeof target.expected_git_id === "string" && target.expected_git_id !== "") {
      const currentGitId = await readCheckoutGitId(entry.path);
      if (currentGitId !== target.expected_git_id) {
        outcomes.push({ path: target.path, ok: false, error: { code: "worktree_target_changed", message: "the confirmed checkout changed since it was read" } });
        continue;
      }
    }

    const force = target.force === true;
    if (!force && !entry.is_prunable) {
      let defaultRef = defaultRefsByRepo.get(listing.source.repo_key);
      if (defaultRef === undefined) {
        defaultRef = (await resolveDefaultRef(listing.source.repo_root))?.ref ?? null;
        defaultRefsByRepo.set(listing.source.repo_key, defaultRef);
      }
      let upstreams = upstreamsByRepo.get(listing.source.repo_key);
      if (!upstreams) {
        upstreams = await readBranchUpstreams(listing.source.repo_root);
        upstreamsByRepo.set(listing.source.repo_key, upstreams);
      }
      const gitState = await inspectCheckoutGitState(entry, defaultRef, upstreams);
      if (gitState.dirty_files > 0) {
        outcomes.push({ path: target.path, ok: false, error: { code: "dirty_worktree_requires_force", message: "worktree has uncommitted changes" } });
        continue;
      }
      if (gitState.unmerged_commits > 0) {
        outcomes.push({ path: target.path, ok: false, error: { code: "unmerged_worktree_requires_force", message: "worktree has unmerged commits" } });
        continue;
      }
    }

    let pruned = false;
    try {
      if (openWorkspaceId !== null) {
        try {
          await worktreeRemove(openWorkspaceId, force, undefined, {
            expected_checkout: entry.path,
            ...(typeof target.expected_git_id === "string" && target.expected_git_id !== "" ? { expected_git_id: target.expected_git_id } : {}),
          });
        } catch (error) {
          // If the checkout folder was already deleted out from under an open herdr workspace, close it and prune
          if (entry.is_prunable && error instanceof HerdrError) {
            await workspaceClose(openWorkspaceId);
            await git(listing.source.repo_root, ["worktree", "prune"]);
            pruned = true;
          } else {
            throw error;
          }
        }
      } else if (entry.is_prunable) {
        const pruneRes = await git(listing.source.repo_root, ["worktree", "prune"]);
        if (!pruneRes.ok) {
          outcomes.push({ path: target.path, ok: false, error: { code: "worktree_remove_failed", message: pruneRes.stderr || "git worktree prune failed" } });
          continue;
        }
        pruned = true;
      } else {
        const removeRes = await git(listing.source.repo_root, ["worktree", "remove", ...(force ? ["--force"] : []), "--", entry.path]);
        if (!removeRes.ok) {
          const code = /contains modified or untracked files/u.test(removeRes.stderr) ? "dirty_worktree_requires_force" : "worktree_remove_failed";
          outcomes.push({ path: target.path, ok: false, error: { code, message: removeRes.stderr || "git worktree remove failed" } });
          continue;
        }
      }
    } catch (error) {
      outcomes.push({ path: target.path, ok: false, error: requestFault(error, "worktree_remove_failed") });
      continue;
    }

    changed = true;
    let removedSet = removedPathsByRepo.get(listing.source.repo_key);
    if (!removedSet) {
      removedSet = new Set();
      removedPathsByRepo.set(listing.source.repo_key, removedSet);
    }
    removedSet.add(entry.path);

    let branchDeleted: boolean | undefined;
    if (deleteMergedBranches && entry.branch) {
      const stillCheckedOut = listing.worktrees.some(
        (wt) => !removedSet.has(wt.path) && wt.branch === entry.branch,
      );
      if (!stillCheckedOut) {
        // Always `-d` (never `-D`): git deletes the branch only when merged into HEAD or its upstream
        const br = await git(listing.source.repo_root, ["branch", "-d", "--", entry.branch]);
        branchDeleted = br.ok;
      } else {
        branchDeleted = false;
      }
    }

    outcomes.push({
      path: target.path,
      ok: true,
      ...(pruned ? { pruned: true } : {}),
      ...(force ? { forced: true } : {}),
      ...(branchDeleted === undefined ? {} : { branch_deleted: branchDeleted }),
    });
  }

  return { result: { outcomes }, changed };
}

export async function handleWorktreeCleanupRoute(
  request: Request,
  url: URL,
  pathname: string,
  setTimeoutSeconds: (seconds: number) => void,
  broadcastAll: (message: ServerMessage) => void,
): Promise<Response> {
  if (pathname === "/api/worktree/cleanup/sizes") {
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    const workspaceId = (url.searchParams.get("workspace_id") ?? "").trim();
    const all = url.searchParams.get("all") === "1";
    if (workspaceId === "" && !all) return badRequest("missing_workspace_id", "workspace_id or all=1 is required");
    setTimeoutSeconds(60);
    try {
      const sizes = await measureWorktreeSizes(workspaceId, all, request.signal);
      return jsonResponse(sizes, 200, { "cache-control": "private, no-store" });
    } catch (error) {
      return errorResponse(error);
    }
  }

  if (request.method === "GET") {
    const workspaceId = (url.searchParams.get("workspace_id") ?? "").trim();
    const all = url.searchParams.get("all") === "1";
    if (workspaceId === "" && !all) return badRequest("missing_workspace_id", "workspace_id or all=1 is required");
    setTimeoutSeconds(60);
    try {
      const inspection = await inspectWorktreeCleanup(workspaceId, all, request.signal);
      return jsonResponse(inspection, 200, { ...wordedHeaders(), "cache-control": "private, no-store" });
    } catch (error) {
      return errorResponse(error);
    }
  }

  if (request.method !== "POST") return badRequest("method_not_allowed", "use GET or POST");
  const payload = await readJsonObject<{ targets?: unknown; delete_merged_branches?: unknown }>(request);
  if (payload instanceof Response) return payload;
  if (!Array.isArray(payload.targets) || payload.targets.length === 0) {
    return badRequest("missing_targets", "targets must be a non-empty array");
  }
  if (payload.targets.length > MAX_CLEANUP_TARGETS) {
    return badRequest("too_many_targets", `at most ${MAX_CLEANUP_TARGETS} targets per cleanup`);
  }
  if (payload.delete_merged_branches !== undefined && typeof payload.delete_merged_branches !== "boolean") {
    return badRequest("invalid_delete_merged_branches", "delete_merged_branches must be a boolean");
  }

  const parsedTargets: WorktreeCleanupTarget[] = [];
  for (const item of payload.targets) {
    if (!isJsonObject(item)) return badRequest("invalid_target", "each target must be an object");
    if (typeof item["workspace_id"] !== "string" || item["workspace_id"].trim() === "") {
      return badRequest("missing_workspace_id", "each target requires workspace_id");
    }
    if (typeof item["path"] !== "string" || !isAbsolute(item["path"])) {
      return badRequest("invalid_path", "each target requires an absolute path");
    }
    if (item["force"] !== undefined && typeof item["force"] !== "boolean") {
      return badRequest("invalid_force", "force must be a boolean");
    }
    if (item["expected_git_id"] !== undefined && item["expected_git_id"] !== null && (typeof item["expected_git_id"] !== "string" || item["expected_git_id"] === "")) {
      return badRequest("invalid_expected_git_id", "expected_git_id must be a non-empty string or null");
    }
    parsedTargets.push({
      workspace_id: item["workspace_id"],
      path: item["path"],
      ...(item["force"] === true ? { force: true } : {}),
      ...(typeof item["expected_git_id"] === "string" ? { expected_git_id: item["expected_git_id"] } : {}),
    });
  }

  setTimeoutSeconds(150);
  try {
    const { result, changed } = await executeWorktreeCleanup(parsedTargets, payload.delete_merged_branches === true);
    if (changed) broadcastAll({ type: "session-changed" });
    return jsonResponse(result, 200, wordedHeaders());
  } catch (error) {
    return errorResponse(error);
  }
}
