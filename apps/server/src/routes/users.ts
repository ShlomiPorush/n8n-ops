import { isAPIError } from "better-auth/api"
import type { Context } from "hono"
import { Hono } from "hono"
import { z } from "zod"
import type { Ctx } from "../context.ts"
import { requireUser } from "../http/middleware.ts"
import { fromOwnPage } from "../http/origin.ts"
import type { Env } from "../http/types.ts"
import {
  changeRole,
  createUser,
  disableUser,
  emailSchema,
  enableUser,
  invite,
  listUsers,
  mailReady,
  ROLES,
  setInstances,
  UserChangeError,
  updateEmail,
  usernameSchema,
} from "../services/users.ts"

const instancesSchema = z.object({ all: z.boolean(), ids: z.array(z.string().uuid()).max(500) })

const createSchema = z.object({
  username: usernameSchema,
  email: z.preprocess((v) => (v === "" || v === null ? undefined : v), emailSchema.optional()),
  role: z.enum(ROLES),
  instances: instancesSchema.default({ all: false, ids: [] }),
})
const updateSchema = z.object({ email: emailSchema })
const roleSchema = z.object({ role: z.enum(ROLES) })
const inviteSchema = z.object({ delivery: z.enum(["email", "copy"]) })

const STATUS: Record<UserChangeError["code"], 400 | 404 | 409> = {
  not_found: 404,
  busy: 409,
  last_admin: 409,
  self: 409,
  taken: 409,
  not_invited: 409,
  no_mail: 409,
  invited: 409,
  unknown_instance: 409,
}

export function usersRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))

  app.onError((error, c) => {
    if (error instanceof UserChangeError)
      return c.json({ error: error.code, message: error.message }, STATUS[error.code])
    if (isAPIError(error) && error.statusCode < 500) {
      const body = error.body as { code?: string; message?: string } | undefined
      return c.json({ error: body?.code ?? "refused", message: body?.message ?? error.message }, 409)
    }
    ctx.log.error("request failed", { path: c.req.path, error: error.message })
    return c.json({ error: "internal_error" }, 500)
  })

  const who = (c: Context<Env>) => {
    const actor = c.get("actor")
    if (actor.kind !== "user") throw new Error("users routes need a signed-in user")
    return { id: actor.id, username: actor.username }
  }

  const body = async <T extends z.ZodType>(c: Context<Env>, schema: T) => {
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})))
    return parsed.success
      ? { data: parsed.data as z.infer<T> }
      : { refused: c.json({ error: "invalid", issues: parsed.error.issues }, 400) }
  }

  app.get("/", async (c) => c.json({ users: await listUsers(ctx), canEmail: await mailReady(ctx) }))

  app.post("/", async (c) => {
    const input = await body(c, createSchema)
    if ("refused" in input) return input.refused
    const id = await createUser(ctx, c.req.raw, who(c), input.data)
    return c.json({ id }, 201)
  })

  app.patch("/:id", async (c) => {
    const input = await body(c, updateSchema)
    if ("refused" in input) return input.refused
    await updateEmail(ctx, c.req.raw, who(c), c.req.param("id"), input.data.email)
    return c.json({ ok: true })
  })

  app.put("/:id/role", async (c) => {
    const input = await body(c, roleSchema)
    if ("refused" in input) return input.refused
    await changeRole(ctx, c.req.raw, who(c), c.req.param("id"), input.data.role)
    return c.json({ ok: true })
  })

  app.put("/:id/instances", async (c) => {
    const input = await body(c, instancesSchema)
    if ("refused" in input) return input.refused
    await setInstances(ctx, c.req.raw, who(c), c.req.param("id"), input.data)
    return c.json({ ok: true })
  })

  app.post("/:id/disable", async (c) => {
    await disableUser(ctx, c.req.raw, who(c), c.req.param("id"))
    return c.json({ ok: true })
  })

  app.post("/:id/enable", async (c) => {
    await enableUser(ctx, c.req.raw, who(c), c.req.param("id"))
    return c.json({ ok: true })
  })

  app.post("/:id/invite", async (c) => {
    const input = await body(c, inviteSchema)
    if ("refused" in input) return input.refused
    const { publicUrl } = await ctx.settings.get("general")
    const origin = c.req.header("origin")
    const base = publicUrl || (origin && fromOwnPage(c) ? origin : null)
    if (!base)
      return c.json({ error: "no_address", message: "Set the public URL under Settings > General first." }, 409)
    const result = await invite(ctx, who(c), c.req.param("id"), input.data.delivery, base)
    if (result.kind === "failed") return c.json({ error: "invite_failed", message: result.message }, 502)
    return c.json(result)
  })

  return app
}
