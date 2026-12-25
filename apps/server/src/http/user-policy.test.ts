import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createApp } from "../app.ts"
import type { Ctx } from "../context.ts"
import type { Role } from "../db/schema.ts"
import { features } from "../features.ts"
import { defaults, type SectionName, sections } from "../lib/settings.ts"
import { allows, USER_ROUTES } from "./user-policy.ts"

vi.mock("../services/session-policy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/session-policy.ts")>()),
  checkSession: async () => ({ ok: true, clocks: {}, status: {}, twoFactorVerified: true }),
}))

const ORIGIN = "http://ops.example.com"
const web = `.test-user-policy-web-${process.pid}`

function fakeCtx(role: Role | null, missing: string[]) {
  const ctx = {
    version: "test",
    checkDatabase: async () => true,
    settings: { get: async (key: SectionName) => sections[key].parse(defaults[key]), fromEnv: () => ({}) },
    log: {
      info() {},
      warn() {},
      error(message: string, extra?: { route?: string }) {
        if (message === "a route is missing from the user policy") missing.push(extra?.route ?? "")
      },
    },
    auth: async () => ({
      auth: {
        handler: async () => new Response("auth"),
        api: {
          getSession: async () =>
            role && {
              session: { id: "s1" },
              user: { id: "u1", name: "someone", username: "someone", role, twoFactorEnabled: true },
            },
        },
      },
      passkeyUrl: null,
    }),
    events: { emit() {}, on() {}, off() {} },
    agents: { hooks: {}, skillDir: undefined, provider: async () => null, enabled: async () => false },
  } as unknown as Ctx
  return createApp(ctx, { webDir: web, mounts: features(ctx).mounts })
}

const concrete = (path: string) =>
  path
    .replace(/:[a-zA-Z]+\{[^}]*\}\}?/g, "00000000-0000-4000-8000-000000000000")
    .replace(/:[a-zA-Z]+/g, "x")
    .replace(/\*/g, "x")

beforeAll(() => {
  mkdirSync(`${web}/assets`, { recursive: true })
  writeFileSync(`${web}/index.html`, "<html></html>")
})
afterAll(() => rmSync(web, { recursive: true, force: true }))

async function ask(role: Role | null, method: string, path: string) {
  const missing: string[] = []
  const app = fakeCtx(role, missing)
  const res = await app.request(`${ORIGIN}${concrete(path)}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json" },
    ...(method === "GET" ? {} : { body: "{}" }),
  })
  await res.body?.cancel()
  return { status: res.status, missing }
}

describe("the user policy", () => {
  const app = () => fakeCtx("admin", [])
  const routes = () => [...new Set(app().routes.map((r) => `${r.method} ${r.path}`))]

  it("classifies every route a signed-in person reaches", async () => {
    const missing = new Set<string>()
    for (const route of routes()) {
      const [method = "", path = ""] = route.split(" ")
      if (method === "ALL") continue
      for (const key of (await ask(null, method, path)).missing) missing.add(key)
    }
    expect([...missing], "add these routes to USER_ROUTES in user-policy.ts").toEqual([])
  })

  it("names only routes the app has", () => {
    const have = new Set(routes())
    expect(Object.keys(USER_ROUTES).filter((key) => !have.has(key))).toEqual([])
  })

  it("refuses a viewer an action and an operator an admin page, before the route runs", async () => {
    expect((await ask("viewer", "POST", "/api/workflows/sync")).status).toBe(403)
    expect((await ask("operator", "GET", "/api/users")).status).toBe(403)
    expect((await ask("operator", "POST", "/api/backups/self/run")).status).toBe(403)
  })

  it("ranks the roles", () => {
    expect(allows("viewer", "read")).toBe(true)
    expect(allows("viewer", "act")).toBe(false)
    expect(allows("operator", "act")).toBe(true)
    expect(allows("operator", "admin")).toBe(false)
    expect(allows("admin", "admin")).toBe(true)
  })
})
