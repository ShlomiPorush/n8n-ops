import type { Context } from "hono"
import { matchedRoutes } from "hono/route"
import type { Role } from "../db/schema.ts"

export type Need = "admin" | "act" | "read"

const ID = ":id{[0-9a-fA-F-]{36}}"

export const USER_ROUTES: Record<string, Need> = {
  "GET /api/access": "admin",
  "GET /api/access/ended": "admin",
  "GET /api/access/:id": "admin",
  "POST /api/access/:id/approve": "admin",
  "POST /api/access/:id/deny": "admin",
  "POST /api/access/:id/revoke": "admin",

  "GET /api/account/telegram": "read",
  "POST /api/account/telegram/link": "read",
  "POST /api/account/telegram/confirm": "read",
  "POST /api/account/telegram/decline": "read",
  "DELETE /api/account/telegram": "read",

  "GET /api/admin/keys": "admin",
  "POST /api/admin/keys/backup": "admin",
  "POST /api/admin/keys/backup/confirm": "admin",
  "GET /api/admin/keys/app": "admin",
  "GET /api/admin/tokens": "admin",
  "POST /api/admin/tokens": "admin",
  "DELETE /api/admin/tokens/:id": "admin",
  "GET /api/admin/agents": "admin",
  "POST /api/admin/agents/disconnect-all": "admin",
  "GET /api/admin/audit": "admin",
  "GET /api/admin/database": "admin",
  "GET /api/admin/database/status": "admin",
  "POST /api/admin/database/measure": "admin",
  "POST /api/admin/database/compact": "admin",

  "POST /api/alerts/test/telegram": "admin",
  "POST /api/alerts/test/email": "admin",
  "GET /api/alerts/report-preview": "admin",

  "GET /api/backups": "read",
  "GET /api/backups/:instanceId/runs": "read",
  "POST /api/backups/self/run": "admin",
  "POST /api/backups/:instanceId/run": "act",
  "POST /api/backups/runs/:runId/inspect": "admin",
  "POST /api/backups/runs/:runId/workflows/:workflowId": "admin",
  "POST /api/backups/runs/:runId/restores": "admin",
  "POST /api/backups/versions/:restoreId/inspect": "admin",
  "POST /api/backups/versions/:restoreId/workflows/:workflowId": "admin",
  "POST /api/backups/versions/:restoreId/restores": "admin",
  "POST /api/backups/restores/:id/confirm": "admin",
  "POST /api/backups/restores/:id/check": "admin",
  "GET /api/backups/restores/:id": "admin",
  "GET /api/backups/:instanceId/restores": "admin",

  "GET /api/destinations": "admin",
  "POST /api/destinations/host-key": "admin",
  "POST /api/destinations": "admin",
  "PATCH /api/destinations/:id": "admin",
  "POST /api/destinations/:id/test": "admin",
  "DELETE /api/destinations/:id": "admin",

  "GET /api/events": "read",

  "GET /api/instances": "read",
  "POST /api/instances": "admin",
  [`GET /api/instances/${ID}`]: "read",
  [`PUT /api/instances/${ID}/backup-destinations`]: "admin",
  [`PATCH /api/instances/${ID}`]: "admin",
  [`DELETE /api/instances/${ID}`]: "admin",
  [`POST /api/instances/${ID}/refresh`]: "act",
  [`GET /api/instances/${ID}/health-history`]: "read",
  [`GET /api/instances/${ID}/setup`]: "admin",
  [`POST /api/instances/${ID}/setup/api`]: "admin",
  [`POST /api/instances/${ID}/setup/health`]: "admin",
  [`POST /api/instances/${ID}/setup/worker`]: "admin",
  [`POST /api/instances/${ID}/setup/backup`]: "admin",
  [`POST /api/instances/${ID}/activate`]: "admin",
  [`DELETE /api/instances/${ID}/capabilities/:capability`]: "admin",
  "POST /api/instances/:id/export-credentials": "admin",

  "GET /api/overview": "read",
  "GET /api/overview/summary": "read",
  "GET /api/overview/attention": "read",

  "GET /api/problems": "read",
  "GET /api/problems/rows": "read",
  "GET /api/problems/:id": "read",
  "GET /api/problems/:id/failures/:failureId": "read",
  "POST /api/problems/:id/resolve": "act",
  "POST /api/problems/:id/reopen": "act",
  "POST /api/problems/:id/mute": "act",
  "POST /api/problems/:id/unmute": "act",
  "POST /api/problems/:id/workflows/:workflowId/resolve": "act",
  "POST /api/problems/:id/workflows/:workflowId/reopen": "act",
  "POST /api/problems/:id/workflows/:workflowId/mute": "act",
  "POST /api/problems/:id/workflows/:workflowId/unmute": "act",
  "POST /api/problems/:id/undo/:receipt": "act",
  "POST /api/problems/:id/merge": "act",
  "POST /api/problems/:id/workflows/:workflowId/split": "act",

  "GET /api/session": "read",
  "GET /api/session/me": "read",
  "POST /api/session/activity": "read",

  "GET /api/settings/:section": "admin",
  "PUT /api/settings/:section": "admin",

  "GET /api/setup/checklist": "admin",

  "GET /api/users": "admin",
  "POST /api/users": "admin",
  "PATCH /api/users/:id": "admin",
  "PUT /api/users/:id/role": "admin",
  "POST /api/users/:id/disable": "admin",
  "POST /api/users/:id/enable": "admin",
  "POST /api/users/:id/invite": "admin",
  "PUT /api/users/:id/instances": "admin",

  "GET /api/workers": "admin",
  "GET /api/workers/:id/health": "admin",
  "PUT /api/workers/:id/allowed": "admin",
  "POST /api/workers/:id/allowed/patterns": "admin",
  "POST /api/workers/pairing": "admin",
  "DELETE /api/workers/:id": "admin",

  "GET /api/workflows": "read",
  "POST /api/workflows/sync": "act",
  "POST /api/workflows/moves/preview": "admin",
  "POST /api/workflows/moves": "admin",

  "GET /connect/approve/:uid/request": "admin",
  "POST /connect/approve/:uid/decision": "admin",
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }
const NEED_RANK: Record<Need, number> = { read: 0, act: 1, admin: 2 }

export const allows = (role: Role, need: Need) => RANK[role] >= NEED_RANK[need]

export function routeKey(c: Context): string | null {
  const route = matchedRoutes(c).find((r) => r.method !== "ALL")
  return route ? `${route.method} ${route.path}` : null
}

export type RouteNeed = { kind: "none" } | { kind: "known"; need: Need } | { kind: "unknown"; key: string }

export function needOf(c: Context): RouteNeed {
  const key = routeKey(c)
  if (!key) return { kind: "none" }
  const need = USER_ROUTES[key]
  return need ? { kind: "known", need } : { kind: "unknown", key }
}
