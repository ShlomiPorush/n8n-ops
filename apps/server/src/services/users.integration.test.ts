import { randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq, sql } from "drizzle-orm"
import postgres from "postgres"
import { afterAll, describe, expect, it } from "vitest"
import { createApp } from "../app.ts"
import { createAuthSource } from "../auth/current.ts"
import type { Ctx } from "../context.ts"
import { createDatabase, type Database } from "../db/client.ts"
import { apiTokens, auditLog, session, user, verification } from "../db/schema.ts"
import { features } from "../features.ts"
import { createAudit } from "../lib/audit.ts"
import { createSettings } from "../lib/settings.ts"
import { changeRole, registerInviteLinks, UserChangeError } from "./users.ts"

const adminUrl = process.env.MIGRATION_DATABASE_URL
if (!adminUrl) throw new Error("MIGRATION_DATABASE_URL is required (scripts/verify.sh sets it)")

const folder = join(import.meta.dirname, "../../drizzle")
const scratch = mkdtempSync(join(tmpdir(), "n8n-ops-users-"))
const admin = postgres(adminUrl, { max: 1, onnotice: () => {} })
const databases: { name: string; database: Database }[] = []
const ORIGIN = "http://localhost:8080"
let ip = 0

afterAll(async () => {
  for (const { name, database } of databases) {
    await database.close()
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  }
  await admin.end()
})

async function freshDatabase(migrations = folder) {
  const name = `n8n_ops_users_${randomBytes(4).toString("hex")}`
  await admin.unsafe(`CREATE DATABASE "${name}"`)
  const url = new URL(adminUrl as string)
  url.pathname = `/${name}`
  const database = createDatabase(url.toString())
  databases.push({ name, database })
  await database.migrate(migrations)
  return database
}

function migrationsUpTo(tag: string) {
  const dir = mkdtempSync(join(scratch, "m-"))
  cpSync(folder, dir, { recursive: true })
  const journal = JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] }
  journal.entries = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === tag) + 1)
  writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify(journal))
  return dir
}

function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((line) => line.split(";")[0] ?? "")
    .filter((pair) => !pair.endsWith("="))
    .join("; ")
}

async function setUp() {
  const database = await freshDatabase()
  const db = database.db
  const settings = createSettings(db)
  const ctx = {
    db,
    auth: createAuthSource(db, randomBytes(32), undefined, settings),
    settings,
    audit: createAudit(db),
    events: new EventEmitter(),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as Ctx
  registerInviteLinks()
  const app = createApp(ctx, { mounts: features(ctx).mounts })

  const call = (method: string, path: string, { json, cookie = "" }: { json?: unknown; cookie?: string } = {}) => {
    ip += 1
    return app.request(
      `${ORIGIN}${path}`,
      {
        method,
        headers: { origin: ORIGIN, ...(json !== undefined ? { "content-type": "application/json" } : {}), cookie },
        body: json !== undefined ? JSON.stringify(json) : undefined,
      },
      { incoming: { socket: { remoteAddress: `10.4.${Math.floor(ip / 250)}.${ip % 250}` }, headers: {} } },
    )
  }

  const signIn = async (username: string, password: string) => {
    const res = await call("POST", "/api/auth/sign-in/username", { json: { username, password } })
    return { status: res.status, cookie: cookiesOf(res) }
  }

  const withTwoFactor = async (username: string) => {
    const [row] = await db.select({ id: user.id }).from(user).where(eq(user.username, username.toLowerCase()))
    if (!row) throw new Error(`no user ${username}`)
    await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, row.id))
    await db.update(session).set({ twoFactorVerified: true }).where(eq(session.userId, row.id))
    return row.id
  }

  const password = randomBytes(24).toString("hex")
  expect((await call("POST", "/api/setup/account", { json: { username: "Owner", password } })).status).toBe(200)
  const signed = await signIn("owner", password)
  expect(signed.status).toBe(200)
  const ownerId = await withTwoFactor("owner")

  const accept = async (cookie: string, username: string, role: "admin" | "operator" | "viewer", withEmail = true) => {
    const made = await call("POST", "/api/users", {
      cookie,
      json: { username, ...(withEmail ? { email: `${username.toLowerCase()}@example.com` } : {}), role },
    })
    expect(made.status).toBe(201)
    const { id } = (await made.json()) as { id: string }
    const invited = await call("POST", `/api/users/${id}/invite`, { cookie, json: { delivery: "copy" } })
    expect(invited.status, await invited.clone().text()).toBe(200)
    const { link } = (await invited.json()) as { link: string }
    const token = new URL(link).searchParams.get("token") ?? ""
    const chosen = randomBytes(24).toString("hex")
    expect((await call("POST", "/api/auth/reset-password", { json: { newPassword: chosen, token } })).status).toBe(200)
    const own = await signIn(username, chosen)
    expect(own.status).toBe(200)
    await withTwoFactor(username)
    return { id, cookie: own.cookie, password: chosen, link, token }
  }

  return { ctx, db, call, signIn, withTwoFactor, accept, owner: { id: ownerId, cookie: signed.cookie, password } }
}

describe("setting up the first user", () => {
  it("makes it an admin, and only one of two people who set up at once wins", async () => {
    const database = await freshDatabase()
    const settings = createSettings(database.db)
    const ctx = {
      db: database.db,
      auth: createAuthSource(database.db, randomBytes(32), undefined, settings),
      settings,
      audit: createAudit(database.db),
      events: new EventEmitter(),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as Ctx
    const app = createApp(ctx, { mounts: [] })
    const attempt = (username: string) =>
      app.request("/api/setup/account", {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ username, password: randomBytes(24).toString("hex") }),
      })
    const answers = await Promise.all(["first", "second", "third"].map(attempt))
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409, 409])
    const users = await database.db.select({ role: user.role }).from(user)
    expect(users).toEqual([{ role: "admin" }])
  })
})

describe("users and roles", () => {
  it("invites a user with a copied link that works once, and lists them by status", async () => {
    const s = await setUp()
    const made = await s.call("POST", "/api/users", {
      cookie: s.owner.cookie,
      json: { username: "Dana", email: "dana@example.com", role: "operator" },
    })
    expect(made.status).toBe(201)
    const listed = (await (await s.call("GET", "/api/users", { cookie: s.owner.cookie })).json()) as {
      users: { username: string; email: string | null; role: string; status: string }[]
      canEmail: boolean
    }
    expect(listed.canEmail).toBe(false)
    expect(
      listed.users.map(({ username, email, role, status }) => ({ username, email, role, status })),
      JSON.stringify(listed.users),
    ).toEqual([
      { username: "Dana", email: "dana@example.com", role: "operator", status: "invited" },
      { username: "Owner", email: null, role: "admin", status: "active" },
    ])
    const { id } = (await made.json()) as { id: string }
    const mailed = await s.call("POST", `/api/users/${id}/invite`, {
      cookie: s.owner.cookie,
      json: { delivery: "email" },
    })
    expect(mailed.status).toBe(409)
    const copy = () => s.call("POST", `/api/users/${id}/invite`, { cookie: s.owner.cookie, json: { delivery: "copy" } })
    const both = await Promise.all([copy(), copy()])
    expect(both.map((r) => r.status)).toEqual(expect.arrayContaining([200]))
    expect(both.every((r) => r.status === 200 || r.status === 409)).toBe(true)
    expect(await s.db.$count(verification, eq(verification.value, id))).toBe(1)
    const earlier = new URL(((await (await copy()).json()) as { link: string }).link).searchParams.get("token") ?? ""
    const invited = await copy()
    const stale = await s.call("POST", "/api/auth/reset-password", {
      json: { newPassword: randomBytes(24).toString("hex"), token: earlier },
    })
    expect(stale.status).toBe(400)
    const { link } = (await invited.json()) as { link: string }
    expect(link.startsWith(`${ORIGIN}/reset-password?token=`)).toBe(true)
    const token = new URL(link).searchParams.get("token") ?? ""
    const chosen = randomBytes(24).toString("hex")
    expect((await s.call("POST", "/api/auth/reset-password", { json: { newPassword: chosen, token } })).status).toBe(
      200,
    )
    expect((await s.call("POST", "/api/auth/reset-password", { json: { newPassword: chosen, token } })).status).toBe(
      400,
    )
    expect((await s.signIn("dana", chosen)).status).toBe(200)
    const again = await s.call("POST", `/api/users/${id}/invite`, {
      cookie: s.owner.cookie,
      json: { delivery: "copy" },
    })
    expect(again.status).toBe(409)
    const actions = (await s.db.select({ action: auditLog.action }).from(auditLog)).map((r) => r.action)
    expect(actions).toEqual(expect.arrayContaining(["User created", "Invite link copied"]))
  })

  it("keeps an operator off admin pages and a viewer off actions", async () => {
    const s = await setUp()
    const operator = await s.accept(s.owner.cookie, "Olga..Ops", "operator", false)
    const listed = (await (await s.call("GET", "/api/users", { cookie: s.owner.cookie })).json()) as {
      users: { username: string; email: string | null; status: string }[]
    }
    expect(listed.users.find((u) => u.username === "Olga..Ops")).toMatchObject({ email: null, status: "active" })
    const renamed = await s.call("POST", "/api/auth/update-user", {
      cookie: operator.cookie,
      json: { displayUsername: "Owner" },
    })
    expect(renamed.status).toBe(404)
    const viewer = await s.accept(s.owner.cookie, "Vera", "viewer")
    expect((await s.call("GET", "/api/users", { cookie: operator.cookie })).status).toBe(403)
    expect((await s.call("POST", "/api/backups/self/run", { cookie: operator.cookie, json: {} })).status).toBe(403)
    expect((await s.call("POST", "/api/workflows/sync", { cookie: viewer.cookie, json: {} })).status).toBe(403)
    const me = (await (await s.call("GET", "/api/session/me", { cookie: viewer.cookie })).json()) as { role: string }
    expect(me.role).toBe("viewer")
    expect((await s.call("POST", "/api/auth/admin/list-users", { cookie: s.owner.cookie, json: {} })).status).toBe(404)
    const edited = await s.call("PATCH", `/api/users/${operator.id}`, {
      cookie: s.owner.cookie,
      json: { email: "olga@example.com" },
    })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const after = (await (await s.call("GET", "/api/users", { cookie: s.owner.cookie })).json()) as {
      users: { username: string; email: string | null }[]
    }
    expect(after.users.find((u) => u.username === "Olga..Ops")?.email).toBe("olga@example.com")
  })

  it("refuses changing your own role, and keeps one admin when two admins demote each other", async () => {
    const s = await setUp()
    const second = await s.accept(s.owner.cookie, "Adam", "admin")
    const self = await s.call("PUT", `/api/users/${s.owner.id}/role`, {
      cookie: s.owner.cookie,
      json: { role: "viewer" },
    })
    expect(self.status).toBe(409)
    const demoted = await s.call("PUT", `/api/users/${second.id}/role`, {
      cookie: s.owner.cookie,
      json: { role: "viewer" },
    })
    expect(demoted.status).toBe(200)
    expect((await s.call("GET", "/api/users", { cookie: second.cookie })).status).toBe(401)
    const request = new Request(`${ORIGIN}/api/users`, { headers: { cookie: second.cookie } })
    await expect(
      changeRole(s.ctx, request, { id: second.id, username: "Adam" }, s.owner.id, "viewer"),
    ).rejects.toThrowError(UserChangeError)
    const [owner] = await s.db.select({ role: user.role }).from(user).where(eq(user.id, s.owner.id))
    expect(owner?.role).toBe("admin")
  })

  it("disables a user: their session ends, sign-in is refused, their tokens are revoked, and enabling lets them back", async () => {
    const s = await setUp()
    const second = await s.accept(s.owner.cookie, "Adam", "admin")
    const made = await s.call("POST", "/api/admin/tokens", {
      cookie: second.cookie,
      json: { name: "script", kind: "rest" },
    })
    expect(made.status).toBe(200)
    const disabled = await s.call("POST", `/api/users/${second.id}/disable`, { cookie: s.owner.cookie })
    expect(disabled.status).toBe(200)
    expect((await s.call("GET", "/api/session/me", { cookie: second.cookie })).status).toBe(401)
    expect((await s.signIn("adam", second.password)).status).not.toBe(200)
    const tokens = await s.db.select({ revokedAt: apiTokens.revokedAt, userId: apiTokens.userId }).from(apiTokens)
    expect(tokens).toEqual([{ revokedAt: expect.any(Date), userId: second.id }])
    expect((await s.call("POST", `/api/users/${s.owner.id}/disable`, { cookie: s.owner.cookie })).status).toBe(409)
    expect((await s.call("POST", `/api/users/${second.id}/enable`, { cookie: s.owner.cookie })).status).toBe(200)
    expect((await s.signIn("adam", second.password)).status).toBe(200)
  })

  it("stops a pending invite link when the user is disabled", async () => {
    const s = await setUp()
    const made = await s.call("POST", "/api/users", {
      cookie: s.owner.cookie,
      json: { username: "Ivy", role: "viewer" },
    })
    const { id } = (await made.json()) as { id: string }
    const invited = await s.call("POST", `/api/users/${id}/invite`, {
      cookie: s.owner.cookie,
      json: { delivery: "copy" },
    })
    const token = new URL(((await invited.json()) as { link: string }).link).searchParams.get("token") ?? ""
    expect((await s.call("POST", `/api/users/${id}/disable`, { cookie: s.owner.cookie })).status).toBe(200)
    expect((await s.call("POST", `/api/users/${id}/enable`, { cookie: s.owner.cookie })).status).toBe(200)
    const used = await s.call("POST", "/api/auth/reset-password", {
      json: { newPassword: randomBytes(24).toString("hex"), token },
    })
    expect(used.status).toBe(400)
  })
})

describe("the users migration", () => {
  it("makes the existing account an admin and gives it the existing tokens", async () => {
    const database = await freshDatabase(migrationsUpTo("0035_access_call_bounds"))
    await database.db.execute(
      sql`INSERT INTO auth_user (id, name, email) VALUES ('u1', 'owner', 'owner@n8n-ops.local')`,
    )
    await database.db.execute(
      sql`INSERT INTO api_tokens (name, kind, prefix, token_hash) VALUES ('script', 'rest', 'nops_x', 'h1')`,
    )
    await database.migrate(folder)
    expect(await database.db.select({ role: user.role }).from(user)).toEqual([{ role: "admin" }])
    expect(await database.db.select({ userId: apiTokens.userId }).from(apiTokens)).toEqual([{ userId: "u1" }])
  })
})
