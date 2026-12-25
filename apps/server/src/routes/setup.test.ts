import { randomBytes } from "node:crypto"
import { APIError, BASE_ERROR_CODES } from "better-auth"
import { describe, expect, it } from "vitest"
import type { Ctx } from "../context.ts"
import { OTHER_PAGE } from "../http/origin.ts"
import { defaults, type SectionName, sections } from "../lib/settings.ts"
import { setupRoutes } from "./setup.ts"

function app() {
  const touched = { db: 0 }
  const ctx = {
    settings: { get: async (key: SectionName) => sections[key].parse(defaults[key]) },
    db: new Proxy(
      {},
      {
        get: () => {
          touched.db++
          throw new Error("the database was read")
        },
      },
    ),
  } as unknown as Ctx
  return { routes: setupRoutes(ctx), touched }
}

describe("POST /api/setup/account", () => {
  it("is refused from another page, as a form or text, before the database is read", async () => {
    const { routes, touched } = app()
    const body = JSON.stringify({ username: "intruder", password: randomBytes(24).toString("hex") })
    for (const headers of [
      { origin: "https://evil.example.net", "content-type": "text/plain" },
      { origin: "https://n8n.example.com", "content-type": "application/x-www-form-urlencoded" },
      { "content-type": "text/plain" },
    ] as Record<string, string>[]) {
      const res = await routes.request("http://ops.example.com/account", { method: "POST", headers, body })
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: "forbidden", message: OTHER_PAGE })
    }
    expect(touched.db).toBe(0)
  })
})

function setUp({ held = true, counts, create }: { held?: boolean; counts: number[]; create: () => Promise<unknown> }) {
  const created: unknown[] = []
  const select = () => ({ from: async () => [{ n: counts.shift() ?? 0 }] })
  const ctx = {
    settings: { get: async (key: SectionName) => sections[key].parse(defaults[key]) },
    db: {
      select,
      transaction: async (work: (tx: unknown) => Promise<unknown>) => work({ select, execute: async () => [{ held }] }),
    },
    auth: async () => ({
      auth: {
        api: {
          createUser: async (input: unknown) => {
            created.push(input)
            return create()
          },
        },
      },
    }),
    audit: async () => {},
  } as unknown as Ctx
  const res = setupRoutes(ctx).request("http://ops.example.com/account", {
    method: "POST",
    headers: { origin: "http://ops.example.com", "content-type": "application/json" },
    body: JSON.stringify({ username: "Operator", password: randomBytes(24).toString("hex") }),
  })
  return { res, created }
}

describe("POST /api/setup/account under the users lock", () => {
  it("creates the first user as an admin with the username as typed", async () => {
    const { res, created } = setUp({ counts: [0, 0], create: async () => ({ user: { id: "u1" } }) })
    expect((await res).status).toBe(200)
    expect(created).toEqual([
      {
        body: {
          email: expect.stringMatching(/^[0-9a-f-]{36}@n8n-ops\.local$/),
          password: expect.any(String),
          name: "Operator",
          role: "admin",
          data: { username: "operator", displayUsername: "Operator" },
        },
      },
    ])
  })

  it("answers already_set_up when the account exists by the time it holds the lock", async () => {
    const { res, created } = setUp({ counts: [0, 1], create: async () => ({}) })
    expect((await res).status).toBe(409)
    expect(await (await res).json()).toEqual({ error: "already_set_up" })
    expect(created).toEqual([])
  })

  it("answers busy while another setup holds the lock", async () => {
    const { res, created } = setUp({ held: false, counts: [0], create: async () => ({}) })
    expect((await res).status).toBe(409)
    expect(((await (await res).json()) as { error: string }).error).toBe("busy")
    expect(created).toEqual([])
  })

  it("is a server error when Better Auth cannot create the account", async () => {
    const taken = APIError.from("UNPROCESSABLE_ENTITY", BASE_ERROR_CODES.FAILED_TO_CREATE_USER)
    expect((await setUp({ counts: [0, 0], create: async () => Promise.reject(taken) }).res).status).toBe(500)
  })
})
