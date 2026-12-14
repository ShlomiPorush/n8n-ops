import type { Ctx } from "../context.ts"
import type { Role } from "../db/schema.ts"
import type { Reach } from "../services/reach.ts"
import type { SessionStatus } from "../services/session-policy.ts"

export type Actor =
  | { kind: "user"; id: string; username: string; role: Role; twoFactorEnabled: boolean; sessionId: string }
  | {
      kind: "token"
      id: string
      name: string
      tokenKind: "mcp" | "rest"
      canRequestAccess: boolean
      manual: boolean
      owner: { id: string; role: Role }
    }

export type Env = { Variables: { actor: Actor; ctx: Ctx; session: SessionStatus; reach: Reach } }

export function actorName(actor: Actor): string {
  return actor.kind === "user" ? actor.username : tokenActor(actor)
}

export function tokenActor(token: { id: string; name: string }): string {
  return `token:${token.name} #${token.id.slice(0, 8)}`
}
