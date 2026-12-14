import { randomUUID } from "node:crypto"
import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm"
import { z } from "zod"
import { INVITE_HOURS, LOGIN_DOMAIN, onResetLink, USERNAME_MAX, USERNAME_PATTERN } from "../auth/auth.ts"
import { type Ctx, changed } from "../context.ts"
import { instances, type Role, user, userAccess, userInstances, verification } from "../db/schema.ts"
import { roleOf } from "../http/middleware.ts"
import { advisoryLocks } from "../lib/advisory-locks.ts"
import { endConnectionsOf } from "../oauth/agents.ts"
import { button, kv, paragraph, render } from "./email-layout.ts"
import { sendEmail } from "./reports.ts"

export const ROLES = ["admin", "operator", "viewer"] as const satisfies readonly Role[]

export const usernameSchema = z
  .string()
  .min(3)
  .max(USERNAME_MAX)
  .regex(USERNAME_PATTERN, "letters, digits, dot, dash and underscore only")

export const emailSchema = z
  .string()
  .trim()
  .max(254)
  .pipe(z.email("a valid email address"))
  .refine((e) => !isPlaceholderEmail(e), "a real email address")

export const isPlaceholderEmail = (email: string) => email.toLowerCase().endsWith(`@${LOGIN_DOMAIN}`)

export const placeholderEmail = () => `${randomUUID()}@${LOGIN_DOMAIN}`

export type UserStatus = "active" | "invited" | "disabled"

export class UserChangeError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "busy"
      | "last_admin"
      | "self"
      | "taken"
      | "not_invited"
      | "no_mail"
      | "invited"
      | "unknown_instance",
    message: string,
  ) {
    super(message)
  }
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }

type Who = { id: string; username: string }
type Tx = Parameters<Parameters<Ctx["db"]["transaction"]>[0]>[0]

const hasPassword = sql<boolean>`exists (${sql.raw(
  `select 1 from "auth_account" where "auth_account"."user_id" = "auth_user"."id" and "auth_account"."provider_id" = 'credential' and "auth_account"."password" is not null`,
)})`

export type InstanceAccess = { all: boolean; ids: string[] }

async function accessOf(db: Tx | Ctx["db"], ids?: string[]) {
  const [rows, listed] = await Promise.all([
    db
      .select()
      .from(userAccess)
      .where(ids ? inArray(userAccess.userId, ids) : undefined),
    db
      .select()
      .from(userInstances)
      .where(ids ? inArray(userInstances.userId, ids) : undefined),
  ])
  return (userId: string): InstanceAccess => ({
    all: rows.find((r) => r.userId === userId)?.allInstances ?? false,
    ids: listed.filter((r) => r.userId === userId).map((r) => r.instanceId),
  })
}

async function mustExist(db: Ctx["db"] | Tx, ids: string[]) {
  if (!ids.length) return
  const known = await db.select({ id: instances.id }).from(instances).where(inArray(instances.id, ids))
  if (known.length !== ids.length)
    throw new UserChangeError("unknown_instance", "One of the chosen instances no longer exists. Reload the page.")
}

async function saveAccess(tx: Tx, userId: string, access: InstanceAccess) {
  const ids = [...new Set(access.ids)]
  await mustExist(tx, ids)
  await tx
    .insert(userAccess)
    .values({ userId, allInstances: access.all })
    .onConflictDoUpdate({ target: userAccess.userId, set: { allInstances: access.all } })
  await tx.delete(userInstances).where(eq(userInstances.userId, userId))
  if (ids.length) await tx.insert(userInstances).values(ids.map((instanceId) => ({ userId, instanceId })))
}

const losesInstances = (before: InstanceAccess, after: InstanceAccess) =>
  before.all ? !after.all : !after.all && before.ids.some((id) => !after.ids.includes(id))

export async function listUsers(ctx: Ctx) {
  const rows = await ctx.db
    .select({
      id: user.id,
      username: user.displayUsername,
      login: user.username,
      name: user.name,
      email: user.email,
      role: user.role,
      banned: user.banned,
      twoFactor: user.twoFactorEnabled,
      hasPassword,
      createdAt: user.createdAt,
    })
    .from(user)
    .orderBy(asc(user.username))
  const access = await accessOf(ctx.db)
  return rows.map((r) => ({
    id: r.id,
    username: r.username ?? r.login ?? r.name,
    email: isPlaceholderEmail(r.email) ? null : r.email,
    role: roleOf(r),
    status: statusOf(r),
    twoFactor: Boolean(r.twoFactor),
    instances: access(r.id),
    createdAt: r.createdAt,
  }))
}

const statusOf = (r: { banned: boolean | null; hasPassword: boolean }): UserStatus =>
  r.banned ? "disabled" : r.hasPassword ? "active" : "invited"

async function find(ctx: Ctx | { db: Tx }, id: string) {
  const [row] = await ctx.db
    .select({
      id: user.id,
      username: user.displayUsername,
      login: user.username,
      name: user.name,
      email: user.email,
      role: user.role,
      banned: user.banned,
      hasPassword,
    })
    .from(user)
    .where(eq(user.id, id))
  if (!row) throw new UserChangeError("not_found", "This user does not exist.")
  return { ...row, name: row.username ?? row.login ?? row.name, role: roleOf(row), status: statusOf(row) }
}

async function holdUsersLock(tx: Tx) {
  const [row] = await tx.execute<{ held: boolean }>(
    sql`select pg_try_advisory_xact_lock(${advisoryLocks.users}::bigint) as held`,
  )
  if (!row?.held) throw new UserChangeError("busy", "Another change to users is being saved. Try again.")
}

export async function withUsersLock<T>(ctx: Ctx, work: (tx: Tx) => Promise<T>): Promise<T> {
  return ctx.db.transaction(async (tx) => {
    await holdUsersLock(tx)
    return work(tx)
  })
}

async function otherAdmins(tx: Tx, except: string) {
  const [row] = await tx
    .select({ n: count() })
    .from(user)
    .where(
      and(
        eq(user.role, "admin"),
        ne(user.id, except),
        sql`coalesce(${user.banned}, false) = false`,
        eq(user.twoFactorEnabled, true),
      ),
    )
  return row?.n ?? 0
}

const headersOf = (request: Request) => ({ headers: request.headers })

export async function createUser(
  ctx: Ctx,
  request: Request,
  who: Who,
  input: { username: string; email?: string; role: Role; instances: InstanceAccess },
) {
  const { auth } = await ctx.auth()
  const email = input.email?.toLowerCase() ?? placeholderEmail()
  const taken = await ctx.db
    .select({ id: user.id })
    .from(user)
    .where(sql`lower(${user.username}) = lower(${input.username}) or lower(${user.email}) = ${email}`)
  if (taken.length) throw new UserChangeError("taken", "A user with this username or email already exists.")
  const access: InstanceAccess = input.role === "admin" ? { all: true, ids: [] } : input.instances
  await mustExist(ctx.db, [...new Set(access.ids)])
  const created = await auth.api.createUser({
    ...headersOf(request),
    body: {
      email,
      name: input.username,
      role: input.role,
      data: { username: input.username.toLowerCase(), displayUsername: input.username },
    },
  })
  await ctx.db.transaction((tx) => saveAccess(tx, created.user.id, access))
  await ctx.audit({
    actor: who.username,
    action: "User created",
    target: `${input.username} (${input.role})`,
    via: "web",
  })
  return created.user.id
}

export async function updateEmail(ctx: Ctx, request: Request, who: Who, id: string, email: string) {
  const target = await find(ctx, id)
  if (target.status === "invited")
    throw new UserChangeError(
      "invited",
      "An invited user's email stays as it was invited. Disable this user and add a new one instead.",
    )
  const [other] = await ctx.db
    .select({ id: user.id })
    .from(user)
    .where(and(sql`lower(${user.email}) = lower(${email})`, ne(user.id, id)))
  if (other) throw new UserChangeError("taken", "Another user has this email.")
  const { auth } = await ctx.auth()
  await auth.api.adminUpdateUser({ ...headersOf(request), body: { userId: id, data: { email: email.toLowerCase() } } })
  await ctx.audit({ actor: who.username, action: "User email changed", target: target.name, via: "web" })
}

export async function changeRole(ctx: Ctx, request: Request, who: Who, id: string, role: Role) {
  if (id === who.id) throw new UserChangeError("self", "Another admin must change your role.")
  const { auth } = await ctx.auth()
  const result = await withUsersLock(ctx, async (tx) => {
    const target = await find({ db: tx }, id)
    if (target.role === role) return null
    if (target.role === "admin" && (await otherAdmins(tx, id)) === 0)
      throw new UserChangeError("last_admin", "n8n-ops needs at least one active admin with two-factor.")
    const fewerRights = RANK[role] < RANK[target.role]
    if (fewerRights) await endRightsOf(ctx, tx, id, who)
    await ctx.audit(
      {
        actor: who.username,
        action: "User role changed",
        target: `${target.name} (${target.role} → ${role})`,
        via: "web",
      },
      tx,
    )
    await auth.api.revokeUserSessions({ ...headersOf(request), body: { userId: id } })
    await auth.api.setRole({ ...headersOf(request), body: { userId: id, role } })
    return { fewerRights }
  })
  if (result?.fewerRights) changed(ctx, "access", "overview")
}

export async function disableUser(ctx: Ctx, request: Request, who: Who, id: string) {
  if (id === who.id) throw new UserChangeError("self", "Another admin must disable your account.")
  const { auth } = await ctx.auth()
  const done = await withUsersLock(ctx, async (tx) => {
    const target = await find({ db: tx }, id)
    if (target.status === "disabled") return false
    if (target.role === "admin" && (await otherAdmins(tx, id)) === 0)
      throw new UserChangeError("last_admin", "n8n-ops needs at least one active admin with two-factor.")
    await endRightsOf(ctx, tx, id, who)
    await dropInviteLinks(tx, id)
    await ctx.audit({ actor: who.username, action: "User disabled", target: target.name, via: "web" }, tx)
    await auth.api.banUser({ ...headersOf(request), body: { userId: id } })
    return true
  })
  if (done) changed(ctx, "access", "overview")
}

export async function enableUser(ctx: Ctx, request: Request, who: Who, id: string) {
  const target = await find(ctx, id)
  if (target.status !== "disabled") return
  const { auth } = await ctx.auth()
  await dropInviteLinks(ctx.db, id)
  await auth.api.unbanUser({ ...headersOf(request), body: { userId: id } })
  await ctx.audit({ actor: who.username, action: "User enabled", target: target.name, via: "web" })
}

export async function setInstances(ctx: Ctx, request: Request, who: Who, id: string, after: InstanceAccess) {
  const { auth } = await ctx.auth()
  await withUsersLock(ctx, async (tx) => {
    const target = await find({ db: tx }, id)
    const before = (await accessOf(tx, [id]))(id)
    const fewerRights = target.role !== "admin" && losesInstances(before, after)
    await saveAccess(tx, id, after)
    if (fewerRights) await endRightsOf(ctx, tx, id, who)
    await ctx.audit(
      {
        actor: who.username,
        action: "User instances changed",
        target: target.name,
        via: "web",
        details: { all: after.all, instances: after.all ? [] : after.ids.length },
      },
      tx,
    )
    if (fewerRights) await auth.api.revokeUserSessions({ ...headersOf(request), body: { userId: id } })
  })
  changed(ctx, "access", "overview")
}

const dropInviteLinks = (db: Tx | Ctx["db"], id: string) => db.delete(verification).where(eq(verification.value, id))

async function endRightsOf(ctx: Ctx, tx: Tx, id: string, who: Who) {
  await endConnectionsOf(ctx, tx, id, "rights", { by: who.username, via: "web" })
}

type Delivery = "email" | "copy"
type Pending = { userId: string; base: string; link?: string }
export type InviteResult = { kind: "mailed" } | { kind: "copy"; link: string } | { kind: "failed"; message: string }

const pending = new WeakMap<Request, Pending>()

export function inviteLink(base: string, token: string) {
  return `${base.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`
}

export function registerInviteLinks() {
  onResetLink(async ({ userId, token }, request) => {
    const job = request ? pending.get(request) : undefined
    if (job && job.userId === userId) job.link = inviteLink(job.base, token)
  })
}

export async function mailReady(ctx: Ctx) {
  const [email, general] = await Promise.all([ctx.settings.get("email"), ctx.settings.get("general")])
  return Boolean(email.smtpHost && general.publicUrl)
}

export async function invite(ctx: Ctx, who: Who, id: string, delivery: Delivery, base: string): Promise<InviteResult> {
  const { auth } = await ctx.auth()
  const { target, link } = await withUsersLock(ctx, async (tx) => {
    const target = await find({ db: tx }, id)
    if (target.status !== "invited")
      throw new UserChangeError(
        "not_invited",
        target.status === "disabled"
          ? "This user is disabled."
          : "This user has already set a password. They change it on their Account page.",
      )
    if (delivery === "email") {
      if (isPlaceholderEmail(target.email)) throw new UserChangeError("no_mail", "This user has no email address.")
      if (!(await mailReady(ctx)))
        throw new UserChangeError("no_mail", "Sending email needs the SMTP server and the public URL in Settings.")
    }
    const request = new Request(new URL("/api/users/invite", base), { method: "POST" })
    const job: Pending = { userId: id, base }
    pending.set(request, job)
    await dropInviteLinks(tx, id)
    await auth.api.requestPasswordReset({ body: { email: target.email }, request, asResponse: false })
    return { target, link: job.link }
  })
  const result = await deliver(ctx, delivery, link, target)
  await ctx.audit({
    actor: who.username,
    action:
      result.kind === "failed" ? "Invite failed" : result.kind === "mailed" ? "Invite sent" : "Invite link copied",
    target: target.name,
    via: "web",
    ...(result.kind === "failed" ? { details: { error: result.message } } : {}),
  })
  return result
}

async function deliver(
  ctx: Ctx,
  delivery: Delivery,
  link: string | undefined,
  target: { name: string; email: string },
): Promise<InviteResult> {
  if (!link) return { kind: "failed", message: "The invite link was not made. Try again." }
  if (delivery === "copy") return { kind: "copy", link }
  try {
    await sendEmail(ctx, inviteEmail(link, target.name), {}, [target.email])
    return { kind: "mailed" }
  } catch (error) {
    return { kind: "failed", message: (error as Error).message }
  }
}

function inviteEmail(link: string, username: string) {
  const hours = `${INVITE_HOURS} hours`
  return {
    subject: "n8n-ops: you are invited",
    text: [
      "You are invited to n8n-ops.",
      "",
      `Your username: ${username}`,
      `Choose your password: ${link}`,
      "",
      `The link works for ${hours}. After you choose a password, you sign in with your username and set up two-factor authentication.`,
    ].join("\n"),
    html: render({
      title: "You are invited to n8n-ops",
      topic: "Invite",
      tone: "info",
      intro: `Choose your password, then sign in with your username and set up two-factor authentication. The link works for ${hours}.`,
      blocks: [
        kv([["Your username", username]]),
        button("Choose your password", link),
        paragraph("If you did not expect this, ignore this email.", true),
      ],
    }),
  }
}
