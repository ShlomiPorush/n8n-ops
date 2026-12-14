import {
  Clock as ClockIcon,
  HardDrive as HardDriveIcon,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck as ShieldCheckIcon,
} from "lucide-react"
import { useState } from "react"
import { Link, useNavigate, useParams } from "react-router"
import { useCrumb } from "@/app/chrome"
import { FilterBar } from "@/components/filter-bar"
import { ItemRow, ItemsHeader, Said } from "@/components/item-row"
import {
  BusyButton,
  Copyable,
  Empty,
  Kpi,
  Kpis,
  LoadError,
  Loading,
  Locked,
  NoValue,
  PageHead,
  Panel,
  PanelHead,
  RefreshNote,
  UserText,
} from "@/components/kit"
import { ListWithPanel } from "@/components/list-panel"
import { type ProxyFix, ProxyFixBlock } from "@/components/proxy-fix"
import { RestoreDetailsDialog } from "@/components/restore-view"
import { Dot, FullTime, FullWhen, StatusTag, TimeAgo, Tone } from "@/components/status"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, useSort } from "@/components/ui/table"
import { useMediaQuery } from "@/hooks/use-mobile"
import { useApi, useApiMutation } from "@/lib/api"
import { SPLIT_QUERY } from "@/lib/behavior"
import { loadView } from "@/lib/load-state"
import { useRights } from "@/lib/me"
import { formatSize, n, plural } from "@/lib/numbers"
import type { RestoreView } from "@/lib/restore"
import { formatClock, formatClockAt, formatDay, formatTime, isoTime, useTimeFormat } from "@/lib/time"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { type DestinationKind, KindIcon } from "./destinations"

type Copy = {
  id: string
  destinationId: string
  destination: string
  kind: DestinationKind
  status: "pending" | "writing" | "ok" | "failed"
  error: string | null
  attempts: number
  retainUntil: string | null
  legacy: boolean
  deletedAt: string | null
}

type Run = {
  id: string
  instanceId: string | null
  status: "running" | "ok" | "partial" | "failed"
  includesSecrets: boolean
  workflows: number | null
  credentials: number | null
  sizeBytes: number | null
  error: string | null
  spooledAt: string | null
  startedAt: string
  finishedAt: string | null
  copies?: Copy[]
  proxyFix?: ProxyFix
  ranOn?: { worker: string | null; container: string | null }
}

type Target = { id: string; name: string; kind: DestinationKind }

type BackupRow = {
  id: string
  name: string
  lastRun: Run | null
  lastOk: Run | null
  destinations: Target[]
  backupTime: string
  staleBackupHours: number
  withSecrets: boolean
  backup: boolean
}

type Summary = {
  configured: boolean
  backupKey: boolean
  backupTime: string
  destinations: (Target & { enabled: boolean; isDefault: boolean; where: string })[]
  instances: BackupRow[]
  self: { lastRun: Run | null; lastOk: Run | null; destinations: Target[]; staleBackupHours: number } | null
}

const stale = (row: BackupRow) =>
  !row.lastOk || Date.now() - new Date(row.lastOk.startedAt).getTime() > row.staleBackupHours * 3600_000

const backupRank = (row: BackupRow) => {
  if (row.destinations.length === 0 || row.lastRun?.status === "failed") return 2
  return stale(row) || row.lastRun?.status === "partial" ? 1 : 0
}

export function runFailure(r: Pick<Run, "status" | "error" | "spooledAt" | "copies">) {
  if (r.status !== "failed") return null
  return r.spooledAt && r.copies?.length ? null : r.error
}

const restorable = (r: Run) =>
  (r.status === "ok" || r.status === "partial") && (r.copies ?? []).some((c) => c.status === "ok" && !c.deletedAt)

export function BackupsPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const data = useApi<Summary>("/backups", { refetchInterval: 10_000 })
  const { admin, act } = useRights()
  const beside = useMediaQuery(SPLIT_QUERY)
  const view = loadView(data)
  const w = useTimeFormat()
  const target = (id: string) =>
    id === "self" ? "the n8n-ops database" : (data.data?.instances.find((i) => i.id === id)?.name ?? "the instance")
  const run = useApiMutation<string>("POST", (id) => `/backups/${id}/run`, {
    invalidate: ["/backups", "/overview/attention"],
    success: (id) => `Backup of ${target(id)} started`,
    failed: (id) => `start the backup of ${target(id)}`,
  })
  const s = data.data
  const instances = s?.instances.filter((i) => i.backup || i.lastRun) ?? []
  const backedUp = instances.filter((i) => i.backup && i.destinations.length)
  const okCount = backedUp.filter((i) => !stale(i)).length
  const rows: BackupRow[] = s
    ? [
        ...instances,
        ...(s.self
          ? [
              {
                id: "self",
                name: "n8n-ops database",
                lastRun: s.self.lastRun,
                lastOk: s.self.lastOk,
                destinations: s.self.destinations,
                backupTime: s.backupTime,
                staleBackupHours: s.self.staleBackupHours,
                withSecrets: true,
                backup: true,
              },
            ]
          : []),
      ]
    : []
  const late = backedUp.length - okCount
  const none = instances.filter((i) => i.backup).length - backedUp.length
  const enabled = s?.destinations.filter((d) => d.enabled) ?? []
  const sort = useSort(rows, {
    id: "backups",
    rank: backupRank,
    columns: {
      name: { label: "Instance", kind: "text", value: (r) => r.name },
      lastOk: {
        label: "Last success",
        kind: "date",
        value: (r) => (r.lastOk ? new Date(r.lastOk.startedAt) : null),
      },
      time: {
        label: "Daily at",
        kind: "text",
        words: { ascending: "Earliest first", descending: "Latest first" },
        value: (r) => r.backupTime,
      },
    },
  })

  const list = (items: boolean) => (
    <>
      <PageHead
        title="Backups"
        live={data}
        description={
          s?.configured
            ? `${n(okCount)} of ${plural(backedUp.length + none, "instance")} backed up on time${late ? `, ${n(late)} late` : ""}${none ? `, ${n(none)} not backed up` : ""}. Every backup is encrypted with your backup public key before it is written.`
            : "Every backup is encrypted with your backup public key before it is written. Click an instance for its history and restore."
        }
      />
      {s && !s.configured && !admin && (
        <Locked title="Backups are not set up">
          An admin adds a backup destination and a backup key. Until then, no backup is written.
        </Locked>
      )}
      {s && !s.configured && admin && (
        <Locked
          title="Backups are not set up"
          to={enabled.length ? "/settings/keys" : "/settings/destinations"}
          action={
            enabled.length
              ? "Generate a backup key"
              : s.destinations.length
                ? "Turn on a backup destination"
                : "Add a backup destination"
          }
        >
          Backups need{" "}
          {!enabled.length && (
            <>
              a{" "}
              <Link to="/settings/destinations" className="underline">
                backup destination
              </Link>{" "}
              that is on{!s.backupKey && " and "}
            </>
          )}
          {!s.backupKey && (
            <>
              a{" "}
              <Link to="/settings/keys" className="underline">
                backup key
              </Link>
            </>
          )}
          .{" "}
          {enabled.length || s.backupKey
            ? "Until then, no backup is written, and never an unencrypted one."
            : "Until both are set, no backup is written, and never an unencrypted one."}
        </Locked>
      )}
      {s && (
        <Kpis row={beside}>
          <Kpi
            label="Backed up on time"
            icon={ShieldCheckIcon}
            value={`${n(okCount)}/${n(backedUp.length + none)}`}
            tone={late || none ? "warn" : undefined}
          />
          <Kpi label="Daily backup time" icon={ClockIcon} value={formatClockAt(s.backupTime, w)} />
          {admin && (
            <Kpi
              label="Destinations"
              icon={HardDriveIcon}
              value={
                enabled.length ? (
                  <span className="block truncate text-body font-normal" title={enabled.map((d) => d.where).join("\n")}>
                    {enabled.map((d) => d.name).join(", ")}
                  </span>
                ) : (
                  <span className="text-body font-normal text-muted-foreground">none on</span>
                )
              }
              to="/settings/destinations"
            />
          )}
        </Kpis>
      )}
      {view === "failed" ? (
        <Panel>
          <LoadError what="backups" error={data.error} retry={() => data.refetch()} />
        </Panel>
      ) : view === "loading" ? (
        <Panel>
          <Loading>Loading backups…</Loading>
        </Panel>
      ) : (
        <>
          <FilterBar
            count={
              s ? `${plural(instances.length, "instance")}${s.self ? " and the n8n-ops database" : ""}` : undefined
            }
            sort={{ control: sort.control, name: "backups" }}
          />
          <Table items={items}>
            {items ? (
              <ItemsHeader label="Backup" />
            ) : (
              <TableHeader>
                <TableRow>
                  <TableHead sort={sort.head("name")}>Instance</TableHead>
                  <TableHead sort={sort.head("lastOk")}>Last success</TableHead>
                  <TableHead>Includes</TableHead>
                  <TableHead>To</TableHead>
                  <TableHead sort={sort.head("time")}>Daily at</TableHead>
                  {s?.configured && <TableHead />}
                </TableRow>
              </TableHeader>
            )}
            <TableBody>
              {sort.rows.map((r) => {
                const nowhere = r.destinations.length === 0
                const failed = r.lastRun?.status === "failed"
                const partial = r.lastRun?.status === "partial"
                const late = stale(r)
                const dot = (
                  <Dot
                    health={nowhere || failed ? "down" : late || partial ? "warn" : "ok"}
                    label={
                      nowhere
                        ? "Not backed up"
                        : failed
                          ? "Last backup failed"
                          : partial
                            ? "Some copies of the last backup failed"
                            : late
                              ? "Backup is late"
                              : "Backed up on time"
                    }
                  />
                )
                const lateText = late && !nowhere && "font-semibold text-warn"
                const lastOk = r.lastOk?.startedAt
                const tag = nowhere ? (
                  <StatusTag kind="backup" status="none" />
                ) : failed ? (
                  <StatusTag kind="backup" status="failed" />
                ) : partial ? (
                  <StatusTag kind="backup" status="partial" />
                ) : (
                  late && <StatusTag kind="backup" status="stale" />
                )
                const includes =
                  r.id === "self"
                    ? "database dump"
                    : r.withSecrets
                      ? "workflows + credential secrets"
                      : "workflows, credentials without secrets"
                const to = nowhere ? "no destination" : r.destinations.map((d) => d.name).join(", ")
                const button = (
                  <BusyButton
                    size="sm"
                    icon={Play}
                    busyLabel="Starting…"
                    disabled={r.lastRun?.status === "running" || nowhere}
                    aria-describedby={nowhere ? `run-reason-${r.id}` : undefined}
                    onClick={(e) => e.stopPropagation()}
                    run={() => run.mutateAsync(r.id)}
                  >
                    {r.lastRun?.status === "running" ? "Running…" : "Run now"}
                  </BusyButton>
                )
                const runNow =
                  s?.configured &&
                  (!r.backup ? (
                    <span className="text-small text-muted-foreground">Backup is not chosen</span>
                  ) : !(r.id === "self" ? admin : act) ? null : nowhere ? (
                    <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {button}
                      <span id={`run-reason-${r.id}`} className="text-small text-muted-foreground">
                        Choose a destination first
                      </span>
                    </span>
                  ) : (
                    button
                  ))
                return (
                  <TableRow
                    key={r.id}
                    data-state={id === r.id ? "selected" : undefined}
                    aria-current={id === r.id ? "true" : undefined}
                    className="hover-row"
                    data-href={`/backups/${r.id}`}
                    onClick={() => navigate(`/backups/${r.id}`)}
                  >
                    {items ? (
                      <ItemRow
                        lead={dot}
                        title={<UserText>{r.name}</UserText>}
                        titleText={r.name}
                        end={
                          <>
                            <Said>Last success</Said>
                            <span className={cn(lateText)}>
                              {lastOk ? (
                                <time dateTime={isoTime(lastOk)}>
                                  {formatDay(lastOk, w)}
                                  <span data-part="clock">, {formatClock(lastOk, w, { seconds: false })}</span>
                                </time>
                              ) : (
                                <span className="text-muted-foreground">never</span>
                              )}
                            </span>
                          </>
                        }
                        sub={
                          <>
                            {tag && <>{tag} </>}
                            daily at {formatClockAt(r.backupTime, w)} · {includes} · to {to}
                          </>
                        }
                        subEnd={lastOk && <TimeAgo value={lastOk} />}
                        action={runNow || undefined}
                      />
                    ) : (
                      <>
                        <TableCell className="max-w-56 font-semibold" truncate title={r.name}>
                          <span className="flex items-center gap-2">
                            {dot}
                            <UserText className="truncate">{r.name}</UserText>
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="flex items-center gap-2">
                            <span className={cn(lateText)}>
                              <FullWhen value={lastOk} />
                            </span>
                            {tag}
                          </span>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{includes}</TableCell>
                        <TableCell className={cn("max-w-56", nowhere ? "text-fail" : "text-muted-foreground")} truncate>
                          {to}
                        </TableCell>
                        <TableCell className="text-muted-foreground">{formatClockAt(r.backupTime, w)}</TableCell>
                        {runNow && <TableCell className="text-end">{runNow}</TableCell>}
                      </>
                    )}
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </>
      )}
    </>
  )

  const selected = rows.find((r) => r.id === id)
  return (
    <ListWithPanel
      list={list}
      panelTitle={selected ? `Backups · ${selected.name}` : "Backups"}
      panel={id ? <BackupHistory id={id} name={selected?.name ?? ""} /> : null}
      onClose={() => navigate("/backups")}
    />
  )
}

function Copies({ copies }: { copies: Copy[] }) {
  const w = useTimeFormat()
  if (!copies.length) return null
  return (
    <ul className="mt-1.5 grid gap-1">
      {copies.map((c) => {
        const status = c.status === "ok" && c.deletedAt ? "expired" : c.status
        return (
          <li key={c.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-small">
            <KindIcon kind={c.kind} className="size-3.5" />
            <span className="font-medium">
              <UserText>{c.destination}</UserText>
            </span>
            <StatusTag kind="copy" status={status} />
            {c.status === "ok" && !c.deletedAt && c.retainUntil && new Date(c.retainUntil) > new Date() && (
              <span className="text-muted-foreground">
                locked until {formatTime(c.retainUntil, w, { seconds: false })}
              </span>
            )}
            {c.status === "pending" && c.attempts > 0 && (
              <span className="text-muted-foreground">tried {plural(c.attempts, "time")}, trying again</span>
            )}
            {(c.status === "failed" || (c.status === "pending" && c.error)) && c.error && (
              <span className="basis-full font-mono text-meta break-words text-muted-foreground">{c.error}</span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function BackupHistory({ id, name }: { id: string; name: string }) {
  useCrumb(name || null)
  const { admin } = useRights()
  const runs = useApi<Run[]>(`/backups/${id}/runs`, { refetchInterval: 5_000 })
  const navigate = useNavigate()
  const list = runs.data ?? []
  return (
    <div className="grid min-w-0 gap-gap">
      <div>
        <h2 className="text-title">
          <UserText>{name}</UserText>
        </h2>
        {runs.data && (
          <p className="mt-1 text-muted-foreground">
            {plural(list.length, "run")}
            {list.some((r) => r.status === "failed") &&
              ` · ${n(list.filter((r) => r.status === "failed").length)} failed`}
            <RefreshNote live={runs} separator=" · " />
          </p>
        )}
      </div>
      {loadView(runs) === "failed" ? (
        <LoadError what="the backup history" error={runs.error} retry={() => runs.refetch()} />
      ) : loadView(runs) === "loading" ? (
        <Loading>Loading the backup history…</Loading>
      ) : list.length === 0 ? (
        <Panel>
          <Empty title="No backups yet.">The first one runs at the daily backup time, or use Run now.</Empty>
        </Panel>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Result</TableHead>
              <TableHead className="text-end">Workflows</TableHead>
              <TableHead className="text-end">Credentials</TableHead>
              <TableHead className="text-end">Size</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.map((r) => [
              <TableRow key={r.id}>
                <TableCell className="align-top text-muted-foreground">
                  <FullWhen value={r.startedAt} />
                </TableCell>
                <TableCell className="whitespace-normal">
                  {r.status === "ok" || r.status === "partial" ? (
                    <StatusTag kind="backup" status={restorable(r) ? r.status : "expired"}>
                      {!restorable(r)
                        ? "No copy to restore"
                        : r.status === "partial"
                          ? "Some copies failed"
                          : r.includesSecrets
                            ? "OK · with secrets"
                            : "OK"}
                    </StatusTag>
                  ) : r.status === "running" ? (
                    <StatusTag kind="backup" status="running">
                      {r.spooledAt ? "Writing copies" : "Running"}
                    </StatusTag>
                  ) : (
                    <StatusTag kind="backup" status="failed" />
                  )}
                  {runFailure(r) && (
                    <div className="mt-1 max-w-80 font-mono text-meta break-words text-muted-foreground">
                      {runFailure(r)}
                    </div>
                  )}
                  {r.ranOn && (
                    <div className="mt-1 max-w-80 text-meta text-muted-foreground">
                      This backup ran on {r.ranOn.worker ?? "a worker that was removed"} in{" "}
                      {r.ranOn.container ?? "its container"}; the instance uses another worker or container now. The
                      next backup shows any fix needed.
                    </div>
                  )}
                  <Copies copies={r.copies ?? []} />
                </TableCell>
                <TableCell className="text-end align-top tabular-nums">
                  {r.workflows === null ? <NoValue /> : n(r.workflows)}
                </TableCell>
                <TableCell className="text-end align-top tabular-nums">
                  {r.credentials === null ? <NoValue /> : n(r.credentials)}
                </TableCell>
                <TableCell className="text-end align-top tabular-nums">
                  {r.sizeBytes === null ? <NoValue /> : formatSize(r.sizeBytes)}
                </TableCell>
                <TableCell className="text-end align-top">
                  {admin && restorable(r) && id !== "self" && (
                    <Button size="sm" onClick={() => navigate(`/backups/${id}/runs/${r.id}`)}>
                      <RotateCcw /> Restore
                    </Button>
                  )}
                </TableCell>
              </TableRow>,
              admin && r.proxyFix && (
                <TableRow key={`${r.id}-fix`}>
                  <TableCell colSpan={6} className="whitespace-normal">
                    <ProxyFixBlock fix={r.proxyFix} refresh={[`/backups/${id}/runs`]} />
                  </TableCell>
                </TableRow>
              ),
            ])}
          </TableBody>
        </Table>
      )}
      {id === "self" && admin && (
        <p className="text-muted-foreground">
          Restore the n8n-ops database with{" "}
          <Copyable value="age -d -i key.txt file.dump.age | pg_restore -d …" label="Copy command" />.
        </p>
      )}
      {admin && id !== "self" && <RecentRestores instanceId={id} />}
    </div>
  )
}

function RecentRestores({ instanceId }: { instanceId: string }) {
  const path = `/backups/${instanceId}/restores`
  const restores = useApi<RestoreView[]>(path, { refetchInterval: 30_000 })
  const check = useApiMutation<string, RestoreView>("POST", (id) => `/backups/restores/${id}/check`, {
    invalidate: [path],
    failed: "check the restore",
  })
  const list = restores.data ?? []
  const [openId, setOpenId] = useState<string | null>(null)
  const [opening, setOpening] = useState(0)
  const opened = list.find((r) => r.id === openId) ?? null
  if (restores.error && !restores.data)
    return (
      <Panel>
        <LoadError what="the restores" error={restores.error} retry={() => restores.refetch()} />
      </Panel>
    )
  if (list.length === 0) return null
  return (
    <Panel>
      <PanelHead
        title="Restores"
        count={n(list.length)}
        description="Items restored into this instance from its archives or others."
      />
      <ul>
        {list.map((r) => (
          <li
            key={r.id}
            className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-line px-pad-x py-[7px]"
          >
            <StatusTag kind="restore" status={r.status} />
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => {
                setOpening((count) => count + 1)
                setOpenId(r.id)
              }}
              className="min-w-0 text-start font-semibold break-words underline-offset-3 hover:underline"
            >
              <UserText>{r.itemName}</UserText>
            </button>
            <span className="text-small text-muted-foreground">
              {r.mode === "replace" ? "workflow replaced" : r.kind === "workflow" ? "workflow" : "credential"} ·{" "}
              <FullTime value={r.confirmedAt ?? r.createdAt} /> · <TimeAgo value={r.confirmedAt ?? r.createdAt} /> ·{" "}
              <UserText>{r.actor}</UserText>
            </span>
            {r.steps.some((s) => s.warning) && <Tone tone="warn">Check in n8n</Tone>}
            {r.status === "unknown" && (
              <BusyButton
                size="sm"
                className="ms-auto"
                icon={RefreshCw}
                busyLabel="Checking…"
                run={async () => {
                  const after = await check.mutateAsync(r.id)
                  if (after.status === "done") toast.success(`Restore confirmed in n8n: ${r.itemName}`)
                  else toast.info(`Not found yet, which does not prove it failed: ${r.itemName}`)
                }}
              >
                Check
              </BusyButton>
            )}
          </li>
        ))}
      </ul>
      <RestoreDetailsDialog key={opening} restore={opened} onClose={() => setOpenId(null)} />
    </Panel>
  )
}
