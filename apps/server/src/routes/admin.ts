import { readFile } from "node:fs/promises"
import { generateX25519Identity, identityToRecipient } from "age-encryption"
import { and, desc, eq, isNull, lt, ne } from "drizzle-orm"
import { type Context, Hono } from "hono"
import { z } from "zod"
import { type Ctx, changed } from "../context.ts"
import { apiTokens, auditLog, session, user } from "../db/schema.ts"
import {
  forbiddenAnswer,
  ownerMayRequestAccess,
  ownerMayUseAgents,
  requireUser,
  roleMayRequestAccess,
} from "../http/middleware.ts"
import { fromOwnPage } from "../http/origin.ts"
import { actorName, type Env } from "../http/types.ts"
import { newToken, sha256 } from "../lib/crypto.ts"
import { issuerOf, issuerProblem } from "../oauth/agents.ts"
import { gateShared } from "../oauth/gate.ts"
import { revokeAccessOfToken } from "../services/access.ts"
import {
  compactStatus,
  DatabaseMaintenanceError,
  databaseSizes,
  freeSpace,
  startCompact,
} from "../services/database.ts"

export function adminRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))

  app.get("/keys", async (c) => {
    const keys = await ctx.settings.get("keys")
    return c.json({ backupRecipient: keys.backupRecipient ?? null, privateKeySavedAt: keys.privateKeySavedAt ?? null })
  })

  app.post("/keys/backup", async (c) => {
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    await ctx.settings.set("keys", { backupRecipient: recipient })
    await ctx.audit({ actor: actorName(c.get("actor")), action: "Backup key generated", target: recipient, via: "web" })
    return c.json({ recipient, privateKey: identity })
  })

  app.post("/keys/backup/confirm", async (c) => {
    const keys = await ctx.settings.get("keys")
    if (!keys.backupRecipient) return c.json({ error: "no_key" }, 409)
    await ctx.settings.set("keys", { ...keys, privateKeySavedAt: new Date().toISOString() })
    await ctx.audit({ actor: actorName(c.get("actor")), action: "Backup private key confirmed saved", via: "web" })
    return c.json({ ok: true })
  })

  app.get("/keys/app", async (c) => {
    const key = await readFile(ctx.appKeyPath, "utf8")
    await ctx.audit({ actor: actorName(c.get("actor")), action: "App secrets key downloaded", via: "web" })
    c.header("content-disposition", 'attachment; filename="n8n-ops-app.key"')
    return c.text(key)
  })

  const ownedBy = (c: Context<Env>) => {
    const actor = c.get("actor")
    return actor.kind === "user" && actor.role !== "admin" ? eq(apiTokens.userId, actor.id) : undefined
  }

  app.get("/tokens", async (c) => {
    const rows = await ctx.db
      .select({ token: apiTokens, owner: user.username })
      .from(apiTokens)
      .innerJoin(user, eq(user.id, apiTokens.userId))
      .where(and(isNull(apiTokens.revokedAt), ownedBy(c)))
      .orderBy(desc(apiTokens.createdAt))
    return c.json(rows.map(({ token: { tokenHash: _hash, grantId: _grant, ...rest }, owner }) => ({ ...rest, owner })))
  })

  app.post("/tokens", async (c) => {
    const parsed = z
      .object({
        name: z.string().min(1).max(60),
        kind: z.enum(["mcp", "rest"]),
        canRequestAccess: z.boolean().default(false),
      })
      .safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: "invalid", issues: parsed.error.issues }, 400)
    const actor = c.get("actor")
    if (actor.kind !== "user") return c.json({ error: "unauthorized" }, 401)
    const token = newToken(parsed.data.kind === "mcp" ? "nops_mcp" : "nops_api")
    const row = await ctx.db.transaction(async (tx) => {
      await gateShared(tx)
      const [owner] = await tx
        .select({ role: user.role, banned: user.banned, twoFactorEnabled: user.twoFactorEnabled })
        .from(user)
        .innerJoin(session, eq(session.userId, user.id))
        .where(and(eq(user.id, actor.id), eq(session.id, actor.sessionId), isNull(session.endedReason)))
      if (!owner || !(parsed.data.canRequestAccess ? ownerMayRequestAccess(owner) : ownerMayUseAgents(owner)))
        return null
      const [made] = await tx
        .insert(apiTokens)
        .values({ ...parsed.data, prefix: token.slice(0, 13), tokenHash: sha256(token), userId: actor.id })
        .returning({ id: apiTokens.id })
      return made ?? null
    })
    if (!row) return c.json(forbiddenAnswer, 403)
    await ctx.audit({
      actor: actorName(c.get("actor")),
      action: "API token created",
      target: `${parsed.data.name} (${parsed.data.kind}${parsed.data.canRequestAccess ? ", may request instance access" : ""})`,
      via: "web",
    })
    return c.json({ id: row.id, token })
  })

  app.delete("/tokens/:id", async (c) => {
    const [agent] = await ctx.db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(and(eq(apiTokens.id, c.req.param("id")), eq(apiTokens.kind, "agent"), ownedBy(c)))
    if (agent) {
      const ended = await ctx.agents?.end({ id: agent.id }, "revoked", { by: actorName(c.get("actor")), via: "web" })
      return ended ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404)
    }
    const who = { by: actorName(c.get("actor")), via: "web" as const }
    const row = await ctx.db.transaction(async (tx) => {
      const [revoked] = await tx
        .update(apiTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(apiTokens.id, c.req.param("id")),
            isNull(apiTokens.revokedAt),
            ne(apiTokens.kind, "agent"),
            ownedBy(c),
          ),
        )
        .returning({ id: apiTokens.id, name: apiTokens.name })
      if (!revoked) return null
      await ctx.audit({ actor: who.by, action: "API token revoked", target: revoked.name, via: "web" }, tx)
      await revokeAccessOfToken(ctx, revoked.id, who, tx)
      return revoked
    })
    if (!row) return c.json({ error: "not_found" }, 404)
    changed(ctx, "access", "overview")
    return c.json({ ok: true })
  })

  app.get("/agents", async (c) => {
    const [{ publicUrl }, { enabled }] = await Promise.all([ctx.settings.get("general"), ctx.settings.get("agents")])
    const actor = c.get("actor")
    return c.json({
      enabled,
      base: issuerOf(publicUrl) ?? "",
      problem: issuerProblem(publicUrl),
      skillServed: Boolean(ctx.agents?.skillVersion),
      mayRequestAccess: actor.kind === "user" && roleMayRequestAccess(actor.role),
    })
  })

  app.post("/agents/disconnect-all", async (c) => {
    if (!fromOwnPage(c, (await ctx.settings.get("general")).publicUrl)) return c.json({ error: "forbidden" }, 403)
    const ended = (await ctx.agents?.endAll("all", { by: actorName(c.get("actor")), via: "web" })) ?? 0
    return c.json({ ended })
  })

  app.get("/audit", async (c) => {
    const before = Number(c.req.query("before") ?? 0)
    const rows = await ctx.db
      .select()
      .from(auditLog)
      .where(before > 0 ? lt(auditLog.id, before) : undefined)
      .orderBy(desc(auditLog.id))
      .limit(100)
    return c.json(rows)
  })

  app.get("/database", async (c) => {
    const [sizes, free] = await Promise.all([databaseSizes(ctx), freeSpace(ctx)])
    return c.json({ ...sizes, freeSpace: free })
  })

  app.get("/database/status", async (c) => c.json(await compactStatus(ctx)))

  const ownPage = async (c: Context<Env>) =>
    fromOwnPage(c, (await ctx.settings.get("general")).publicUrl) &&
    (c.req.header("content-type") ?? "").startsWith("application/json")

  app.post("/database/measure", async (c) => {
    if (!(await ownPage(c))) return c.json({ error: "forbidden" }, 403)
    return c.json(await freeSpace(ctx, { refresh: true }))
  })

  app.post("/database/compact", async (c) => {
    if (!(await ownPage(c))) return c.json({ error: "forbidden" }, 403)
    const parsed = z.object({ table: z.string().min(1).max(63) }).safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: "invalid" }, 400)
    try {
      const run = await startCompact(ctx, parsed.data.table, actorName(c.get("actor")))
      return c.json(run, 202)
    } catch (error) {
      if (error instanceof DatabaseMaintenanceError)
        return c.json({ error: error.code, message: error.message }, error.code === "busy" ? 409 : 400)
      throw error
    }
  })

  return app
}
