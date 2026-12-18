// Per-grant OAuth policies (custom display names, write modes, private-area allowlists, area/skill filters).
import { normalizeArea, normalizeSkillSlug } from "../helpers";
import { audit, now } from "./types";

export const WRITE_MODES = ["default", "propose_only", "read_only"] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

export interface GrantPolicy {
  grant_id: string;
  display_name: string | null;
  write_mode: WriteMode;
  allowed_private_areas: string[];
  denied_areas: string[];
  denied_skills: string[];
  updated_at: string;
}

export interface EffectivePolicy {
  displayName: string | null;
  writeMode: WriteMode;
  /** Exact area names (and optionally "general") hidden from this caller across all reads and writes. */
  excludedAreas: string[];
  /** Exact skill slugs hidden from this caller across tools, prompts, guide, and Skills over MCP. */
  deniedSkills: string[];
}

export interface GrantPolicyPatch {
  display_name?: string | null;
  write_mode?: WriteMode;
  allowed_private_areas?: string[];
  denied_areas?: string[];
  denied_skills?: string[];
}

const MAX_DISPLAY_NAME_LEN = 80;

function parseList(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function hydratePolicy(r: Record<string, unknown> | undefined): GrantPolicy | null {
  if (!r) return null;
  const wm = r.write_mode as string;
  return {
    grant_id: r.grant_id as string,
    display_name: (r.display_name as string | null) ?? null,
    write_mode: (WRITE_MODES as readonly string[]).includes(wm) ? (wm as WriteMode) : "default",
    allowed_private_areas: parseList(r.allowed_private_areas),
    denied_areas: parseList(r.denied_areas),
    denied_skills: parseList(r.denied_skills),
    updated_at: r.updated_at as string,
  };
}

function cleanAreaList(items: string[] | undefined, allowGeneral = false): string[] {
  if (!Array.isArray(items)) return [];
  const out = new Set<string>();
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim().toLowerCase();
    if (allowGeneral && trimmed === "general") { out.add("general"); continue; }
    const norm = normalizeArea(trimmed);
    if (norm) out.add(norm);
  }
  return [...out].sort();
}

function cleanSkillList(items: string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const out = new Set<string>();
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const norm = normalizeSkillSlug(raw);
    if (norm) out.add(norm);
  }
  return [...out].sort();
}

export function getGrantPolicy(sql: SqlStorage, grantId: string): GrantPolicy | null {
  const row = sql.exec(
    `SELECT grant_id, display_name, write_mode, allowed_private_areas, denied_areas, denied_skills, updated_at
     FROM grant_policies WHERE grant_id = ?`,
    grantId,
  ).toArray()[0];
  return hydratePolicy(row);
}

export function listGrantPolicies(sql: SqlStorage): GrantPolicy[] {
  return sql.exec(
    `SELECT grant_id, display_name, write_mode, allowed_private_areas, denied_areas, denied_skills, updated_at
     FROM grant_policies ORDER BY updated_at DESC`,
  ).toArray().map((r) => hydratePolicy(r)!);
}

export function upsertGrantPolicy(
  sql: SqlStorage,
  grantId: string,
  patch: GrantPolicyPatch,
  actor = "ui",
  defaults?: { displayName?: string | null; writeMode?: WriteMode },
): { ok: true; policy: GrantPolicy } | { ok: false; error: string } {
  const id = grantId.trim();
  if (!id) return { ok: false, error: "grant_id is required" };
  const cur = getGrantPolicy(sql, id);

  let displayName = cur ? cur.display_name : (defaults?.displayName ?? null);
  if (patch.display_name !== undefined) {
    const cleaned = patch.display_name === null ? "" : String(patch.display_name).trim();
    if (cleaned.length > MAX_DISPLAY_NAME_LEN) {
      return { ok: false, error: `display_name exceeds ${MAX_DISPLAY_NAME_LEN} characters` };
    }
    displayName = cleaned || null;
  }

  const fallbackMode: WriteMode = defaults?.writeMode && (WRITE_MODES as readonly string[]).includes(defaults.writeMode)
    ? defaults.writeMode
    : "default";
  let writeMode: WriteMode = cur ? cur.write_mode : fallbackMode;
  if (patch.write_mode !== undefined) {
    if (!(WRITE_MODES as readonly string[]).includes(patch.write_mode)) {
      return { ok: false, error: `write_mode must be one of: ${WRITE_MODES.join(", ")}` };
    }
    writeMode = patch.write_mode;
  }

  const allowedPrivate = patch.allowed_private_areas !== undefined
    ? cleanAreaList(patch.allowed_private_areas, false)
    : (cur?.allowed_private_areas ?? []);
  const deniedAreas = patch.denied_areas !== undefined
    ? cleanAreaList(patch.denied_areas, true)
    : (cur?.denied_areas ?? []);
  const deniedSkills = patch.denied_skills !== undefined
    ? cleanSkillList(patch.denied_skills)
    : (cur?.denied_skills ?? []);

  const t = now();
  sql.exec(
    `INSERT INTO grant_policies(grant_id, display_name, write_mode, allowed_private_areas, denied_areas, denied_skills, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(grant_id) DO UPDATE SET
       display_name = excluded.display_name,
       write_mode = excluded.write_mode,
       allowed_private_areas = excluded.allowed_private_areas,
       denied_areas = excluded.denied_areas,
       denied_skills = excluded.denied_skills,
       updated_at = excluded.updated_at`,
    id, displayName, writeMode, JSON.stringify(allowedPrivate), JSON.stringify(deniedAreas), JSON.stringify(deniedSkills), t,
  );
  audit(sql, "oauth_policy", null, actor, {
    grant_id: id,
    display_name: displayName,
    write_mode: writeMode,
    allowed_private_areas: allowedPrivate,
    denied_areas: deniedAreas,
    denied_skills: deniedSkills,
  });
  return { ok: true, policy: getGrantPolicy(sql, id)! };
}

export function deleteGrantPolicy(sql: SqlStorage, grantId: string) {
  sql.exec(`DELETE FROM grant_policies WHERE grant_id = ?`, grantId);
}

export function privateAreaNames(sql: SqlStorage): string[] {
  return sql.exec(`SELECT name FROM areas WHERE private = 1 ORDER BY name`).toArray().map((r) => r.name as string);
}

/**
 * Compute the effective runtime policy for an authenticated OAuth grant.
 * Private areas are default-deny: any area with `private = 1` is excluded unless explicitly
 * listed in this grant's `allowed_private_areas`.
 */
export function resolveEffectivePolicy(
  sql: SqlStorage,
  grantId: string,
  defaults?: { displayName?: string | null; writeMode?: WriteMode },
): EffectivePolicy {
  const policy = getGrantPolicy(sql, grantId);
  const priv = privateAreaNames(sql);
  const allowedPrivate = new Set(policy?.allowed_private_areas ?? []);
  const excluded = new Set<string>(policy?.denied_areas ?? []);
  for (const name of priv) {
    if (!allowedPrivate.has(name)) excluded.add(name);
  }
  const fallbackMode = defaults?.writeMode && (WRITE_MODES as readonly string[]).includes(defaults.writeMode)
    ? defaults.writeMode
    : "default";
  return {
    displayName: policy ? policy.display_name : (defaults?.displayName ?? null),
    writeMode: policy ? policy.write_mode : fallbackMode,
    excludedAreas: [...excluded].sort(),
    deniedSkills: policy?.denied_skills ?? [],
  };
}

/** Keep grant_policies area references in sync when an area is renamed or merged. */
export function renameAreaInPolicies(
  sql: SqlStorage,
  from: string,
  into: string,
  opts: { isMerge?: boolean; intoPrivate?: boolean } = {},
) {
  for (const p of listGrantPolicies(sql)) {
    // On a merge into an existing private area, never expand allowed_private_areas to grant access to `into`
    // for apps that only had access to `from`. On a pure rename, carry the allowlist entry over.
    const allowed = opts.isMerge && opts.intoPrivate
      ? p.allowed_private_areas.filter((a) => a !== from)
      : p.allowed_private_areas.map((a) => (a === from ? into : a));
    const denied = p.denied_areas.map((a) => (a === from ? into : a));
    const nextAllowed = [...new Set(allowed)].sort();
    const nextDenied = [...new Set(denied)].sort();
    if (
      JSON.stringify(nextAllowed) !== JSON.stringify(p.allowed_private_areas) ||
      JSON.stringify(nextDenied) !== JSON.stringify(p.denied_areas)
    ) {
      sql.exec(
        `UPDATE grant_policies SET allowed_private_areas = ?, denied_areas = ?, updated_at = ? WHERE grant_id = ?`,
        JSON.stringify(nextAllowed), JSON.stringify(nextDenied), now(), p.grant_id,
      );
    }
  }
}

/** Keep grant_policies denied_skills references in sync when a skill slug is renamed. */
export function renameSkillInPolicies(sql: SqlStorage, fromSlug: string, intoSlug: string) {
  if (fromSlug === intoSlug) return;
  for (const p of listGrantPolicies(sql)) {
    if (!p.denied_skills.includes(fromSlug)) continue;
    const nextDenied = [...new Set(p.denied_skills.map((s) => (s === fromSlug ? intoSlug : s)))].sort();
    sql.exec(
      `UPDATE grant_policies SET denied_skills = ?, updated_at = ? WHERE grant_id = ?`,
      JSON.stringify(nextDenied), now(), p.grant_id,
    );
  }
}

/** Clean up grant_policies area references when an area is removed. */
export function removeAreaFromPolicies(sql: SqlStorage, name: string) {
  for (const p of listGrantPolicies(sql)) {
    const nextAllowed = p.allowed_private_areas.filter((a) => a !== name);
    const nextDenied = p.denied_areas.filter((a) => a !== name);
    if (nextAllowed.length !== p.allowed_private_areas.length || nextDenied.length !== p.denied_areas.length) {
      sql.exec(
        `UPDATE grant_policies SET allowed_private_areas = ?, denied_areas = ?, updated_at = ? WHERE grant_id = ?`,
        JSON.stringify(nextAllowed), JSON.stringify(nextDenied), now(), p.grant_id,
      );
    }
  }
}
