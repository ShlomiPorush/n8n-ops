import { Hono } from "hono"
import type { Ctx } from "../context.ts"
import { requireUser } from "../http/middleware.ts"
import { fromOwnPage } from "../http/origin.ts"
import type { Env } from "../http/types.ts"

export function sessionRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", async (c, next) => {
    await next()
    c.header("Cache-Control", "no-store")
  })

  app.get("/", requireUser(ctx, { allowWithoutTotp: true }), (c) => c.json(c.get("session")))

  app.get("/me", requireUser(ctx, { allowWithoutTotp: true }), async (c) => {
    const actor = c.get("actor")
    if (actor.kind !== "user") return c.json({ error: "forbidden" }, 403)
    const { design, timezone, dateFormat, timeFormat } = await ctx.settings.get("general")
    return c.json({
      id: actor.id,
      username: actor.username,
      role: actor.role,
      twoFactor: actor.twoFactorEnabled,
      design,
      timezone,
      dateFormat,
      timeFormat,
    })
  })

  app.post(
    "/activity",
    async (c, next) => {
      if (!fromOwnPage(c, (await ctx.settings.get("general")).publicUrl)) return c.json({ error: "forbidden" }, 403)
      await next()
    },
    requireUser(ctx, { allowWithoutTotp: true, mode: "activity" }),
    (c) => c.json(c.get("session")),
  )
  return app
}
