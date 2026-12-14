import { unsupportedVersionText } from "@n8n-ops/shared"
import { sealBytes } from "@n8n-ops/shared/archive"
import { and, asc, eq, ilike, type SQL } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import type { Ctx } from "../context.ts"
import { instances, workflows } from "../db/schema.ts"
import { requireUser } from "../http/middleware.ts"
import { actorName, type Env } from "../http/types.ts"
import { likeContains } from "../lib/like.ts"
import { own } from "../lib/owned-work.ts"
import { activeWith, can, unsupportedVersion, workflowUrl } from "../services/instances.ts"
import { exportCredentials, ProxyRefusedError, previewMove, runMove } from "../services/moves.ts"
import { inReach, reaches } from "../services/reach.ts"
import { syncWorkflows } from "../services/workflows.ts"

const moveSchema = z.object({ sourceId: z.string().uuid(), targetId: z.string().uuid(), workflowId: z.string().min(1) })
const reviewedMove = moveSchema.extend({ reviewed: z.string() })

export function workflowRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))

  app.get("/", async (c) => {
    const reach = c.get("reach")
    const where: (SQL | undefined)[] = [inReach(workflows.instanceId, reach)]
    const instanceId = c.req.query("instance")
    const q = c.req.query("q")
    if (instanceId && !z.string().uuid().safeParse(instanceId).success) return c.json({ error: "not_found" }, 404)
    if (instanceId) where.push(eq(workflows.instanceId, instanceId))
    if (q) where.push(ilike(workflows.name, likeContains(q)))
    const rows = await ctx.db
      .select({ w: workflows, instanceName: instances.name, baseUrl: instances.baseUrl })
      .from(workflows)
      .innerJoin(instances, eq(workflows.instanceId, instances.id))
      .where(and(...where))
      .orderBy(asc(instances.name), asc(workflows.name))
    const all = await ctx.db.select().from(workflows).where(inReach(workflows.instanceId, reach))
    const byHash = new Map<string, typeof all>()
    for (const w of all) byHash.set(w.structureHash, [...(byHash.get(w.structureHash) ?? []), w])
    const allInstances = await ctx.db.select().from(instances).where(inReach(instances.id, reach))
    const names = new Map(allInstances.map((i) => [i.id, i.name]))
    const duplicateGroups = [...byHash.values()]
      .filter((g) => g.length > 1 && g.some((w) => w.nodeCount > 1))
      .map((g) =>
        g.map((w) => ({
          workflowId: w.workflowId,
          name: w.name,
          instanceId: w.instanceId,
          instanceName: names.get(w.instanceId) ?? "?",
        })),
      )
    const unused = allInstances
      .map((i) => {
        const ws = all.filter((w) => w.instanceId === i.id)
        return {
          id: i.id,
          name: i.name,
          workflows: ws.length,
          active: ws.filter((w) => w.active).length,
          runs30d: ws.reduce((n, w) => n + w.runs30d, 0),
        }
      })
      .filter((i) => i.workflows > 0 || i.runs30d === 0)
      .filter((i) => i.runs30d === 0 || i.active === 0)
    return c.json({
      workflows: rows.map(({ w, instanceName, baseUrl }) => ({
        ...w,
        instanceName,
        url: workflowUrl({ baseUrl }, w.workflowId),
        duplicates: (byHash.get(w.structureHash) ?? [])
          .filter((d) => d.nodeCount > 1 && !(d.instanceId === w.instanceId && d.workflowId === w.workflowId))
          .map((d) => ({ workflowId: d.workflowId, instanceName: names.get(d.instanceId) ?? "?" })),
      })),
      insights: {
        duplicateGroups,
        unusedInstances: unused,
        inactive: all.filter((w) => !w.active).length,
        lastSyncedAt: all.reduce<Date | null>((m, w) => (!m || w.syncedAt > m ? w.syncedAt : m), null),
      },
    })
  })

  app.post("/sync", async (c) => {
    const id = c.req.query("instance")
    const reach = c.get("reach")
    if (id !== undefined && (!z.string().uuid().safeParse(id).success || !reaches(reach, id)))
      return c.json({ error: "not_found" }, 404)
    const targets = id
      ? await ctx.db.select().from(instances).where(eq(instances.id, id))
      : await ctx.db
          .select()
          .from(instances)
          .where(and(activeWith("map"), inReach(instances.id, reach)))
    const [one] = targets
    if (id && one && !can(one, "map"))
      return c.json(
        {
          error: "not_chosen",
          message: `The workflow map is not chosen for ${one.name}. Add it to its capabilities first.`,
        },
        400,
      )
    const results = await Promise.all(
      targets.map(async (i) => ({
        instance: i.name,
        ...(unsupportedVersion(i)
          ? { error: unsupportedVersionText }
          : await syncWorkflows(ctx, i).catch((e: Error) => ({ error: e.message }))),
      })),
    )
    return c.json(results)
  })

  app.post("/moves/preview", async (c) => {
    const body = moveSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!body.success) return c.json({ error: "invalid", issues: body.error.issues }, 400)
    try {
      return c.json(await previewMove(ctx, body.data))
    } catch (error) {
      return c.json({ error: "invalid", message: (error as Error).message }, 400)
    }
  })

  app.post("/moves", async (c) => {
    const body = reviewedMove.safeParse(await c.req.json().catch(() => ({})))
    if (!body.success) return c.json({ error: "invalid", issues: body.error.issues }, 400)
    try {
      const result = await runMove(ctx, body.data, actorName(c.get("actor")))
      const source = (await ctx.db.select().from(instances).where(eq(instances.id, body.data.sourceId)))[0]
      const target = (await ctx.db.select().from(instances).where(eq(instances.id, body.data.targetId)))[0]
      if (source) void own(syncWorkflows(ctx, source)).catch(() => {})
      if (target) void own(syncWorkflows(ctx, target)).catch(() => {})
      return c.json(result)
    } catch (error) {
      const { steps = [], proxyFix } = error as { steps?: unknown; proxyFix?: unknown }
      return c.json(
        { error: "move_failed", message: (error as Error).message, steps, ...(proxyFix ? { proxyFix } : {}) },
        400,
      )
    }
  })

  return app
}

export function credentialExportRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))
  app.post("/:id/export-credentials", async (c) => {
    const [instance] = await ctx.db
      .select()
      .from(instances)
      .where(eq(instances.id, c.req.param("id")))
    if (!instance) return c.json({ error: "not_found" }, 404)
    const { backupRecipient } = await ctx.settings.get("keys")
    if (!backupRecipient)
      return c.json({ error: "invalid", message: "Generate a backup key first, in Settings → Encryption Keys." }, 400)
    try {
      const credentials = await exportCredentials(ctx, instance)
      const sealed = await sealBytes(new TextEncoder().encode(JSON.stringify(credentials, null, 2)), backupRecipient)
      await ctx.audit({
        actor: actorName(c.get("actor")),
        action: "Credentials exported (decrypted, age-encrypted file)",
        target: `${instance.name}: ${credentials.length} credentials`,
        via: "web",
      })
      c.header("content-type", "application/octet-stream")
      c.header("content-disposition", `attachment; filename="${instance.name}-credentials.json.age"`)
      return c.body(new Uint8Array(sealed.bytes))
    } catch (error) {
      const proxyFix = error instanceof ProxyRefusedError ? { proxyFix: error.proxyFix } : {}
      return c.json({ error: "invalid", message: (error as Error).message, ...proxyFix }, 400)
    }
  })
  return app
}
