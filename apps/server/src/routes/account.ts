import { Hono } from "hono"
import { z } from "zod"
import type { Ctx } from "../context.ts"
import { requireUser } from "../http/middleware.ts"
import type { Env } from "../http/types.ts"
import {
  confirmTelegramLink,
  declineTelegramLink,
  startTelegramLink,
  TelegramLinkError,
  telegramLinkState,
  unlinkTelegram,
} from "../services/telegram-link.ts"

export function accountRoutes(ctx: Ctx) {
  const app = new Hono<Env>()
  app.use("*", requireUser(ctx))

  const me = (c: { get(key: "actor"): Env["Variables"]["actor"] }) => {
    const actor = c.get("actor")
    return { id: actor.id, username: actor.kind === "user" ? actor.username : actor.name }
  }

  const shown = z.object({ telegramUserId: z.number().int() })

  app.get("/telegram", async (c) => c.json(await telegramLinkState(ctx, me(c).id)))

  app.post("/telegram/link", async (c) => {
    try {
      return c.json(await startTelegramLink(ctx, me(c).id))
    } catch (error) {
      if (error instanceof TelegramLinkError) return c.json({ error: "not_ready", message: error.message }, 409)
      throw error
    }
  })

  app.post("/telegram/confirm", async (c) => {
    const body = shown.safeParse(await c.req.json().catch(() => ({})))
    if (!body.success) return c.json({ error: "invalid" }, 400)
    try {
      await confirmTelegramLink(ctx, me(c), body.data.telegramUserId)
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof TelegramLinkError) return c.json({ error: "expired", message: error.message }, 409)
      throw error
    }
  })

  app.post("/telegram/decline", async (c) => {
    const body = shown.safeParse(await c.req.json().catch(() => ({})))
    if (!body.success) return c.json({ error: "invalid" }, 400)
    await declineTelegramLink(ctx, me(c).id, body.data.telegramUserId)
    return c.json({ ok: true })
  })

  app.delete("/telegram", async (c) => {
    await unlinkTelegram(ctx, me(c))
    return c.json({ ok: true })
  })

  return app
}
