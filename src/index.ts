import OAuthProvider, { GrantType, OAuthError } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import type { Env } from "./env";
import { type Caller, localMcpNoAuth, resolveCaller, signInConfigured } from "./auth";
import {
  fetchSkillUrl, fillOwner, intParam, isHttpUrl, isValidTimezone, normalizeSkillSourceUrl, parseRetentionDays,
  parseSkillMarkdown, RETENTION_KEYS, SKILL_STATUSES, validateDateFilter, type SkillStatus,
} from "./helpers";
import { connectInstructions } from "./connect";
import { defaultGuide } from "./guide";
import { buildMcpServer } from "./mcp";
import { handleAuthorize, listConnectedApps, OAUTH_USER_ID } from "./oauth";
import { renderUi } from "./ui";
import type { MemoryVault } from "./vault";
import { WRITE_MODES, type WriteMode } from "./vault/policies";

export { MemoryVault } from "./vault";

const VAULT_NAME = "personal";
function vaultStub(env: Env): DurableObjectStub<MemoryVault> {
  const ns = env.MEMORY_VAULT as any;
  return typeof ns.getByName === "function" ? ns.getByName(VAULT_NAME) : env.MEMORY_VAULT.get(env.MEMORY_VAULT.idFromName(VAULT_NAME));
}

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const httpUrlSchema = z.string().refine((s) => !s.trim() || isHttpUrl(s), "must be an http(s) URL");

const skillBodySchema = z.object({
  slug: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  content: z.string().optional(),
  markdown: z.string().optional(),
  source: z.string().nullable().optional(),
  source_url: httpUrlSchema.nullable().optional(),
  url: z.string().optional(),
  id: z.string().optional(),
  enabled: z.boolean().optional(),
  replace: z.boolean().optional(),
  save: z.boolean().optional(),
  confirmed: z.boolean().optional(),
});

function parseSkillBody(raw: unknown) {
  const parsed = skillBodySchema.safeParse(raw);
  if (parsed.success) return { ok: true as const, data: parsed.data };
  const issue = parsed.error.issues[0];
  const field = issue?.path?.length ? issue.path.join(".") : "body";
  return { ok: false as const, error: `Invalid field "${field}": ${issue?.message ?? "invalid value"}` };
}

/** HTML responses: strict nonce-based CSP, no framing (clickjacking), no referrer leaks, no caching. */
function html(body: string, status = 200, extra?: HeadersInit) {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const withNonce = body.replace("<script>", `<script nonce="${nonce}">`);
  const h = new Headers(extra);
  h.set("content-type", "text/html; charset=utf-8");
  h.set("cache-control", "no-store");
  h.set("x-frame-options", "DENY");
  h.set(
    "content-security-policy",
    `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  );
  h.set("referrer-policy", "no-referrer");
  return new Response(withNonce, { status, headers: h });
}
const SIGN_IN_PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>frank-memory</title><body style="font-family:system-ui;max-width:480px;margin:4rem auto;padding:0 1rem"><h2>frank-memory</h2><p>This vault signs in through Cloudflare Access, and this request didn't carry a valid Access identity. Open the vault at its Access-protected address and sign in there.</p>`;

async function api(
  req: Request,
  url: URL,
  vault: DurableObjectStub<MemoryVault>,
  env: Env,
  caller: Caller,
): Promise<Response> {
  const p = url.pathname.replace(/^\/api/, "");
  const m = req.method;
  const body = async () => (m === "GET" ? {} : ((await req.json().catch(() => ({}))) as any));
  const qp = url.searchParams;
  const isOwnerUi = caller.kind === "owner";
  const apiActor = isOwnerUi ? "ui" : "api:service";
  const apiSourceId = isOwnerUi ? "ui" : `service:${caller.name}`;
  let r: RegExpMatchArray | null;

  if (p === "/health" && m === "GET") {
    const h = await vault.healthStatus();
    return json(h, qp.get("strict") === "1" && !h.ok ? 503 : 200);
  }
  if (p === "/guide/default" && m === "GET") return json({ content: defaultGuide(env.OWNER_NAME) });
  if ((r = p.match(/^\/guide\/versions\/(\d+)$/)) && m === "GET") return json(await vault.getGuideVersion(Number(r[1])));
  if (p === "/guide" && m === "GET") return json({ ...(await vault.getOperatingGuide()), history: await vault.guideHistory(), newer_default: await vault.newerDefaultGuide() });
  if (p === "/guide" && m === "PUT") return json(await vault.updateOperatingGuide(String((await body()).content ?? ""), "ui"));
  if (p === "/settings" && m === "GET") return json(await vault.getSettings());
  if (p === "/settings" && m === "PUT") {
    const b = await body();
    // Atomic pre-validation: reject the entire request (HTTP 400) before applying any partial setting mutation.
    if (b.approval_mode !== undefined && b.approval_mode !== "review" && b.approval_mode !== "auto") {
      return json({ ok: false, error: "mode must be review or auto" }, 400);
    }
    if (b.retention !== undefined) {
      if (!b.retention || typeof b.retention !== "object" || Array.isArray(b.retention)) {
        return json({ ok: false, error: "retention must be an object" }, 400);
      }
      for (const k of RETENTION_KEYS) {
        if (b.retention[k] !== undefined && parseRetentionDays(b.retention[k]) === null) {
          return json({ ok: false, error: `${k} must be a whole number of days from 0 to 3650 (0 = keep forever)` }, 400);
        }
      }
    }
    if (b.project_stale_days !== undefined && parseRetentionDays(b.project_stale_days) === null) {
      return json({ ok: false, error: "project_stale_days must be a whole number of days from 0 to 3650 (0 = disabled)" }, 400);
    }
    if (b.timezone !== undefined) {
      const clear = b.timezone === null || (typeof b.timezone === "string" && !b.timezone.trim());
      if (!clear && !isValidTimezone(b.timezone)) {
        return json({ ok: false, error: "timezone must be a valid IANA timezone (e.g. America/Chicago, UTC) or empty to reset" }, 400);
      }
    }
    if (b.approval_mode !== undefined) {
      const r = await vault.setApprovalMode(String(b.approval_mode), "ui");
      if (!r.ok) return json(r, 400);
    }
    if (b.retention !== undefined) {
      const r = await vault.setRetention(b.retention, "ui");
      if (!r.ok) return json(r, 400);
    }
    if (b.project_stale_days !== undefined) {
      const r = await vault.setProjectStaleDays(b.project_stale_days, "ui");
      if (!r.ok) return json(r, 400);
    }
    if (b.timezone !== undefined) {
      const r = await vault.setTimezone(b.timezone, "ui");
      if (!r.ok) return json(r, 400);
    }
    return json({ ok: true, ...(await vault.getSettings()) });
  }
  if (p === "/doctor" && m === "GET") return json(await vault.doctor());
  if (p === "/doctor/repair" && m === "POST") return json(await vault.repairDoctor(String((await body()).action ?? "") as any, "ui"));
  if (p === "/cleanup" && m === "POST") return json(await vault.cleanup("ui"));
  if (p === "/reindex" && m === "POST") return json(await vault.rebuildIndex({ reembed: qp.get("reembed") === "1" }, "ui"));
  if (p === "/memories" && m === "GET")
    return json(await vault.listMemories(
      {
        type: qp.get("type") || undefined, status: qp.get("status") || undefined, batch_id: qp.get("batch_id") || undefined,
        q: qp.get("q") || undefined, area: qp.get("area") || undefined, tag: qp.get("tag") || undefined,
        conflicts: qp.get("conflicts") === "1" || undefined, stale: qp.get("stale") === "1" || undefined,
        flagged: qp.get("flagged") === "1" || undefined,
      },
      intParam(qp.get("limit"), 100, 1, 500), intParam(qp.get("offset"), 0, 0, 1_000_000)));
  if (p === "/memories" && m === "POST") {
    const b = await body();
    // Strip untrusted internal privilege/identity overrides from request body; require strict boolean owner_requested.
    const { content, type, source, status, supersedes, source_date, area } = b;
    const owner_requested = typeof b.owner_requested === "boolean" ? b.owner_requested : undefined;
    return json(await vault.remember({
      content, type, source, status, supersedes, source_date, area, owner_requested,
      actor: apiActor, sourceIdentity: apiSourceId, isOwnerUi, skipQualityGate: true,
    }));
  }
  if (p === "/sessions" && m === "GET") return json(await vault.listSessions(intParam(qp.get("limit"), 50, 1, 200)));
  if (p === "/sessions" && m === "POST") {
    const b = await body();
    return json(await vault.logSession({ content: String(b.content ?? ""), source: typeof b.source === "string" ? b.source : undefined, actor: apiActor }));
  }
  if (p === "/staged" && m === "GET") return json(await vault.listStaged(intParam(qp.get("limit"), 50, 1, 200)));
  if ((r = p.match(/^\/staged\/([\w-]+)\/promote$/)) && m === "POST") return json(await vault.promoteStagedCandidate(r[1], "ui"));
  if (p === "/recall" && m === "GET") {
    const rawAfter = qp.has("after") ? qp.get("after") : undefined;
    const rawBefore = qp.has("before") ? qp.get("before") : undefined;
    const df = validateDateFilter(rawAfter, rawBefore);
    if (!df.ok) return json({ ok: false, error: df.error }, 400);
    return json(await vault.recall({
      query: qp.get("q") ?? "",
      limit: intParam(qp.get("limit"), 20, 1, 50),
      type: qp.get("type") || undefined,
      status: qp.get("status") || undefined,
      area: qp.get("area") || undefined,
      after: df.after,
      before: df.before,
      complete: qp.get("complete") === "1",
      explain: qp.get("explain") === "1",
    }));
  }
  if ((r = p.match(/^\/memories\/([\w-]+)$/))) {
    if (m === "PATCH") return json(await vault.updateMemory(r[1], await body(), apiActor, { sourceIdentity: apiSourceId }));
    if (m === "DELETE") return json(await vault.deleteMemory(r[1], "ui"));
  }
  if ((r = p.match(/^\/memories\/([\w-]+)\/history$/)) && m === "GET") return json(await vault.getHistory(r[1]));
  if ((r = p.match(/^\/memories\/([\w-]+)\/touch$/)) && m === "POST") return json(await vault.touchMemory(r[1], "ui"));
  if ((r = p.match(/^\/memories\/([\w-]+)\/evergreen$/)) && m === "POST") return json(await vault.setEvergreen(r[1], Boolean((await body()).evergreen), "ui"));
  if ((r = p.match(/^\/memories\/([\w-]+)\/archive$/)) && m === "POST") return json(await vault.archiveMemory(r[1], "ui"));
  if ((r = p.match(/^\/memories\/([\w-]+)\/outcome$/)) && m === "POST") {
    const b = await body();
    return json(await vault.reportOutcome(r[1], String(b.signal ?? "") as any, { reason: typeof b.reason === "string" ? b.reason : undefined, actor: "ui" }));
  }
  if ((r = p.match(/^\/memories\/([\w-]+)\/conflict$/)) && m === "POST") return json(await vault.resolveConflict(r[1], String((await body()).action ?? "") as any, "ui"));
  if ((r = p.match(/^\/memories\/([\w-]+)\/(approve|reject|forget)$/)) && m === "POST") {
    if (r[2] === "approve") return json(await vault.approve(r[1], "ui", { supersedeSimilar: qp.get("supersede_similar") === "1" }));
    if (r[2] === "reject") return json(await vault.reject(r[1], "ui"));
    return json(await vault.forget({ id: r[1], actor: "ui" }));
  }
  if ((r = p.match(/^\/memories\/([\w-]+)\/area$/)) && m === "POST") {
    const area = (await body()).area;
    return json(await vault.setMemoryArea(r[1], typeof area === "string" ? area : null, "ui"));
  }
  if (p === "/areas" && m === "GET")
    return json({ areas: await vault.listAreas(), removed: await vault.removedAreas(), runs: await vault.areaRuns() });
  if (p === "/areas" && m === "POST") {
    const b = await body();
    const res = await vault.createArea({
      name: String(b.name ?? ""),
      description: typeof b.description === "string" ? b.description : undefined,
      private: Boolean(b.private),
    }, "ui");
    return json(res, res.ok ? 200 : 400);
  }
  if ((r = p.match(/^\/areas\/([\w-]+)$/)) && m === "PATCH") {
    const b = await body();
    const hasPriv = typeof b.private === "boolean";
    const hasDesc = typeof b.description === "string";
    if (!hasPriv && !hasDesc) return json({ ok: false, error: "provide private (boolean) or description (string)" }, 400);
    let last: { ok: boolean; error?: string } & Record<string, unknown> = { ok: true };
    if (hasPriv) {
      const res = await vault.setAreaPrivate(r[1], b.private, "ui");
      if (!res.ok) return json(res, 400);
      last = { ...last, ...res };
    }
    if (hasDesc) {
      const res = await vault.setAreaDescription(r[1], b.description, "ui");
      if (!res.ok) return json(res, 400);
      last = { ...last, ...res };
    }
    return json(last);
  }
  if ((r = p.match(/^\/areas\/([\w-]+)\/summarize$/)) && m === "POST") return json(await vault.refreshAreaSummary(r[1], "ui"));
  if ((r = p.match(/^\/areas\/([\w-]+)\/merge$/)) && m === "POST") return json(await vault.mergeArea(r[1], String((await body()).into ?? ""), "ui"));
  if ((r = p.match(/^\/areas\/([\w-]+)\/unblock$/)) && m === "POST") return json(await vault.unblockArea(r[1], "ui"));
  if ((r = p.match(/^\/areas\/([\w-]+)$/)) && m === "DELETE") return json(await vault.removeArea(r[1], "ui"));
  if (p === "/areas/undo-run" && m === "POST") return json(await vault.undoAreaRun(String((await body()).run ?? ""), "ui"));
  if (p === "/merges" && m === "GET") return json(await vault.listMerges());
  if (p === "/merges/undo" && m === "POST") return json(await vault.undoMerge(Number((await body()).id), "ui"));
  if (p === "/bulk" && m === "POST") {
    const b = await body();
    return json(await vault.bulkRemember({ items: Array.isArray(b.items) ? b.items : undefined, text: b.text, source: b.source ?? "ui paste", actor: "ui" }));
  }
  if (p === "/oauth/grants" && m === "GET") return json(await connectedApps(env, vault));
  if ((r = p.match(/^\/oauth\/grants\/([^/]+)\/policy$/)) && m === "PUT") {
    const grantId = decodeURIComponent(r[1]);
    const b = await body();
    const patch = {
      ...(b.display_name !== undefined ? { display_name: b.display_name === null ? null : String(b.display_name) } : {}),
      ...(b.write_mode !== undefined ? { write_mode: String(b.write_mode) as WriteMode } : {}),
      ...(Array.isArray(b.allowed_private_areas) ? { allowed_private_areas: b.allowed_private_areas.map(String) } : {}),
      ...(Array.isArray(b.denied_areas) ? { denied_areas: b.denied_areas.map(String) } : {}),
      ...(Array.isArray(b.denied_skills) ? { denied_skills: b.denied_skills.map(String) } : {}),
    };
    const app = ((await listConnectedApps(env)) as any[]).find((g) => g.grant_id === grantId);
    const defaults = app
      ? { displayName: (app.initial_display_name as string | null) ?? null, writeMode: app.initial_write_mode as WriteMode | undefined }
      : undefined;
    const res = await vault.upsertGrantPolicy(grantId, patch, "ui", defaults);
    return json(res, res.ok ? 200 : 400);
  }
  if ((r = p.match(/^\/oauth\/grants\/([^/]+)$/)) && m === "DELETE") {
    const grantId = decodeURIComponent(r[1]);
    const app = ((await listConnectedApps(env)) as any[]).find((g) => g.grant_id === grantId);
    // Record first: from here on /mcp and refresh refuse this grant, even if KV is slow or a refresh writes it back.
    await vault.recordRevokedGrants([{ grant_id: grantId, client_id: app?.client_id }]);
    await vault.deleteGrantPolicy(grantId);
    await env.OAUTH_PROVIDER.revokeGrant(grantId, OAUTH_USER_ID);
    // Also remove the dynamically registered client so its client_id can't be reused silently.
    if (qp.get("delete_client") === "1" && app) {
      await vault.recordRevokedClient(app.client_id);
      await env.OAUTH_PROVIDER.deleteClient(app.client_id);
    }
    await vault.logAudit("oauth_revoke", "ui", { client_id: app?.client_id, client_name: app?.client_name, deleted_client: qp.get("delete_client") === "1" });
    return json({ ok: true });
  }
  if (p === "/oauth/clients" && m === "GET") {
    const res = await env.OAUTH_PROVIDER.listClients({ limit: 100 });
    return json(res.items.map((c) => ({ client_id: c.clientId, client_name: c.clientName, redirect_uris: c.redirectUris, registered_at: c.registrationDate ? new Date(c.registrationDate * 1000).toISOString() : null })));
  }
  if ((r = p.match(/^\/oauth\/clients\/([^/]+)$/)) && m === "DELETE") {
    const id = decodeURIComponent(r[1]);
    // Deleting a client also cuts off every grant it holds (including a client-level tombstone against pagination races).
    await vault.recordRevokedClient(id);
    const grants = ((await listConnectedApps(env)) as any[]).filter((g) => g.client_id === id);
    await vault.recordRevokedGrants(grants.map((g) => ({ grant_id: g.grant_id, client_id: id })));
    for (const g of grants) {
      await vault.deleteGrantPolicy(g.grant_id);
      await env.OAUTH_PROVIDER.revokeGrant(g.grant_id, OAUTH_USER_ID);
    }
    await env.OAUTH_PROVIDER.deleteClient(id);
    await vault.logAudit("oauth_delete_client", "ui", { client_id: id });
    return json({ ok: true });
  }
  if (p === "/batches" && m === "GET") return json(await vault.listBatches());
  if ((r = p.match(/^\/batches\/([\w-]+)\/undo$/)) && m === "POST") return json(await vault.undoBatch(r[1], "ui"));
  // Skills (owner-managed playbooks + agent-proposed skills awaiting Inbox review)
  if (p === "/skills" && m === "GET") {
    const st = qp.get("status");
    const status = st && (SKILL_STATUSES as readonly string[]).includes(st) ? (st as SkillStatus) : undefined;
    return json(await vault.listSkills({ status, enabledOnly: qp.get("enabled") === "1" }));
  }
  if (p === "/skills" && m === "POST") {
    const parsedBody = parseSkillBody(await body());
    if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, 400);
    const b = parsedBody.data;
    const parsed = b.markdown?.trim() ? parseSkillMarkdown(b.markdown, b.slug) : null;
    const res = await vault.createSkill({
      slug: b.slug?.trim() ? b.slug : (parsed?.slug ?? b.slug),
      name: b.name?.trim() ? b.name : (parsed?.name ?? b.name),
      description: b.description?.trim() ? b.description : (parsed?.description ?? ""),
      content: parsed ? parsed.content : (b.content ?? ""),
      enabled: b.enabled, source_url: b.source_url ?? null, source: b.source ?? "dashboard", replace: b.replace,
    }, "ui");
    return json(res, res.ok ? 200 : 400);
  }
  if (p === "/skills/import-url" && m === "POST") {
    const parsedBody = parseSkillBody(await body());
    if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, 400);
    const b = parsedBody.data;
    const allowedHosts = (env.SKILL_URL_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const norm = normalizeSkillSourceUrl(b.url ?? "", { allowedHosts });
    if ("error" in norm) return json({ ok: false, error: norm.error }, 400);
    const fetched = await fetchSkillUrl(norm.fetchUrl, { allowedHosts });
    if (!fetched.ok) return json({ ok: false, error: fetched.error }, fetched.status);
    const parsed = parseSkillMarkdown(fetched.text, norm.fallbackSlug ?? undefined);
    if (!parsed.content) return json({ ok: false, error: "Fetched file was empty" }, 400);
    // Re-fetch of an existing skill requires explicit owner confirmation after reviewing the preview,
    // so an app-supplied source_url cannot silently overwrite an active trusted skill on one click.
    if (b.save && b.id) {
      if (!b.confirmed) {
        return json({ ok: false, error: "Re-fetching an existing skill requires preview and explicit confirmation before saving." }, 400);
      }
      const cur = await vault.getSkill(b.id);
      if (!cur) return json({ ok: false, error: "skill not found" }, 404);
      const updated = await vault.updateSkill(cur.id, {
        name: parsed.name || cur.name,
        description: parsed.description || cur.description,
        content: parsed.content,
        source_url: norm.sourceUrl,
      }, "ui");
      return json(updated, updated.ok ? 200 : 400);
    }
    if (b.save) {
      const saved = await vault.createSkill({
        slug: parsed.slug ?? norm.fallbackSlug ?? undefined,
        name: parsed.name || (parsed.slug ?? norm.fallbackSlug ?? "Imported Skill"),
        description: parsed.description || `Imported from ${norm.sourceUrl}`,
        content: parsed.content,
        source_url: norm.sourceUrl,
        source: "url-import",
        replace: b.replace,
      }, "ui");
      return json(saved, saved.ok ? 200 : 400);
    }
    return json({ ok: true, parsed: { ...parsed, source_url: norm.sourceUrl } });
  }
  if ((r = p.match(/^\/skills\/([\w-]+)$/)) && m === "PATCH") {
    const parsedBody = parseSkillBody(await body());
    if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, 400);
    const { slug, name, description, content, enabled, source_url } = parsedBody.data;
    const res = await vault.updateSkill(r[1], { slug, name, description, content, enabled, source_url }, "ui");
    return json(res, res.ok ? 200 : 400);
  }
  if ((r = p.match(/^\/skills\/([\w-]+)\/approve$/)) && m === "POST") {
    const parsedBody = parseSkillBody(await body());
    if (!parsedBody.ok) return json({ ok: false, error: parsedBody.error }, 400);
    const { slug, name, description, content } = parsedBody.data;
    const res = await vault.approveSkill(r[1], { slug, name, description, content }, "ui");
    return json(res, res.ok ? 200 : 400);
  }
  if ((r = p.match(/^\/skills\/([\w-]+)\/reject$/)) && m === "POST") {
    const res = await vault.rejectSkill(r[1], "ui");
    return json(res, res.ok ? 200 : 400);
  }
  if ((r = p.match(/^\/skills\/([\w-]+)$/)) && m === "DELETE") {
    const res = await vault.deleteSkill(r[1], "ui");
    return json(res, res.ok ? 200 : 404);
  }
  if (p === "/exclusions" && m === "GET") return json(await vault.listExclusions());
  if ((r = p.match(/^\/exclusions\/([\w-]+)$/)) && m === "DELETE") return json(await vault.deleteExclusion(r[1], "ui"));
  if (p === "/audit" && m === "GET") return json(await vault.recentAudit(intParam(qp.get("limit"), 50, 1, 500)));
  // Full backup/restore (all state, ids and history), unlike /export which is for reading.
  if (p === "/backup" && m === "GET") {
    const backup = await vault.backup({ embeddings: qp.get("embeddings") !== "0" });
    return new Response(JSON.stringify(backup), {
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="frank-memory-backup-${backup.exported_at.slice(0, 10)}.json"`,
      },
    });
  }
  if (p === "/restore" && m === "POST") return json(await vault.restore(await body(), { replace: qp.get("replace") === "1" }, "ui"));
  if (p === "/export" && m === "GET") {
    const fmt = qp.get("format") === "json" ? "json" : "md";
    return new Response(await vault.export(fmt), {
      headers: {
        "content-type": fmt === "json" ? "application/json" : "text/markdown; charset=utf-8",
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="frank-memory-${new Date().toISOString().slice(0, 10)}.${fmt}"`,
      },
    });
  }
  // Agent Relay (owner / service-token; Access-protected). Private areas are visible here.
  const ownerRelay = {
    actor: apiActor,
    isOwner: true,
    writeMode: "default" as const,
    ownerName: env.OWNER_NAME ?? null,
  };
  if (p === "/handoffs" && m === "GET") {
    const listed = await vault.listHandoffs({
      status: qp.get("status") || undefined,
      area: qp.get("area") || undefined,
      ...(qp.has("limit") ? { limit: intParam(qp.get("limit"), 20, 1, 50) } : {}),
    }, ownerRelay);
    return json(listed, listed.ok === false ? 400 : 200);
  }
  if (p === "/handoffs" && m === "POST") {
    const b = await body();
    const created = await vault.createHandoff({
      title: b.title, body: b.body, area: b.area, to_app: b.to_app,
      memory_ids: b.memory_ids, skill_slugs: b.skill_slugs, ttl_days: b.ttl_days,
    }, ownerRelay);
    return json(created, created.ok ? 200 : 400);
  }
  if ((r = p.match(/^\/handoffs\/([\w-]+)\/(approve|cancel|release|claim|complete)$/)) && m === "POST") {
    if (r[2] === "approve") {
      const res = await vault.approveHandoff(r[1], ownerRelay);
      return json(res, res.ok ? 200 : 404);
    }
    if (r[2] === "cancel") {
      const res = await vault.cancelHandoff(r[1], ownerRelay);
      return json(res, res.ok ? 200 : 404);
    }
    if (r[2] === "claim") {
      const res = await vault.claimHandoff(r[1], ownerRelay);
      return json(res, res.ok ? 200 : 404);
    }
    if (r[2] === "complete") {
      const b = await body();
      const res = await vault.completeHandoff(
        { id: r[1], claim_token: b.claim_token, result: b.result, memories: b.memories },
        ownerRelay,
        { ownerOverride: true },
      );
      const missing = res.error === "not available" || res.error === "not found";
      return json(res, res.ok ? 200 : missing ? 404 : 400);
    }
    const res = await vault.releaseHandoff({ id: r[1] }, ownerRelay, { ownerOverride: true });
    return json(res, res.ok ? 200 : 404);
  }
  if ((r = p.match(/^\/handoffs\/([\w-]+)$/)) && m === "DELETE") {
    const res = await vault.deleteHandoff(r[1], ownerRelay);
    return json(res, res.ok ? 200 : 404);
  }
  return json({ error: "not found" }, 404);
}

/** Props attached to authenticated /mcp requests (set from the approved OAuth grant). */
interface McpProps { clientId?: string; clientName?: string; displayName?: string | null; writeMode?: WriteMode }

/**
 * Connected apps, minus revoked grants, enriched with per-grant policies. A refresh that raced a revoke can write
 * a grant back into KV; such a grant can't be used (see mcpApiHandler), and is revoked again here so it disappears.
 */
async function connectedApps(env: Env, vault: DurableObjectStub<MemoryVault>) {
  const [revokedList, rawApps, policies] = await Promise.all([
    vault.revokedGrantIds(),
    listConnectedApps(env) as Promise<{ grant_id: string; initial_display_name?: string | null; initial_write_mode?: WriteMode }[]>,
    vault.listGrantPolicies(),
  ]);
  const revoked = new Set(revokedList);
  const byGrant = new Map(policies.map((p) => [p.grant_id, p]));
  for (const a of rawApps.filter((a) => revoked.has(a.grant_id))) await env.OAUTH_PROVIDER.revokeGrant(a.grant_id, OAUTH_USER_ID);
  return rawApps.filter((a) => !revoked.has(a.grant_id)).map((a) => {
    const p = byGrant.get(a.grant_id);
    const fallbackMode = a.initial_write_mode && (WRITE_MODES as readonly string[]).includes(a.initial_write_mode) ? a.initial_write_mode : "default";
    return {
      ...a,
      display_name: p ? p.display_name : (a.initial_display_name ?? null),
      write_mode: p ? p.write_mode : fallbackMode,
      allowed_private_areas: p?.allowed_private_areas ?? [],
      denied_areas: p?.denied_areas ?? [],
      denied_skills: p?.denied_skills ?? [],
    };
  });
}

/** Read-only list of effective display names for active connected apps (used for Relay targeting hints). */
async function connectedAppNames(env: Env, vault: DurableObjectStub<MemoryVault>): Promise<string[]> {
  const [revokedList, rawApps, policies] = await Promise.all([
    vault.revokedGrantIds(),
    listConnectedApps(env) as Promise<{ grant_id: string; client_name?: string; initial_display_name?: string | null }[]>,
    vault.listGrantPolicies(),
  ]);
  const revoked = new Set(revokedList);
  const byGrant = new Map(policies.map((p) => [p.grant_id, p]));
  const names = new Set<string>();
  for (const a of rawApps) {
    if (revoked.has(a.grant_id)) continue;
    const p = byGrant.get(a.grant_id);
    const effective = ((p ? p.display_name : a.initial_display_name) || a.client_name || "").trim();
    if (effective) names.add(effective);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Grant id from an access token issued by the provider ("userId:grantId:secret"). */
function grantIdOf(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const parts = h.replace(/^bearer\s+/i, "").split(":");
  return parts.length === 3 && parts[1] ? parts[1] : null;
}

const revokedResponse = () => new Response(
  JSON.stringify({ error: "invalid_token", error_description: "This app's access was revoked. Connect it again to continue." }),
  { status: 401, headers: { "content-type": "application/json", "www-authenticate": 'Bearer error="invalid_token"' } },
);

/** /mcp: only reached after the OAuth provider validated an access token. */
const mcpApiHandler = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = ((ctx as any).props ?? {}) as McpProps;
    const vault = vaultStub(env);
    // KV is eventually consistent and a refresh can race a revoke, so check the vault's own revoked list.
    const grantId = grantIdOf(req);
    if (!grantId) return revokedResponse();
    const [revoked, skills, policy] = await Promise.all([
      vault.isGrantRevoked(grantId, props.clientId),
      vault.listActiveSkillSummaries(),
      vault.resolveEffectivePolicy(grantId, { displayName: props.displayName, writeMode: props.writeMode }),
    ]);
    if (revoked) return revokedResponse();
    const allowedHostnames = mcpAllowedHostnames(env);
    const client = policy.displayName || props.clientName;
    const listAppNames = policy.writeMode === "default" ? () => connectedAppNames(env, vault) : undefined;
    return createMcpHandler(() => buildMcpServer(vault, { client, clientId: props.clientId, grantId, ownerName: env.OWNER_NAME, skills, policy, listAppNames }), {
      route: "/mcp",
      ...(allowedHostnames?.length ? { allowedHostnames } : {}),
    })(req, env, ctx);
  },
};

/** Everything else: UI, /api/*, /authorize (Access: owner or service-token script), and public /health, /connect, metadata. */
const appHandler = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true });
    if (url.pathname === "/connect" && req.method === "GET")
      return new Response(connectInstructions(publicBase(env, req), env.OWNER_NAME), {
        headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
      });
    // RFC 9728 puts metadata at /.well-known/oauth-protected-resource/mcp (served by the provider).
    // Some clients probe the root form too, so serve the same document there.
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      const base = publicBase(env, req);
      return new Response(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"], resource_name: resourceName(env) }),
        { headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
    }
    if (!signInConfigured(req, env))
      return json({ error: "Cloudflare Access is not configured: set ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_ALLOWED_EMAILS (or DEV_OWNER_EMAIL for local dev)" }, 503);

    const caller = await resolveCaller(req, env);
    const owner = caller?.kind === "owner" ? caller.name : null;
    const audit = (action: string, actor: string, details: unknown) => vaultStub(env).logAudit(action, actor, details);

    // Approving an app needs a person; a service token can't.
    if (url.pathname === "/authorize") {
      return handleAuthorize(req, env, {
        signedInAs: owner,
        audit,
        consumeConsent: (h) => vaultStub(env).consumeConsentHandle(h),
      });
    }

    if (!caller) {
      if (url.pathname === "/" && req.method === "GET") return html(SIGN_IN_PAGE, 401);
      return json({ error: "unauthorized" }, 401);
    }

    const vault = vaultStub(env);
    if (url.pathname.startsWith("/api/")) {
      // CSRF hardening for browser callers: same-origin only for state-changing calls; browsers must send Origin.
      const origin = req.headers.get("origin");
      if (req.method !== "GET" && caller.kind === "owner" && origin !== url.origin) return json({ error: "bad origin" }, 403);
      return api(req, url, vault, env, caller);
    }
    if (url.pathname === "/" && req.method === "GET") {
      if (caller.kind !== "owner") return json({ error: "the dashboard is for signed-in people, not service tokens" }, 403);
      return html(renderUi());
    }
    return json({ error: "not found" }, 404);
  },
};

const resourceName = (env: Env) => fillOwner("frank-memory ({owner's} memory vault)", env.OWNER_NAME);

/** Canonical origin: PUBLIC_URL when set, else the origin this request arrived on. */
function publicBase(env: Env, req: Request): string {
  return (env.PUBLIC_URL?.trim() || new URL(req.url).origin).replace(/\/+$/, "");
}
/** Hostnames /mcp accepts: PUBLIC_URL's host plus MCP_ALLOWED_HOSTNAMES; undefined keeps the SDK default (localhost, workers.dev). */
function mcpAllowedHostnames(env: Env): string[] | undefined {
  const list = (env.MCP_ALLOWED_HOSTNAMES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (env.PUBLIC_URL?.trim()) list.unshift(new URL(env.PUBLIC_URL.trim()).hostname);
  return list.length ? [...new Set(list)] : undefined;
}

const providers = new Map<string, OAuthProvider<Env>>();
function getProvider(env: Env, req: Request): OAuthProvider<Env> {
  const base = publicBase(env, req);
  const cached = providers.get(base);
  if (cached) return cached;
  const provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler as any,
    defaultHandler: appHandler as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    // Client ID Metadata Documents (URL client_ids), used by Codex and newer MCP clients; DCR stays available.
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 60 * 60, // 1h
    refreshTokenTTL: 60 * 60 * 24 * 90, // 90d
    resourceMetadata: { resource: `${base}/mcp`, resource_name: resourceName(env) },
    // A revoked app or deleted client can't refresh its way back in (invalid_grant also makes the library revoke the grant again).
    tokenExchangeCallback: async ({ grantType, grantId, clientId, env }) => {
      if (grantType === GrantType.REFRESH_TOKEN && (await vaultStub(env as Env).isGrantRevoked(grantId, clientId)))
        throw new OAuthError("invalid_grant", { description: "This app's access was revoked." });
    },
  });
  providers.set(base, provider);
  return provider;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(req.url).pathname === "/mcp" && localMcpNoAuth(req, env)) {
      const vault = vaultStub(env);
      const skills = await vault.listActiveSkillSummaries();
      const allowedHostnames = mcpAllowedHostnames(env);
      return createMcpHandler(() => buildMcpServer(vault, { client: "local-dev", clientId: "local-dev", ownerName: env.OWNER_NAME, skills }), {
        route: "/mcp",
        ...(allowedHostnames?.length ? { allowedHostnames } : {}),
      })(req, env, ctx);
    }
    return getProvider(env, req).fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
