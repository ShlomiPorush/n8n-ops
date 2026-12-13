import { randomBytes } from "node:crypto"
import type { Db } from "./client.ts"
import { user } from "./schema.ts"

const owners = new WeakMap<Db, Promise<string>>()

export function tokenOwner(db: Db): Promise<string> {
  let owner = owners.get(db)
  if (!owner) {
    const id = randomBytes(12).toString("hex")
    owner = db
      .insert(user)
      .values({ id, name: "owner", email: `owner-${id}@n8n-ops.local`, role: "admin", twoFactorEnabled: true })
      .then(() => id)
    owners.set(db, owner)
  }
  return owner
}
