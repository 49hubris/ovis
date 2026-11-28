import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Lock, RotateCw, Trash2 } from "lucide-react";

import type {
  WorkspaceInfo,
  WorktreeCleanupEntry,
  WorktreeCleanupRepository,
} from "../../shared/protocol.ts";
import { ApiError } from "../lib/api.ts";
import { useMachineApi } from "../lib/machineContext.tsx";
import { useT } from "../lib/i18n.ts";
import { homeRelative } from "../lib/paletteFolders.ts";

export type WorktreeCleanupGroup = "safe" | "review" | "locked";
export type WorktreeCleanupScope = "repo" | "pc";

export function classifyCleanupEntry(
  entry: WorktreeCleanupEntry,
  currentWorkspaceId?: string | null,
): WorktreeCleanupGroup {
  if (!entry.is_linked_worktree || entry.is_bare || entry.active_agents > 0) return "locked";
  if (currentWorkspaceId && entry.open_workspace_id === currentWorkspaceId) return "locked";
  if (entry.is_prunable) return "safe";
  if (entry.dirty_files === 0 && entry.unmerged_commits === 0 && (!entry.open_workspace_id || entry.upstream_gone)) {
    return "safe";
  }
  return "review";
}

export function entryNeedsForce(entry: WorktreeCleanupEntry): boolean {
  return !entry.is_prunable && (entry.dirty_files > 0 || entry.unmerged_commits > 0);
}

export function formatDiskBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`;
  const mb = kb / 1024;
  if (mb < 1000) return `${Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

interface FlatCleanupItem {
  key: string;
  repo: WorktreeCleanupRepository;
  entry: WorktreeCleanupEntry;
  group: WorktreeCleanupGroup;
}

interface Props {
  workspace: WorkspaceInfo;
  currentWorkspaceId?: string | null;
  home: string | null;
  scope: WorktreeCleanupScope;
  onScopeChange: (scope: WorktreeCleanupScope) => void;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
}

const said = (reason: unknown): string =>
  reason instanceof ApiError ? reason.detail : reason instanceof Error ? reason.message : String(reason);

export function WorktreeCleanupPanel({
  workspace,
  currentWorkspaceId,
  home,
  scope,
  onScopeChange,
  onBusyChange,
  onClose,
}: Props) {
  const t = useT();
  const { fetchWorktreeCleanup, fetchWorktreeCleanupSizes, cleanupWorktrees } = useMachineApi();
  const [repositories, setRepositories] = useState<WorktreeCleanupRepository[] | null>(null);
  const [sizes, setSizes] = useState<Record<string, number | null>>({});
  const [sizesLoading, setSizesLoading] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const [deleteMergedBranches, setDeleteMergedBranches] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneNotice, setDoneNotice] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [sizeToken, setSizeToken] = useState(0);
  const mounted = useRef(true);
  const currentWorkspaceIdRef = useRef(currentWorkspaceId);
  currentWorkspaceIdRef.current = currentWorkspaceId;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    onBusyChange(deleting);
  }, [deleting, onBusyChange]);

  const query = useMemo(
    () => (scope === "pc" ? { all: true } : { workspaceId: workspace.workspace_id }),
    [scope, workspace.workspace_id],
  );

  // Fast git/workspace inspection: opens the list immediately and pre-selects only safe items
  useEffect(() => {
    const controller = new AbortController();
    setRepositories(null);
    setError(null);
    fetchWorktreeCleanup(query, controller.signal).then(
      (inspection) => {
        if (controller.signal.aborted || !mounted.current) return;
        setRepositories(inspection.repositories);
        const initial = new Set<string>();
        const activeWsId = currentWorkspaceIdRef.current;
        for (const repo of inspection.repositories) {
          for (const entry of repo.worktrees) {
            if (classifyCleanupEntry(entry, activeWsId) === "safe") {
              initial.add(`${repo.repo_key}\n${entry.path}`);
            }
          }
        }
        setSelectedKeys(initial);
      },
      (reason: unknown) => {
        if (controller.signal.aborted || !mounted.current) return;
        if (reason instanceof ApiError && reason.status === 404 && reason.code === "not_found") {
          setError(tRef.current("This PC's bridge does not offer this yet"));
        } else {
          setError(said(reason));
        }
      },
    );
    return () => controller.abort();
  }, [fetchWorktreeCleanup, query, reloadToken]);

  // Progressive async disk-size scan: runs independently without blocking the list
  useEffect(() => {
    const controller = new AbortController();
    setSizesLoading(true);
    fetchWorktreeCleanupSizes(query, controller.signal).then(
      (answer) => {
        if (controller.signal.aborted || !mounted.current) return;
        setSizes((prev) => ({ ...prev, ...answer.sizes }));
        setSizesLoading(false);
      },
      () => {
        if (!controller.signal.aborted && mounted.current) setSizesLoading(false);
      },
    );
    return () => controller.abort();
  }, [fetchWorktreeCleanupSizes, query, reloadToken, sizeToken]);

  const items = useMemo<FlatCleanupItem[]>(() => {
    if (!repositories) return [];
    const list: FlatCleanupItem[] = [];
    for (const repo of repositories) {
      for (const entry of repo.worktrees) {
        list.push({
          key: `${repo.repo_key}\n${entry.path}`,
          repo,
          entry,
          group: classifyCleanupEntry(entry, currentWorkspaceId),
        });
      }
    }
    return list;
  }, [repositories, currentWorkspaceId]);

  const safeItems = useMemo(() => items.filter((item) => item.group === "safe"), [items]);
  const reviewItems = useMemo(() => items.filter((item) => item.group === "review"), [items]);
  const lockedItems = useMemo(() => items.filter((item) => item.group === "locked"), [items]);
  const hasLinkedWorktrees = safeItems.length > 0 || reviewItems.length > 0 || lockedItems.some((i) => i.entry.is_linked_worktree);

  const selectedItems = useMemo(
    () => items.filter((item) => item.group !== "locked" && selectedKeys.has(item.key)),
    [items, selectedKeys],
  );
  const forcedItems = useMemo(
    () => selectedItems.filter((item) => entryNeedsForce(item.entry)),
    [selectedItems],
  );

  const { reclaimBytes, sizesKnown } = useMemo(() => {
    let sum = 0;
    let known = true;
    for (const item of selectedItems) {
      if (item.entry.is_prunable) continue;
      const val = sizes[item.entry.path];
      if (typeof val === "number") sum += val;
      else known = false;
    }
    return { reclaimBytes: sum, sizesKnown: known || !sizesLoading };
  }, [selectedItems, sizes, sizesLoading]);

  const toggleItem = useCallback((key: string) => {
    if (deleting) return;
    setDoneNotice(null);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, [deleting]);

  const allSafeSelected = safeItems.length > 0 && safeItems.every((item) => selectedKeys.has(item.key));
  const toggleAllSafe = useCallback(() => {
    if (deleting) return;
    setDoneNotice(null);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allSafeSelected) {
        for (const item of safeItems) next.delete(item.key);
      } else {
        for (const item of safeItems) next.add(item.key);
      }
      return next;
    });
  }, [allSafeSelected, deleting, safeItems]);

  const runCleanup = async (): Promise<void> => {
    if (deleting || selectedItems.length === 0) return;
    setDeleting(true);
    setError(null);
    setDoneNotice(null);
    const plannedBytes = reclaimBytes;
    const targets = selectedItems.map((item) => ({
      workspace_id: item.repo.source_workspace_id,
      path: item.entry.path,
      ...(entryNeedsForce(item.entry) ? { force: true } : {}),
      ...(item.entry.git_id ? { expected_git_id: item.entry.git_id } : {}),
    }));
    try {
      const answer = await cleanupWorktrees({ targets, delete_merged_branches: deleteMergedBranches });
      if (!mounted.current) return;
      const succeeded = answer.outcomes.filter((o) => o.ok);
      const failed = answer.outcomes.filter((o) => !o.ok);
      if (failed.length > 0) {
        setError(failed.map((f) => `${f.path}: ${f.error?.message ?? f.error?.code ?? "failed"}`).join("\n"));
      }
      if (succeeded.length > 0) {
        const freedText = plannedBytes > 0
          ? t(succeeded.length === 1 ? "Cleaned up {count} worktree ({size} freed)." : "Cleaned up {count} worktrees ({size} freed).", {
            count: succeeded.length,
            size: formatDiskBytes(plannedBytes),
          })
          : t(succeeded.length === 1 ? "Cleaned up {count} worktree." : "Cleaned up {count} worktrees.", {
            count: succeeded.length,
          });
        setDoneNotice(freedText);
        setReloadToken((n) => n + 1);
      }
    } catch (reason: unknown) {
      if (mounted.current) setError(said(reason));
    } finally {
      if (mounted.current) setDeleting(false);
    }
  };

  const renderItemRow = (item: FlatCleanupItem) => {
    const { entry, repo, group, key } = item;
    const locked = group === "locked";
    const checked = !locked && selectedKeys.has(key);
    const dirty = entryNeedsForce(entry);
    const branchText = entry.branch ?? (entry.is_detached ? t("Detached HEAD") : entry.label);
    const displayPath = home === null ? entry.path : homeRelative(entry.path, home);
    const pathTitle = displayPath === entry.path ? entry.path : `${displayPath} (${entry.path})`;

    const byteVal = entry.is_prunable ? 0 : sizes[entry.path];
    const sizeText = entry.is_prunable
      ? "0 B"
      : typeof byteVal === "number"
        ? formatDiskBytes(byteVal)
        : sizesLoading
          ? t("Calculating…")
          : "—";

    let badge: { label: string; tone: string } | null = null;
    if (!entry.is_linked_worktree) {
      badge = { label: t("Main checkout"), tone: "" };
    } else if (entry.is_prunable) {
      badge = { label: t("Checkout missing"), tone: "" };
    } else if (entry.active_agents > 0) {
      badge = { label: t("Agent active"), tone: " is-working" };
    } else if (currentWorkspaceId && entry.open_workspace_id === currentWorkspaceId) {
      badge = { label: t("Current workspace"), tone: "" };
    } else if (entry.dirty_files > 0) {
      badge = { label: t("{count} uncommitted", { count: entry.dirty_files }), tone: " is-warn" };
    } else if (entry.unmerged_commits > 0) {
      badge = { label: t("{count} unmerged", { count: entry.unmerged_commits }), tone: " is-warn" };
    } else if (entry.merged) {
      badge = { label: t("Merged|worktree"), tone: " is-merged" };
    }

    const stateLabel = entry.open_workspace_id ? t("Already open") : t("Closed|worktree");

    return (
      <li key={key}>
        <button
          type="button"
          role={locked ? undefined : "checkbox"}
          aria-checked={locked ? undefined : checked}
          disabled={locked || deleting}
          className={`worktree-row worktree-cleanup-row${checked ? " is-checked" : ""}${checked && dirty ? " is-force" : ""}${locked ? " is-locked" : ""}`}
          title={pathTitle}
          onClick={() => toggleItem(key)}
        >
          {locked ? (
            <span className="worktree-lock-mark" aria-hidden="true">
              <Lock />
            </span>
          ) : (
            <span className="worktree-check-box" aria-hidden="true">
              {checked && <Check />}
            </span>
          )}
          <span className="worktree-copy">
            <span className="worktree-cleanup-top">
              {scope === "pc" && <span className="pill worktree-repo-pill">{repo.repo_name}</span>}
              <span className={`worktree-branch${entry.branch !== null ? " is-literal" : ""}`} title={branchText}>
                {branchText}
              </span>
              {badge && <span className={`pill${badge.tone}`}>{badge.label}</span>}
            </span>
            <span className="worktree-cleanup-sub">
              <span>{stateLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="worktree-path" title={pathTitle}><span dir="ltr">{displayPath}</span></span>
            </span>
          </span>
          <span className={`worktree-size${typeof byteVal !== "number" && !entry.is_prunable && sizesLoading ? " is-loading" : ""}`}>
            {sizeText}
          </span>
        </button>
      </li>
    );
  };

  const summaryText = selectedItems.length === 0
    ? t("{count} selected", { count: 0 })
    : sizesKnown
      ? t("{count} selected · {size}", { count: selectedItems.length, size: formatDiskBytes(reclaimBytes) })
      : t("{count} selected", { count: selectedItems.length });

  const deleteButtonText = deleting
    ? t("Cleaning up…")
    : selectedItems.length === 0
      ? t("Delete {count}", { count: 0 })
      : forcedItems.length > 0
        ? sizesKnown && reclaimBytes > 0
          ? t("Force delete {count} ({size})", { count: selectedItems.length, size: formatDiskBytes(reclaimBytes) })
          : t("Force delete {count}", { count: selectedItems.length })
        : sizesKnown && reclaimBytes > 0
          ? t("Delete {count} ({size})", { count: selectedItems.length, size: formatDiskBytes(reclaimBytes) })
          : t("Delete {count}", { count: selectedItems.length });

  return (
    <>
      <div className="worktree-cleanup-bar">
        <div className="segmented" role="group" aria-label={t("Cleanup scope")}>
          <button
            type="button"
            aria-pressed={scope === "repo"}
            disabled={deleting}
            onClick={() => { setDoneNotice(null); onScopeChange("repo"); }}
          >
            {t("This repository")}
          </button>
          <button
            type="button"
            aria-pressed={scope === "pc"}
            disabled={deleting}
            onClick={() => { setDoneNotice(null); onScopeChange("pc"); }}
          >
            {t("All on this PC")}
          </button>
        </div>
        <div className="worktree-cleanup-stat">
          <span className="worktree-cleanup-stat-text">{summaryText}</span>
          <button
            type="button"
            className={`worktree-rescan-btn${sizesLoading ? " is-spinning" : ""}`}
            disabled={deleting || sizesLoading}
            title={t("Recalculate disk usage")}
            aria-label={t("Recalculate disk usage")}
            onClick={() => setSizeToken((n) => n + 1)}
          >
            <RotateCw aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="modal-body worktree-cleanup-body">
        {doneNotice && (
          <p className="worktree-done-banner" role="status">
            {doneNotice}
          </p>
        )}
        {repositories === null && !error ? (
          <p className="field-hint" role="status">{t("Reading worktrees…")}</p>
        ) : repositories !== null && !hasLinkedWorktrees ? (
          <p className="field-hint worktree-empty">{t("No other worktrees of this repository.")}</p>
        ) : repositories !== null && (
          <>
            <section className="worktree-cleanup-section">
              <div className="worktree-cleanup-head">
                <span className="worktree-cleanup-heading">
                  <span className="worktree-section-dot is-safe" aria-hidden="true" />
                  <span>{t("Safe to clean")}</span>
                  <span className="worktree-section-count">{safeItems.length}</span>
                </span>
                {safeItems.length > 0 && (
                  <button type="button" className="worktree-toggle-all" disabled={deleting} onClick={toggleAllSafe}>
                    {allSafeSelected ? t("Clear selection|worktree") : t("Select all|worktree")}
                  </button>
                )}
              </div>
              {safeItems.length === 0 ? (
                <p className="worktree-empty-safe">{t("All cleanable worktrees have been removed.")}</p>
              ) : (
                <ul className="worktree-list">
                  {safeItems.map(renderItemRow)}
                </ul>
              )}
            </section>

            {reviewItems.length > 0 && (
              <section className="worktree-cleanup-section">
                <div className="worktree-cleanup-head">
                  <span className="worktree-cleanup-heading">
                    <span className="worktree-section-dot is-review" aria-hidden="true" />
                    <span>{t("Needs review")}</span>
                    <span className="worktree-section-count">{reviewItems.length}</span>
                  </span>
                </div>
                <ul className="worktree-list">
                  {reviewItems.map(renderItemRow)}
                </ul>
              </section>
            )}

            {lockedItems.length > 0 && (
              <section className="worktree-cleanup-section">
                <div className="worktree-cleanup-head">
                  <span className="worktree-cleanup-heading">
                    <span className="worktree-section-dot is-locked" aria-hidden="true" />
                    <span>{t("In use · protected")}</span>
                    <span className="worktree-section-count">{lockedItems.length}</span>
                  </span>
                </div>
                <ul className="worktree-list">
                  {lockedItems.map(renderItemRow)}
                </ul>
              </section>
            )}
          </>
        )}
        {error && <p className="field-hint worktree-error" role="alert">{error}</p>}
      </div>

      {forcedItems.length > 0 && (
        <div className="worktree-force-banner" role="alert">
          <AlertTriangle aria-hidden="true" />
          <span>
            {t(
              forcedItems.length === 1
                ? "Includes {count} worktree with uncommitted or unmerged changes. Deleting it cannot be undone."
                : "Includes {count} worktrees with uncommitted or unmerged changes. Deleting them cannot be undone.",
              { count: forcedItems.length },
            )}
          </span>
        </div>
      )}

      <footer className="modal-footer worktree-cleanup-footer">
        <label className="worktree-branch-opt">
          <input
            type="checkbox"
            checked={deleteMergedBranches}
            disabled={deleting}
            onChange={(event) => setDeleteMergedBranches(event.target.checked)}
          />
          <span>{t("Also delete merged local branches (git branch -d)")}</span>
        </label>
        <div className="worktree-footer-actions">
          <button type="button" className="btn btn-ghost" disabled={deleting} onClick={onClose}>
            {t("Cancel")}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={deleting || selectedItems.length === 0}
            onClick={() => { void runCleanup(); }}
          >
            <Trash2 aria-hidden="true" />
            <span>{deleteButtonText}</span>
          </button>
        </div>
      </footer>
    </>
  );
}
