import { randomBytes, randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq, sql } from "drizzle-orm"
import postgres from "postgres"
import { afterAll, describe, expect, it } from "vitest"
import { createApp } from "../app.ts"
import { createAuthSource } from "../auth/current.ts"
import type { Ctx } from "../context.ts"
import { createDatabase, type Database } from "../db/client.ts"
import {
  accessRequestInstances,
  accessRequests,
  affectedWorkflows,
  apiTokens,
  auditLog,
  backupRuns,
  failures,
  instances,
  problems,
  session,
  user,
  userAccess,
  userInstances,
  verification,
  workflows,
} from "../db/schema.ts"
import { features } from "../features.ts"
import { USER_ROUTES } from "../http/user-policy.ts"
import { advisoryLocks } from "../lib/advisory-locks.ts"
import { createAudit } from "../lib/audit.ts"
import { createSettings } from "../lib/settings.ts"
import { approverEmails, unheardCount } from "./access.ts"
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

  const call = (
    method: string,
    path: string,
    { json, cookie = "", bearer }: { json?: unknown; cookie?: string; bearer?: string } = {},
  ) => {
    ip += 1
    return app.request(
      `${ORIGIN}${path}`,
      {
        method,
        headers: {
          origin: ORIGIN,
          ...(json !== undefined ? { "content-type": "application/json" } : {}),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          cookie,
        },
        body: json !== undefined ? JSON.stringify(json) : undefined,
      },
      {
        incoming: {
          socket: { remoteAddress: `10.4.${Math.floor(ip / 250)}.${ip % 250}` },
          headers: {},
          rawHeaders: bearer ? ["authorization", `Bearer ${bearer}`] : [],
        },
      },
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

  const accept = async (
    cookie: string,
    username: string,
    role: "admin" | "operator" | "viewer",
    withEmail = true,
    reach: { all: boolean; ids: string[] } = { all: true, ids: [] },
  ) => {
    const made = await call("POST", "/api/users", {
      cookie,
      json: {
        username,
        ...(withEmail ? { email: `${username.toLowerCase()}@example.com` } : {}),
        role,
        instances: reach,
      },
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
    expect(await database.db.select().from(userAccess)).toEqual([{ userId: "u1", allInstances: true }])
  })
})

const HIDDEN = /beta-hidden|self-secret|storage said no/

async function twoInstances(db: Database["db"]) {
  const [alpha, beta] = await db
    .insert(instances)
    .values([
      { name: "alpha", baseUrl: "http://alpha:5678", chosenCapabilities: ["monitor", "map", "backup", "health"] },
      { name: "beta-hidden", baseUrl: "http://beta-hidden:5678", chosenCapabilities: ["monitor", "map", "backup"] },
    ])
    .returning()
  if (!alpha || !beta) throw new Error("no instances")
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000)
  const problem = async (errorMessage: string) => {
    const [made] = await db
      .insert(problems)
      .values({ errorMessage, fingerprint: randomBytes(8).toString("hex") })
      .returning()
    if (!made) throw new Error("no problem")
    return made
  }
  const row = async (problemId: string, instanceId: string, name: string, errorMessage: string, minutesAgo: number) => {
    const [made] = await db
      .insert(affectedWorkflows)
      .values({
        problemId,
        instanceId,
        workflowId: name,
        workflowName: name,
        nodeName: "HTTP Request",
        errorMessage,
        fingerprint: randomBytes(8).toString("hex"),
        count: 1,
        firstSeen: at(minutesAgo),
        lastSeen: at(minutesAgo),
      })
      .returning()
    if (!made) throw new Error("no row")
    await db.insert(failures).values({
      affectedWorkflowId: made.id,
      instanceId,
      executionId: randomBytes(4).toString("hex"),
      workflowId: name,
    })
    return made
  }
  const own = await problem("alpha only")
  const ownRow = await row(own.id, alpha.id, "alpha-flow", "alpha only", 5)
  const hidden = await problem("beta-hidden only")
  const hiddenRow = await row(hidden.id, beta.id, "beta-hidden-flow", "beta-hidden only", 5)
  const shared = await problem("beta-hidden shared")
  const sharedOwn = await row(shared.id, alpha.id, "alpha-shared", "alpha side", 9)
  const sharedHidden = await row(shared.id, beta.id, "beta-hidden-shared", "beta-hidden side", 1)
  const failureOf = async (rowId: string) =>
    (await db.select({ id: failures.id }).from(failures).where(eq(failures.affectedWorkflowId, rowId)))[0]?.id ?? ""
  const flow = (instanceId: string, name: string) => ({
    instanceId,
    workflowId: name,
    name,
    active: false,
    triggerType: "manual",
    structureHash: "same",
    nodeCount: 3,
  })
  await db.insert(workflows).values([flow(alpha.id, "alpha-flow"), flow(beta.id, "beta-hidden-flow")])
  await db.insert(backupRuns).values([
    { instanceId: alpha.id, status: "failed", error: "alpha storage said no" },
    { instanceId: beta.id, status: "failed", error: "beta-hidden storage error" },
    { instanceId: null, status: "failed", error: "self-secret error" },
  ])
  return {
    alpha,
    beta,
    own,
    ownRow,
    hidden,
    hiddenRow,
    shared,
    sharedOwn,
    sharedHidden,
    ownFailure: await failureOf(ownRow.id),
    hiddenFailure: await failureOf(hiddenRow.id),
  }
}

const ID = ":id{[0-9a-fA-F-]{36}}"

describe("instance reach", () => {
  it("shows a user limited to one instance nothing of another, on every read route", async () => {
    const s = await setUp()
    const d = await twoInstances(s.db)
    const viewer = await s.accept(s.owner.cookie, "Vic", "viewer", true, { all: false, ids: [d.alpha.id] })
    const operator = await s.accept(s.owner.cookie, "Opal", "operator", true, { all: false, ids: [d.alpha.id] })
    const shown: Record<string, string[]> = {
      "GET /api/access": ["/api/access"],
      "GET /api/access/:id": [],
      "GET /api/access/ended": ["/api/access/ended"],
      "GET /api/account/telegram": ["/api/account/telegram"],
      "GET /api/admin/agents": ["/api/admin/agents"],
      "GET /api/admin/tokens": ["/api/admin/tokens"],
      "GET /api/backups": ["/api/backups"],
      "GET /api/backups/:instanceId/runs": [`/api/backups/${d.alpha.id}/runs`],
      "GET /api/events": [],
      "GET /api/instances": ["/api/instances"],
      [`GET /api/instances/${ID}`]: [`/api/instances/${d.alpha.id}`],
      [`GET /api/instances/${ID}/health-history`]: [`/api/instances/${d.alpha.id}/health-history`],
      "GET /api/overview": ["/api/overview"],
      "GET /api/overview/summary": ["/api/overview/summary"],
      "GET /api/overview/attention": ["/api/overview/attention"],
      "GET /api/problems": ["/api/problems?status=all", "/api/problems?status=all&q=side"],
      "GET /api/problems/rows": ["/api/problems/rows?status=all", "/api/problems/rows?status=all&q=side"],
      "GET /api/problems/:id": [`/api/problems/${d.shared.id}`, `/api/problems/${d.own.id}`],
      "GET /api/problems/:id/failures/:failureId": [`/api/problems/${d.own.id}/failures/${d.ownFailure}`],
      "GET /api/session": ["/api/session"],
      "GET /api/session/me": ["/api/session/me"],
      "GET /api/workflows": ["/api/workflows"],
      "GET /connect/approve/:uid/request": [],
    }
    const reads = Object.entries(USER_ROUTES)
      .filter(([key, need]) => key.startsWith("GET ") && need !== "admin")
      .map(([key]) => key)
    expect(Object.keys(shown).sort()).toEqual(reads.sort())
    for (const [key, paths] of Object.entries(shown))
      for (const path of paths) {
        const who = USER_ROUTES[key as keyof typeof USER_ROUTES] === "act" ? operator : viewer
        const res = await s.call("GET", path, { cookie: who.cookie })
        const body = await res.text()
        expect(res.status, path).toBe(200)
        expect(body, path).not.toMatch(HIDDEN)
      }
    const shared = (await (await s.call("GET", `/api/problems/${d.shared.id}`, { cookie: viewer.cookie })).json()) as {
      errorMessage: string
      instances: string[]
      affectedWorkflows: { workflowName: string }[]
    }
    expect([shared.errorMessage, shared.instances, shared.affectedWorkflows.map((w) => w.workflowName)]).toEqual([
      "alpha side",
      ["alpha"],
      ["alpha-shared"],
    ])
    const backups = (await (await s.call("GET", "/api/backups", { cookie: viewer.cookie })).json()) as {
      self: unknown
      instances: { lastRun: { error: string } | null }[]
    }
    expect([backups.self, backups.instances[0]?.lastRun?.error]).toEqual([
      null,
      "The backup failed. An admin can see why.",
    ])
    const hidden = [
      `/api/instances/${d.beta.id}`,
      `/api/instances/${d.beta.id}/health-history`,
      `/api/backups/${d.beta.id}/runs`,
      "/api/backups/self/runs",
      `/api/problems/${d.hidden.id}`,
      `/api/problems/${d.hiddenRow.id}`,
      `/api/problems/${d.shared.id}?workflow=${d.sharedHidden.id}`,
      `/api/problems/${d.hidden.id}/failures/${d.hiddenFailure}`,
    ]
    for (const path of hidden) expect((await s.call("GET", path, { cookie: viewer.cookie })).status, path).toBe(404)
    const admin = await (await s.call("GET", `/api/problems/${d.shared.id}`, { cookie: s.owner.cookie })).text()
    expect(admin).toMatch(/beta-hidden/)
  })

  it("never shows a user who reaches every instance the n8n-ops database backup", async () => {
    const s = await setUp()
    await twoInstances(s.db)
    await s.db.insert(backupRuns).values({ instanceId: null, status: "ok", finishedAt: new Date() })
    const viewer = await s.accept(s.owner.cookie, "Alma", "viewer", true, { all: true, ids: [] })
    const lastBackup = async (cookie: string) =>
      ((await (await s.call("GET", "/api/overview", { cookie })).json()) as { stats: { lastBackupAt: string | null } })
        .stats.lastBackupAt
    expect(await lastBackup(viewer.cookie)).toBeNull()
    expect(await lastBackup(s.owner.cookie)).not.toBeNull()
    const attention = await (await s.call("GET", "/api/overview/attention", { cookie: viewer.cookie })).text()
    expect(attention).toMatch(/An admin can see why/)
    expect(attention).not.toMatch(/storage|self-secret/)
  })

  it("lets an operator act only where they reach every instance the action changes", async () => {
    const s = await setUp()
    const d = await twoInstances(s.db)
    const op = await s.accept(s.owner.cookie, "Olga", "operator", true, { all: false, ids: [d.alpha.id] })
    const post = (path: string, json?: unknown) => s.call("POST", path, { cookie: op.cookie, json: json ?? {} })
    const statusOf = async (id: string) =>
      (
        await s.db
          .select({ status: affectedWorkflows.status })
          .from(affectedWorkflows)
          .where(eq(affectedWorkflows.id, id))
      )[0]?.status
    const whole = await post(`/api/problems/${d.shared.id}/resolve`)
    expect([whole.status, ((await whole.json()) as { error: string }).error]).toEqual([403, "out_of_reach"])
    expect(await statusOf(d.sharedOwn.id)).toBe("open")
    expect((await post(`/api/problems/${d.shared.id}/workflows/${d.sharedHidden.id}/resolve`)).status).toBe(404)
    expect((await post(`/api/problems/${d.shared.id}/workflows/${d.sharedOwn.id}/resolve`)).status).toBe(200)
    expect([await statusOf(d.sharedOwn.id), await statusOf(d.sharedHidden.id)]).toEqual(["resolved", "open"])
    expect((await post(`/api/problems/${d.hidden.id}/resolve`)).status).toBe(404)
    expect((await post(`/api/problems/${d.own.id}/merge`, { into: d.shared.id })).status).toBe(403)
    expect((await post(`/api/problems/${d.hidden.id}/merge`, { into: d.own.id })).status).toBe(400)
    expect((await post(`/api/problems/${d.shared.id}/workflows/${d.sharedHidden.id}/split`)).status).toBe(404)
    const split = await post(`/api/problems/${d.shared.id}/workflows/${d.sharedOwn.id}/split`)
    expect([split.status, ((await split.json()) as { error: string }).error]).toEqual([403, "out_of_reach"])
    expect((await post(`/api/instances/${d.beta.id}/refresh`)).status).toBe(404)
    expect((await post(`/api/backups/${d.beta.id}/run`)).status).toBe(404)
    expect((await post(`/api/workflows/sync?instance=${d.beta.id}`)).status).toBe(404)
    const own = await post(`/api/problems/${d.own.id}/resolve`)
    expect(own.status).toBe(200)
    expect(await statusOf(d.ownRow.id)).toBe("resolved")
    await s.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${advisoryLocks.users}::bigint)`)
      const busy = await post(`/api/problems/${d.own.id}/reopen`)
      expect([busy.status, ((await busy.json()) as { error: string }).error]).toEqual([409, "busy"])
    })
    expect(await statusOf(d.ownRow.id)).toBe("resolved")

    const both = await s.accept(s.owner.cookie, "Omar", "operator", true, { all: false, ids: [d.alpha.id, d.beta.id] })
    const resolved = await s.call("POST", `/api/problems/${d.shared.id}/resolve`, { cookie: both.cookie, json: {} })
    const { receipt } = (await resolved.json()) as { receipt: { id: string } }
    await s.db
      .delete(userInstances)
      .where(and(eq(userInstances.userId, both.id), eq(userInstances.instanceId, d.alpha.id)))
    const undo = await s.call("POST", `/api/problems/${d.shared.id}/undo/${receipt.id}`, { cookie: both.cookie })
    expect([undo.status, await statusOf(d.sharedHidden.id)]).toEqual([403, "resolved"])
  })

  it("signs a user out when an instance is taken away, and shows a new one without that", async () => {
    const s = await setUp()
    const d = await twoInstances(s.db)
    const viewer = await s.accept(s.owner.cookie, "Vic", "viewer", true, { all: false, ids: [d.alpha.id] })
    const put = (json: unknown) => s.call("PUT", `/api/users/${viewer.id}/instances`, { cookie: s.owner.cookie, json })
    expect((await put({ all: false, ids: [d.alpha.id, d.beta.id] })).status).toBe(200)
    const listed = await (await s.call("GET", "/api/instances", { cookie: viewer.cookie })).text()
    expect(listed).toMatch(/beta-hidden/)
    expect((await put({ all: false, ids: [d.beta.id] })).status).toBe(200)
    expect((await s.call("GET", "/api/instances", { cookie: viewer.cookie })).status).toBe(401)
    expect((await put({ all: false, ids: [randomUUID()] })).status).toBe(409)
    const gone = { username: "Gil", role: "viewer", instances: { all: false, ids: [randomUUID()] } }
    expect((await s.call("POST", "/api/users", { cookie: s.owner.cookie, json: gone })).status).toBe(409)
    expect(await s.db.select({ id: user.id }).from(user).where(eq(user.username, "gil"))).toEqual([])
    const users = (await (await s.call("GET", "/api/users", { cookie: s.owner.cookie })).json()) as {
      users: { id: string; instances: { all: boolean; ids: string[] } }[]
    }
    expect(users.users.find((u) => u.id === viewer.id)?.instances).toEqual({ all: false, ids: [d.beta.id] })
    const changes = await s.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.action, "User instances changed"))
    expect(changes).toHaveLength(2)
  })
})

describe("agents per user", () => {
  const tokenOf = async (s: Awaited<ReturnType<typeof setUp>>, cookie: string, name: string) => {
    const res = await s.call("POST", "/api/admin/tokens", { cookie, json: { name, kind: "rest" } })
    expect(res.status, await res.clone().text()).toBe(200)
    return (await res.json()) as { id: string; token: string }
  }

  it("lets an operator's token read only the operator's instances, and never the Workers", async () => {
    const s = await setUp()
    const d = await twoInstances(s.db)
    const op = await s.accept(s.owner.cookie, "Olga", "operator", true, { all: false, ids: [d.alpha.id] })
    const asking = await s.call("POST", "/api/admin/tokens", {
      cookie: op.cookie,
      json: { name: "asks", kind: "rest", canRequestAccess: true },
    })
    expect(asking.status).toBe(200)
    const { token } = await tokenOf(s, op.cookie, "olga-script")
    const read = (path: string) => s.call("GET", path, { bearer: token })
    for (const path of [
      "/api/v1/problems?status=all",
      `/api/v1/problems/${d.shared.id}`,
      "/api/v1/instances",
      "/api/v1/queues",
      "/api/v1/backups",
      "/api/v1/workflows",
      "/api/v1/health?instance=alpha",
      "/api/v1/agent/endpoints",
      "/api/v1/agent/access",
    ]) {
      const res = await read(path)
      const body = await res.text()
      expect(res.status, path).toBe(200)
      expect(body, path).not.toMatch(HIDDEN)
    }
    for (const path of [
      `/api/v1/problems/${d.hidden.id}`,
      `/api/v1/problems/${d.shared.id}?workflow=${d.sharedHidden.id}`,
      `/api/v1/problems/${d.hidden.id}/execution`,
      "/api/v1/health?instance=beta-hidden",
    ])
      expect((await read(path)).status, path).toBe(404)
    expect((await read("/api/v1/workers")).status).toBe(403)
    expect((await read("/api/v1/worker-health?worker=w1")).status).toBe(403)
    await s.db.update(instances).set({
      apiKeyEnc: "stored",
      scopes: ["workflow:read"],
      version: "2.20.0",
      setupState: "complete",
      chosenCapabilities: ["monitor", "agents"],
      agentAccess: { enabled: true, scopes: ["workflow:read"] },
    })
    const found = (await (await read("/api/v1/workflows")).json()) as {
      data: { access: { requestable: boolean; grantableScopes: string[] } }[]
    }
    expect(found.data.length).toBeGreaterThan(0)
    expect(found.data.map((w) => w.access)).toEqual(found.data.map(() => ({ requestable: false, grantableScopes: [] })))
    const endpoints = (await (await read("/api/v1/agent/endpoints")).json()) as { endpoints: { path: string }[] }
    expect(endpoints.endpoints.map((e) => e.path)).not.toContain("/api/v1/workers")
    const admin = await tokenOf(s, s.owner.cookie, "owner-script")
    expect((await s.call("GET", "/api/v1/workers", { bearer: admin.token })).status).toBe(200)
    expect(await (await s.call("GET", "/api/v1/instances", { bearer: admin.token })).text()).toMatch(/beta-hidden/)
  })

  it("shows and revokes only a user's own tokens, and stops them when the user is disabled", async () => {
    const s = await setUp()
    const viewer = await s.accept(s.owner.cookie, "Vic", "viewer")
    const mine = await tokenOf(s, viewer.cookie, "vic-script")
    const theirs = await tokenOf(s, s.owner.cookie, "owner-script")
    const listed = async (cookie: string) =>
      ((await (await s.call("GET", "/api/admin/tokens", { cookie })).json()) as { name: string; owner: string }[])
        .map((t) => `${t.name}:${t.owner}`)
        .sort()
    expect(await listed(viewer.cookie)).toEqual(["vic-script:vic"])
    expect(await listed(s.owner.cookie)).toEqual(["owner-script:owner", "vic-script:vic"])
    expect((await s.call("DELETE", `/api/admin/tokens/${theirs.id}`, { cookie: viewer.cookie })).status).toBe(404)
    expect((await s.call("GET", "/api/v1/instances", { bearer: theirs.token })).status).toBe(200)
    expect((await s.call("GET", "/api/v1/instances", { bearer: mine.token })).status).toBe(200)
    expect((await s.call("POST", `/api/users/${viewer.id}/disable`, { cookie: s.owner.cookie })).status).toBe(200)
    expect((await s.call("GET", "/api/v1/instances", { bearer: mine.token })).status).toBe(401)
  })
})

describe("access requests per user", () => {
  it("shows and lets a user decide only the requests on instances they act on, and mails those who may", async () => {
    const s = await setUp()
    const d = await twoInstances(s.db)
    await s.db.update(instances).set({
      apiKeyEnc: "stored",
      scopes: ["workflow:read"],
      version: "2.20.0",
      setupState: "complete",
      chosenCapabilities: ["monitor", "agents"],
      agentAccess: { enabled: true, scopes: ["workflow:read"] },
    })
    const op = await s.accept(s.owner.cookie, "Olga", "operator", true, { all: false, ids: [d.alpha.id] })
    const viewer = await s.accept(s.owner.cookie, "Vic", "viewer", true, { all: false, ids: [d.alpha.id] })
    const tokenOf = async (cookie: string, name: string) =>
      s.call("POST", "/api/admin/tokens", { cookie, json: { name, kind: "rest", canRequestAccess: true } })
    expect((await tokenOf(viewer.cookie, "vic-asks")).status).toBe(403)
    const mine = await tokenOf(op.cookie, "olga-asks")
    expect(mine.status).toBe(200)
    const { id: olgaToken } = (await mine.json()) as { id: string }
    const theirs = await tokenOf(s.owner.cookie, "admin-asks")
    const { id: adminToken } = (await theirs.json()) as { id: string }
    const request = async (tokenId: string, on: (typeof d.alpha)[]) => {
      const [made] = await s.db
        .insert(accessRequests)
        .values({
          tokenId,
          reason: "check a workflow",
          requestedMinutes: 15,
          minutes: 15,
          decideBy: new Date(Date.now() + 3_600_000),
        })
        .returning()
      if (!made) throw new Error("no request")
      await s.db.insert(accessRequestInstances).values(
        on.map((i, position) => ({
          requestId: made.id,
          instanceId: i.id,
          instanceName: i.name,
          position,
          requestedScopes: ["workflow:read"],
          requestedWorkflowIds: [],
          scopes: ["workflow:read"],
          workflowIds: [],
        })),
      )
      return made.id
    }
    const own = await request(olgaToken, [d.alpha])
    const onAlpha = await request(adminToken, [d.alpha])
    const both = await request(adminToken, [d.alpha, d.beta])
    const listed = async (cookie: string) =>
      ((await (await s.call("GET", "/api/access", { cookie })).json()) as { id: string }[]).map((r) => r.id).sort()
    expect(await listed(op.cookie)).toEqual([own, onAlpha].sort())
    expect(await listed(s.owner.cookie)).toEqual([own, onAlpha, both].sort())
    expect((await s.call("GET", `/api/access/${both}`, { cookie: op.cookie })).status).toBe(404)
    expect((await s.call("GET", "/api/access", { cookie: viewer.cookie })).status).toBe(403)
    const summary = await s.call("GET", "/api/overview/summary", { cookie: op.cookie })
    expect(((await summary.json()) as { pendingAccess: number }).pendingAccess).toBe(2)

    expect(await approverEmails(s.db, [d.alpha.id])).toContain("olga@example.com")
    expect(await approverEmails(s.db, [d.alpha.id, d.beta.id])).not.toContain("olga@example.com")
    expect(await approverEmails(s.db, [d.alpha.id])).not.toContain("vic@example.com")

    const detail = async (cookie: string, id: string) =>
      (await (await s.call("GET", `/api/access/${id}`, { cookie })).json()) as {
        canDecide: boolean
        editor?: { maxMinutes: number }
      }
    expect(await detail(op.cookie, onAlpha)).toMatchObject({ canDecide: true, editor: { maxMinutes: 240 } })
    expect(await detail(s.owner.cookie, both)).toMatchObject({ canDecide: true })
    const attention = (await (await s.call("GET", "/api/overview/attention", { cookie: op.cookie })).json()) as {
      items: { kind: string; id: string; canDecide?: boolean }[]
    }
    expect(attention.items.filter((i) => i.kind === "access").map((i) => [i.id, i.canDecide])).toEqual(
      expect.arrayContaining([
        [own, true],
        [onAlpha, true],
      ]),
    )

    const post = (cookie: string, path: string, json: unknown = {}) => s.call("POST", path, { cookie, json })
    for (const action of ["deny", "revoke"]) {
      const refused = await post(op.cookie, `/api/access/${both}/${action}`)
      expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, "not_yours"])
    }
    expect((await post(op.cookie, `/api/access/${onAlpha}/deny`)).status).toBe(200)

    await s.db.delete(userInstances).where(eq(userInstances.userId, op.id))
    const lost = await post(s.owner.cookie, `/api/access/${own}/approve`, { revision: 0 })
    expect([lost.status, ((await lost.json()) as { error: string }).error]).toEqual([409, "owner_out_of_reach"])
    const [still] = await s.db.select().from(accessRequests).where(eq(accessRequests.id, own))
    expect(still?.status).toBe("pending")
    const hidden = await post(op.cookie, `/api/access/${onAlpha}/deny`)
    expect([hidden.status, ((await hidden.json()) as { error: string }).error]).toEqual([403, "not_yours"])

    await s.db.insert(userInstances).values({ userId: op.id, instanceId: d.alpha.id })
    await s.ctx.settings.set("email", { ...(await s.ctx.settings.get("email")), smtpHost: "smtp.invalid" })
    await s.ctx.settings.set("general", {
      ...(await s.ctx.settings.get("general")),
      publicUrl: "https://ops.example.com",
    })
    await s.ctx.settings.set("access", { ...(await s.ctx.settings.get("access")), notifyEmail: true })
    expect(
      await unheardCount(s.ctx, [
        { ids: [d.alpha.id], choice: null },
        { ids: [d.alpha.id, d.beta.id], choice: null },
        { ids: [d.alpha.id], choice: ["telegram"] },
      ]),
    ).toBe(1)
  })
})
