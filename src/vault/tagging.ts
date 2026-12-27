// Lightweight cross-area entity tagging: background extraction via TAG_MODEL and memory_tags index management.
import type { Env } from "../env";
import { AI_TIMEOUT_MS, normalizeTagList, ownerTagBlocklist, parseTags, queryTagCandidates, tagExtractPrompt, tagsNamedIn } from "../helpers";
import { runChat } from "./ai";
import { deleteJob, dueJobs, enqueueHashJob, failJob } from "./jobs";
import { areaExclusionSql, audit, TAG_JOB_BATCH, TAG_JOB_MAX_ATTEMPTS } from "./types";

export function queueTag(sql: SqlStorage, id: string, contentHash: string) {
  enqueueHashJob(sql, "tag", id, contentHash, true);
}

/** Write normalized tags to both `memories.tags` and the indexed `memory_tags` join table. */
export function writeMemoryTags(sql: SqlStorage, id: string, rawTags: string[]) {
  const tags = normalizeTagList(rawTags);
  sql.exec(`UPDATE memories SET tags = ? WHERE id = ?`, JSON.stringify(tags), id);
  sql.exec(`DELETE FROM memory_tags WHERE memory_id = ?`, id);
  for (const tag of tags) {
    sql.exec(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, ?)`, id, tag);
  }
}

/** Remove tag links and any pending tag job (called on delete, reject, or forget). */
export function clearMemoryTags(sql: SqlStorage, id: string) {
  sql.exec(`DELETE FROM memory_tags WHERE memory_id = ?`, id);
  deleteJob(sql, "tag", id);
}

/** Known tags in the vault, most frequently used first. Optionally excludes private and/or specified areas. */
export function listKnownTags(
  sql: SqlStorage,
  limit = 200,
  opts: { excludePrivate?: boolean; excludeAreas?: string[] } = {},
): string[] {
  const where = ["m.status IN ('active','proposed')"];
  const args: unknown[] = [];
  if (opts.excludePrivate) {
    where.push(`(m.area IS NULL OR m.area NOT IN (SELECT name FROM areas WHERE private = 1))`);
  }
  if (opts.excludeAreas?.length) {
    const excl = areaExclusionSql(opts.excludeAreas, "m.area");
    if (excl.clause) {
      where.push(excl.clause);
      args.push(...excl.args);
    }
  }
  return sql.exec(
    `SELECT mt.tag FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
     WHERE ${where.join(" AND ")} GROUP BY mt.tag ORDER BY COUNT(*) DESC, mt.tag LIMIT ?`,
    ...args, limit,
  ).toArray().map((r) => r.tag as string);
}

/**
 * Find tags referenced in `query` across ALL visible live memories (not capped to top-200 most frequent tags)
 * via bounded normalized 1..3-gram direct lookup plus top-200 whole-word matching.
 */
export function findMatchingTags(
  sql: SqlStorage,
  query: string,
  opts: { excludeAreas?: string[] } = {},
): string[] {
  const found = new Set<string>(tagsNamedIn(query, listKnownTags(sql, 200, opts)));
  const cands = queryTagCandidates(query, 40).filter((t) => !found.has(t));
  if (cands.length) {
    const excl = areaExclusionSql(opts.excludeAreas, "m.area");
    const extra = excl.clause ? ` AND ${excl.clause}` : "";
    for (let i = 0; i < cands.length; i += 40) {
      const batch = cands.slice(i, i + 40);
      const ph = batch.map(() => "?").join(",");
      for (const r of sql.exec(
        `SELECT DISTINCT mt.tag FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
         WHERE mt.tag IN (${ph}) AND m.status IN ('active','proposed')${extra}`,
        ...batch, ...excl.args,
      )) {
        found.add(r.tag as string);
      }
    }
  }
  return [...found];
}

/** Extract 0–4 concrete entity/topic tags for queued memories in the background (alarm). */
export async function tagInBackground(sql: SqlStorage, env: Env): Promise<number> {
  const jobs = dueJobs(sql, "tag", TAG_JOB_BATCH);
  if (!jobs.length) return 0;
  const exclude = ownerTagBlocklist(env.OWNER_NAME);
  const privateAreas = new Set(
    sql.exec(`SELECT name FROM areas WHERE private = 1`).toArray().map((r) => r.name as string),
  );
  const known = listKnownTags(sql, 60, { excludePrivate: true }).filter((t) => !exclude.has(t));
  let tagged = 0;
  for (const j of jobs) {
    const id = j.target_id, hash = j.content_hash ?? "";
    const m = sql.exec(`SELECT content, status, content_hash, area FROM memories WHERE id = ?`, id).toArray()[0];
    if (!m || m.content_hash !== hash || (m.status !== "active" && m.status !== "proposed")) {
      deleteJob(sql, "tag", id);
      continue;
    }
    const isPrivate = typeof m.area === "string" && privateAreas.has(m.area);
    try {
      const text = await runChat(env, "chat", {
        prompt: tagExtractPrompt(m.content as string, known, env.OWNER_NAME),
        maxTokens: 60,
        timeoutMs: AI_TIMEOUT_MS,
        label: "tag model",
      });
      const tags = parseTags(text, exclude);
      if (!tags) throw new Error("tag model gave no usable answer");
      const cur = sql.exec(`SELECT content_hash, status, area FROM memories WHERE id = ?`, id).toArray()[0];
      if (cur && cur.content_hash === hash && (cur.status === "active" || cur.status === "proposed")) {
        writeMemoryTags(sql, id, tags);
        const curPrivate = isPrivate || (typeof cur.area === "string" && privateAreas.has(cur.area));
        if (!curPrivate) {
          for (const t of tags) if (!known.includes(t)) known.push(t);
        }
        tagged++;
      }
      deleteJob(sql, "tag", id, { contentHash: hash });
    } catch (e) {
      const { gaveUp } = failJob(sql, "tag", id, j.attempts + 1, (e as Error).message, { maxAttempts: TAG_JOB_MAX_ATTEMPTS });
      if (gaveUp) audit(sql, "tag_gave_up", id, "system", { error: (e as Error).message });
    }
  }
  return tagged;
}
