import { randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asc, desc, eq, sql } from "drizzle-orm"
import postgres from "postgres"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Ctx, Logger } from "../context.ts"
import { createDatabase, type Database } from "../db/client.ts"
import {
  affectedWorkflows,
  alertGroups,
  alertOutbox,
  instances,
  problems,
  type Role,
  telegramLinkCodes,
  user,
  userAccess,
  userInstances,
  userTelegram,
  workflows,
} from "../db/schema.ts"
import { createSecrets, sha256 } from "../lib/crypto.ts"
import { createSettings, type TelegramRoute } from "../lib/settings.ts"
import {
  dispatchAlerts,
  enqueueAlert,
  enqueueProblemAlert,
  handleTelegramCallback,
  type ProblemAlertReason,
  problemAlertSettings,
  sendTestTelegram,
  syncTelegramWebhook,
} from "./alerts.ts"
import { mergeProblems, splitAffectedWorkflow } from "./problems.ts"
import { everything } from "./reach.ts"
import { html } from "./telegram.ts"
import {
  confirmTelegramLink,
  declineTelegramLink,
  handleTelegramMessage,
  startTelegramLink,
  TelegramLinkError,
  telegramLinkState,
} from "./telegram-link.ts"

const adminUrl = process.env.MIGRATION_DATABASE_URL
if (!adminUrl) throw new Error("MIGRATION_DATABASE_URL is required (scripts/verify.sh sets it)")

const folder = join(import.meta.dirname, "../../drizzle")
const scratch = mkdtempSync(join(tmpdir(), "n8n-ops-alerts-"))
const admin = postgres(adminUrl, { max: 1, onnotice: () => {} })
const made: string[] = []
const open: Database[] = []

afterAll(async () => {
  for (const d of open) await d.close()
  for (const db of made) await admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`)
  await admin.end()
  rmSync(scratch, { recursive: true, force: true })
})

function migrationsUpTo(tag: string) {
  const dir = mkdtempSync(join(scratch, "m-"))
  cpSync(folder, dir, { recursive: true })
  const journal = JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] }
  journal.entries = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === tag) + 1)
  writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify(journal))
  return dir
}

async function freshDatabase(upTo?: string) {
  const name = `n8n_ops_alerts_${randomBytes(4).toString("hex")}`
  await admin.unsafe(`CREATE DATABASE "${name}"`)
  made.push(name)
  const url = new URL(adminUrl as string)
  url.pathname = `/${name}`
  const database = createDatabase(url.toString())
  open.push(database)
  await database.migrate(upTo ? migrationsUpTo(upTo) : folder)
  return { database, url: url.toString() }
}

type Call = { method: string; body: Record<string, unknown> }
function botApi() {
  const calls: Call[] = []
  const goneTopics = new Set<number>()
  const goneMessages = new Set<number>()
  const applied: Call[] = []
  let failNext = 0
  let failNextSends = 0
  let editGate: Promise<void> | null = null
  let nextId = 100
  let webhookUrl = ""
  let lastErrorDate = 0
  const answer = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
  const fetchStub = async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? ""
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    calls.push({ method, body })
    if (failNext > 0 || (method === "sendMessage" && failNextSends > 0)) {
      if (failNext > 0) failNext--
      else failNextSends--
      throw new TypeError("fetch failed")
    }
    const thread = body.message_thread_id as number | undefined
    if (method === "sendMessage" && thread && goneTopics.has(thread))
      return answer({ ok: false, error_code: 400, description: "Bad Request: message thread not found" })
    if (method === "editMessageText" && goneMessages.has(body.message_id as number))
      return answer({ ok: false, error_code: 400, description: "Bad Request: message to edit not found" })
    if (method === "sendMessage") return answer({ ok: true, result: { message_id: nextId++ } })
    if (method === "getMe") return answer({ ok: true, result: { username: "ops_bot" } })
    if (method === "setWebhook") webhookUrl = String(body.url)
    if (method === "getWebhookInfo")
      return answer({ ok: true, result: { url: webhookUrl, last_error_date: lastErrorDate } })
    if (method === "editMessageText") {
      const gate = editGate
      editGate = null
      if (gate) await gate
      applied.push({ method, body })
    }
    return answer({ ok: true, result: true })
  }
  return {
    calls,
    applied,
    goneTopics,
    goneMessages,
    failNextCalls: (n: number) => {
      failNext = n
    },
    failNextSends: (n: number) => {
      failNextSends = n
    },
    holdNextEdit: () => {
      let release = () => {}
      editGate = new Promise<void>((resolve) => {
        release = resolve
      })
      return release
    },
    sends: () => calls.filter((c) => c.method === "sendMessage"),
    edits: () => calls.filter((c) => c.method === "editMessageText"),
    registerElsewhere: (url: string) => {
      webhookUrl = url
    },
    failDelivery: () => {
      lastErrorDate = Math.ceil(Date.now() / 1000) + 1
    },
    fetchStub,
  }
}

let bot: ReturnType<typeof botApi>
beforeEach(() => {
  bot = botApi()
  vi.stubGlobal("fetch", bot.fetchStub)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

async function setup(
  telegram: { routes?: TelegramRoute[]; defaultThreadId?: number | null } = {},
  database?: Database,
) {
  const d = database ?? (await freshDatabase()).database
  const warnings: string[] = []
  const log: Logger = { info: () => {}, warn: (m) => warnings.push(m), error: (m) => warnings.push(m) }
  const secrets = createSecrets(randomBytes(32))
  const settings = createSettings(d.db)
  await settings.set("telegram", {
    botTokenEnc: secrets.encrypt(`1:${randomBytes(16).toString("hex")}`),
    chatId: "-100",
    webhookSecret: randomBytes(24).toString("hex"),
    routes: telegram.routes ?? [],
    defaultThreadId: telegram.defaultThreadId ?? null,
    accessThreadId: null,
  })
  await settings.set("alerts", { ...(await settings.get("alerts")), groupingWindowSec: 0, editWindowMin: 60 })
  const ctx = {
    db: d.db,
    secrets,
    settings,
    log,
    events: new EventEmitter(),
    audit: async () => {},
  } as unknown as Ctx
  const [a] = await d.db
    .insert(instances)
    .values({ name: "alpha", baseUrl: "http://n8n-a:5678", apiKeyEnc: "x" })
    .returning()
  const [b] = await d.db
    .insert(instances)
    .values({ name: "beta", baseUrl: "http://n8n-b:5678", apiKeyEnc: "x" })
    .returning()
  if (!a || !b) throw new Error("no instances")
  const link = async (telegramUserId: number, name: string, role: Role, reach: string[] | null = null) => {
    const id = randomBytes(8).toString("hex")
    await d.db.insert(user).values({
      id,
      name,
      email: `${id}@example.com`,
      username: name,
      displayUsername: name,
      role,
      twoFactorEnabled: true,
    })
    await d.db.insert(userAccess).values({ userId: id, allInstances: reach === null })
    for (const instanceId of reach ?? []) await d.db.insert(userInstances).values({ userId: id, instanceId })
    await d.db.insert(userTelegram).values({ userId: id, telegramUserId, telegramName: `@${name}` })
    return id
  }
  await link(1, "ops", "admin")
  let n = 0
  const problem = async (instanceId: string, workflowName: string, errorMessage = "connect ECONNREFUSED") => {
    n++
    const fp = sha256(errorMessage)
    await d.db.insert(problems).values({ errorMessage, fingerprint: fp }).onConflictDoNothing()
    const [owner] = await d.db.select().from(problems).where(eq(problems.fingerprint, fp))
    if (!owner) throw new Error("no problem")
    const [p] = await d.db
      .insert(affectedWorkflows)
      .values({
        problemId: owner.id,
        instanceId,
        workflowId: `w${n}`,
        workflowName,
        nodeName: "HTTP Request",
        errorMessage,
        fingerprint: `f${n}`,
        count: 1,
        firstSeen: new Date(),
        lastSeen: new Date(),
      })
      .returning()
    if (!p) throw new Error("no problem")
    return p
  }
  const dispatch = async () => {
    await d.db
      .update(alertOutbox)
      .set({ sendAfter: new Date(0) })
      .where(eq(alertOutbox.status, "pending"))
    await dispatchAlerts(ctx)
  }
  const enqueue = async (p: typeof affectedWorkflows.$inferSelect, reason: ProblemAlertReason = "new") =>
    enqueueProblemAlert(ctx, d.db, p, reason, await problemAlertSettings(ctx))
  return { ctx, db: d.db, a, b, problem, enqueue, warnings, dispatch, link }
}

const press = (group: typeof alertGroups.$inferSelect | undefined, action: "r" | "m") => ({
  callback_query: {
    id: "cb",
    data: `${action}:${group?.id}`,
    from: { id: 1, username: "ops" },
    message: { message_id: group?.telegramMessageId ?? 0, chat: { id: "-100" } },
  },
})

describe("Telegram forum topics", () => {
  it("routes by instance, workflow pattern and tag when queued, first match first, else the default topic", async () => {
    const routes: TelegramRoute[] = []
    const t = await setup({ routes, defaultThreadId: 99 })
    routes.push(
      { instanceId: t.b.id, threadId: 20 },
      { workflow: "^invoice|billing", threadId: 30 },
      { tag: "Finance", threadId: 40 },
    )
    await t.ctx.settings.set("telegram", { ...(await t.ctx.settings.get("telegram")), routes })
    const tagged = await t.problem(t.a.id, "Sync orders")
    await t.db.insert(workflows).values({
      instanceId: t.a.id,
      workflowId: tagged.workflowId,
      name: "Sync orders",
      active: true,
      triggerType: "schedule",
      structureHash: "h",
      nodeCount: 2,
      tags: ["finance"],
    })
    for (const p of [
      await t.problem(t.b.id, "Invoice export"),
      await t.problem(t.a.id, "Invoice export"),
      await t.problem(t.a.id, "Monthly BILLING"),
      tagged,
      await t.problem(t.a.id, "Something else"),
    ])
      await t.enqueue(p)
    await enqueueAlert(t.ctx, "health", html`down`, { instanceId: t.b.id })
    await enqueueAlert(t.ctx, "backup", html`n8n-ops backup failed`)
    const rows = await t.db.select().from(alertOutbox).orderBy(asc(alertOutbox.createdAt))
    expect(rows.map((r) => r.threadId)).toEqual([20, 30, 30, 40, 99, 20, 99])
  })

  it("never groups the same error across topics, and edits within a topic", async () => {
    const t = await setup()
    const routes: TelegramRoute[] = [{ instanceId: t.b.id, threadId: 13 }]
    await t.ctx.settings.set("telegram", { ...(await t.ctx.settings.get("telegram")), routes, defaultThreadId: 12 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.enqueue(await t.problem(t.b.id, "Sync orders"))
    await t.dispatch()
    expect(
      bot
        .sends()
        .map((c) => c.body.message_thread_id)
        .sort(),
    ).toEqual([12, 13])

    await t.enqueue(await t.problem(t.a.id, "Import leads"))
    await t.dispatch()
    expect(bot.sends()).toHaveLength(2)
    expect(bot.edits()).toHaveLength(1)
    const inTopic12 = bot.sends().find((c) => c.body.message_thread_id === 12)
    expect(String(bot.edits()[0]?.body.text)).toContain("Import leads")
    expect(String(bot.edits()[0]?.body.text)).toContain("Sync orders")
    const groups = await t.db.select().from(alertGroups)
    expect(groups.map((g) => [g.threadId, g.fellBack, g.affectedWorkflowIds.length]).sort()).toEqual([
      [12, false, 2],
      [13, false, 1],
    ])
    expect(inTopic12).toBeDefined()
  })

  it("sends to General with a note when the topic is gone, and keeps the note in later edits and button presses", async () => {
    const t = await setup({ defaultThreadId: 42 })
    bot.goneTopics.add(42)
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await enqueueAlert(t.ctx, "health", html`alpha is down`, { instanceId: t.a.id })
    await t.dispatch()
    const sends = bot.sends()
    expect(sends.map((c) => c.body.message_thread_id)).toEqual([42, undefined, 42, undefined])
    expect(String(sends[1]?.body.text)).toMatch(/^<i>Topic 42 was not found, so this went to General\.<\/i>\n<b>/)
    expect(String(sends[3]?.body.text)).toMatch(/^<i>Topic 42 was not found.*\nalpha is down$/)
    expect(t.warnings.filter((w) => w.includes("topic not found"))).toHaveLength(2)
    const [group] = await t.db.select().from(alertGroups)
    expect([group?.threadId, group?.fellBack]).toEqual([42, true])

    await t.enqueue(await t.problem(t.a.id, "Import leads"))
    await t.dispatch()
    expect(bot.sends()).toHaveLength(4)
    expect(String(bot.edits()[0]?.body.text)).toMatch(/^<i>Topic 42 was not found/)

    const handled = await handleTelegramCallback(t.ctx, {
      callback_query: {
        id: "cb1",
        data: `r:${group?.id}`,
        from: { id: 1, username: "ops" },
        message: { message_id: group?.telegramMessageId ?? 0, chat: { id: "-100" } },
      },
    })
    expect(handled).toBe(true)
    const pressed = bot.edits().at(-1)
    expect(String(pressed?.body.text)).toMatch(/^<i>Topic 42 was not found[\s\S]*Resolved by ops/)
    expect(bot.calls.filter((c) => c.method === "answerCallbackQuery")).toHaveLength(1)
  })

  it("sends a new message with every problem when the message to edit is gone", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const first = bot.sends()[0]
    const [group] = await t.db.select().from(alertGroups)
    bot.goneMessages.add(group?.telegramMessageId ?? 0)

    await t.enqueue(await t.problem(t.a.id, "Import leads"))
    await t.dispatch()
    await t.dispatch()
    expect(first).toBeDefined()
    expect(bot.edits()).toHaveLength(1)
    const again = bot.sends()[1]
    expect(again?.body.message_thread_id).toBe(7)
    expect(String(again?.body.text)).toContain("Sync orders")
    expect(String(again?.body.text)).toContain("Import leads")
    const closed = await t.db
      .select()
      .from(alertGroups)
      .where(eq(alertGroups.id, group?.id ?? ""))
    expect(closed[0]?.closedAt).not.toBeNull()
  })

  it("never edits the message of a failed send, and sends again on the retry", async () => {
    const t = await setup({ defaultThreadId: 5 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    bot.failNextCalls(1)
    await t.dispatch()
    const [pending] = await t.db.select().from(alertOutbox)
    expect([pending?.status, pending?.attempts]).toEqual(["pending", 1])
    await t.dispatch()
    expect(bot.edits()).toHaveLength(0)
    expect(bot.sends()).toHaveLength(2)
    const groups = await t.db.select().from(alertGroups)
    expect(groups.map((g) => [g.telegramMessageId > 0, g.closedAt === null]).sort()).toEqual([
      [false, false],
      [true, true],
    ])
  })

  it("tries an edit that failed again, and leaves the message as it is until then", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    await t.enqueue(await t.problem(t.a.id, "Import leads"))
    bot.failNextCalls(1)
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    expect(group?.closedAt).toBeNull()
    const pending = await t.db.select().from(alertOutbox).where(eq(alertOutbox.status, "pending"))
    expect(pending.map((r) => r.attempts)).toEqual([1])

    await t.dispatch()
    expect(bot.sends()).toHaveLength(1)
    const shown = String(bot.applied.at(-1)?.body.text)
    expect(shown).toContain("Sync orders")
    expect(shown).toContain("Import leads")
  })

  it("leaves other failures to the usual retry instead of falling back", async () => {
    const t = await setup({ defaultThreadId: 5 })
    await enqueueAlert(t.ctx, "health", html`alpha is down`, { instanceId: t.a.id })
    bot.failNextCalls(1)
    await t.dispatch()
    expect(bot.sends()).toHaveLength(1)
    const [row] = await t.db.select().from(alertOutbox)
    expect(row?.status).toBe("pending")
  })

  it("keeps the problems of a gone message when the new message fails, even past the edit window", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [gone] = await t.db.select().from(alertGroups)
    bot.goneMessages.add(gone?.telegramMessageId ?? 0)

    await t.enqueue(await t.problem(t.a.id, "Import leads"))
    bot.failNextSends(1)
    await t.dispatch()
    await t.dispatch()
    const pending = await t.db.select().from(alertOutbox).where(eq(alertOutbox.status, "pending"))
    expect(pending).toHaveLength(2)
    expect(pending.map((r) => r.affectedWorkflowId)).toEqual(expect.arrayContaining(gone?.affectedWorkflowIds ?? []))

    await t.db.update(alertGroups).set({ createdAt: new Date(Date.now() - 3 * 3600_000) })
    await t.dispatch()
    const last = bot.sends().at(-1)
    expect(String(last?.body.text)).toContain("Sync orders")
    expect(String(last?.body.text)).toContain("Import leads")
    const left = await t.db.select().from(alertOutbox).where(eq(alertOutbox.status, "pending"))
    expect(left).toHaveLength(0)
  })

  it("answers a button press at once, even while a dispatch is editing the same message", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    await t.enqueue(await t.problem(t.a.id, "Import leads"))

    const release = bot.holdNextEdit()
    const dispatching = t.dispatch()
    await new Promise((resolve) => setTimeout(resolve, 200))
    const press = handleTelegramCallback(t.ctx, {
      callback_query: {
        id: "cb2",
        data: `r:${group?.id}`,
        from: { id: 1, username: "ops" },
        message: { message_id: group?.telegramMessageId ?? 0, chat: { id: "-100" } },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(bot.calls.some((c) => c.method === "answerCallbackQuery")).toBe(true)
    release()
    await Promise.all([press, dispatching])
    const shown = String(bot.applied.at(-1)?.body.text)
    expect(shown).toContain("Import leads")
    expect(shown).toContain("Resolved by ops")
  })

  it("never says a press was done when it could not be saved", async () => {
    const t = await setup()
    const p = await t.problem(t.a.id, "Sync orders")
    await t.enqueue(p)
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    await t.db.execute(
      sql.raw(`
        CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
        CREATE TRIGGER refuse_write BEFORE UPDATE ON affected_workflows FOR EACH ROW EXECUTE FUNCTION refuse_write();
      `),
    )
    await handleTelegramCallback(t.ctx, press(group, "r")).catch(() => {})
    expect((await t.db.select().from(affectedWorkflows)).map((r) => r.status)).toEqual(["open"])
    const answers = bot.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body.text)
    expect(answers).toEqual(["n8n-ops could not save this. Press again, or open n8n-ops."])
    expect(bot.edits()).toEqual([])
  })

  it("does what a press asks when Telegram cannot be told", async () => {
    const t = await setup()
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    bot.failNextCalls(1)
    await handleTelegramCallback(t.ctx, press(group, "r")).catch(() => {})
    expect((await t.db.select().from(affectedWorkflows)).map((r) => r.status)).toEqual(["resolved"])
    expect(String(bot.applied.at(-1)?.body.text)).toContain("Resolved by ops")
  })

  it.each([
    { pressed: "m" as const, status: "resolved" as const },
    { pressed: "r" as const, status: "resolved" as const },
    { pressed: "m" as const, status: "muted" as const },
  ])("says what a problem already is when a press changes nothing: $pressed, $status", async ({ pressed, status }) => {
    const t = await setup()
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    await t.db.update(affectedWorkflows).set({ status, mutedUntil: new Date(Date.now() + 3600_000) })
    await handleTelegramCallback(t.ctx, press(group, pressed))
    const answers = bot.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body.text)
    expect(answers).toEqual([`This problem is already ${status}.`])
    expect(String(bot.applied.at(-1)?.body.text)).not.toContain("by ops")
  })

  it("shows the last of two presses, also when Telegram answers the first late", async () => {
    const t = await setup()
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    let release = () => {}
    const late = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (first && url.endsWith("/answerCallbackQuery")) {
        first = false
        await late
      }
      return bot.fetchStub(url, init)
    })
    const muting = handleTelegramCallback(t.ctx, press(group, "m"))
    await vi.waitFor(() => expect(bot.applied).toHaveLength(1))
    await handleTelegramCallback(t.ctx, press(group, "r"))
    release()
    await muting
    expect(bot.applied).toHaveLength(2)
    expect(String(bot.applied[1]?.body.text)).toContain("Resolved by ops")
  })

  it("never lets a button press and a new problem overwrite each other's edit", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    await t.enqueue(await t.problem(t.a.id, "Import leads"))

    const release = bot.holdNextEdit()
    const press = handleTelegramCallback(t.ctx, {
      callback_query: {
        id: "cb1",
        data: `m:${group?.id}`,
        from: { id: 1, username: "ops" },
        message: { message_id: group?.telegramMessageId ?? 0, chat: { id: "-100" } },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const dispatching = t.dispatch()
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    await Promise.all([press, dispatching])

    const shown = String(bot.applied.at(-1)?.body.text)
    expect(shown).toContain("Sync orders")
    expect(shown).toContain("Import leads")
  })

  it("says when the test message went to General", async () => {
    const t = await setup({ defaultThreadId: 42 })
    expect(await sendTestTelegram(t.ctx)).toEqual({ topicNotFound: false })
    expect(String(bot.sends().at(-1)?.body.text)).toBe("<b>n8n-ops test message</b>\nn8n-ops can send to this chat.")
    bot.goneTopics.add(42)
    expect(await sendTestTelegram(t.ctx)).toEqual({ topicNotFound: true })
  })

  it("delivers alerts queued before the upgrades to General, in a new message, and old buttons do nothing", async () => {
    const { database, url } = await freshDatabase("0006_backup_copy_leftovers")
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    const [inst] = await sql`insert into instances (name, base_url, api_key_enc) values ('old', 'http://n8n:5678', 'x')
      returning id`
    const [p] = await sql`insert into problems (instance_id, workflow_id, workflow_name, node_name, error_message,
      fingerprint, count, first_seen, last_seen)
      values (${inst?.id}, 'w1', 'Sync orders', 'HTTP Request', 'timeout', 'f1', 1, now(), now()) returning id`
    await sql`insert into alert_groups (group_key, telegram_message_id, problem_ids)
      values ('timeout', 55, ${JSON.stringify([p?.id])}::jsonb)`
    await sql`insert into alert_outbox (kind, group_key, problem_id, text, send_after)
      values ('problem', 'timeout', ${p?.id}, 'regression', now() - interval '1 minute'),
             ('health', null, null, 'old is down', now() - interval '1 minute')`
    await sql.end()
    await database.migrate(folder)

    const t = await setup({}, database)
    await t.dispatch()
    expect(bot.edits()).toEqual([])
    const sent = bot.sends().map((c) => [c.body.message_thread_id, String(c.body.text)])
    expect(sent).toHaveLength(2)
    expect(sent).toContainEqual([undefined, "old is down"])
    expect(sent.find(([, text]) => String(text).includes("Sync orders"))).toBeDefined()

    const [old] = await t.db.select().from(alertGroups).where(eq(alertGroups.telegramMessageId, 55))
    await handleTelegramCallback(t.ctx, {
      callback_query: {
        id: "cb-old",
        data: `r:${old?.id}`,
        from: { id: 1, username: "ops" },
        message: { message_id: 55, chat: { id: "-100" } },
      },
    })
    const [row] = await t.db
      .select()
      .from(affectedWorkflows)
      .where(eq(affectedWorkflows.id, p?.id as string))
    expect(row?.status).toBe("open")
    expect(bot.calls.at(-1)).toMatchObject({
      method: "answerCallbackQuery",
      body: { text: "This alert is no longer known." },
    })
  })

  it("a press on a message from before the regroup by cause changes nothing and says so", async () => {
    const t = await setup({ defaultThreadId: 7 })
    const audit = vi.fn(async () => {})
    t.ctx.audit = audit
    const row = await t.problem(t.a.id, "Sync orders")
    const [group] = await t.db
      .insert(alertGroups)
      .values({
        groupKey: "connect ECONNREFUSED",
        problemId: row.problemId,
        telegramMessageId: 55,
        affectedWorkflowIds: [row.id],
        beforeRegroup: true,
        closedAt: new Date(),
      })
      .returning()
    for (const action of ["r", "m"]) {
      const handled = await handleTelegramCallback(t.ctx, {
        callback_query: {
          id: `cb-${action}`,
          data: `${action}:${group?.id}`,
          from: { id: 1, username: "ops" },
          message: { message_id: 55, chat: { id: "-100" } },
        },
      })
      expect(handled).toBe(true)
    }
    const [after] = await t.db.select().from(affectedWorkflows).where(eq(affectedWorkflows.id, row.id))
    expect(after).toEqual(row)
    expect(audit).not.toHaveBeenCalled()
    expect(bot.calls.map((c) => [c.method, c.body.text])).toEqual([
      ["answerCallbackQuery", "This alert is from before the regrouping. Open n8n-ops to act."],
      ["answerCallbackQuery", "This alert is from before the regrouping. Open n8n-ops to act."],
    ])
  })

  it("a later message of a Problem, past the edit window, is short: only the new workflow, and how many now", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    await t.db.update(alertGroups).set({ createdAt: new Date(Date.now() - 3 * 3600_000) })
    await t.enqueue(await t.problem(t.b.id, "Import leads"), "joined")
    await t.dispatch()
    expect(bot.edits()).toHaveLength(0)
    const last = String(bot.sends().at(-1)?.body.text)
    expect(last).toContain("<b>Now in 2 workflows</b>")
    expect(last).toContain("Import leads")
    expect(last).not.toContain("Sync orders")
  })

  it("a later message keeps its short title when pressed, also after its Problem was merged", async () => {
    const t = await setup({ defaultThreadId: 7 })
    const first = await t.problem(t.a.id, "Sync orders")
    await t.enqueue(first)
    await t.dispatch()
    await t.db.update(alertGroups).set({ createdAt: new Date(Date.now() - 3 * 3600_000) })
    await t.enqueue(await t.problem(t.b.id, "Import leads"), "joined")
    await t.dispatch()
    const other = await t.problem(t.a.id, "Update stock", "another error")
    await mergeProblems(t.ctx, first.problemId, other.problemId, { reach: everything })
    const [later] = await t.db.select().from(alertGroups).orderBy(desc(alertGroups.createdAt)).limit(1)
    await handleTelegramCallback(t.ctx, {
      callback_query: {
        id: "cb-later",
        data: `r:${later?.id}`,
        from: { id: 1, username: "ops" },
        message: { message_id: later?.telegramMessageId ?? 0, chat: { id: "-100" } },
      },
    })
    const pressed = String(bot.edits().at(-1)?.body.text)
    expect(pressed).toContain("<b>Now in 3 workflows</b>")
    expect(pressed).toContain("Resolved by ops")
  })

  it("a problem that still fails after its mute gets a new message, also within the edit window", async () => {
    const t = await setup()
    const p = await t.problem(t.a.id, "Sync orders")
    await t.db.update(affectedWorkflows).set({ regression: true })
    await t.enqueue(p)
    await t.dispatch()
    await t.enqueue(p, "mute-ended")
    await t.dispatch()
    expect(bot.edits()).toEqual([])
    const text = String(bot.sends()[1]?.body.text)
    expect(text).toContain("<b>Still failing after the mute</b>")
    expect(text).toContain("Sync orders")
  })

  it("sets the webhook of a bot that replaced another in the same chat, and of each bot once", async () => {
    const t = await setup()
    await t.ctx.settings.set("general", {
      ...(await t.ctx.settings.get("general")),
      publicUrl: "https://ops.example.com",
    })
    const webhooks = () => bot.calls.filter((c) => c.method === "setWebhook").length
    await syncTelegramWebhook(t.ctx)
    await syncTelegramWebhook(t.ctx)
    expect(webhooks()).toBe(1)
    await t.ctx.settings.set("telegram", {
      ...(await t.ctx.settings.get("telegram")),
      botTokenEnc: t.ctx.secrets.encrypt(`2:${randomBytes(16).toString("hex")}`),
    })
    await syncTelegramWebhook(t.ctx)
    await syncTelegramWebhook(t.ctx)
    expect(webhooks()).toBe(2)
  })

  it("sets the webhook again when another server's late registration left Telegram on another address", async () => {
    const t = await setup()
    await t.ctx.settings.set("general", {
      ...(await t.ctx.settings.get("general")),
      publicUrl: "https://ops.example.com",
    })
    const webhooks = () => bot.calls.filter((c) => c.method === "setWebhook")
    await syncTelegramWebhook(t.ctx)
    bot.registerElsewhere("https://old.example.com/api/telegram/webhook")
    await syncTelegramWebhook(t.ctx)
    expect(webhooks()).toHaveLength(2)
    expect(webhooks()[1]?.body.url).toBe("https://ops.example.com/api/telegram/webhook")
    await syncTelegramWebhook(t.ctx)
    expect(webhooks()).toHaveLength(2)
    bot.failDelivery()
    await syncTelegramWebhook(t.ctx)
    expect(webhooks()).toHaveLength(3)
  })

  it("a workflow split away is never listed in its old Problem's message again", async () => {
    const t = await setup({ defaultThreadId: 7 })
    const first = await t.problem(t.a.id, "Sync orders")
    const second = await t.problem(t.a.id, "Import leads")
    await t.enqueue(first)
    await t.enqueue(second)
    await t.dispatch()
    expect(bot.sends()).toHaveLength(1)
    await splitAffectedWorkflow(t.ctx, first.problemId, second.id, { reach: everything })
    await t.enqueue(await t.problem(t.a.id, "Update stock"), "joined")
    await t.dispatch()
    const edited = String(bot.edits().at(-1)?.body.text)
    expect(edited).toContain("Sync orders")
    expect(edited).toContain("Update stock")
    expect(edited).not.toContain("Import leads")
  })

  it("an alert queued before a Split goes out with the Problem the workflow is in when sent", async () => {
    const t = await setup({ defaultThreadId: 7 })
    const first = await t.problem(t.a.id, "Sync orders")
    await t.enqueue(first)
    await t.dispatch()
    const second = await t.problem(t.a.id, "Import leads")
    await t.enqueue(second, "joined")
    await splitAffectedWorkflow(t.ctx, first.problemId, second.id, { reach: everything })
    await t.dispatch()
    expect(bot.edits()).toHaveLength(0)
    expect(String(bot.sends().at(-1)?.body.text)).toContain("Import leads")
    const groups = await t.db.select().from(alertGroups)
    expect(new Set(groups.map((g) => g.problemId)).size).toBe(2)
  })
})

describe("Telegram buttons for linked users", () => {
  const pressAs = (t: Awaited<ReturnType<typeof setup>>, from: number, data: string, messageId: number) =>
    handleTelegramCallback(t.ctx, {
      callback_query: {
        id: `cb-${from}`,
        data,
        from: { id: from },
        message: { message_id: messageId, chat: { id: "-100" } },
      },
    })
  const lastAnswer = () => bot.calls.filter((c) => c.method === "answerCallbackQuery").at(-1)?.body.text
  const statuses = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await t.db.select({ status: affectedWorkflows.status }).from(affectedWorkflows)).map((r) => r.status)

  it("does nothing for a Telegram account that is not linked, or linked to a viewer", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.enqueue(await t.problem(t.a.id, "Sync orders"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    await pressAs(t, 99, `r:${group?.id}`, group?.telegramMessageId ?? 0)
    expect(lastAnswer()).toBe("Link your Telegram on your n8n-ops Account page to use these buttons.")
    await t.link(5, "vera", "viewer")
    await pressAs(t, 5, `r:${group?.id}`, group?.telegramMessageId ?? 0)
    expect(lastAnswer()).toBe("Your role does not allow this. Ask an admin.")
    expect(await statuses(t)).toEqual(["open"])
  })

  it("lets an operator act only on problems whose instances they all reach", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.link(6, "otto", "operator", [t.a.id])
    await t.enqueue(await t.problem(t.a.id, "Sync orders", "shared failure"))
    await t.enqueue(await t.problem(t.b.id, "Import leads", "shared failure"))
    await t.dispatch()
    const [group] = await t.db.select().from(alertGroups)
    await pressAs(t, 6, `r:${group?.id}`, group?.telegramMessageId ?? 0)
    expect(lastAnswer()).toBe(
      "This problem also affects instances you cannot reach. Open n8n-ops to act on your own workflows.",
    )
    expect(await statuses(t)).toEqual(["open", "open"])
    await t.db.update(userAccess).set({ allInstances: true })
    await pressAs(t, 6, `r:${group?.id}`, group?.telegramMessageId ?? 0)
    expect(lastAnswer()).toBe("Marked as resolved")
    expect(await statuses(t)).toEqual(["resolved", "resolved"])
  })

  it("links the Telegram account that pressed Start only once its user confirms it in n8n-ops", async () => {
    const t = await setup({ defaultThreadId: 7 })
    await t.ctx.settings.set("general", { ...(await t.ctx.settings.get("general")), publicUrl: "https://ops.example" })
    const id = await t.link(7, "nina", "operator")
    await t.db.delete(userTelegram).where(eq(userTelegram.userId, id))
    const nina = { id, username: "nina" }
    const { url } = await startTelegramLink(t.ctx, id)
    const code = new URL(url).searchParams.get("start") ?? ""
    expect(url.startsWith("https://t.me/ops_bot?start=")).toBe(true)
    const start = (chatType: string, from: number) =>
      handleTelegramMessage(t.ctx, {
        message: {
          text: `/start ${code}`,
          chat: { id: from, type: chatType },
          from: { id: from, username: `tg${from}` },
        },
      })
    const linkedTo = async () =>
      (await t.db.select().from(userTelegram).where(eq(userTelegram.userId, id)))[0]?.telegramUserId ?? null
    await expect(confirmTelegramLink(t.ctx, nina, 70)).rejects.toThrow(/Start was not pressed/)
    expect(await start("group", 70)).toBe(false)
    expect(await start("private", 70)).toBe(true)
    expect(String(bot.sends().at(-1)?.body.text)).toContain("confirm there")
    expect(await linkedTo()).toBeNull()
    expect((await telegramLinkState(t.ctx, id)).pending).toEqual({ name: "@tg70", telegramUserId: 70 })
    expect(await start("private", 71)).toBe(true)
    expect(String(bot.sends().at(-1)?.body.text)).toContain("This link has expired")
    expect((await telegramLinkState(t.ctx, id)).pending).toEqual({ name: "@tg70", telegramUserId: 70 })
    await expect(confirmTelegramLink(t.ctx, nina, 71)).rejects.toThrow(TelegramLinkError)
    await declineTelegramLink(t.ctx, id, 71)
    expect((await telegramLinkState(t.ctx, id)).pending).toEqual({ name: "@tg70", telegramUserId: 70 })
    await confirmTelegramLink(t.ctx, nina, 70)
    expect(await linkedTo()).toBe(70)
    expect(await t.db.select().from(telegramLinkCodes)).toEqual([])
    expect(String(bot.sends().at(-1)?.body.text)).toContain("linked to the n8n-ops user <b>nina</b>")
    await expect(confirmTelegramLink(t.ctx, nina, 70)).rejects.toThrow(TelegramLinkError)
    const again = new URL((await startTelegramLink(t.ctx, id)).url).searchParams.get("start") ?? ""
    await handleTelegramMessage(t.ctx, {
      message: { text: `/start ${again}`, chat: { id: 72, type: "private" }, from: { id: 72, username: "tg72" } },
    })
    await declineTelegramLink(t.ctx, id, 72)
    expect((await telegramLinkState(t.ctx, id)).pending).toBeNull()
    expect(await linkedTo()).toBe(70)
  })
})
