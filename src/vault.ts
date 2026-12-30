import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { defaultGuide } from "./guide";
import {
  Backup, contentHash, AREA_SUMMARY_MIN_MEMORIES, deriveEventBounds, fillOwner, inferDirectProvenance, isMemoryType,
  isValidTimezone, looksLikeSecret, MAX_CONTENT_LEN, MAX_GUIDE_LEN, MemoryStatus, MemoryType, metadataProblem, namesNoOne,
  normalizeArea, normalizeTag, parseQuality, parseRetentionDays, pickArea, PROJECT_STALE_DAYS, QUALITY_TIMEOUT_MS,
  qualityPrompt, resolveArea, Retention, RETENTION_DEFAULTS, RETENTION_KEYS, retentionCutoff, sha256Hex, withClient,
} from "./helpers";
import { backendSummary, resolveAiTarget, runChat, useSqliteVectors } from "./vault/ai";
import {
  recordCorroboration, rememberSourceKey, resetMemoryEvidence, seedInitialEvidence, sessionSourceKey, unionEvidence,
} from "./vault/corroboration";
import { privateAreaNames } from "./vault/policies";
import {
  areaExclusionSql, audit, CLEANUP_EVERY_MS, COLS, findByHash, FORGET_PAGE, getMemory, getSetting, hydrateMemory,
  isExcluded, ListFilters, Memory, newId, now, PHRASE_MATCH, scrubHiddenLinks, setSetting,
} from "./vault/types";
import { migrateVault } from "./vault/schema";
import { earliestJobAt, enqueueIndexJobs } from "./vault/jobs";
import { getIndexStatus, syncIndexJobs } from "./vault/index-sync";
import { clearMemoryTags, queueTag, tagInBackground } from "./vault/tagging";
import {
  areaDefs, areaRuns as getAreaRuns, blockedAreas as getBlockedAreas, createArea as doCreateArea,
  labelArea as labelMemoryArea, labelAreasInBackground, listAreas as queryAreas,
  markAreaSummaryDirty as markAreaDirty, mergeArea as doMergeArea, promoteAreas as doPromoteAreas,
  refreshAreaSummary as doRefreshAreaSummary,
  relabelAreas as doRelabelAreas, removeArea as doRemoveArea, setAreaDescription as doSetAreaDescription,
  setAreaPrivate as doSetAreaPrivate, setMemoryArea as doSetMemoryArea,
  summarizeAreas as doSummarizeAreas, unblockArea as doUnblockArea, undoAreaRun as doUndoAreaRun,
  writeArea as doWriteArea,
} from "./vault/areas";
import {
  deleteGrantPolicy as doDeleteGrantPolicy, getGrantPolicy as queryGrantPolicy,
  listGrantPolicies as queryGrantPolicies, resolveEffectivePolicy as doResolveEffectivePolicy,
  upsertGrantPolicy as doUpsertGrantPolicy, type GrantPolicyPatch,
} from "./vault/policies";
import { listMerges as queryMerges, mergeInBackground, queueMerge as enqueueMerge, undoMerge as doUndoMerge } from "./vault/merge";
import { recallMemories } from "./vault/recall";
import { backupVault, exportVault, restoreVault } from "./vault/backup";
import {
  approveHandoff as doApproveHandoff, cancelHandoff as doCancelHandoff, claimHandoff as doClaimHandoff,
  cleanupRelay, completeHandoffPrepare, countVisibleHandoffs as doCountVisibleHandoffs,
  createHandoff as doCreateHandoff, deleteHandoff as doDeleteHandoff, finishCompleteHandoff,
  listHandoffs as doListHandoffs, releaseHandoff as doReleaseHandoff, sweepHandoffs, type RelayCaller,
} from "./vault/relay";
import {
  CONFLICTS_SQL, DiagnosticsDeps, doctorVault, ELIGIBLE_AREA_SQL, FLAGGED_SQL, healthStatus as getHealthStatus,
  repairDoctorVault, STALE_PROJECT_SQL,
} from "./vault/diagnostics";
import { AutomaticMergeRecord, bulkRememberVault, ImportDeps, listBatchesVault, undoBatchVault } from "./vault/import";
import {
  digestSessionsInBackground, expireSessions, expireStaged, listSessions as querySessions,
  listStaged as queryStaged, logSession as doLogSession, promoteStaged,
} from "./vault/sessions";
import {
  approveSkill as doApproveSkill, createSkill as doCreateSkill, deleteSkill as doDeleteSkill,
  getActiveSkillByQuery, getActiveSkillBySlug, getSkillById, listActiveSkills as queryActiveSkills,
  listActiveSkillSummaries as queryActiveSkillSummaries, listSkills as querySkills,
  proposeSkill as doProposeSkill, rejectSkill as doRejectSkill, updateSkill as doUpdateSkill,
} from "./vault/skills";
import type { SkillStatus } from "./helpers";

/**
 * One vault = one Durable Object (SQLite backend). Address with
 * env.MEMORY_VAULT.getByName("personal"). All methods are public RPC.
 */
export class MemoryVault extends DurableObject<Env> {
  private sql: SqlStorage;
  /** Memories a sync pass in this instance is working on, so concurrent passes don't race on them. */
  private indexing = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Daily history cleanup and index retries run on a Durable Object alarm; make sure schema and alarm are ready.
    ctx.blockConcurrencyWhile(async () => {
      migrateVault(this.sql, this.env, {
        relabelAreas: (run) => doRelabelAreas(this.sql, run),
        clearArea: (id) => doWriteArea(this.sql, id, null, null, null),
      });
      await this.scheduleAlarm();
    });
  }

  // ---------- areas (delegated to ./vault/areas.ts) ----------
  private areaDeps() {
    return { sql: this.sql, env: this.env, scheduleAlarm: () => this.scheduleAlarm() };
  }
  async createArea(input: { name: string; description?: string; private?: boolean }, actor = "ui") { return doCreateArea(this.areaDeps(), input, actor); }
  async setAreaPrivate(name: string, isPrivate: boolean, actor = "ui") { return doSetAreaPrivate(this.sql, name, isPrivate, actor); }
  async setAreaDescription(name: string, description: string, actor = "ui") { return doSetAreaDescription(this.areaDeps(), name, description, actor); }
  async refreshAreaSummary(name: string, actor = "ui", opts?: { refreshDescription?: boolean; excludeAreas?: string[] }) {
    if (opts?.excludeAreas?.length) {
      const n = normalizeArea(name);
      const target = n ? resolveArea(n, areaDefs(this.sql)) ?? n : null;
      if (target && opts.excludeAreas.includes(target)) return { ok: false, error: `no area named ${name}` };
    }
    return doRefreshAreaSummary(this.areaDeps(), name, actor, opts);
  }
  async setMemoryArea(id: string, area: string | null, actor = "ui", opts?: { excludeAreas?: string[] }) { return doSetMemoryArea(this.areaDeps(), id, area, actor, opts); }
  async mergeArea(from: string, into: string, actor = "ui") { return doMergeArea(this.areaDeps(), from, into, actor); }
  async removeArea(name: string, actor = "ui") { return doRemoveArea(this.areaDeps(), name, actor); }
  async removedAreas() { return getBlockedAreas(this.sql); }
  async unblockArea(name: string, actor = "ui") { return doUnblockArea(this.areaDeps(), name, actor); }
  async areaRuns(limit = 20) { return getAreaRuns(this.sql, limit); }
  async undoAreaRun(run: string, actor = "ui") { return doUndoAreaRun(this.sql, run, actor); }
  async listAreas() { return queryAreas(this.sql); }

  // ---------- per-grant OAuth policies ----------
  async getGrantPolicy(grantId: string) { return queryGrantPolicy(this.sql, grantId); }
  async listGrantPolicies() { return queryGrantPolicies(this.sql); }
  async upsertGrantPolicy(
    grantId: string,
    patch: GrantPolicyPatch,
    actor = "ui",
    defaults?: { displayName?: string | null; writeMode?: "default" | "propose_only" | "read_only" },
  ) { return doUpsertGrantPolicy(this.sql, grantId, patch, actor, defaults); }
  async deleteGrantPolicy(grantId: string) { doDeleteGrantPolicy(this.sql, grantId); return { ok: true }; }
  async resolveEffectivePolicy(grantId: string, defaults?: { displayName?: string | null; writeMode?: "default" | "propose_only" | "read_only" }) {
    return doResolveEffectivePolicy(this.sql, grantId, defaults);
  }

  // ---------- merging repeats (delegated to ./vault/merge.ts) ----------
  private mergeDeps() {
    return {
      sql: this.sql, env: this.env,
      markSuperseded: (oldId: string, byId: string, actor: string) => this.markSuperseded(oldId, byId, actor),
      syncIndex: (ids?: string[]) => this.syncIndex(ids),
      indexNow: (ids: string[]) => this.indexNow(ids),
    };
  }
  async listMerges(limit = 20) { return queryMerges(this.sql, limit); }
  async undoMerge(mergeId: number, actor = "ui") { return doUndoMerge(this.mergeDeps(), mergeId, actor); }

  // ---------- internals ----------
  /** Automatic merges not undone, from the audit log (so ones older than its retention are unknown). */
  private automaticMerges(): AutomaticMergeRecord[] {
    return this.sql.exec(`SELECT id, details FROM audit WHERE action = 'merge'`).toArray()
      .map((r) => {
        const d = JSON.parse(r.details as string) as {
          into: string; from: string[]; kept?: boolean; undone?: string;
          post_content_hash?: string; post_source_date?: string | null; post_type?: string;
          kept_prev?: AutomaticMergeRecord["keptPrev"];
        };
        return {
          auditId: Number(r.id), into: d.into, from: d.from, kept: !!d.kept, undone: d.undone,
          postContentHash: d.post_content_hash, postSourceDate: d.post_source_date, postType: d.post_type,
          keptPrev: d.kept_prev,
        };
      })
      .filter((d) => !d.undone)
      .map(({ undone: _u, ...rest }) => rest);
  }
  private audit(action: string, memoryId: string | null, actor = "system", details?: unknown) {
    audit(this.sql, action, memoryId, actor, details);
  }
  private get(id: string): Memory | null { return getMemory(this.sql, id); }
  private isExcluded(hash: string) { return isExcluded(this.sql, hash); }
  private findByHash(hash: string): Memory | null { return findByHash(this.sql, hash); }

  private queueIndex(ids: string[], reembed = false) { enqueueIndexJobs(this.sql, ids, reembed); }
  private syncIndex(ids?: string[]) { return syncIndexJobs(this.sql, this.env, this.indexing, () => this.scheduleAlarm(), ids); }

  /** Queue and sync in one step; the result is what write responses report. */
  private async indexNow(ids: string[]) {
    this.queueIndex(ids);
    return this.indexReport(await this.syncIndex(ids));
  }
  private indexReport(r: { indexed: number; pending: number; error?: string }) {
    return r.pending
      ? { index_pending: r.pending, warning: `search index update pending (${r.error ?? "busy"}); it retries automatically, and keyword search works meanwhile` }
      : { indexed: r.indexed };
  }

  /** Alarm at the earlier of the next daily cleanup and the next due job or summary refresh. */
  private async scheduleAlarm() {
    const cleanupAt = this.nextCleanupAt();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const nextJob = earliestJobAt(this.sql);
    const areaWork = this.sql.exec(`SELECT MIN(t) AS t FROM (
        SELECT CASE WHEN EXISTS (SELECT 1 FROM areas WHERE embedding IS NULL) THEN ? END AS t
        UNION ALL SELECT CASE WHEN EXISTS (SELECT 1 FROM areas a WHERE a.summary_dirty = 1 AND ${ELIGIBLE_AREA_SQL}) THEN ? END)`,
      soon, AREA_SUMMARY_MIN_MEMORIES, soon).one().t as string | null;
    const jobAt = nextJob && areaWork ? (nextJob < areaWork ? nextJob : areaWork) : (nextJob ?? areaWork);
    const at = jobAt ? Math.min(cleanupAt, Math.max(Date.parse(jobAt), Date.now() + 1000)) : cleanupAt;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }
  private nextCleanupAt(): number {
    const v = getSetting(this.sql, "next_cleanup_at");
    if (v !== null) return Number(v);
    const at = Date.now() + 60_000;
    setSetting(this.sql, "next_cleanup_at", String(at));
    return at;
  }

  private approvalMode(): "review" | "auto" {
    return getSetting(this.sql, "approval_mode") === "auto" ? "auto" : "review";
  }

  // ---------- session learning ----------
  private sessionDeps() {
    return {
      sql: this.sql, env: this.env,
      scheduleAlarm: () => this.scheduleAlarm(),
      defaultAllowCorroboration: () => this.approvalMode() === "auto",
      insertProposed: (input: {
        content: string; type: string; source?: string | null; similar_to?: string | null;
        provenance?: string | null; seen_count?: number | null; source_sessions?: string[]; actor: string;
      }) => this.insertSessionProposed(input),
    };
  }

  /** Proposed memory from session digest / promotion — no quality LLM gate; still secret/dedupe checked upstream. */
  private async insertSessionProposed(input: {
    content: string; type: string; source?: string | null; similar_to?: string | null;
    provenance?: string | null; seen_count?: number | null; source_sessions?: string[]; actor: string;
  }) {
    const content = input.content.trim();
    if (!content) return { ok: false, error: "content is empty" };
    if (content.length > MAX_CONTENT_LEN) return { ok: false, error: `content too long (max ${MAX_CONTENT_LEN} chars)` };
    if (looksLikeSecret(content)) return { ok: false, error: "secret" };
    const hash = await contentHash(content);
    if (this.isExcluded(hash)) return { ok: false, error: "excluded" };
    // Visibility-aware check: never return or leak a private-area duplicate ID.
    const privAreas = privateAreaNames(this.sql);
    const dup = findByHash(this.sql, hash, privAreas);
    if (dup) return { ok: true, duplicate: true, id: dup.id };
    // Revalidate similar_to target immediately before persisting so a moved-to-private row is never linked.
    let similarTo = input.similar_to ?? null;
    if (similarTo) {
      const simRow = this.get(similarTo);
      if (!simRow || (simRow.area && privAreas.includes(simRow.area))) similarTo = null;
    }
    const id = newId();
    const t = now();
    const type: MemoryType = isMemoryType(input.type) ? input.type : "note";
    const sessions = (input.source_sessions ?? []).filter((s) => typeof s === "string" && s.trim());
    const initialCount = Math.max(1, Number(input.seen_count ?? 1), sessions.length);
    const bounds = deriveEventBounds({ content, type, batch_id: null, created_at: t });
    this.sql.exec(
      `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, provenance, seen_count, last_seen_at, event_start, event_end)
       VALUES (?, ?, ?, 'proposed', NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id, content, type, input.source ?? null, hash, t, t, similarTo, input.provenance ?? null, initialCount, bounds.event_start, bounds.event_end,
    );
    if (sessions.length) {
      for (const sid of sessions) {
        seedInitialEvidence(this.sql, id, sessionSourceKey(sid), "session", t);
      }
    } else if (input.source?.startsWith("session:")) {
      seedInitialEvidence(this.sql, id, input.source, "session", t);
    } else {
      seedInitialEvidence(this.sql, id, `session:${id}`, "session", t);
    }
    this.audit("remember", id, input.actor, { type, status: "proposed", provenance: input.provenance, seen_count: initialCount, session: true });
    await this.afterInsert(id, hash, { excludePrivate: true });
    return { ok: true, id };
  }

  /** Queue background labeling, tagging, merge check, area promotion, indexing, and alarm for a newly inserted memory. */
  private async afterInsert(id: string, hash: string, opts?: { area?: string; extraIndexIds?: string[]; excludeAreas?: string[]; excludePrivate?: boolean }) {
    labelMemoryArea(this.sql, id, {
      ...(opts?.area !== undefined ? { explicit: opts.area } : {}),
      ...(opts?.excludeAreas?.length ? { excludeAreas: opts.excludeAreas } : {}),
      ...(opts?.excludePrivate ? { excludePrivate: true } : {}),
    });
    queueTag(this.sql, id, hash);
    enqueueMerge(this.sql, id);
    doPromoteAreas(this.sql);
    const idx = await this.indexNow(opts?.extraIndexIds ? [id, ...opts.extraIndexIds] : [id]);
    await this.scheduleAlarm();
    return idx;
  }

  async logSession(input: { content: string; source?: string; actor?: string; allowCorroboration?: boolean }) {
    // Passive session corroboration requires auto mode AND an eligible caller (never bypasses review mode).
    const allowCorroboration = this.approvalMode() === "auto" && input.allowCorroboration !== false;
    return doLogSession(this.sessionDeps(), { ...input, allowCorroboration });
  }
  async listSessions(limit = 50) { return { sessions: querySessions(this.sql, limit) }; }
  async listStaged(limit = 50) { return { staged: queryStaged(this.sql, limit) }; }
  async promoteStagedCandidate(id: string, actor = "ui") {
    const r = await promoteStaged(this.sessionDeps(), id);
    if (r.ok && r.id) this.audit("session_promote_manual", r.id, actor, { staged_id: id });
    return r;
  }

  // ---------- writes ----------
  async remember(input: {
    content: string; type?: string; source?: string; status?: string; supersedes?: string;
    source_date?: string; area?: string; actor?: string; owner_requested?: boolean; excludeAreas?: string[];
    /** OAuth grant_id so async quality checks re-resolve live policy across awaits. */
    grantId?: string;
    /** Stable non-display identity for corroboration dedupe (e.g. OAuth clientId, service token id, "ui"). */
    sourceIdentity?: string;
    /** True for browser-authenticated owner UI writes (decoupled from service-token API writes). */
    isOwnerUi?: boolean;
    /** True when the caller is exempt from write-time quality gate (browser owner or service-token script). */
    skipQualityGate?: boolean;
    /** Explicitly allow/disallow passive active-row corroboration on exact duplicates (false for propose_only / review). */
    canCorroborate?: boolean;
  }): Promise<{
    ok: boolean; id?: string; status?: MemoryStatus | "not_stored" | "excluded"; type?: MemoryType;
    supersedes?: string | null; area?: string; note?: string; duplicate?: boolean; corroborated?: boolean;
    seen_count?: number; message?: string; error?: string; reason?: string;
    indexed?: number; index_pending?: number; warning?: string;
  }> {
    const actor = input.actor ?? "agent";
    const isOwnerUi = input.isOwnerUi ?? (actor === "ui");
    const skipQuality = input.skipQualityGate ?? (isOwnerUi || actor === "api:service");
    const dedupeIdentity = input.sourceIdentity?.trim() || actor;
    const resolveWriteVis = (): { excludedAreas: Set<string>; excludedList: string[]; writeMode?: string } | null => {
      if (input.grantId) {
        if (this.sql.exec(`SELECT 1 FROM revoked_grants WHERE grant_id = ? LIMIT 1`, input.grantId).toArray().length > 0) return null;
        const pol = doResolveEffectivePolicy(this.sql, input.grantId);
        if (pol.writeMode === "read_only") return null;
        return { excludedAreas: new Set(pol.excludedAreas), excludedList: pol.excludedAreas, writeMode: pol.writeMode };
      }
      const list = input.excludeAreas ?? [];
      return { excludedAreas: new Set(list), excludedList: list };
    };
    let liveVis = resolveWriteVis();
    if (!liveVis) return { ok: false, error: "unauthorized" };
    let { excludedAreas, excludedList } = liveVis;
    const isHidden = (a: string | null) => excludedAreas.size > 0 && (a === null ? excludedAreas.has("general") : excludedAreas.has(a));
    const allAreas = areaDefs(this.sql);
    const effectiveArea: string | undefined = input.area;
    if (input.area !== undefined && input.area.trim()) {
      const lower = input.area.trim().toLowerCase();
      if (lower === "general" && excludedAreas.has("general")) return { ok: false, error: "area not available" };
      const norm = normalizeArea(input.area);
      const resolved = norm ? resolveArea(norm, allAreas) : null;
      if (excludedAreas.size > 0 && resolved && excludedAreas.has(resolved)) {
        // Refuse rather than fall back to general: content meant for a private area must never land somewhere
        // every app can read. Unknown names still save (as a hint), so this reveals that a hidden name exists;
        // that small oracle is accepted (docs/SECURITY-AUDIT.md, M2).
        return { ok: false, error: "area not available" };
      }
    }
    const content = (input.content ?? "").trim();
    if (!content) return { ok: false, error: "content is empty" };
    if (content.length > MAX_CONTENT_LEN) return { ok: false, error: `content too long (max ${MAX_CONTENT_LEN} chars); split into separate memories` };
    if (looksLikeSecret(content)) {
      this.audit("reject_secret", null, actor, { reason: "looks like a secret; content not stored" });
      return { ok: false, status: "rejected", error: "Content looks like a secret/credential and was NOT stored." };
    }
    const meta = metadataProblem(input);
    if (meta?.kind === "secret") {
      this.audit("reject_secret", null, actor, { reason: "metadata looks like a secret; not stored" });
      return { ok: false, status: "rejected", error: meta.error };
    }
    if (meta) return { ok: false, error: meta.error };
    const hash = await contentHash(content);
    const type: MemoryType = isMemoryType(input.type) ? input.type : "note";
    const approvalMode = this.approvalMode();
    let status: MemoryStatus = approvalMode === "auto" ? "active" : "proposed";
    if (input.status === "proposed") status = "proposed";
    if (input.status === "active" && (isOwnerUi || actor === "api:service")) status = "active";
    // Review mode, propose_memory, and propose_only apps never passively corroborate active memories
    // (decoupled from forced-active owner writes).
    let canCorroborate = approvalMode === "auto" && (input.canCorroborate ?? true) && status === "active" && input.status !== "proposed";
    if (this.isExcluded(hash)) {
      // Refuse honestly. Restricted apps get a generic reply without naming the forget record; they can still tell
      // that exact wording was refused, an accepted risk (docs/SECURITY-AUDIT.md, L1).
      if (excludedAreas.size > 0) return { ok: false, status: "not_stored", error: "Memory was not stored." };
      return { ok: false, status: "excluded", error: "Content matches a forget/exclusion record and was not stored." };
    }

    let supersedes: string | null = null;
    let supersededArea: string | null = null;
    if (input.supersedes) {
      const old = this.get(input.supersedes);
      if (!old || isHidden(old.area)) return { ok: false, error: `supersedes: memory ${input.supersedes} not found` };
      supersedes = old.id;
      supersededArea = old.area;
    }
    // In review mode a superseding write waits for approval; in auto mode it takes effect and the old one becomes history.

    // Identical wording already stored (visibility-aware: hidden matches are invisible to restricted apps).
    const dup = findByHash(this.sql, hash, input.excludeAreas);
    let note: string | undefined;
    if (dup) {
      const handled = await this.handleDuplicate(dup, supersedes, status, actor, isHidden, { canCorroborate, dedupeIdentity });
      if (handled.done) return handled.response;
      supersedes = handled.supersedes;
      if (supersedes) supersededArea = this.get(supersedes)?.area ?? null;
      note = handled.note;
    }

    // Re-authorize any resolved replacement target immediately before mutating.
    if (supersedes) {
      const targetMem = this.get(supersedes);
      if (!targetMem || isHidden(targetMem.area)) {
        return { ok: false, error: `supersedes: memory ${supersedes} not found` };
      }
      supersededArea = targetMem.area;
    }

    // Validate the final destination area before inserting or committing side effects.
    const permittedAreas = excludedAreas.size ? allAreas.filter((a) => !excludedAreas.has(a.name)) : allAreas;
    const inheritedArea = supersededArea && !excludedAreas.has(supersededArea) ? supersededArea : null;
    const planned = pickArea(
      { content, type, source: input.source ?? null },
      { explicit: effectiveArea, inherited: inheritedArea },
      permittedAreas,
    );
    if (isHidden(planned.area)) {
      return { ok: false, error: "area not available" };
    }

    // Agents' new wording is checked first; the owner's own writes, and memories the owner asked for, are not.
    if (!dup && !skipQuality && !input.owner_requested) {
      const reason = await this.qualityProblem(content, type);
      if (reason) {
        this.audit("quality_reject", null, actor, { type });
        return {
          ok: false, status: "not_stored", reason,
          error: fillOwner(`Not stored: ${reason.replace(/\.?$/, ".")} Save the lasting part instead, standalone and with calendar dates: a decision and its reason, a preference, a fact, or where the project stands. If {owner} explicitly asked you to save this as written, call again with owner_requested: true.`, this.env.OWNER_NAME),
        };
      }
      // Re-resolve live authorization, exclusion, duplicate, area, and supersedes after async quality check.
      liveVis = resolveWriteVis();
      if (!liveVis) return { ok: false, error: "unauthorized" };
      excludedAreas = liveVis.excludedAreas;
      excludedList = liveVis.excludedList;
      if (liveVis.writeMode === "propose_only") {
        status = "proposed";
        canCorroborate = false;
      }
      if (this.isExcluded(hash)) {
        if (excludedAreas.size > 0) return { ok: false, status: "not_stored", error: "Memory was not stored." };
        return { ok: false, status: "excluded", error: "Content matches a forget/exclusion record and was not stored." };
      }
      const postDup = findByHash(this.sql, hash, excludedList);
      if (postDup) {
        const handled = await this.handleDuplicate(postDup, supersedes, status, actor, isHidden, { canCorroborate, dedupeIdentity });
        if (handled.done) return handled.response;
        supersedes = handled.supersedes;
        note = handled.note;
      }
      if (supersedes) {
        const targetMem = this.get(supersedes);
        if (!targetMem || isHidden(targetMem.area)) {
          return { ok: false, error: `supersedes: memory ${supersedes} not found` };
        }
      }
      const postAreas = areaDefs(this.sql);
      const postPermitted = excludedAreas.size ? postAreas.filter((a) => !excludedAreas.has(a.name)) : postAreas;
      const postPlanned = pickArea(
        { content, type, source: input.source ?? null },
        { explicit: effectiveArea, inherited: supersededArea && !excludedAreas.has(supersededArea) ? supersededArea : null },
        postPermitted,
      );
      if (isHidden(postPlanned.area)) return { ok: false, error: "area not available" };
    }

    const id = newId(); const t = now();
    const provenance = inferDirectProvenance({ content, isOwnerUi, ownerRequested: input.owner_requested });
    const bounds = deriveEventBounds({ source_date: input.source_date ?? null, content, type, batch_id: null, created_at: t });
    this.sql.exec(
      `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, provenance, seen_count, last_seen_at, event_start, event_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      id, content, type, status, supersedes, input.source ?? null, hash, input.source_date ?? null,
      status === "active" && isOwnerUi ? t : null, t, t, provenance, bounds.event_start, bounds.event_end);
    seedInitialEvidence(this.sql, id, rememberSourceKey(dedupeIdentity, t), "remember", t);
    if (supersedes && status === "active") this.markSuperseded(supersedes, id, actor);
    this.audit("remember", id, actor, { type, status, supersedes, ...(provenance ? { provenance } : {}) });
    const idx = await this.afterInsert(id, hash, {
      area: effectiveArea,
      excludeAreas: excludedList,
      extraIndexIds: supersedes ? [supersedes] : undefined,
    });
    const rawArea = this.get(id)?.area ?? null;
    const area = rawArea && !isHidden(rawArea) ? rawArea : null;
    return { ok: true, id, status, type, supersedes, ...(area ? { area } : {}), ...(note ? { note } : {}), ...idx };
  }

  private async handleDuplicate(
    dup: Memory,
    supersedes: string | null,
    status: MemoryStatus,
    actor: string,
    isHidden: (a: string | null) => boolean,
    corr?: { canCorroborate: boolean; dedupeIdentity: string },
  ) {
    const existing = { ok: true, duplicate: true, id: dup.id, status: dup.status, message: "Identical memory already exists." };
    if (supersedes === dup.id) return { done: true as const, response: existing };
    if (dup.status === "superseded") {
      // Restating wording that was replaced makes it current again, replacing whatever replaced it.
      const inferred = supersedes ? null : this.currentReplacement(dup.id);
      if (inferred) {
        const targetMem = this.get(inferred);
        if (!targetMem || isHidden(targetMem.area)) {
          // Hidden replacement: store a new standalone visible row without touching or exposing the hidden record.
          return { done: false as const, supersedes: null, note: undefined };
        }
      }
      const target = supersedes ?? inferred;
      if (!target) return { done: true as const, response: existing };
      return { done: false as const, supersedes: target, note: `This wording was replaced earlier (${dup.id}); stored again so it replaces ${target}.` };
    }
    if (!supersedes) {
      if (dup.status === "active" && corr?.canCorroborate) {
        const t = now();
        const cr = recordCorroboration(this.sql, dup.id, rememberSourceKey(corr.dedupeIdentity, t), "remember", t);
        return {
          done: true as const,
          response: { ...existing, corroborated: cr.corroborated, seen_count: cr.seen_count },
        };
      }
      return { done: true as const, response: existing };
    }
    if (dup.status === "proposed") {
      // Already waiting for approval: approving it will also retire the old memory.
      if (dup.supersedes && dup.supersedes !== supersedes) {
        const existingTarget = this.get(dup.supersedes);
        const targetLabel = existingTarget && !isHidden(existingTarget.area) ? ` ${dup.supersedes}` : " another memory";
        return { done: true as const, response: { ok: false, duplicate: true, id: dup.id, status: dup.status, error: `Identical memory ${dup.id} is pending approval and already set to replace${targetLabel}.` } };
      }
      this.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, supersedes, dup.id);
      this.audit("link_supersedes", dup.id, actor, { supersedes });
      return { done: true as const, response: { ...existing, supersedes, message: `Identical memory is already pending approval; approving it will also replace ${supersedes}.` } };
    }
    if (status === "active") {
      this.markSuperseded(supersedes, dup.id, actor);
      const idx = await this.indexNow([supersedes]);
      return { done: true as const, response: { ...existing, supersedes, message: `Identical memory is already active; ${supersedes} is now superseded by it.`, ...idx } };
    }
    // Review mode: store a proposed copy that carries the replacement; approving it merges into the active one.
    return { done: false as const, supersedes, note: `Identical memory ${dup.id} is already active; approving this proposal makes it replace ${supersedes}.` };
  }

  /**
   * Why a memory an agent wants to save isn't worth keeping as written (a work log, temporary progress, or wording
   * that needs this chat to make sense), or null to store it. When QUALITY_MODEL is unavailable or its answer is
   * unusable, the memory is stored as written: a missed check costs less than a lost memory.
   */
  private async qualityProblem(content: string, type: string): Promise<string | null> {
    if (namesNoOne(content)) return "It opens with a pronoun and names no one, so later readers can't tell who or what it is about.";
    try {
      const text = await runChat(this.env, "quality", {
        prompt: qualityPrompt({ content, type }, this.env.OWNER_NAME?.trim() || "the vault owner"),
        maxTokens: 120,
        timeoutMs: QUALITY_TIMEOUT_MS,
        label: "quality check",
      });
      const v = parseQuality(text);
      return v?.verdict === "reject" ? v.reason : null;
    } catch { return null; }
  }

  /** The active memory that (directly or through a chain of replacements) replaced this one, if any. */
  private currentReplacement(id: string): string | null {
    let cur = id;
    for (let i = 0; i < 50; i++) {
      const next = this.sql.exec(`SELECT id, status FROM memories WHERE supersedes = ? AND status IN ('active','superseded') ORDER BY updated_at DESC LIMIT 1`, cur).toArray()[0];
      if (!next) return null;
      if (next.status === "active") return next.id as string;
      cur = next.id as string;
    }
    return null;
  }

  private markSuperseded(oldId: string, byId: string, actor: string) {
    this.sql.exec(`UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ? AND status != 'rejected'`, now(), oldId);
    this.queueIndex([oldId]);
    this.audit("supersede", oldId, actor, { by: byId });
  }

  private importDeps(): ImportDeps {
    return {
      sql: this.sql,
      env: this.env,
      approvalMode: () => this.approvalMode(),
      automaticMerges: () => this.automaticMerges(),
      indexNow: (ids) => this.indexNow(ids),
      scheduleAlarm: () => this.scheduleAlarm(),
      resolveWritePolicy: (gid: string) => {
        if (this.sql.exec(`SELECT 1 FROM revoked_grants WHERE grant_id = ? LIMIT 1`, gid).toArray().length > 0) return null;
        const pol = doResolveEffectivePolicy(this.sql, gid);
        return { excludedAreas: pol.excludedAreas, writeMode: pol.writeMode };
      },
    };
  }

  async bulkRemember(input: { items?: unknown[]; text?: string; source?: string; actor?: string; excludeAreas?: string[]; canCorroborate?: boolean; grantId?: string }) {
    return bulkRememberVault(this.importDeps(), input);
  }

  async undoBatch(batchId: string, actor = "ui") {
    return undoBatchVault(this.importDeps(), batchId, actor);
  }

  async listBatches() {
    return listBatchesVault(this.sql);
  }

  // ---------- reads ----------
  /**
   * Hybrid search, with hits in the question's area ranked higher. The area is `input.area`, else the one area
   * the query names. With `complete` (agent recall), the results also hold that whole area (within
   * AREA_ALL_BUDGET_TOKENS) and all general memories (within GENERAL_ALL_BUDGET_TOKENS, else just the general
   * preferences, or as many of those as fit); `complete` lists what was included in full ("general" or "general
   * preferences") and `partial` what was cut to fit.
   */
  async recall(input: {
    query: string; limit?: number; type?: string; status?: string; area?: string;
    after?: string; before?: string; complete?: boolean; explain?: boolean; excludeAreas?: string[];
    grantId?: string;
  }) {
    return recallMemories(
      {
        sql: this.sql,
        env: this.env,
        staleDays: () => this.projectStaleDays(),
        timezone: () => this.timezoneValue(),
        resolveExcluded: (gid: string) => {
          if (this.sql.exec(`SELECT 1 FROM revoked_grants WHERE grant_id = ? LIMIT 1`, gid).toArray().length > 0) return null;
          return doResolveEffectivePolicy(this.sql, gid).excludedAreas;
        },
      },
      input,
    );
  }

  async listMemories(filters: ListFilters = {}, limit = 50, offset = 0) {
    const where: string[] = []; const args: unknown[] = [];
    const excluded = new Set(filters.excludeAreas ?? []);
    if (filters.type) { where.push("type = ?"); args.push(filters.type); }
    if (filters.status) { where.push("status = ?"); args.push(filters.status); }
    if (filters.batch_id) { where.push("batch_id = ?"); args.push(filters.batch_id); }
    if (filters.q) { where.push(PHRASE_MATCH); args.push(filters.q); }
    if (filters.area === "general") {
      if (excluded.has("general")) return { total: 0, limit, offset, memories: [] };
      where.push("area IS NULL");
    } else if (filters.area) {
      const norm = normalizeArea(filters.area);
      if (!norm || excluded.has(norm)) return { total: 0, limit, offset, memories: [] };
      where.push("area = ?"); args.push(norm);
    }
    if (excluded.size) {
      const excl = areaExclusionSql(excluded);
      if (excl.clause) { where.push(excl.clause); args.push(...excl.args); }
    }
    if (filters.tag) {
      const tag = normalizeTag(filters.tag);
      if (tag) { where.push(`id IN (SELECT memory_id FROM memory_tags WHERE tag = ?)`); args.push(tag); }
      else where.push("1 = 0");
    }
    if (filters.conflicts) where.push(CONFLICTS_SQL);
    if (filters.flagged) where.push(FLAGGED_SQL);
    if (filters.stale) {
      const days = this.projectStaleDays();
      if (days <= 0) where.push("1 = 0");
      else {
        where.push(STALE_PROJECT_SQL);
        args.push(new Date(Date.now() - days * 86_400_000).toISOString());
      }
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.sql.exec(`SELECT COUNT(*) AS n FROM memories ${w}`, ...args).one().n as number;
    const rows = this.sql.exec(`SELECT ${COLS} FROM memories ${w} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      ...args, Math.max(1, Math.min(limit, 500)), Math.max(offset, 0)).toArray().map((r) => hydrateMemory(r)!);
    return { total, limit, offset, memories: scrubHiddenLinks(this.sql, rows, filters.excludeAreas) };
  }

  async getMemory(id: string) { return this.get(id); }

  /** Walk a memory's replacement chain (oldest -> newest) plus any linked similar memory. */
  async getHistory(id: string, opts?: { excludeAreas?: string[] }) {
    const excluded = new Set(opts?.excludeAreas ?? []);
    const isHidden = (m: Memory | null) => !!m && excluded.size > 0 && (m.area === null ? excluded.has("general") : excluded.has(m.area));
    const start = this.get(id);
    if (!start || isHidden(start)) return { ok: false, error: "not found" };
    const seen = new Set<string>([start.id]);
    const before: Memory[] = [];
    let cur: Memory | null = start;
    while (cur?.supersedes && before.length < 25 && !seen.has(cur.supersedes)) {
      const prev = this.get(cur.supersedes);
      if (!prev) break;
      seen.add(prev.id);
      if (!isHidden(prev)) before.unshift(prev);
      cur = prev;
    }
    const after: Memory[] = [];
    let nextId = start.id;
    while (after.length < 25) {
      const next = hydrateMemory(this.sql.exec(`SELECT ${COLS} FROM memories WHERE supersedes = ? ORDER BY created_at DESC LIMIT 1`, nextId).toArray()[0]);
      if (!next || seen.has(next.id)) break;
      seen.add(next.id);
      if (!isHidden(next)) after.push(next);
      nextId = next.id;
    }
    const rawSimilar = start.similar_to && !seen.has(start.similar_to) ? this.get(start.similar_to) : null;
    const similar = rawSimilar && !isHidden(rawSimilar) ? scrubHiddenLinks(this.sql, [rawSimilar], opts?.excludeAreas)[0] : null;
    const chain = scrubHiddenLinks(this.sql, [...before, start, ...after], opts?.excludeAreas);
    return { ok: true, id: start.id, chain, ...(similar ? { similar } : {}) };
  }

  /** Confirm a memory is still current (refreshes updated_at and confirmed_at without re-embedding). */
  async touchMemory(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    const t = now();
    this.sql.exec(`UPDATE memories SET confirmed_at = COALESCE(confirmed_at, ?), updated_at = ? WHERE id = ?`, t, t, id);
    this.audit("confirm", id, actor);
    return { ok: true, id, updated_at: t };
  }

  /** Mark or unmark a memory as evergreen (never flagged as stale). */
  async setEvergreen(id: string, evergreen: boolean, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`UPDATE memories SET evergreen = ? WHERE id = ?`, evergreen ? 1 : 0, id);
    this.audit("set_evergreen", id, actor, { evergreen: !!evergreen });
    return { ok: true, id, evergreen: !!evergreen };
  }

  /** Archive an active/proposed memory to superseded history without hard-deleting it or re-embedding. */
  async archiveMemory(id: string, actor = "ui", opts?: { excludeAreas?: string[] }) {
    const m = this.get(id);
    const excluded = new Set(opts?.excludeAreas ?? []);
    if (!m || (excluded.size > 0 && (m.area === null ? excluded.has("general") : excluded.has(m.area)))) return { ok: false, error: "not found" };
    if (m.status === "rejected") return { ok: false, error: "cannot archive a rejected memory" };
    if (m.status === "superseded") return { ok: true, id, status: "superseded" };
    const t = now();
    this.sql.exec(`UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?`, t, id);
    markAreaDirty(this.sql, m.area);
    this.audit("archive", id, actor, { from_status: m.status, type: m.type });
    await this.indexNow([id]);
    return { ok: true, id, status: "superseded", updated_at: t };
  }

  /**
   * Record outcome feedback on a memory:
   * - helpful: increments helpful_count; also refreshes updated_at on active project memories so useful state stays fresh.
   * - harmful: increments harmful_count (weighted 4x vs helpful) and records flagged_reason for Inbox review.
   * - clear: owner clears harmful flags after reviewing.
   */
  async reportOutcome(id: string, signal: "helpful" | "harmful" | "clear", opts: { reason?: string; actor?: string; excludeAreas?: string[] } = {}) {
    const m = this.get(id);
    const excluded = new Set(opts.excludeAreas ?? []);
    if (!m || (excluded.size > 0 && (m.area === null ? excluded.has("general") : excluded.has(m.area)))) return { ok: false, error: "not found" };
    const actor = opts.actor ?? "agent";
    if (signal === "clear") {
      this.sql.exec(`UPDATE memories SET harmful_count = 0, flagged_reason = NULL WHERE id = ?`, id);
      this.audit("outcome_cleared", id, actor);
      return { ok: true, id, signal, helpful_count: m.helpful_count, harmful_count: 0 };
    }
    if (signal === "helpful") {
      const nextHelpful = Number(m.helpful_count ?? 0) + 1;
      const t = now();
      if (m.type === "project" && m.status === "active") {
        this.sql.exec(`UPDATE memories SET helpful_count = ?, updated_at = ? WHERE id = ?`, nextHelpful, t, id);
      } else {
        this.sql.exec(`UPDATE memories SET helpful_count = ? WHERE id = ?`, nextHelpful, id);
      }
      this.audit("outcome_helpful", id, actor, { helpful_count: nextHelpful });
      return { ok: true, id, signal, helpful_count: nextHelpful, harmful_count: m.harmful_count };
    }
    if (signal === "harmful") {
      const reason = typeof opts.reason === "string" ? opts.reason.trim().slice(0, 300) : "";
      if (reason && looksLikeSecret(reason)) return { ok: false, error: "Reason looks like a secret/credential; not stored." };
      const nextHarmful = Number(m.harmful_count ?? 0) + 1;
      this.sql.exec(`UPDATE memories SET harmful_count = ?, flagged_reason = ? WHERE id = ?`, nextHarmful, reason || m.flagged_reason || null, id);
      this.audit("outcome_harmful", id, actor, { harmful_count: nextHarmful, ...(reason ? { reason } : {}) });
      return { ok: true, id, signal, helpful_count: m.helpful_count, harmful_count: nextHarmful, flagged_reason: reason || m.flagged_reason || null };
    }
    return { ok: false, error: "signal must be helpful, harmful, or clear" };
  }

  /** Resolve an active conflict flagged via `similar_to`: keep this memory, keep the other, or dismiss the flag. */
  async resolveConflict(id: string, action: "keep_this" | "keep_other" | "dismiss", actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    if (!m.similar_to) return { ok: false, error: "this memory has no linked conflict" };
    const otherId = m.similar_to;
    const other = this.get(otherId);
    const t = now();
    if (action === "dismiss") {
      this.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, id);
      this.audit("conflict_dismissed", id, actor, { other: otherId });
      return { ok: true, action };
    }
    if (!other) return { ok: false, error: "the linked memory no longer exists" };
    if (action === "keep_this") {
      this.sql.exec(`UPDATE memories SET similar_to = NULL, supersedes = ?, confirmed_at = CASE WHEN ? = 'ui' THEN COALESCE(confirmed_at, ?) ELSE confirmed_at END, updated_at = ? WHERE id = ?`,
        otherId, actor, t, t, id);
      this.markSuperseded(otherId, id, actor);
      markAreaDirty(this.sql, m.area);
      markAreaDirty(this.sql, other.area);
      this.audit("conflict_resolved", id, actor, { action, superseded: otherId });
      await this.indexNow([id, otherId]);
      return { ok: true, action, kept: id, superseded: otherId };
    }
    if (action === "keep_other") {
      this.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, id);
      if (actor === "ui") this.sql.exec(`UPDATE memories SET confirmed_at = COALESCE(confirmed_at, ?), updated_at = ? WHERE id = ?`, t, t, otherId);
      this.markSuperseded(id, otherId, actor);
      markAreaDirty(this.sql, m.area);
      markAreaDirty(this.sql, other.area);
      this.audit("conflict_resolved", otherId, actor, { action, superseded: id });
      await this.indexNow([id, otherId]);
      return { ok: true, action, kept: otherId, superseded: id };
    }
    return { ok: false, error: "action must be keep_this, keep_other, or dismiss" };
  }

  // ---------- review / edit ----------
  /** Approve a memory. With supersedeSimilar, the memory it was flagged as similar to becomes superseded by it. */
  async approve(id: string, actor = "ui", opts: { supersedeSimilar?: boolean } = {}) {
    let m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    if (opts.supersedeSimilar) {
      if (!m.similar_to || !this.get(m.similar_to)) return { ok: false, error: "this memory has no similar memory to replace" };
      this.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, m.similar_to, id);
      m = { ...m, supersedes: m.similar_to };
    }
    // A proposal whose wording is already active in the EXACT same area (including NULL = general) only carries a
    // replacement: apply it to the active memory and drop the copy. Different areas (private or denied shared areas)
    // are never collapsed into a twin, preventing silent destruction of visible replacements or cross-area leakage.
    const twinRow = this.sql.exec(
      `SELECT id, area FROM memories WHERE content_hash = ? AND status = 'active' AND id != ? AND area IS ? LIMIT 1`,
      m.content_hash, id, m.area,
    ).toArray()[0];
    const twin = twinRow?.id as string | undefined;
    if (twin) {
      if (m.supersedes && m.supersedes !== twin) this.markSuperseded(m.supersedes, twin, actor);
      unionEvidence(this.sql, twin, [id]);
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
      clearMemoryTags(this.sql, id);
      this.audit("approve_merge", twin, actor, { proposal: id, supersedes: m.supersedes });
      await this.indexNow([id]); // also syncs m.supersedes, queued by markSuperseded
      return { ok: true, merged_into: twin };
    }
    const t = now();
    this.sql.exec(`UPDATE memories SET status = 'active', confirmed_at = ?, updated_at = ? WHERE id = ?`, t, t, id);
    if (m.supersedes) this.markSuperseded(m.supersedes, id, actor);
    markAreaDirty(this.sql, m.area);
    this.audit("approve", id, actor);
    await this.indexNow(m.supersedes ? [id, m.supersedes] : [id]);
    return { ok: true };
  }
  async reject(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`UPDATE memories SET status = 'rejected', updated_at = ? WHERE id = ?`, now(), id);
    clearMemoryTags(this.sql, id);
    markAreaDirty(this.sql, m.area);
    this.audit("reject", id, actor);
    await this.indexNow([id]); // removes its vector: rejected items never surface semantically
    return { ok: true };
  }
  async deleteMemory(id: string, actor = "ui") {
    const m = this.get(id);
    if (!m) return { ok: false, error: "not found" };
    this.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
    clearMemoryTags(this.sql, id);
    markAreaDirty(this.sql, m.area);
    this.audit("delete", id, actor);
    await this.indexNow([id]);
    return { ok: true };
  }
  async updateMemory(
    id: string,
    patch: { content?: string; type?: string; source_date?: string | null },
    actor = "ui",
    opts?: { sourceIdentity?: string; excludeAreas?: string[] },
  ) {
    const m = this.get(id);
    const excluded = new Set(opts?.excludeAreas ?? []);
    if (!m || (excluded.size > 0 && (m.area === null ? excluded.has("general") : excluded.has(m.area)))) return { ok: false, error: "not found" };
    const content = (patch.content ?? m.content).trim();
    if (!content) return { ok: false, error: "content is empty" };
    // Only new text is held to the length limit, so an older long memory can still change type.
    if (content !== m.content.trim() && content.length > MAX_CONTENT_LEN) return { ok: false, error: `content too long (max ${MAX_CONTENT_LEN} chars); split into separate memories` };
    if (looksLikeSecret(content)) return { ok: false, error: "Content looks like a secret; not saved." };
    let nextSourceDate: string | null = m.source_date;
    if (patch.source_date !== undefined) {
      const rawSd = patch.source_date === null ? "" : String(patch.source_date).trim();
      if (rawSd) {
        const meta = metadataProblem({ source_date: rawSd });
        if (meta) return { ok: false, error: meta.error };
        nextSourceDate = rawSd;
      } else {
        nextSourceDate = null;
      }
    }
    const hash = await contentHash(content);
    const contentChanged = hash !== m.content_hash;
    if (contentChanged) {
      if (this.isExcluded(hash)) return { ok: false, error: "That text matches a forgotten memory and can't be saved." };
      const dup = this.findByHash(hash);
      if (dup && dup.id !== id) return { ok: false, error: `Identical memory already exists (${dup.id}).`, duplicate_of: dup.id };
    }
    const type = isMemoryType(patch.type) ? patch.type : m.type;
    const typeChanged = type !== m.type;
    const sourceDateChanged = patch.source_date !== undefined && nextSourceDate !== m.source_date;
    const t = now();
    const nextBounds = (() => {
      if (contentChanged || sourceDateChanged) {
        return deriveEventBounds({ source_date: nextSourceDate, content, type, batch_id: m.batch_id, created_at: m.created_at });
      }
      if (typeChanged) {
        const wasFallbackEligible = !m.batch_id && (m.type === "decision" || m.type === "project");
        const isFallbackEligible = !m.batch_id && (type === "decision" || type === "project");
        if (!m.event_start && isFallbackEligible) {
          return deriveEventBounds({ source_date: nextSourceDate, content, type, batch_id: m.batch_id, created_at: m.created_at });
        }
        const createdDay = m.created_at.slice(0, 10);
        if (wasFallbackEligible && !isFallbackEligible && m.event_start === createdDay && m.event_end === createdDay) {
          return deriveEventBounds({ source_date: nextSourceDate, content, type, batch_id: m.batch_id, created_at: m.created_at });
        }
      }
      return { event_start: m.event_start ?? null, event_end: m.event_end ?? null };
    })();
    if (!contentChanged) {
      // Metadata-only or formatting-equivalent edit: preserve harmful flags, embeddings, tags, merged bounds, and corroboration ledger.
      this.sql.exec(
        `UPDATE memories SET content = ?, type = ?, source_date = ?, event_start = ?, event_end = ?, updated_at = ? WHERE id = ?`,
        content, type, nextSourceDate, nextBounds.event_start, nextBounds.event_end, t, id,
      );
      if (typeChanged) {
        markAreaDirty(this.sql, m.area);
        await this.indexNow([id]);
      }
      this.audit("update", id, actor, { type, ...(patch.source_date !== undefined ? { source_date: nextSourceDate } : {}) });
      return { ok: true };
    }
    // Substantive content-hash change: reset corroboration ledger to a fresh baseline, clear UI harmful flag, re-index.
    if (actor === "ui") {
      this.sql.exec(
        `UPDATE memories SET content = ?, type = ?, source_date = ?, event_start = ?, event_end = ?, content_hash = ?, harmful_count = 0, flagged_reason = NULL, updated_at = ? WHERE id = ?`,
        content, type, nextSourceDate, nextBounds.event_start, nextBounds.event_end, hash, t, id,
      );
    } else {
      this.sql.exec(
        `UPDATE memories SET content = ?, type = ?, source_date = ?, event_start = ?, event_end = ?, content_hash = ?, updated_at = ? WHERE id = ?`,
        content, type, nextSourceDate, nextBounds.event_start, nextBounds.event_end, hash, t, id,
      );
    }
    resetMemoryEvidence(this.sql, id, rememberSourceKey(opts?.sourceIdentity ?? actor, t), "remember", t);
    markAreaDirty(this.sql, m.area);
    this.audit("update", id, actor, { type });
    labelMemoryArea(this.sql, id, { reset: true });
    queueTag(this.sql, id, hash);
    doPromoteAreas(this.sql);
    await this.scheduleAlarm();
    // The stored embedding no longer matches content_hash, so it is treated as stale until re-embedded.
    return { ok: true, ...(await this.indexNow([id])) };
  }

  /**
   * Hard delete + content-free exclusion (sha256 of normalized content) so the
   * same text is never re-imported. By id, or by exact phrase (case-insensitive substring).
   * A phrase forgets at most FORGET_PAGE memories per call, oldest first, so a dry run previews exactly
   * what the next call deletes; `remaining` says how many more matches a further call would reach.
   */
  async forget(input: { id?: string; query?: string; dry_run?: boolean; actor?: string; excludeAreas?: string[] }) {
    const actor = input.actor ?? "agent";
    const excluded = new Set(input.excludeAreas ?? []);
    const isHidden = (m: Memory) => excluded.size > 0 && (m.area === null ? excluded.has("general") : excluded.has(m.area));
    let targets: Memory[] = [];
    let total = 0;
    if (input.id) { const m = this.get(input.id); if (m && !isHidden(m)) targets = [m]; total = targets.length; }
    else if (input.query && input.query.trim().length >= 3) {
      const q = input.query.trim();
      const where = [PHRASE_MATCH];
      const args: unknown[] = [q];
      if (excluded.size) {
        const excl = areaExclusionSql(excluded);
        if (excl.clause) { where.push(excl.clause); args.push(...excl.args); }
      }
      const w = where.join(" AND ");
      total = this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${w}`, ...args).one().n as number;
      targets = this.sql.exec(`SELECT ${COLS} FROM memories WHERE ${w} ORDER BY created_at, id LIMIT ?`, ...args, FORGET_PAGE).toArray().map((r) => hydrateMemory(r)!);
    } else return { ok: false, error: "provide id, or a query of at least 3 characters" };
    const stagedEvidenceMatch =
      `${PHRASE_MATCH} OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(evidence) THEN evidence ELSE '[]' END) ` +
      `WHERE instr(lower(COALESCE(json_extract(value, '$.snippet'), '')), lower(?)) > 0)`;
    const remaining = total - targets.length;
    if (input.dry_run) {
      const stagedMatches = !input.id && input.query && !input.excludeAreas?.length
        ? Number(this.sql.exec(`SELECT COUNT(*) AS n FROM staged_candidates WHERE ${stagedEvidenceMatch}`, input.query.trim(), input.query.trim()).one().n)
        : 0;
      return {
        ok: true, dry_run: true, total_matches: total, remaining_after: remaining,
        staged_matches: stagedMatches > 0 ? stagedMatches : undefined,
        would_forget: targets.map((m) => ({ id: m.id, content: m.content, status: m.status })),
      };
    }
    const t = now();
    for (const m of targets) {
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, m.id);
      this.sql.exec(`DELETE FROM staged_candidates WHERE content_hash = ?`, m.content_hash);
      clearMemoryTags(this.sql, m.id);
      markAreaDirty(this.sql, m.area);
      this.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`,
        newId("excl"), m.content_hash, `forgotten ${m.type} (${input.id ? "by id" : "by phrase"})`, t);
      this.audit("forget", m.id, actor); // content-free on purpose
    }
    if (!input.id && input.query && !input.excludeAreas?.length) {
      const q = input.query.trim();
      this.sql.exec(`DELETE FROM staged_candidates WHERE ${stagedEvidenceMatch}`, q, q);
    }
    await this.indexNow(targets.map((m) => m.id));
    return { ok: true, forgotten: targets.length, remaining, ids: targets.map((m) => m.id) };
  }
  async listExclusions() {
    return this.sql.exec(`SELECT id, description, created_at FROM exclusions ORDER BY created_at DESC`).toArray();
  }
  async deleteExclusion(id: string, actor = "ui") {
    const row = this.sql.exec(`SELECT id, description FROM exclusions WHERE id = ?`, id).toArray()[0];
    if (!row) return { ok: false, error: "exclusion not found" };
    this.sql.exec(`DELETE FROM exclusions WHERE id = ?`, id);
    this.audit("exclusion_removed", null, actor, { id, description: row.description });
    return { ok: true };
  }

  // ---------- guide / settings ----------
  async getOperatingGuide() {
    return this.sql.exec(`SELECT content, version, updated_at FROM operating_guide WHERE id = 1`).one() as { content: string; version: number; updated_at: string };
  }
  async updateOperatingGuide(content: string, actor = "ui") {
    if (!content.trim()) return { ok: false, error: "guide cannot be empty" };
    if (content.length > MAX_GUIDE_LEN) return { ok: false, error: `guide too long (max ${MAX_GUIDE_LEN} chars)` };
    // Agents read the guide every session, so it must never carry a credential.
    if (looksLikeSecret(content)) return { ok: false, error: "Guide text looks like it contains a secret/credential; not saved." };
    const cur = await this.getOperatingGuide();
    const defaultHash = await sha256Hex(defaultGuide(this.env.OWNER_NAME));
    const version = cur.version + 1; const t = now();
    this.sql.exec(`UPDATE operating_guide SET content = ?, version = ?, updated_at = ? WHERE id = 1`, content, version, t);
    // Saving from the dashboard, where a newer default is pointed out, counts as having seen the current default.
    if (actor === "ui") setSetting(this.sql, "guide_default_seen", defaultHash);
    this.sql.exec(`INSERT INTO guide_history(version, content, updated_at, actor) VALUES (?, ?, ?, ?)`, version, content, t, actor);
    this.audit("update_guide", null, actor, { version });
    return { ok: true, version };
  }
  /**
   * True when the deployed code ships a default guide that differs from the saved one and that the owner
   * hasn't seen yet (no dashboard save since it shipped). Agents mention it; the dashboard points to it.
   */
  async newerDefaultGuide(): Promise<boolean> {
    const defaultHash = await sha256Hex(defaultGuide(this.env.OWNER_NAME));
    if (await sha256Hex((await this.getOperatingGuide()).content) === defaultHash) return false;
    return getSetting(this.sql, "guide_default_seen") !== defaultHash;
  }
  async getApprovalMode() { return this.approvalMode(); }
  async guideHistory() {
    return this.sql.exec(`SELECT version, updated_at, actor, length(content) AS chars FROM guide_history ORDER BY version DESC`).toArray();
  }
  async getGuideVersion(version: number) {
    const row = this.sql.exec(`SELECT version, content, updated_at, actor FROM guide_history WHERE version = ?`, version).toArray()[0];
    return row ? { ok: true, ...row } : { ok: false, error: "version not found" };
  }
  private projectStaleDays(): number {
    const raw = getSetting(this.sql, "project_stale_days");
    const n = raw !== null ? parseRetentionDays(raw) : null;
    return n !== null ? n : PROJECT_STALE_DAYS;
  }
  async getProjectStaleDays(): Promise<number> { return this.projectStaleDays(); }
  async setProjectStaleDays(days: unknown, actor = "ui") {
    const n = parseRetentionDays(days);
    if (n === null) return { ok: false, error: "project_stale_days must be a whole number of days from 0 to 3650 (0 = disabled)" };
    setSetting(this.sql, "project_stale_days", String(n));
    this.audit("set_stale_days", null, actor, { project_stale_days: n });
    return { ok: true, project_stale_days: n };
  }
  private timezoneValue(): string | null {
    const raw = getSetting(this.sql, "timezone");
    return raw && isValidTimezone(raw) ? raw : null;
  }
  async getTimezone(): Promise<string | null> { return this.timezoneValue(); }
  async setTimezone(tz: unknown, actor = "ui") {
    if (tz === null || tz === "" || (typeof tz === "string" && !tz.trim())) {
      this.sql.exec(`DELETE FROM settings WHERE key = 'timezone'`);
      this.audit("set_timezone", null, actor, { timezone: null });
      return { ok: true, timezone: null };
    }
    if (!isValidTimezone(tz)) {
      return { ok: false, error: "timezone must be a valid IANA timezone (e.g. America/Chicago, UTC) or empty to reset" };
    }
    const clean = tz.trim();
    setSetting(this.sql, "timezone", clean);
    this.audit("set_timezone", null, actor, { timezone: clean });
    return { ok: true, timezone: clean };
  }
  async getSettings() {
    const counts = Object.fromEntries(this.sql.exec(`SELECT status, COUNT(*) AS n FROM memories GROUP BY status`).toArray().map((r) => [r.status, r.n]));
    const conflicts = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${CONFLICTS_SQL}`).one().n);
    const flagged = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${FLAGGED_SQL}`).one().n);
    const staleDays = this.projectStaleDays();
    const stale_projects = staleDays <= 0 ? 0 : Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM memories WHERE ${STALE_PROJECT_SQL}`,
      new Date(Date.now() - staleDays * 86_400_000).toISOString(),
    ).one().n);
    const proposed_skills = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM skills WHERE status = 'proposed'`).one().n);
    const active_skills = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM skills WHERE status = 'active' AND enabled = 1`).one().n);
    const last = getSetting(this.sql, "last_cleanup");
    return {
      approval_mode: this.approvalMode(),
      retention: this.retention(),
      project_stale_days: staleDays,
      timezone: this.timezoneValue(),
      last_cleanup: last ? JSON.parse(last) : null,
      counts, conflicts, flagged, stale_projects, proposed_skills, active_skills,
      index: getIndexStatus(this.sql),
    };
  }
  private retention(): Retention {
    const out = { ...RETENTION_DEFAULTS };
    for (const r of this.sql.exec(`SELECT key, value FROM settings WHERE key LIKE 'retention_%'`)) {
      const k = (r.key as string).slice("retention_".length) as keyof Retention;
      const n = parseRetentionDays(r.value);
      if (k in out && n !== null) out[k] = n;
    }
    return out;
  }
  async setRetention(patch: Record<string, unknown>, actor = "ui") {
    const changed: Partial<Retention> = {};
    for (const k of RETENTION_KEYS) {
      if (patch[k] === undefined) continue;
      const n = parseRetentionDays(patch[k]);
      if (n === null) return { ok: false, error: `${k} must be a whole number of days from 0 to 3650 (0 = keep forever)` };
      changed[k] = n;
    }
    for (const [k, v] of Object.entries(changed))
      setSetting(this.sql, `retention_${k}`, String(v));
    if (Object.keys(changed).length) this.audit("set_retention", null, actor, changed);
    return { ok: true, retention: this.retention() };
  }

  /**
   * Remove history past its retention period: superseded memories, rejected memories (their content hash is kept
   * as an exclusion so the same text isn't re-imported, like forget), old audit entries, raw sessions (~60d), and
   * unpromoted staged candidates (~21d hard-delete, no exclusion). Active and proposed memories are never touched.
   */
  async cleanup(actor = "system", nowMs = Date.now()) {
    const ret = this.retention();
    const supCut = retentionCutoff(ret.superseded_days, nowMs);
    const rejCut = retentionCutoff(ret.rejected_days, nowMs);
    const audCut = retentionCutoff(ret.audit_days, nowMs);
    const sessCut = retentionCutoff(ret.session_days, nowMs);
    const stagedCut = retentionCutoff(ret.staged_days, nowMs);
    const t = now();
    const superseded = supCut ? this.sql.exec(`SELECT id FROM memories WHERE status = 'superseded' AND updated_at < ?`, supCut).toArray().map((r) => r.id as string) : [];
    const rejected = rejCut ? this.sql.exec(`SELECT id, type, content_hash FROM memories WHERE status = 'rejected' AND updated_at < ?`, rejCut).toArray() : [];
    // Same predicate as the SELECT above (no await in between), so this deletes exactly those rows.
    if (supCut) {
      this.sql.exec(`DELETE FROM memories WHERE status = 'superseded' AND updated_at < ?`, supCut);
      for (const id of superseded) clearMemoryTags(this.sql, id);
    }
    for (const r of rejected) {
      this.sql.exec(`DELETE FROM memories WHERE id = ?`, r.id);
      clearMemoryTags(this.sql, r.id as string);
      if (!this.isExcluded(r.content_hash as string))
        this.sql.exec(`INSERT INTO exclusions(id, pattern_hash, description, created_at) VALUES (?, ?, ?, ?)`,
          newId("excl"), r.content_hash, `expired rejected ${r.type}`, t);
    }
    let rejected_skills = 0;
    if (rejCut) {
      rejected_skills = this.sql.exec(`SELECT COUNT(*) AS n FROM skills WHERE status = 'rejected' AND updated_at < ?`, rejCut).one().n as number;
      if (rejected_skills) this.sql.exec(`DELETE FROM skills WHERE status = 'rejected' AND updated_at < ?`, rejCut);
    }
    let audit = 0;
    if (audCut) {
      // Preserve active (non-undone) merge lineage rows while their target memory still exists so undoMerge/undoBatch never break.
      const expAudWhere = `timestamp < ? AND NOT (action = 'merge' AND json_extract(details, '$.undone') IS NULL AND memory_id IN (SELECT id FROM memories))`;
      audit = this.sql.exec(`SELECT COUNT(*) AS n FROM audit WHERE ${expAudWhere}`, audCut).one().n as number;
      this.sql.exec(`DELETE FROM audit WHERE ${expAudWhere}`, audCut);
    }
    const sessions = sessCut ? expireSessions(this.sql, sessCut) : 0;
    const staged = stagedCut ? expireStaged(this.sql, stagedCut) : 0;
    const relay = cleanupRelay(this.sql, nowMs);
    this.queueIndex(superseded); // rejected rows already have no vectors
    await this.syncIndex(superseded);
    const result = {
      at: t, superseded: superseded.length, rejected: rejected.length, rejected_skills, audit, sessions, staged,
      handoffs_expired: relay.handoffs_expired, handoffs_closed_deleted: relay.handoffs_closed_deleted,
    };
    setSetting(this.sql, "last_cleanup", JSON.stringify(result));
    if (superseded.length || rejected.length || rejected_skills || audit || sessions || staged || relay.handoffs_expired || relay.handoffs_closed_deleted) {
      this.audit("cleanup", null, actor, result);
    }
    return { ok: true, ...result };
  }
  async setApprovalMode(mode: string, actor = "ui") {
    if (mode !== "review" && mode !== "auto") return { ok: false, error: "mode must be review or auto" };
    setSetting(this.sql, "approval_mode", mode);
    this.audit("set_approval_mode", null, actor, { mode });
    return { ok: true, approval_mode: mode };
  }
  /** Remember that these OAuth grants are revoked, before the library deletes them from KV. Grant ids are never reused. */
  async recordRevokedGrants(grants: { grant_id: string; client_id?: string | null }[]) {
    const t = now();
    for (const g of grants)
      this.sql.exec(`INSERT OR IGNORE INTO revoked_grants(grant_id, client_id, revoked_at) VALUES (?, ?, ?)`, g.grant_id, g.client_id ?? null, t);
    return { ok: true };
  }
  /** Record a client-level revocation tombstone so grants missed by KV pagination or rotated concurrently are still refused. */
  async recordRevokedClient(clientId: string) {
    if (!clientId.trim()) return { ok: false };
    this.sql.exec(`INSERT OR IGNORE INTO revoked_clients(client_id, revoked_at) VALUES (?, ?)`, clientId.trim(), now());
    return { ok: true };
  }
  async isGrantRevoked(grantId: string, clientId?: string | null) {
    if (this.sql.exec(`SELECT 1 FROM revoked_grants WHERE grant_id = ? LIMIT 1`, grantId).toArray().length > 0) return true;
    if (clientId && this.sql.exec(`SELECT 1 FROM revoked_clients WHERE client_id = ? LIMIT 1`, clientId).toArray().length > 0) return true;
    return false;
  }
  /** Atomically consume an OAuth consent handle (single-use) inside the single-threaded Durable Object. */
  async consumeConsentHandle(handle: string): Promise<boolean> {
    if (!handle.trim()) return false;
    const hash = await sha256Hex(handle);
    const cutoff = new Date(Date.now() - 3600_000).toISOString();
    this.sql.exec(`DELETE FROM consumed_consents WHERE consumed_at < ?`, cutoff);
    // Synchronous check-and-insert in DO SQLite: no await between SELECT and INSERT, so concurrent POSTs serialize cleanly.
    if (this.sql.exec(`SELECT 1 FROM consumed_consents WHERE handle_hash = ? LIMIT 1`, hash).toArray().length > 0) return false;
    this.sql.exec(`INSERT INTO consumed_consents(handle_hash, consumed_at) VALUES (?, ?)`, hash, now());
    return true;
  }
  async revokedGrantIds() {
    return this.sql.exec(`SELECT grant_id FROM revoked_grants`).toArray().map((r) => r.grant_id as string);
  }
  /** Record an audit entry from the Worker (e.g. OAuth grant/revoke). Content-free details only. */
  async logAudit(action: string, actor: string, details?: unknown) {
    this.audit(action, null, actor, details);
    return { ok: true };
  }
  async recentAudit(limit = 50) {
    // Strip internal undo snapshots (e.g. `kept_prev.bumped_evidence` containing raw source keys) from public audit output.
    return this.sql.exec(`SELECT * FROM audit ORDER BY id DESC LIMIT ?`, limit).toArray().map((row) => {
      if (row.action === "merge" && typeof row.details === "string") {
        try {
          const d = JSON.parse(row.details) as Record<string, unknown>;
          if ("kept_prev" in d) {
            const { kept_prev: _kp, ...safe } = d;
            return { ...row, details: JSON.stringify(safe) };
          }
        } catch { /* leave as-is */ }
      }
      return row;
    });
  }

  private backupDeps() {
    return {
      sql: this.sql, ctx: this.ctx,
      embedModel: resolveAiTarget(this.env, "embed").model,
      strictEmbedDims: !useSqliteVectors(this.env),
      getOperatingGuide: () => this.getOperatingGuide(),
      getSettings: () => this.getSettings(),
      scheduleAlarm: () => this.scheduleAlarm(),
    };
  }

  async export(format: "md" | "json" = "md") { return exportVault(this.backupDeps(), format); }
  async backup(opts: { embeddings?: boolean } = {}): Promise<Backup> { return backupVault(this.backupDeps(), opts); }
  async restore(input: unknown, opts: { replace?: boolean } = {}, actor = "ui") { return restoreVault(this.backupDeps(), input, opts, actor); }

  /** Retries due index jobs, runs background labeling/merging/digest/summaries and daily cleanup, then schedules the next alarm. */
  async alarm() {
    const runStage = async (name: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (e) { console.warn(`alarm stage ${name} failed:`, (e as Error).message); }
    };
    try {
      await runStage("syncIndex", () => this.syncIndex());
      let labeled = false;
      await runStage("labelAreas", async () => { labeled = await labelAreasInBackground(this.areaDeps()); });
      await runStage("merge", () => mergeInBackground(this.mergeDeps()));
      // Heavier AI stages wait when labeling did work this tick (!labeled pacing).
      if (!labeled) {
        await runStage("tag", () => tagInBackground(this.sql, this.env));
        await runStage("sessionDigest", () => digestSessionsInBackground(this.sessionDeps()));
        await runStage("summarizeAreas", () => doSummarizeAreas({ sql: this.sql, env: this.env }));
      }
      if (Date.now() >= this.nextCleanupAt()) {
        setSetting(this.sql, "next_cleanup_at", String(Date.now() + CLEANUP_EVERY_MS));
        await runStage("cleanup", () => this.cleanup());
      }
    } finally { await this.scheduleAlarm(); }
  }

  /**
   * Queue every live memory for indexing, so Vectorize is rebuilt from SQLite (the source of truth).
   * With reembed, embeddings are recomputed too (e.g. after an embedding-model change). The alarm works
   * through the queue in batches; recall keeps using stored embeddings meanwhile.
   */
  async rebuildIndex(opts: { reembed?: boolean } = {}, actor = "ui") {
    const ids = this.sql.exec(`SELECT id FROM memories WHERE status != 'rejected'`).toArray().map((r) => r.id as string);
    this.queueIndex(ids, !!opts.reembed);
    this.audit("rebuild_index", null, actor, { queued: ids.length, reembed: !!opts.reembed });
    await this.scheduleAlarm();
    return { ok: true, queued: ids.length };
  }

  private diagnosticsDeps(): DiagnosticsDeps {
    return {
      sql: this.sql,
      backend: backendSummary(this.env),
      getSettings: () => this.getSettings(),
      scheduleAlarm: () => this.scheduleAlarm(),
    };
  }

  /** Operational health & background queue summary, for /api/health and external monitors. */
  async healthStatus() { return getHealthStatus(this.diagnosticsDeps()); }

  /** Deep vault diagnostics for /api/doctor: background queues, embedding drift, stale summaries, and content debt. */
  async doctor() { return doctorVault(this.diagnosticsDeps()); }

  /** Safe one-click repairs for /api/doctor/repair. */
  async repairDoctor(action: "retry_jobs" | "reembed_missing" | "refresh_summaries", actor = "ui") {
    return repairDoctorVault(this.diagnosticsDeps(), action, actor);
  }

  // ---------- skills (delegated to ./vault/skills.ts) ----------
  async listSkills(opts: { status?: SkillStatus; enabledOnly?: boolean } = {}) { return querySkills(this.sql, opts); }
  async listActiveSkills() { return queryActiveSkills(this.sql); }
  async listActiveSkillSummaries() { return queryActiveSkillSummaries(this.sql); }
  async getSkill(id: string) { return getSkillById(this.sql, id); }
  async getActiveSkill(query: string, opts?: { denySlugs?: string[] }) { return getActiveSkillByQuery(this.sql, query, opts); }
  async getActiveSkillBySlug(slug: string) { return getActiveSkillBySlug(this.sql, slug); }
  async createSkill(input: Parameters<typeof doCreateSkill>[1], actor = "ui") { return doCreateSkill(this.sql, input, actor); }
  async proposeSkill(input: Parameters<typeof doProposeSkill>[1], actor = "mcp", opts?: { denySlugs?: string[] }) { return doProposeSkill(this.sql, input, actor, opts); }
  async updateSkill(id: string, patch: Parameters<typeof doUpdateSkill>[2], actor = "ui") { return doUpdateSkill(this.sql, id, patch, actor); }
  async approveSkill(id: string, overrides?: Parameters<typeof doApproveSkill>[2], actor = "ui") { return doApproveSkill(this.sql, id, overrides, actor); }
  async rejectSkill(id: string, actor = "ui") { return doRejectSkill(this.sql, id, actor); }
  async deleteSkill(id: string, actor = "ui") { return doDeleteSkill(this.sql, id, actor); }

  // ---------- Agent Relay (delegated to ./vault/relay.ts) ----------
  private relayCaller(input: Partial<RelayCaller> & { actor?: string } = {}): RelayCaller {
    return {
      actor: input.actor ?? "ui",
      client: input.client ?? null,
      sourceIdentity: input.sourceIdentity ?? null,
      grantId: input.grantId ?? null,
      isOwner: input.isOwner ?? (input.actor === "ui" || !input.actor),
      excludeAreas: input.excludeAreas,
      deniedSkills: input.deniedSkills,
      writeMode: input.writeMode ?? "default",
      ownerName: input.ownerName ?? this.env.OWNER_NAME ?? null,
    };
  }
  async createHandoff(input: Parameters<typeof doCreateHandoff>[1], caller: Partial<RelayCaller> = {}) {
    return doCreateHandoff(this.sql, input, this.relayCaller(caller));
  }
  async countVisibleHandoffs(caller: Partial<RelayCaller> = {}) {
    return doCountVisibleHandoffs(this.sql, this.relayCaller(caller));
  }
  async listHandoffs(input: Parameters<typeof doListHandoffs>[1] = {}, caller: Partial<RelayCaller> = {}) {
    return doListHandoffs(this.sql, input, this.relayCaller(caller));
  }
  async claimHandoff(id: string, caller: Partial<RelayCaller> = {}) {
    return doClaimHandoff(this.sql, id, this.relayCaller(caller));
  }
  async releaseHandoff(input: { id?: string; claim_token?: string }, caller: Partial<RelayCaller> = {}, opts: { ownerOverride?: boolean } = {}) {
    return doReleaseHandoff(this.sql, input, this.relayCaller(caller), opts);
  }
  async completeHandoff(
    input: { id?: string; claim_token?: string; result?: string; memories?: unknown },
    caller: Partial<RelayCaller> = {},
    opts: { ownerOverride?: boolean } = {},
  ) {
    const who = this.relayCaller(caller);
    const prepared = completeHandoffPrepare(this.sql, input, who, opts);
    if (!prepared.ok) return prepared;
    const proposals: unknown[] = [];
    const storedIds: string[] = [];
    const memSource = who.isOwner ? who.actor : withClient("handoff", who.client ?? undefined);
    for (const mem of prepared.memories) {
      const saved = await this.remember({
        ...mem,
        actor: who.actor,
        source: memSource,
        sourceIdentity: who.sourceIdentity ?? undefined,
        isOwnerUi: !!(who.isOwner && who.actor === "ui"),
        skipQualityGate: !!who.isOwner,
        excludeAreas: who.excludeAreas,
        grantId: who.grantId ?? undefined,
        ...(who.writeMode === "propose_only" ? { status: "proposed", canCorroborate: false } : {}),
      });
      proposals.push(saved);
      if (saved.ok && saved.id && saved.status !== "not_stored") storedIds.push(saved.id);
    }
    // Re-check live grant revocation/policy after async remember() calls before finalizing.
    let finalWho = who;
    if (who.grantId && !who.isOwner) {
      if (this.sql.exec(`SELECT 1 FROM revoked_grants WHERE grant_id = ? LIMIT 1`, who.grantId).toArray().length > 0) {
        return { ok: false as const, error: "unauthorized" };
      }
      const livePol = doResolveEffectivePolicy(this.sql, who.grantId, {
        displayName: who.client ?? null,
        writeMode: (who.writeMode as "default" | "propose_only" | "read_only" | undefined) ?? "default",
      });
      if (livePol.writeMode === "read_only") return { ok: false as const, error: "not available" };
      finalWho = { ...who, excludeAreas: livePol.excludedAreas, deniedSkills: livePol.deniedSkills, writeMode: livePol.writeMode };
    }
    const finished = finishCompleteHandoff(this.sql, prepared.id, prepared.claim_token, prepared.result, storedIds, finalWho, opts);
    if (!finished.ok) return finished;
    const anyProposed = proposals.some((p) => p && typeof p === "object" && (p as { status?: string }).status === "proposed");
    const note = proposals.length === 0
      ? "No memories saved on completion (optional memories follow your normal write policy and land as proposals in propose-only or review mode)."
      : anyProposed
        ? "Memories saved on completion landed as proposals awaiting owner approval (propose-only or review mode)."
        : undefined;
    return { ...finished, proposals, ...(note ? { note } : {}) };
  }
  async approveHandoff(id: string, caller: Partial<RelayCaller> = {}) {
    return doApproveHandoff(this.sql, id, this.relayCaller({ ...caller, isOwner: true, actor: caller.actor ?? "ui" }));
  }
  async cancelHandoff(id: string, caller: Partial<RelayCaller> = {}) {
    return doCancelHandoff(this.sql, id, this.relayCaller({ ...caller, isOwner: true, actor: caller.actor ?? "ui" }));
  }
  async deleteHandoff(id: string, caller: Partial<RelayCaller> = {}) {
    return doDeleteHandoff(this.sql, id, this.relayCaller({ ...caller, isOwner: true, actor: caller.actor ?? "ui" }));
  }
  async sweepHandoffs() {
    return sweepHandoffs(this.sql);
  }
}
