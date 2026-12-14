import { and, eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import { type Ctx, changed } from "../context.ts"
import { affectedWorkflows, failures, type ProblemAction } from "../db/schema.ts"
import { requireUser } from "../http/middleware.ts"
import { actorName, type Env } from "../http/types.ts"
import {
  noSections,
  openSections,
  parseProblemOrder,
  problemDetail,
  problemPage,
  problemRowsPage,
  regroupedView,
} from "../services/problem-view.ts"
import {
  applyProblemAction,
  mergeProblems,
  OutOfReachError,
  resolveProblemId,
  splitAffectedWorkflow,
  undoProblemAction,
} from "../services/problems.ts"
import { type Acting, inReach, UsersBusyError } from "../services/reach.ts"

export { parseProblemOrder, problemSortKeys } from "../services/problem-view.ts"

const uuid = z.string().uuid()

export function problemRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))

  app.get("/", async (c) => {
    const instance = c.req.query("instance")
    const filter = {
      status: c.req.query("status") ?? "open",
      instanceId: instance && uuid.safeParse(instance).success ? instance : undefined,
      q: c.req.query("q"),
    }
    if (instance && !filter.instanceId) return c.json({ items: [], total: 0 })
    return c.json(await problemPage(ctx, { ...filter, reach: c.get("reach") }))
  })

  app.get("/rows", async (c) => {
    const instance = c.req.query("instance")
    const filter = {
      status: c.req.query("status") ?? "open",
      instanceId: instance && uuid.safeParse(instance).success ? instance : undefined,
      q: c.req.query("q"),
      section: openSections.find((s) => s === c.req.query("section")),
    }
    if (instance && !filter.instanceId) return c.json({ items: [], total: 0, sections: noSections() })
    const order = parseProblemOrder(c.req.query("sort"), c.req.query("order"))
    return c.json(await problemRowsPage(ctx, { ...filter, order, reach: c.get("reach") }))
  })

  app.get("/:id", async (c) => {
    const id = c.req.param("id")
    const workflow = c.req.query("workflow")
    if (!uuid.safeParse(id).success || (workflow && !uuid.safeParse(workflow).success))
      return c.json({ error: "not_found" }, 404)
    const reach = c.get("reach")
    const regrouped = await regroupedView(ctx, reach, id)
    if (regrouped) return c.json({ error: "regrouped", ...regrouped }, 404)
    const detail = await problemDetail(ctx, reach, id, workflow)
    return detail ? c.json(detail) : c.json({ error: "not_found" }, 404)
  })

  app.get("/:id/failures/:failureId", async (c) => {
    const id = c.req.param("id")
    const failureId = c.req.param("failureId")
    if (!uuid.safeParse(id).success || !uuid.safeParse(failureId).success) return c.json({ error: "not_found" }, 404)
    const resolved = await resolveProblemId(ctx.db, id)
    if (!resolved) return c.json({ error: "not_found" }, 404)
    const [row] = await ctx.db
      .select({ f: failures })
      .from(failures)
      .innerJoin(affectedWorkflows, eq(failures.affectedWorkflowId, affectedWorkflows.id))
      .where(
        and(
          eq(failures.id, failureId),
          eq(affectedWorkflows.problemId, resolved.problemId),
          inReach(failures.instanceId, c.get("reach")),
        ),
      )
    return row ? c.json(row.f) : c.json({ error: "not_found" }, 404)
  })

  const actingOf = (c: import("hono").Context<Env>): Acting => {
    const actor = c.get("actor")
    return actor.kind === "user" ? { user: actor.id } : c.get("reach")
  }

  const act = (action: ProblemAction, audited: string) => async (c: import("hono").Context<Env>) => {
    const id = c.req.param("id") ?? ""
    const workflow = c.req.param("workflowId")
    if (!uuid.safeParse(id).success || (workflow !== undefined && !uuid.safeParse(workflow).success))
      return c.json({ error: "not_found" }, 404)
    const body = action === "mute" ? await c.req.json().catch(() => ({})) : {}
    let result: Awaited<ReturnType<typeof applyProblemAction>>
    try {
      result = await applyProblemAction(ctx, id, action, {
        affectedWorkflowId: workflow,
        muteHours: Number(body?.hours ?? 24),
        audit: { actor: actorName(c.get("actor")), action: audited, via: "web" },
        reach: actingOf(c),
      })
    } catch (error) {
      if (error instanceof OutOfReachError) return c.json({ error: "out_of_reach", message: error.message }, 403)
      if (error instanceof UsersBusyError) return c.json({ error: "busy", message: error.message }, 409)
      throw error
    }
    if (!result) return c.json({ error: "not_found" }, 404)
    const { receipt } = result
    if (!receipt) return c.json({ ok: true, changed: false })
    changed(ctx, "problems", "overview")
    return c.json({
      ok: true,
      changed: true,
      receipt: {
        id: receipt.id,
        problemId: receipt.problemId,
        affectedWorkflowId: receipt.affectedWorkflowId,
        action,
        expiresAt: receipt.expiresAt,
      },
    })
  }
  const actions: [string, ProblemAction, string, string][] = [
    ["resolve", "resolve", "Problem resolved", "Workflow resolved"],
    ["mute", "mute", "Problem muted", "Workflow muted"],
    ["reopen", "reopen", "Problem reopened", "Workflow reopened"],
    ["unmute", "unmute", "Problem unmuted", "Workflow unmuted"],
  ]
  for (const [path, action, whole, one] of actions) {
    app.post(`/:id/${path}`, act(action, whole))
    app.post(`/:id/workflows/:workflowId/${path}`, act(action, one))
  }

  app.post("/:id/undo/:receipt", async (c) => {
    const id = c.req.param("id")
    const receiptId = c.req.param("receipt")
    if (!uuid.safeParse(id).success || !uuid.safeParse(receiptId).success)
      return c.json({ error: "receipt_not_found" }, 404)
    let result: Awaited<ReturnType<typeof undoProblemAction>>
    try {
      result = await undoProblemAction(ctx, id, receiptId, {
        audit: { actor: actorName(c.get("actor")), action: "Problem action undone", via: "web" },
        reach: actingOf(c),
      })
    } catch (error) {
      if (error instanceof OutOfReachError) return c.json({ error: "out_of_reach", message: error.message }, 403)
      if (error instanceof UsersBusyError) return c.json({ error: "busy", message: error.message }, 409)
      throw error
    }
    if (!result.ok) return c.json({ error: result.error }, result.error === "receipt_not_found" ? 404 : 409)
    changed(ctx, "problems", "overview")
    return c.json({ ok: true })
  })

  app.post("/:id/merge", async (c) => {
    const parsed = z.object({ into: z.string().uuid() }).safeParse(await c.req.json().catch(() => ({})))
    const id = c.req.param("id")
    if (!uuid.safeParse(id).success) return c.json({ error: "not_found" }, 404)
    if (!parsed.success) return c.json({ error: "invalid", issues: parsed.error.issues }, 400)
    let merged: Awaited<ReturnType<typeof mergeProblems>>
    try {
      merged = await mergeProblems(ctx, id, parsed.data.into, {
        audit: { actor: actorName(c.get("actor")), action: "Problems merged", via: "web" },
        reach: actingOf(c),
      })
    } catch (error) {
      if (error instanceof OutOfReachError) return c.json({ error: "out_of_reach", message: error.message }, 403)
      if (error instanceof UsersBusyError) return c.json({ error: "busy", message: error.message }, 409)
      return c.json({ error: "invalid", issues: [{ path: ["into"], message: (error as Error).message }] }, 400)
    }
    changed(ctx, "problems", "overview")
    return c.json({ ok: true, id: merged.into.id })
  })

  app.post("/:id/workflows/:workflowId/split", async (c) => {
    const id = c.req.param("id")
    const workflow = c.req.param("workflowId")
    if (!uuid.safeParse(id).success || !uuid.safeParse(workflow).success) return c.json({ error: "not_found" }, 404)
    let split: Awaited<ReturnType<typeof splitAffectedWorkflow>>
    try {
      split = await splitAffectedWorkflow(ctx, id, workflow, {
        audit: { actor: actorName(c.get("actor")), action: "Problem split", via: "web" },
        reach: actingOf(c),
      })
    } catch (error) {
      if (error instanceof UsersBusyError) return c.json({ error: "busy", message: error.message }, 409)
      if (error instanceof OutOfReachError) return c.json({ error: "out_of_reach", message: error.message }, 403)
      return c.json({ error: "invalid", issues: [{ path: ["workflowId"], message: (error as Error).message }] }, 400)
    }
    if (!split) return c.json({ error: "not_found" }, 404)
    changed(ctx, "problems", "overview")
    return c.json({ ok: true, id: split.problem.id })
  })

  return app
}
