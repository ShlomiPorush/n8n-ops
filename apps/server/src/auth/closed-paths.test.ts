import { randomBytes } from "node:crypto"
import { describe, expect, it } from "vitest"
import type { Db } from "../db/client.ts"
import { CLOSED_PATHS, createAuth } from "./auth.ts"

const auth = createAuth({} as Db, randomBytes(32), "http://ops.example.com")
const paths = Object.values(auth.api as Record<string, { path?: string }>)
  .map((endpoint) => endpoint.path)
  .filter((path): path is string => typeof path === "string")

describe("the Better Auth paths n8n-ops closes to the browser", () => {
  it("include every admin endpoint and the open password reset", () => {
    const admin = paths.filter((path) => path.startsWith("/admin/"))
    expect(admin.length).toBeGreaterThan(10)
    expect(admin.filter((path) => !CLOSED_PATHS.includes(path))).toEqual([])
    expect(CLOSED_PATHS).toContain("/request-password-reset")
  })

  it("answer 404 over HTTP", async () => {
    for (const path of CLOSED_PATHS)
      for (const method of ["GET", "POST"]) {
        const res = await auth.handler(
          new Request(`http://ops.example.com/api/auth${path}`, {
            method,
            headers: { origin: "http://ops.example.com", "content-type": "application/json" },
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
        )
        expect(res.status, `${method} ${path}`).toBe(404)
      }
  })
})
