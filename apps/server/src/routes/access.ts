import { type Context, Hono } from "hono"
import { z } from "zod"
import type { Ctx } from "../context.ts"
import { requireUser } from "../http/middleware.ts"
import { actorName, type Env } from "../http/types.ts"
import {
  AccessError,
  approveAccess,
  type Deciding,
  denyAccess,
  getAccess,
  listAccess,
  listEndedAccess,
  revokeAccess,
  type Viewer,
} from "../services/access.ts"
import { UsersBusyError } from "../services/reach.ts"

const STATUS: Record<string, 400 | 403 | 404 | 409> = {
  not_found: 404,
  not_yours: 403,
  owner_out_of_reach: 409,
  already_decided: 409,
  not_active: 409,
  request_changed: 409,
}

const approveBody = z.object({
  revision: z.number().int().min(0),
  edit: z
    .object({
      minutes: z.number().int(),
      instances: z
        .array(
          z.object({
            instanceId: z.string().uuid(),
            included: z.boolean(),
            scopes: z.array(z.string().max(100)).max(100),
            allWorkflows: z.boolean(),
            workflowIds: z.array(z.string()).max(200),
          }),
        )
        .min(1),
    })
    .optional(),
})

const endedQuery = z.object({ before: z.string().uuid().optional() }).strict()

export function accessRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))
  const viewer = (c: Context<Env>): Viewer => ({ userId: c.get("actor").id, act: c.get("reach") })
  const decider = (c: Context<Env>): Deciding => ({
    by: actorName(c.get("actor")),
    via: "web",
    acting: { user: c.get("actor").id },
  })
  app.get("/", async (c) => c.json(await listAccess(ctx, viewer(c))))
  app.get("/ended", async (c) => {
    const parsed = endedQuery.safeParse(c.req.query())
    if (!parsed.success) return c.json({ error: "invalid_cursor", message: "Reload the page and try again." }, 400)
    return c.json(await listEndedAccess(ctx, viewer(c), parsed.data.before))
  })
  app.get("/:id", async (c) => {
    const row = await getAccess(ctx, c.req.param("id"), viewer(c))
    return row ? c.json(row) : c.json({ error: "not_found" }, 404)
  })
  const failed = (e: unknown) => {
    if (e instanceof UsersBusyError) return [{ error: "busy", message: e.message }, 409] as const
    if (e instanceof AccessError) return [{ error: e.code, message: e.message }, STATUS[e.code] ?? 400] as const
    throw e
  }
  app.post("/:id/approve", async (c) => {
    const parsed = approveBody.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success)
      return c.json(
        {
          error: "revision_required",
          message: "Reload the request and approve it again.",
          issues: parsed.error.issues,
        },
        400,
      )
    try {
      await approveAccess(ctx, c.req.param("id"), decider(c), parsed.data)
      return c.json({ ok: true })
    } catch (e) {
      const [body, status] = failed(e)
      return c.json(body, status)
    }
  })
  const actions = { deny: denyAccess, revoke: revokeAccess }
  for (const [action, run] of Object.entries(actions)) {
    app.post(`/:id/${action}`, async (c) => {
      try {
        await run(ctx, c.req.param("id"), decider(c))
        return c.json({ ok: true })
      } catch (e) {
        const [body, status] = failed(e)
        return c.json(body, status)
      }
    })
  }
  return app
}
