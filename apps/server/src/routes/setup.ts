import { count, eq } from "drizzle-orm"
import { Hono } from "hono"
import { z } from "zod"
import type { Ctx } from "../context.ts"
import { backupDestinations, instances, user } from "../db/schema.ts"
import { requireUser } from "../http/middleware.ts"
import { fromAnotherPage } from "../http/origin.ts"
import type { Env } from "../http/types.ts"
import { placeholderEmail, UserChangeError, usernameSchema, withUsersLock } from "../services/users.ts"

const accountSchema = z.object({
  username: usernameSchema,
  password: z.string().min(12, "at least 12 characters").max(200),
})

const accountExists = async (db: Pick<Ctx["db"], "select">) =>
  ((await db.select({ n: count() }).from(user))[0]?.n ?? 0) > 0

export function setupRoutes(ctx: Ctx) {
  const app = new Hono<Env>()

  app.get("/status", async (c) => {
    const [[row], { passkeyUrl }] = await Promise.all([ctx.db.select({ n: count() }).from(user), ctx.auth()])
    return c.json({ hasUser: (row?.n ?? 0) > 0, passkeys: passkeyUrl?.origin ?? null })
  })

  app.post("/account", async (c) => {
    const refused = await fromAnotherPage(ctx, c)
    if (refused) return refused
    const alreadySetUp = () => c.json({ error: "already_set_up" }, 409)
    if (await accountExists(ctx.db)) return alreadySetUp()
    const parsed = accountSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: "invalid", issues: parsed.error.issues }, 400)
    const { username, password } = parsed.data
    const { auth } = await ctx.auth()
    try {
      const created = await withUsersLock(ctx, async (tx) => {
        if (await accountExists(tx)) return false
        await auth.api.createUser({
          body: {
            email: placeholderEmail(),
            password,
            name: username,
            role: "admin",
            data: { username: username.toLowerCase(), displayUsername: username },
          },
        })
        return true
      })
      if (!created) return alreadySetUp()
    } catch (error) {
      if (error instanceof UserChangeError) return c.json({ error: error.code, message: error.message }, 409)
      throw error
    }
    await ctx.audit({ actor: username, action: "Account created", via: "web" })
    return c.json({ ok: true })
  })

  app.get("/checklist", requireUser(ctx, { allowWithoutTotp: true }), async (c) => {
    const actor = c.get("actor")
    const [keys, telegram, [destinations], [inst]] = await Promise.all([
      ctx.settings.get("keys"),
      ctx.settings.get("telegram"),
      ctx.db.select({ n: count() }).from(backupDestinations).where(eq(backupDestinations.enabled, true)),
      ctx.db.select({ n: count() }).from(instances),
    ])
    return c.json({
      twoFactor: actor.kind === "user" && actor.twoFactorEnabled,
      backupKey: Boolean(keys.backupRecipient && keys.privateKeySavedAt),
      telegram: Boolean(telegram.botTokenEnc && telegram.chatId),
      storage: (destinations?.n ?? 0) > 0,
      instance: (inst?.n ?? 0) > 0,
    })
  })

  return app
}
