import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm"
import { type Context, Hono } from "hono"
import { z } from "zod"
import type { Ctx } from "../context.ts"
import { backupDestinations, backupRuns, instances } from "../db/schema.ts"
import { requireUser } from "../http/middleware.ts"
import { actorName, type Env } from "../http/types.ts"
import { NoDestinationError, recentRuns, runSelfBackup, startBackup, usableWorker } from "../services/backups.ts"
import { describeLocation, destinationsFor } from "../services/destinations/index.ts"
import { can, NoApiKey } from "../services/instances.ts"
import { inReach, reaches } from "../services/reach.ts"
import {
  type ArchiveSource,
  archivedWorkflow,
  checkRestore,
  confirmRestore,
  getRestore,
  inspectArchive,
  previewRestore,
  RestoreError,
  recentRestores,
} from "../services/restore.ts"

const KEY_WANTED = "Paste the private key that starts with AGE-SECRET-KEY-1."
const keySchema = z
  .string()
  .trim()
  .regex(/^AGE-SECRET-KEY-1[0-9A-Z]+$/, KEY_WANTED)

const refused = (issues: { path: PropertyKey[] }[]) => ({
  error: "invalid",
  ...(issues.some((i) => i.path[0] === "privateKey") ? { message: KEY_WANTED } : {}),
  issues,
})

const withArchive = inArray(backupRuns.status, ["ok", "partial"])

const HIDDEN_ERROR = "The backup failed. An admin can see why."

type Copy = { error: string | null }

const plainRun = <R extends { error: string | null; refusal: unknown }>(run: R): R => ({
  ...run,
  error: run.error ? HIDDEN_ERROR : null,
  refusal: null,
})

const plainCopy = <C extends Copy>(copy: C): C => ({ ...copy, error: copy.error ? HIDDEN_ERROR : null })

const isAdmin = (c: Context<Env>) => {
  const actor = c.get("actor")
  return actor.kind === "user" && actor.role === "admin"
}

export function backupRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))

  const latest = async (instanceId: string | null) => {
    const target = instanceId ? eq(backupRuns.instanceId, instanceId) : isNull(backupRuns.instanceId)
    const [last] = await ctx.db.select().from(backupRuns).where(target).orderBy(desc(backupRuns.startedAt)).limit(1)
    const [lastOk] = await ctx.db
      .select()
      .from(backupRuns)
      .where(and(target, withArchive))
      .orderBy(desc(backupRuns.startedAt))
      .limit(1)
    return { lastRun: last ?? null, lastOk: lastOk ?? null }
  }
  const brief = (d: typeof backupDestinations.$inferSelect) => ({ id: d.id, name: d.name, kind: d.kind })

  app.get("/", async (c) => {
    const admin = isAdmin(c)
    const shown = (last: Awaited<ReturnType<typeof latest>>) =>
      admin
        ? last
        : {
            lastRun: last.lastRun && plainRun(last.lastRun),
            lastOk: last.lastOk && plainRun(last.lastOk),
          }
    const all = await ctx.db
      .select()
      .from(instances)
      .where(inReach(instances.id, c.get("reach")))
      .orderBy(asc(instances.name))
    const keys = await ctx.settings.get("keys")
    const defaults = await ctx.settings.get("defaults")
    const destinations = await ctx.db.select().from(backupDestinations).orderBy(asc(backupDestinations.name))
    const rows = await Promise.all(
      all.map(async (i) => {
        const s = await ctx.settings.forInstance(i.overrides)
        return {
          id: i.id,
          name: i.name,
          ...shown(await latest(i.id)),
          destinations: (await destinationsFor(ctx, i)).map(brief),
          backupTime: s.backupTime,
          staleBackupHours: s.staleBackupHours,
          backup: can(i, "backup"),
          restore: can(i, "restore"),
          backupVia: i.backupVia,
          withSecrets: i.backupVia === "worker" && Boolean(await usableWorker(ctx, i)),
        }
      }),
    )
    const enabled = destinations.filter((d) => d.enabled)
    return c.json({
      configured: Boolean(keys.backupRecipient && enabled.length),
      backupKey: Boolean(keys.backupRecipient),
      backupTime: defaults.backupTime,
      destinations: admin
        ? destinations.map((d) => ({
            ...brief(d),
            enabled: d.enabled,
            isDefault: d.isDefault,
            where: describeLocation(d),
          }))
        : [],
      instances: rows,
      self: admin
        ? {
            ...(await latest(null)),
            destinations: (await destinationsFor(ctx, null)).map(brief),
            staleBackupHours: defaults.staleBackupHours,
          }
        : null,
    })
  })

  app.get("/:instanceId/runs", async (c) => {
    const id = c.req.param("instanceId")
    if (isAdmin(c)) return c.json(await recentRuns(ctx, id === "self" ? null : id))
    if (id === "self" || !reaches(c.get("reach"), id)) return c.json({ error: "not_found" }, 404)
    const runs = await recentRuns(ctx, id)
    return c.json(
      runs.map((run) => ({
        ...plainRun(run),
        proxyFix: undefined,
        ranOn: undefined,
        copies: run.copies.map(plainCopy),
      })),
    )
  })

  app.post("/self/run", async (c) => {
    try {
      const run = await runSelfBackup(ctx)
      await ctx.audit({
        actor: actorName(c.get("actor")),
        action: "Backup started",
        target: "n8n-ops database",
        via: "web",
      })
      return c.json({ ok: true, runId: run.id })
    } catch (error) {
      if (error instanceof NoDestinationError) return c.json({ error: "invalid", message: error.message }, 400)
      throw error
    }
  })

  app.post("/:instanceId/run", async (c) => {
    const id = c.req.param("instanceId")
    if (!reaches(c.get("reach"), id)) return c.json({ error: "not_found" }, 404)
    try {
      const [instance] = await ctx.db.select().from(instances).where(eq(instances.id, id))
      if (!instance) return c.json({ error: "not_found" }, 404)
      const run = can(instance, "backup") ? await startBackup(ctx, instance, "manual") : null
      if (!run)
        return c.json(
          {
            error: "not_chosen",
            message: `Backup is not chosen for ${instance.name}. Add it to its capabilities first.`,
          },
          400,
        )
      await ctx.audit({ actor: actorName(c.get("actor")), action: "Backup started", target: instance.name, via: "web" })
      return c.json({ runId: run.id })
    } catch (error) {
      if (error instanceof NoDestinationError) return c.json({ error: "invalid", message: error.message }, 400)
      throw error
    }
  })

  const failed = (c: Context<Env>, error: unknown) => {
    if (error instanceof RestoreError)
      return c.json({ error: error.code, message: error.message }, error.code === "not_found" ? 404 : 400)
    if (error instanceof NoApiKey) return c.json({ error: "invalid", message: error.message }, 400)
    throw error
  }
  const body = async <T extends z.ZodTypeAny>(c: Context<Env>, schema: T) =>
    schema.safeParse(await c.req.json().catch(() => ({})))
  const uuid = z.string().uuid()

  const sources = [
    { prefix: "runs", param: "runId", source: (id: string): ArchiveSource => ({ runId: id }) },
    { prefix: "versions", param: "restoreId", source: (id: string): ArchiveSource => ({ versionOf: id }) },
  ] as const
  for (const { prefix, param, source } of sources) {
    const from = (c: Context<Env>) => {
      const id = c.req.param(param) ?? ""
      return uuid.safeParse(id).success ? source(id) : null
    }

    app.post(`/${prefix}/:${param}/inspect`, async (c) => {
      const parsed = await body(c, z.object({ privateKey: keySchema }))
      if (!parsed.success) return c.json(refused(parsed.error.issues), 400)
      const src = from(c)
      if (!src) return c.json({ error: "not_found", message: "This archive is not available." }, 404)
      try {
        return c.json(await inspectArchive(ctx, src, parsed.data.privateKey))
      } catch (error) {
        return failed(c, error)
      }
    })

    app.post(`/${prefix}/:${param}/workflows/:workflowId`, async (c) => {
      const parsed = await body(c, z.object({ privateKey: keySchema }))
      if (!parsed.success) return c.json(refused(parsed.error.issues), 400)
      const src = from(c)
      if (!src) return c.json({ error: "not_found", message: "This archive is not available." }, 404)
      try {
        return c.json(await archivedWorkflow(ctx, src, parsed.data.privateKey, c.req.param("workflowId")))
      } catch (error) {
        return failed(c, error)
      }
    })

    app.post(`/${prefix}/:${param}/restores`, async (c) => {
      const parsed = await body(
        c,
        z.object({
          privateKey: keySchema,
          targetInstanceId: uuid,
          kind: z.enum(["workflow", "credential"]),
          itemId: z.string().min(1).max(200),
          mode: z.enum(["copy", "replace"]).default("copy"),
        }),
      )
      if (!parsed.success) return c.json(refused(parsed.error.issues), 400)
      const src = from(c)
      if (!src) return c.json({ error: "not_found", message: "This archive is not available." }, 404)
      try {
        return c.json(
          await previewRestore(ctx, {
            source: src,
            ...parsed.data,
            actor: actorName(c.get("actor")),
            actorId: c.get("actor").id,
            via: "web",
          }),
        )
      } catch (error) {
        return failed(c, error)
      }
    })
  }

  app.post("/restores/:id/confirm", async (c) => {
    const parsed = await body(c, z.object({ privateKey: keySchema }))
    if (!parsed.success) return c.json(refused(parsed.error.issues), 400)
    if (!uuid.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404)
    try {
      const by = { actor: actorName(c.get("actor")), actorId: c.get("actor").id, via: "web" as const }
      return c.json(await confirmRestore(ctx, c.req.param("id"), parsed.data.privateKey, by))
    } catch (error) {
      return failed(c, error)
    }
  })

  app.post("/restores/:id/check", async (c) => {
    if (!uuid.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404)
    try {
      return c.json(await checkRestore(ctx, c.req.param("id")))
    } catch (error) {
      return failed(c, error)
    }
  })

  app.get("/restores/:id", async (c) => {
    if (!uuid.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404)
    const found = await getRestore(ctx, c.req.param("id"))
    return found ? c.json(found) : c.json({ error: "not_found" }, 404)
  })

  app.get("/:instanceId/restores", async (c) => {
    if (!uuid.safeParse(c.req.param("instanceId")).success) return c.json([])
    return c.json(await recentRestores(ctx, c.req.param("instanceId")))
  })

  return app
}
