import { type AnyColumn, eq, inArray, type SQL, sql } from "drizzle-orm"
import type { Db } from "../db/client.ts"
import { type Role, user, userAccess, userInstances } from "../db/schema.ts"
import { advisoryLocks } from "../lib/advisory-locks.ts"

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

export type Reach = readonly string[] | null

export const everything: Reach = null

export type Acting = Reach | { user: string }

export class UsersBusyError extends Error {
  constructor() {
    super("A change to users is being saved. Try again.")
  }
}

export async function reachNow(tx: Tx, acting: Acting): Promise<Reach> {
  if (acting === null || !("user" in acting)) return acting
  const [lock] = await tx.execute<{ held: boolean }>(
    sql`select pg_try_advisory_xact_lock_shared(${advisoryLocks.users}::bigint) as held`,
  )
  if (!lock?.held) throw new UsersBusyError()
  const [row] = await tx
    .select({ role: user.role, banned: user.banned, twoFactorEnabled: user.twoFactorEnabled })
    .from(user)
    .where(eq(user.id, acting.user))
  if (!row || row.banned || !row.twoFactorEnabled) return []
  if (row.role === "admin") return everything
  if (row.role !== "operator") return []
  return reachOf(tx, { id: acting.user, role: "operator" })
}

export async function reachOf(db: Db | Tx, who: { id: string; role: Role }): Promise<Reach> {
  if (who.role === "admin") return everything
  const [access] = await db
    .select({ all: userAccess.allInstances })
    .from(userAccess)
    .where(eq(userAccess.userId, who.id))
  if (access?.all) return everything
  const rows = await db
    .select({ id: userInstances.instanceId })
    .from(userInstances)
    .where(eq(userInstances.userId, who.id))
  return rows.map((r) => r.id)
}

export function inReach(column: AnyColumn, reach: Reach): SQL | undefined {
  if (reach === null) return undefined
  return reach.length ? inArray(column, [...reach]) : sql`false`
}

export const reaches = (reach: Reach, instanceId: string | null | undefined) =>
  reach === null || (instanceId != null && reach.includes(instanceId))

export const reachesAll = (reach: Reach, instanceIds: Iterable<string>) =>
  reach === null || [...instanceIds].every((id) => reach.includes(id))
