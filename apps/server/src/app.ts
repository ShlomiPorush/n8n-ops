import type { Health } from "@n8n-ops/shared"
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import type { Ctx } from "./context.ts"
import { agentGuard } from "./http/agent-guard.ts"
import { authRoute } from "./http/auth-guard.ts"
import { tooLarge } from "./http/body-limit.ts"
import type { Env } from "./http/types.ts"
import { serveWeb } from "./http/web.ts"
import { own } from "./lib/owned-work.ts"
import { accountRoutes } from "./routes/account.ts"
import { adminRoutes } from "./routes/admin.ts"
import { overviewRoutes } from "./routes/overview.ts"
import { sessionRoutes } from "./routes/session.ts"
import { settingsRoutes } from "./routes/settings.ts"
import { setupRoutes } from "./routes/setup.ts"
import { usersRoutes } from "./routes/users.ts"

export type AppOptions = {
  webDir?: string
  sharedAssetsDir?: string
  mounts?: { path: string; router: Hono<Env> }[]
}

export const AUTH_BODY_BYTES = 64 * 1024

export function createApp(ctx: Ctx, { webDir, sharedAssetsDir, mounts = [] }: AppOptions = {}) {
  const app = new Hono<Env>()
  app.use("*", (_c, next) => own(next()))
  app.use("*", agentGuard)

  app.get("/healthz/live", (c) => c.json<Health>({ status: "ok", version: ctx.version, checks: {} }))

  app.get("/healthz/ready", async (c) => {
    const database = (await ctx.checkDatabase()) ? "ok" : "error"
    const body: Health = { status: database, version: ctx.version, checks: { database } }
    return c.json(body, database === "ok" ? 200 : 503)
  })

  app.all("/api/auth/sign-up/*", (c) => c.json({ error: "sign_up_disabled" }, 403))
  app.on(
    ["GET", "POST"],
    "/api/auth/*",
    bodyLimit({ maxSize: AUTH_BODY_BYTES, onError: tooLarge(AUTH_BODY_BYTES) }),
    (c) => authRoute(ctx, c),
  )

  app.route("/api/setup", setupRoutes(ctx))
  app.route("/api/session", sessionRoutes(ctx))
  app.route("/api/settings", settingsRoutes(ctx))
  app.route("/api/admin", adminRoutes(ctx))
  app.route("/api/overview", overviewRoutes(ctx))
  app.route("/api/users", usersRoutes(ctx))
  app.route("/api/account", accountRoutes(ctx))
  for (const { path, router } of mounts) app.route(path, router)

  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404))

  app.onError((error, c) => {
    ctx.log.error("request failed", { path: c.req.path, error: error.message })
    return c.json({ error: "internal_error" }, 500)
  })

  serveWeb(app, ctx, webDir, sharedAssetsDir)

  return app
}
