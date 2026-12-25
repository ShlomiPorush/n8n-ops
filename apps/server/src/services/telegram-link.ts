import { randomBytes } from "node:crypto"
import { and, eq, gt, isNotNull, isNull } from "drizzle-orm"
import type { Ctx } from "../context.ts"
import { telegramLinkCodes, user, userTelegram } from "../db/schema.ts"
import { roleOf } from "../http/middleware.ts"
import { allows } from "../http/user-policy.ts"
import { sha256 } from "../lib/crypto.ts"
import { telegramClient } from "./alerts.ts"
import { html } from "./telegram.ts"

const CODE_MS = 10 * 60_000
const START = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{32})$/

export class TelegramLinkError extends Error {}

export type MessageUpdate = {
  message?: {
    text?: string
    chat?: { id: number | string; type?: string }
    from?: { id: number; is_bot?: boolean; username?: string; first_name?: string }
  }
}

async function botName(tg: NonNullable<Awaited<ReturnType<typeof telegramClient>>>) {
  const me = await tg.api.getMe()
  if (!me.username) throw new TelegramLinkError("The Telegram bot has no username.")
  return me.username
}

async function linkReady(ctx: Ctx) {
  const tg = await telegramClient(ctx)
  const { publicUrl } = await ctx.settings.get("general")
  return tg?.secret && publicUrl ? tg : null
}

const pendingFor = (userId: string, telegramUserId?: number) =>
  and(
    eq(telegramLinkCodes.userId, userId),
    telegramUserId === undefined
      ? isNotNull(telegramLinkCodes.telegramUserId)
      : eq(telegramLinkCodes.telegramUserId, telegramUserId),
    gt(telegramLinkCodes.expiresAt, new Date()),
  )

export async function telegramLinkState(ctx: Ctx, userId: string) {
  const [linked] = await ctx.db
    .select({ name: userTelegram.telegramName, at: userTelegram.linkedAt })
    .from(userTelegram)
    .where(eq(userTelegram.userId, userId))
  const [pending] = await ctx.db
    .select({ name: telegramLinkCodes.telegramName, telegramUserId: telegramLinkCodes.telegramUserId })
    .from(telegramLinkCodes)
    .where(pendingFor(userId))
  return { ready: Boolean(await linkReady(ctx)), linked: linked ?? null, pending: pending ?? null }
}

export async function startTelegramLink(ctx: Ctx, userId: string) {
  const tg = await linkReady(ctx)
  if (!tg) throw new TelegramLinkError("Telegram is not set up in Settings yet. Ask an admin.")
  const bot = await botName(tg)
  const code = randomBytes(24).toString("base64url")
  const expiresAt = new Date(Date.now() + CODE_MS)
  await ctx.db
    .insert(telegramLinkCodes)
    .values({ userId, codeHash: sha256(code), expiresAt })
    .onConflictDoUpdate({
      target: telegramLinkCodes.userId,
      set: { codeHash: sha256(code), expiresAt, telegramUserId: null, telegramName: null },
    })
  return { url: `https://t.me/${bot}?start=${code}` }
}

export async function unlinkTelegram(ctx: Ctx, who: { id: string; username: string }) {
  const removed = await ctx.db.transaction(async (tx) => {
    await tx.delete(telegramLinkCodes).where(eq(telegramLinkCodes.userId, who.id))
    return tx.delete(userTelegram).where(eq(userTelegram.userId, who.id)).returning({ id: userTelegram.userId })
  })
  if (removed.length)
    await ctx.audit({ actor: who.username, action: "Telegram unlinked", target: who.username, via: "web" })
}

const telegramNameOf = (from: { username?: string; first_name?: string }) =>
  from.username ? `@${from.username}` : (from.first_name ?? null)

export async function handleTelegramMessage(ctx: Ctx, update: MessageUpdate): Promise<boolean> {
  const message = update.message
  const from = message?.from
  if (!message || !from || from.is_bot || message.chat?.type !== "private") return false
  const code = START.exec(message.text?.trim() ?? "")?.[1]
  if (!code) return false
  const tg = await telegramClient(ctx)
  if (!tg) return true
  const [claimed] = await ctx.db
    .update(telegramLinkCodes)
    .set({ telegramUserId: from.id, telegramName: telegramNameOf(from) })
    .where(
      and(
        eq(telegramLinkCodes.codeHash, sha256(code)),
        gt(telegramLinkCodes.expiresAt, new Date()),
        isNull(telegramLinkCodes.telegramUserId),
      ),
    )
    .returning({ userId: telegramLinkCodes.userId })
  await tg.api.send(
    String(message.chat?.id),
    claimed
      ? html`Now go back to n8n-ops and confirm there to finish linking.`
      : html`This link has expired. Make a new one on your n8n-ops Account page.`,
  )
  return true
}

export async function declineTelegramLink(ctx: Ctx, userId: string, telegramUserId: number) {
  await ctx.db.delete(telegramLinkCodes).where(pendingFor(userId, telegramUserId))
}

export async function confirmTelegramLink(ctx: Ctx, who: { id: string; username: string }, shown: number) {
  const linked = await ctx.db.transaction(async (tx) => {
    const [claimed] = await tx
      .delete(telegramLinkCodes)
      .where(pendingFor(who.id, shown))
      .returning({ telegramUserId: telegramLinkCodes.telegramUserId, name: telegramLinkCodes.telegramName })
    if (!claimed?.telegramUserId) return null
    const { telegramUserId, name } = claimed
    await tx.delete(userTelegram).where(eq(userTelegram.telegramUserId, telegramUserId))
    await tx
      .insert(userTelegram)
      .values({ userId: who.id, telegramUserId, telegramName: name })
      .onConflictDoUpdate({
        target: userTelegram.userId,
        set: { telegramUserId, telegramName: name, linkedAt: new Date() },
      })
    await ctx.audit(
      { actor: who.username, action: "Telegram linked", target: name ?? String(telegramUserId), via: "web" },
      tx,
    )
    return telegramUserId
  })
  if (linked === null)
    throw new TelegramLinkError("This link has expired, or Start was not pressed yet. Make a new link.")
  const tg = await telegramClient(ctx)
  await tg?.api
    .send(String(linked), html`Your Telegram is now linked to the n8n-ops user <b>${who.username}</b>.`)
    .catch((error: Error) => ctx.log.warn("could not tell Telegram about the link", { error: error.message }))
}

export async function linkedPresser(ctx: Ctx, telegramUserId: number | undefined) {
  if (telegramUserId === undefined) return null
  const [row] = await ctx.db
    .select({
      id: user.id,
      username: user.displayUsername,
      login: user.username,
      name: user.name,
      role: user.role,
      banned: user.banned,
      twoFactorEnabled: user.twoFactorEnabled,
    })
    .from(userTelegram)
    .innerJoin(user, eq(user.id, userTelegram.userId))
    .where(eq(userTelegram.telegramUserId, telegramUserId))
  if (!row) return null
  const role = roleOf(row)
  return {
    id: row.id,
    username: row.username ?? row.login ?? row.name,
    role,
    mayAct: !row.banned && row.twoFactorEnabled === true && allows(role, "act"),
  }
}
