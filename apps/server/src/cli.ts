import { randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { and, eq, isNotNull } from "drizzle-orm"
import { createAuth } from "./auth/auth.ts"
import { loadConfig } from "./config.ts"
import type { Ctx } from "./context.ts"
import { createDatabase } from "./db/client.ts"
import { account, session, twoFactor, user } from "./db/schema.ts"
import { createAudit } from "./lib/audit.ts"
import { loadOrCreateAppKey } from "./lib/crypto.ts"
import { endAgentsOf } from "./oauth/agents.ts"

const [command, wanted] = process.argv.slice(2)
if (command !== "reset-password") {
  console.error("Usage: node dist/cli.js reset-password [username]")
  process.exit(2)
}

const config = loadConfig()
const database = createDatabase(config.databaseUrl)
const { key } = await loadOrCreateAppKey(config.appKeyPath)
const auth = createAuth(database.db, key, config.publicUrl)
const db = database.db

const users = await db
  .select({ id: user.id, username: user.username, name: user.name })
  .from(user)
  .where(wanted ? eq(user.username, wanted.toLowerCase()) : undefined)
  .limit(2)
const stop = async (message: string) => {
  console.error(message)
  await database.close()
  process.exit(1)
}
if (users.length === 0)
  await stop(wanted ? `No user is named ${wanted}.` : "No account exists yet. Open the web UI to create it.")
if (users.length > 1) await stop("There are several users. Name one: reset-password <username>")
const u = users[0] as (typeof users)[number]
const [credential] = await db
  .select({ id: account.id })
  .from(account)
  .where(and(eq(account.userId, u.id), eq(account.providerId, "credential"), isNotNull(account.password)))
if (!credential)
  await stop("This user has not accepted the invite yet. An admin copies a new invite link on the Users page.")

const password = randomBytes(18).toString("base64url")
const hash = await (await auth.$context).password.hash(password)
const agentCtx = { db, audit: createAudit(db), events: new EventEmitter() } as unknown as Ctx
await db.transaction(async (tx) => {
  await endAgentsOf(agentCtx, tx, u.id, "identity", { by: "operator", via: "cli" })
  await tx.update(account).set({ password: hash, updatedAt: new Date() }).where(eq(account.userId, u.id))
  await tx.delete(twoFactor).where(eq(twoFactor.userId, u.id))
  await tx.update(user).set({ twoFactorEnabled: false, updatedAt: new Date() }).where(eq(user.id, u.id))
  await tx.delete(session).where(eq(session.userId, u.id))
  await createAudit(db)(
    { actor: "operator", action: "Password reset from the server", target: u.username ?? u.name, via: "cli" },
    tx,
  )
})

console.log(`Username: ${u.username ?? u.name}`)
console.log(`New password: ${password}`)
console.log(
  "Two-factor was turned off and must be set up again after signing in. Change the password on the Account page.",
)
await database.close()
