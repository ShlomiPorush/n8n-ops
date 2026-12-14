import { and, asc, count, desc, eq, ilike, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm"
import type { Ctx } from "../context.ts"
import { backupRuns, type Health, instances, workflows } from "../db/schema.ts"
import { likeContains } from "../lib/like.ts"
import { grantableScopes } from "./access.ts"
import { HIDDEN_BACKUP_ERROR } from "./backups.ts"
import { currentHealth, type HealthNow } from "./collection.ts"
import { checkFacts } from "./health-history.ts"
import { activeOnly, effectiveScopes, latestN8nVersion } from "./instances.ts"
import { problemDetail, problemFailure, problemPage, regroupedView } from "./problem-view.ts"
import { inReach, type Reach } from "./reach.ts"

export type AgentScope = { admin: boolean; reach: Reach }

export async function agentProblems(
  ctx: Ctx,
  { reach }: AgentScope,
  opts: { status?: string; instance?: string; q?: string; limit?: number },
) {
  let instanceId: string | undefined
  if (opts.instance) {
    const [row] = await ctx.db
      .select({ id: instances.id })
      .from(instances)
      .where(and(eq(instances.name, opts.instance), inReach(instances.id, reach)))
    if (!row) return []
    instanceId = row.id
  }
  const { items } = await problemPage(ctx, {
    status: opts.status ?? "open",
    instanceId,
    q: opts.q,
    limit: Math.min(opts.limit ?? 50, 200),
    order: "recent",
    reach,
  })
  return items
}

export async function agentProblem(ctx: Ctx, { reach }: AgentScope, id: string, affectedWorkflowId?: string) {
  return (await regroupedView(ctx, reach, id)) ?? problemDetail(ctx, reach, id, affectedWorkflowId)
}

export async function agentFailure(
  ctx: Ctx,
  { reach }: AgentScope,
  problemId: string,
  failureId?: string,
  affectedWorkflowId?: string,
) {
  return problemFailure(ctx, reach, problemId, { failure: failureId, workflow: affectedWorkflowId })
}

const healthFields = (i: { id: string; health: Health }, now: Map<string, HealthNow>) => {
  const h = now.get(i.id)
  return {
    health: h?.health ?? i.health,
    lastKnownHealth: h?.lastKnownHealth ?? null,
    lastKnownAt: h?.lastKnownAt ?? null,
    unknownReason: h?.unknownReason ?? null,
  }
}

export async function agentInstances(ctx: Ctx, { reach }: AgentScope) {
  const latest = await latestN8nVersion(ctx)
  const rows = await ctx.db
    .select()
    .from(instances)
    .where(and(activeOnly, inReach(instances.id, reach)))
    .orderBy(asc(instances.name))
  const now = await currentHealth(ctx, rows)
  const settings = await Promise.all(rows.map((i) => ctx.settings.forInstance(i.overrides)))
  return rows.map((i, n) => ({
    id: i.id,
    name: i.name,
    baseUrl: i.baseUrl,
    version: i.version,
    latestVersion: latest,
    ...healthFields(i, now),
    healthDetail: i.healthDetail,
    healthCheckedAt: i.healthCheckedAt,
    check: settings[n] ? checkFacts(i, settings[n]) : null,
    queueMode: i.queueMode,
    composeProject: i.composeProject,
    composeService: i.composeService,
    lastPollAt: i.lastPollAt,
    lastPollError: i.lastPollError,
    scopes: effectiveScopes(i),
  }))
}

export async function agentQueues(ctx: Ctx, { reach }: AgentScope) {
  const rows = await ctx.db
    .select()
    .from(instances)
    .where(and(eq(instances.queueMode, true), activeOnly, inReach(instances.id, reach)))
  const now = await currentHealth(ctx, rows)
  return rows.map((i) => {
    const d = i.healthDetail as { queue?: unknown; workers?: unknown; backlogActive?: boolean } | null
    return {
      name: i.name,
      ...healthFields(i, now),
      queue: d?.queue ?? null,
      workers: d?.workers ?? [],
      backlogActive: Boolean(d?.backlogActive),
      checkedAt: i.healthCheckedAt,
    }
  })
}

export async function agentBackups(ctx: Ctx, { admin, reach }: AgentScope) {
  const rows = await ctx.db
    .select()
    .from(instances)
    .where(and(activeOnly, inReach(instances.id, reach)))
    .orderBy(asc(instances.name))
  return Promise.all(
    rows.map(async (i) => {
      const [last] = await ctx.db
        .select()
        .from(backupRuns)
        .where(eq(backupRuns.instanceId, i.id))
        .orderBy(desc(backupRuns.startedAt))
        .limit(1)
      const [lastOk] = await ctx.db
        .select()
        .from(backupRuns)
        .where(
          and(
            eq(backupRuns.instanceId, i.id),
            inArray(backupRuns.status, ["ok", "partial"]),
            isNotNull(backupRuns.finishedAt),
          ),
        )
        .orderBy(desc(backupRuns.startedAt))
        .limit(1)
      return {
        instance: i.name,
        lastRun: last
          ? {
              status: last.status,
              startedAt: last.startedAt,
              error: admin || !last.error ? last.error : HIDDEN_BACKUP_ERROR,
            }
          : null,
        lastSuccess: lastOk
          ? { at: lastOk.startedAt, includesSecrets: lastOk.includesSecrets, sizeBytes: lastOk.sizeBytes }
          : null,
      }
    }),
  )
}

export const WORKFLOWS_MAX = 500
export const WORKFLOWS_DEFAULT = 100

export async function agentWorkflows(
  ctx: Ctx,
  { reach }: AgentScope,
  opts: { q?: string; instance?: string; limit?: number; offset?: number; mayRequest: boolean },
) {
  const limit = Math.min(opts.limit ?? WORKFLOWS_DEFAULT, WORKFLOWS_MAX)
  const offset = opts.offset ?? 0
  const where: SQL[] = []
  const reachable = inReach(instances.id, reach)
  if (reachable) where.push(reachable)
  if (opts.q) {
    const like = likeContains(opts.q)
    const path = opts.q.replace(/^https?:\/\/[^/]+/, "").replace(/^\/webhook(-test)?\//, "")
    const match = or(
      ilike(workflows.name, like),
      eq(workflows.workflowId, opts.q),
      path.length >= 3 ? ilike(workflows.triggerDetail, likeContains(path)) : undefined,
      sql`exists (select 1 from jsonb_array_elements_text(${workflows.tags}) as t(tag) where t.tag ilike ${like})`,
    )
    if (match) where.push(match)
  }
  if (opts.instance) where.push(eq(instances.name, opts.instance))
  const filter = where.length ? and(...where) : undefined
  const { rows, total, all } = await ctx.db.transaction(
    async (tx) => {
      const rows = await tx
        .select({ w: workflows, instanceName: instances.name })
        .from(workflows)
        .innerJoin(instances, eq(workflows.instanceId, instances.id))
        .where(filter)
        .orderBy(asc(workflows.name), asc(instances.name), asc(workflows.workflowId))
        .limit(limit)
        .offset(offset)
      const [counted] = await tx
        .select({ total: count() })
        .from(workflows)
        .innerJoin(instances, eq(workflows.instanceId, instances.id))
        .where(filter)
      return { rows, total: counted?.total ?? 0, all: await tx.select().from(instances).where(reachable) }
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  )
  const policies = new Map(
    all.map((i) => {
      const scopes = opts.mayRequest ? grantableScopes(i) : []
      return [i.name, { requestable: scopes.length > 0, grantableScopes: scopes }]
    }),
  )
  const next = offset + rows.length
  const page = rows.map(({ w, instanceName }) => ({
    instance: instanceName,
    workflowId: w.workflowId,
    name: w.name,
    active: w.active,
    tags: w.tags,
    access: policies.get(instanceName) ?? { requestable: false, grantableScopes: [] },
    trigger: w.triggerDetail ? `${w.triggerType} ${w.triggerDetail}` : w.triggerType,
    lastRunAt: w.lastRunAt,
    runs30d: w.runs30d,
    errors30d: w.errors30d,
  }))
  return { workflows: page, total, nextOffset: next < total ? next : null }
}
