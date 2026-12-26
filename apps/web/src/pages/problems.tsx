import {
  Activity as ActivityIcon,
  Bell,
  BellOff,
  Braces as BracesIcon,
  CalendarPlus as CalendarPlusIcon,
  CheckCircle2,
  Copy as CopyIcon,
  Ellipsis,
  ExternalLink,
  Flag as FlagIcon,
  GitMerge,
  GitMerge as GitMergeIcon,
  History as HistoryIcon,
  LayoutDashboard as LayoutDashboardIcon,
  ListTree as ListTreeIcon,
  type LucideIcon,
  Moon as MoonIcon,
  RotateCcw,
  Server as ServerIcon,
  Split as SplitIcon,
} from "lucide-react"
import { Fragment, useEffect, useRef, useState } from "react"
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router"
import { useCrumb } from "@/app/chrome"
import { FieldPicker } from "@/components/field-picker"
import { FilterBar, Picker, SearchBox } from "@/components/filter-bar"
import { FlowGraph, type GraphNode } from "@/components/flow-graph"
import { ItemRow, ItemsHeader, Said } from "@/components/item-row"
import {
  BusyButton,
  Copyable,
  Empty,
  FigureTab,
  FigureTabs,
  Kpi,
  Kpis,
  KV,
  LoadError,
  Loading,
  PageHead,
  Panel,
  PanelHead,
  RefreshNote,
  Reloading,
  RowLink,
  UserText,
} from "@/components/kit"
import { ListWithPanel } from "@/components/list-panel"
import { type PaneTabItem, PaneTabPanel, PaneTabs, usePaneTab, withoutTab } from "@/components/pane-tabs"
import {
  FullTime,
  ProblemBadge,
  problemStatus,
  StatusTag,
  statusOf,
  TimeAgo,
  type ToneName,
  useTick,
  When,
} from "@/components/status"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import {
  RANK_WORDS,
  type Sorting,
  type SortOrder,
  type SortState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useSort,
  useSortOrder,
} from "@/components/ui/table"
import { currentParams, isCurrentAddress } from "@/lib/address"
import { ApiError, api, useApi, useApiMutation } from "@/lib/api"
import { loadView } from "@/lib/load-state"
import { useRights } from "@/lib/me"
import { countOf, n, plural, word } from "@/lib/numbers"
import { useNavigateFromOverlay } from "@/lib/overlay-history"
import { useProblemAction } from "@/lib/problem-actions"
import {
  type AffectedRow,
  type CauseKind,
  closesText,
  instancesText,
  isOpenSection,
  isSingle,
  KIND_LABELS,
  OPEN_SECTIONS,
  type OpenSection,
  type ProblemList,
  type ProblemRow,
  type ProblemRowItem,
  type ProblemRows,
  problemPath,
  problemTitle,
  quietText,
  SECTION_ORDER,
  SECTION_TITLES,
  type Section,
  type SectionCounts,
  workflowNames,
} from "@/lib/problems"
import { formatTime, useTimeFormat } from "@/lib/time"
import { cn } from "@/lib/utils"

export type { AffectedRow, ProblemList, ProblemRow, ProblemRowItem, ProblemRows } from "@/lib/problems"

export function problemsPath(filters: Record<string, string>, order: SortState | null = null): string {
  const query = new URLSearchParams(filters)
  if (order) {
    query.set("sort", order.key)
    query.set("order", order.dir === "ascending" ? "asc" : "desc")
  }
  return `/problems?${query}`
}

const arrival: SortState = { key: "status", dir: "descending" }

export function problemRowsPath(filters: Record<string, string>, order: SortState | null = null): string {
  return problemsPath(filters, order).replace(/^\/problems\?/, "/problems/rows?")
}

const sectionRank: Record<Section, number> = { instance: 5, now: 4, quiet: 3, alerts: 2, muted: 1, resolved: 0 }

export function useProblemsSort(
  rows: ProblemRowItem[],
  order: SortOrder,
  showInstance = true,
): Sorting<ProblemRowItem> {
  return useSort(rows, {
    id: showInstance ? "problems" : "instance-problems",
    order,
    arrival,
    columns: {
      status: { label: "Status", kind: "number", words: RANK_WORDS, value: (r) => sectionRank[r.section] },
      workflow: { label: "Workflow", kind: "text", value: (r) => r.workflowName },
      error: { label: "Cause", kind: "text", value: (r) => r.title },
      ...(showInstance
        ? { instance: { label: "Instance", kind: "text" as const, value: (r: ProblemRowItem) => r.instanceName } }
        : {}),
      failures: { label: "Failures", kind: "number", value: (r) => r.count },
      lastSeen: { label: "Last seen", kind: "date", value: (r) => new Date(r.lastSeen) },
    },
  })
}

type Selected = AffectedRow & {
  error: { message?: string; description?: string | null; stack?: string | null; nodeType?: string | null } | null
  nodeInput: unknown[]
  graph: GraphNode[]
  occurrences: {
    id: string
    executionId: string
    mode: string | null
    createdAt: string
    startedAt: string | null
    stoppedAt: string | null
    url: string | null
  }[]
  latestFailureId: string | null
}

const ranAt = (f: Selected["occurrences"][number]) => f.stoppedAt ?? f.startedAt ?? f.createdAt
const RUN_ID = "font-sans"

type ProblemDetailData = ProblemRow & {
  selected: Selected
  sameTarget: {
    id: string
    title: string
    reason: string | null
    status: ProblemRow["status"]
    lastSeen: string
    workflows: number
    workflowName: string
    instanceName: string
  }[]
  sameTargetTotal: number
}

type RawView = { json: unknown } | { loading: true } | { failed: unknown }

const statusWords: Record<string, string> = { open: "open", muted: "muted", resolved: "resolved" }

export function KindBadge({ kind }: { kind: CauseKind | null }) {
  if (!kind) return null
  return (
    <Badge variant="line" data-kind={kind} className="shrink-0">
      {KIND_LABELS[kind]}
    </Badge>
  )
}

function CauseLine({ r }: { r: Pick<ProblemRowItem, "title" | "kind" | "hint" | "section"> }) {
  return (
    <>
      <span className="flex min-w-0 items-center gap-2">
        {r.section !== "alerts" && <KindBadge kind={r.kind} />}
        <UserText className="min-w-0 truncate text-small" title={r.title}>
          {r.title}
        </UserText>
      </span>
      {r.hint && (
        <span className="block truncate text-small text-muted-foreground" title={r.hint}>
          {r.hint}
        </span>
      )}
    </>
  )
}

export const SECTION_ICONS: Record<Section, LucideIcon> = {
  instance: ServerIcon,
  now: ActivityIcon,
  quiet: MoonIcon,
  alerts: FlagIcon,
  muted: BellOff,
  resolved: CheckCircle2,
}

const TINTS: Record<ToneName, string> = {
  ok: "tint-ok",
  warn: "tint-warn",
  fail: "tint-fail",
  info: "tint-info",
  muted: "tint-muted",
}

function SectionRow({ section, count, columns }: { section: Section; count?: number; columns: number }) {
  const { title, note } = SECTION_TITLES[section]
  const Icon = SECTION_ICONS[section]
  return (
    <TableRow role="presentation" data-section={section} className="hover:bg-transparent">
      <TableCell colSpan={columns} className="p-0! whitespace-normal">
        <div className={cn("px-pad-x py-2.5", TINTS[statusOf("section", section).tone])}>
          <span className="flex items-center gap-2 font-semibold">
            <Icon aria-hidden className="size-4 shrink-0" />
            {title}
            {count !== undefined && <span className="text-small font-normal">{n(count)}</span>}
          </span>
          <span className="mt-0.5 block text-small text-ink">{note}</span>
        </div>
      </TableCell>
    </TableRow>
  )
}

function SectionTag({ r, stacked = false }: { r: ProblemRowItem; stacked?: boolean }) {
  useTick()
  const status = problemStatus(r)
  const tag = (
    <StatusTag kind="section" status={r.section}>
      {r.section === "quiet" ? quietText(r.lastSeen) : undefined}
    </StatusTag>
  )
  const also = (status === "regression" || status === "new") && (
    <Badge variant="line" className="text-fail">
      {statusOf("problem", status).label}
    </Badge>
  )
  if (stacked)
    return (
      <span className="flex flex-col items-start gap-1">
        {tag}
        {also}
      </span>
    )
  return (
    <>
      {tag}
      {also && <> {also}</>}
    </>
  )
}

function Closes({ at }: { at: string }) {
  useTick()
  return <>{closesText(at)}</>
}

const alsoIn = (r: ProblemRowItem) =>
  r.problemTotal <= 1
    ? ""
    : r.mergedByHand
      ? ` · ${plural(r.problemTotal, "workflow")} merged by hand`
      : ` · same cause in ${plural(r.problemTotal, "workflow")}`

export function ProblemsTable({
  rows,
  selected,
  onOpen,
  href,
  showInstance = true,
  empty = "No problems here.",
  bare,
  items,
  sort,
  sections,
  counts,
}: {
  rows: ProblemRowItem[]
  selected?: { problemId: string; workflow?: string | null }
  onOpen: (problemId: string, workflow: string) => void
  href?: (problemId: string, workflow: string) => string
  showInstance?: boolean
  empty?: string
  bare?: boolean
  items?: boolean
  sort?: Sorting<ProblemRowItem>
  sections?: boolean
  counts?: SectionCounts
}) {
  if (rows.length === 0) {
    const empt = <Empty title={empty}>A failure that n8n reports shows up here once, however often it repeats.</Empty>
    return bare ? empt : <Panel>{empt}</Panel>
  }
  const list = sort?.rows ?? rows
  const isSelected = (r: ProblemRowItem) =>
    selected?.problemId === r.problemId && (!selected.workflow || selected.workflow === r.id)
  const rowProps = (r: ProblemRowItem) => ({
    "data-state": isSelected(r) ? "selected" : undefined,
    "aria-current": isSelected(r) ? ("true" as const) : undefined,
    className: "hover-row",
    "data-href": href?.(r.problemId, r.id),
    onClick: () => onOpen(r.problemId, r.id),
  })
  const columns = items ? 1 : showInstance ? 6 : 5
  const rank = (r: ProblemRowItem) => SECTION_ORDER.indexOf(r.section)
  const inSections = sections && list.every((r, i) => i === 0 || rank(list[i - 1] as ProblemRowItem) <= rank(r))
  const withHeadings = (draw: (r: ProblemRowItem) => React.ReactNode) =>
    list.map((r, i) => (
      <Fragment key={r.id}>
        {inSections && list[i - 1]?.section !== r.section && (
          <SectionRow section={r.section} count={counts?.[r.section]} columns={columns} />
        )}
        {draw(r)}
      </Fragment>
    ))
  const failures = (count: number) => (
    <>
      <b className="font-semibold">{n(count)}</b>{" "}
      <span className="text-small text-muted-foreground">{word(count, "failure")}</span>
    </>
  )
  if (items) {
    return (
      <Table bare={bare} items>
        <ItemsHeader label="Problem" />
        <TableBody>
          {withHeadings((r) => (
            <TableRow {...rowProps(r)}>
              <ItemRow
                title={<UserText>{r.workflowName}</UserText>}
                titleText={r.workflowName}
                end={failures(r.count)}
                sub={
                  <>
                    <SectionTag r={r} /> <UserText title={r.nodeName}>{r.nodeName}</UserText>
                    {showInstance && (
                      <>
                        {" · "}
                        <UserText title={r.instanceName}>{r.instanceName}</UserText>
                      </>
                    )}
                    {alsoIn(r)}
                  </>
                }
                subEnd={
                  r.section === "quiet" && r.closesAt ? (
                    <Closes at={r.closesAt} />
                  ) : (
                    <>
                      <Said>Last seen</Said>
                      <When value={r.lastSeen} />
                    </>
                  )
                }
                detail={<CauseLine r={r} />}
              />
            </TableRow>
          ))}
        </TableBody>
      </Table>
    )
  }
  return (
    <Table bare={bare}>
      <TableHeader>
        <TableRow>
          <TableHead sort={sort?.head("status")}>Status</TableHead>
          <TableHead sort={sort?.head("workflow")}>Workflow</TableHead>
          <TableHead sort={sort?.head("error")}>Cause</TableHead>
          {showInstance && <TableHead sort={sort?.head("instance")}>Instance</TableHead>}
          <TableHead className="text-end" sort={sort?.head("failures")}>
            Failures
          </TableHead>
          <TableHead className="text-end" sort={sort?.head("lastSeen")}>
            Last seen
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {withHeadings((r) => (
          <TableRow {...rowProps(r)}>
            <TableCell data-nolabel>
              <SectionTag r={r} stacked />
            </TableCell>
            <TableCell className="max-w-64" data-primary>
              <UserText className="block truncate font-semibold" title={r.workflowName}>
                {r.workflowName}
              </UserText>
              <UserText className="block truncate text-meta text-muted-foreground" title={r.nodeName}>
                {r.nodeName}
                {alsoIn(r)}
              </UserText>
            </TableCell>
            <TableCell className="max-w-80" data-wide data-nolabel>
              <CauseLine r={r} />
            </TableCell>
            {showInstance && (
              <TableCell>
                <UserText>{r.instanceName}</UserText>
              </TableCell>
            )}
            <TableCell className="text-end font-semibold tabular-nums">{n(r.count)}</TableCell>
            <TableCell className="text-end text-muted-foreground">
              <When value={r.lastSeen} />
              {r.section === "quiet" && r.closesAt && (
                <span className="block text-meta">
                  <Closes at={r.closesAt} />
                </span>
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

const SECTION_WORDS: Record<OpenSection, string> = {
  instance: "runner",
  now: "failing",
  quiet: "quiet",
  alerts: "alert",
}

function SectionFigures({
  counts,
  chosen,
  link,
}: {
  counts: SectionCounts
  chosen: OpenSection | null
  link: (s: OpenSection | null) => string
}) {
  return (
    <FigureTabs label="Sections">
      {OPEN_SECTIONS.filter((s) => s !== "instance" || counts.instance > 0 || chosen === s).map((s) => {
        const tone = statusOf("section", s).tone
        return (
          <FigureTab
            key={s}
            label={s === "instance" ? statusOf("section", s).label : SECTION_TITLES[s].title}
            value={counts[s]}
            tone={counts[s] > 0 && (tone === "fail" || tone === "warn") ? tone : undefined}
            to={link(chosen === s ? null : s)}
            selected={chosen === s}
          />
        )
      })}
    </FigureTabs>
  )
}

export function ProblemsPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const status = params.get("status") ?? "open"
  const instance = params.get("instance") ?? "all"
  const q = params.get("q") ?? ""
  const asked = params.get("section")
  const section = status === "open" && isOpenSection(asked) ? asked : null
  const order = useSortOrder("problems")
  const filters = {
    status,
    ...(instance !== "all" ? { instance } : {}),
    ...(q ? { q } : {}),
    ...(section ? { section } : {}),
  }
  const rows = useApi<ProblemRows>(problemRowsPath(filters, order.asked), { refetchInterval: 15_000, keepRows: true })
  const view = loadView(rows)
  const shownOrder = order.shown(rows)
  const sort = useProblemsSort(rows.data?.items ?? [], shownOrder)
  const instances = useApi<{ instances: { id: string; name: string }[] }>("/instances")
  const setParam = (k: string, v: string) => {
    const next = currentParams()
    if (v && !(k === "instance" && v === "all")) next.set(k, v)
    else next.delete(k)
    if (k === "status") next.delete("section")
    setParams(next, { replace: true, flushSync: true })
  }
  const sectionLink = (s: OpenSection | null) => {
    const next = new URLSearchParams(params)
    if (s) next.set("section", s)
    else next.delete("section")
    const search = next.toString()
    return search ? `?${search}` : "?"
  }
  const listSearch = withoutTab(params)
  const at = (pid: string, workflow?: string) => problemPath(pid, listSearch, workflow)
  const open = (pid: string, workflow?: string) => navigate(problemPath(pid, currentParams().toString(), workflow))
  const shown = rows.data?.items.length
  const total = rows.data?.total ?? 0
  const filtered = instance !== "all" || q !== "" || section !== null
  const what = section ? SECTION_WORDS[section] : statusWords[status]
  const noun = [what, "problems"].filter(Boolean).join(" ")

  const list = (items: boolean) => (
    <>
      <PageHead
        title="Problems"
        description="One row per workflow and failing node: what the node called and what went wrong there. Workflows that fail for the same cause are one problem, which alerts once."
        live={rows}
      />
      <FilterBar
        views={{
          label: "Status",
          menu: true,
          value: status,
          onChange: (v) => setParam("status", v),
          options: [
            { value: "open", label: "Open", text: "Open" },
            { value: "muted", label: "Muted", text: "Muted" },
            { value: "resolved", label: "Resolved", text: "Resolved" },
            { value: "all", label: "All", text: "All" },
          ],
        }}
        search={
          <SearchBox label="Search workflow, target or error" value={q} onChange={(v) => setParam("q", v)} debounce />
        }
        sort={{ control: sort.control, name: "problems" }}
        pickersActive={instance === "all" ? 0 : 1}
        pickers={
          <Picker
            label="Instance"
            value={instance}
            defaultValue="all"
            onChange={(v) => setParam("instance", v)}
            options={[
              { value: "all", label: "All" },
              ...(instances.data?.instances ?? []).map((i) => ({ value: i.id, label: i.name })),
            ]}
          />
        }
        listKey={`${status}|${instance}|${q}|${section ?? ""}`}
        loading={rows.isFetching || rows.isPlaceholderData}
        count={
          shown === undefined ? undefined : (
            <>
              {rows.previous !== "failed" && countOf(shown, total, [what, "row"].filter(Boolean).join(" "))}
              <RefreshNote live={rows} what={noun} small />
            </>
          )
        }
        onClear={
          filtered
            ? () => {
                const next = currentParams()
                next.delete("instance")
                next.delete("q")
                next.delete("section")
                setParams(next, { replace: true, flushSync: true })
              }
            : undefined
        }
      />
      <div className="grid min-w-0">
        {status === "open" && rows.data?.sections && (section || OPEN_SECTIONS.some((s) => rows.data?.sections[s])) && (
          <SectionFigures counts={rows.data.sections} chosen={section} link={sectionLink} />
        )}
        {view === "failed" ? (
          <Panel>
            <LoadError what="problems" error={rows.error} retry={() => rows.refetch()} />
          </Panel>
        ) : view === "loading" ? (
          <Panel>
            <Loading>Loading problems…</Loading>
          </Panel>
        ) : (
          <Reloading busy={rows.isPlaceholderData || (rows.previous === "failed" && rows.isFetching)}>
            <ProblemsTable
              counts={rows.data?.sections}
              rows={rows.data?.items ?? []}
              sort={sort}
              selected={id ? { problemId: id, workflow: params.get("workflow") } : undefined}
              onOpen={open}
              href={at}
              items={items}
              sections={shownOrder[0] === null}
              empty={
                rows.previous === "failed"
                  ? "The previous list was empty."
                  : q
                    ? `No ${noun} match "${q}".`
                    : `No ${noun}.`
              }
            />
            {shown !== undefined && shown < total && rows.previous !== "failed" && (
              <p className="px-pad-x pt-2 text-small text-muted-foreground">
                Showing the first {n(shown)} in this order. Search or filter to find the others.
              </p>
            )}
          </Reloading>
        )}
      </div>
    </>
  )

  return (
    <ListWithPanel
      list={list}
      panelTitle="Problem"
      panel={id ? <ProblemDetail id={id} /> : null}
      onClose={() => navigate(`/problems${withoutWorkflow(withoutTab(currentParams()))}`)}
    />
  )
}

function withoutWorkflow(search: string) {
  const p = new URLSearchParams(search)
  p.delete("workflow")
  const s = p.toString()
  return s ? `?${s}` : ""
}

function flatten(value: unknown): [string, string][] {
  if (value === null || typeof value !== "object") return [["value", String(value)]]
  return Object.entries(value as Record<string, unknown>).map(([k, v]) => [
    k,
    typeof v === "object" && v !== null ? JSON.stringify(v) : String(v),
  ])
}

const kpisInPane = cn(
  "grid-cols-3 max-md:grid-cols-2",
  "@max-[52rem]/pane:**:data-[slot=kpi-icon]:hidden!",
  "regular:@min-[36rem]/pane:@max-[52rem]/pane:**:data-[slot=kpi-figure]:text-h1",
  // One class without a design prefix would lose to Kpi's regular:text-h1, and Regular's figure would not shrink.
  "compact:@max-[36rem]/pane:**:data-[slot=kpi-figure]:text-h2",
  "regular:@max-[36rem]/pane:**:data-[slot=kpi-figure]:text-h2",
  "regular:@max-[36rem]/pane:gap-2 regular:@max-[36rem]/pane:**:data-[slot=kpi]:p-3",
  "compact:@max-[36rem]/pane:**:data-[slot=kpi]:px-3",
)

const clipped = (text: string, max = 60) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

export function ProblemDetail({ id }: { id: string }) {
  const address = useLocation()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const workflow = params.get("workflow")
  const detail = useApi<ProblemDetailData>(
    `/problems/${id}${workflow ? `?workflow=${encodeURIComponent(workflow)}` : ""}`,
    { refetchInterval: 15_000 },
  )
  const single = detail.data ? isSingle(detail.data) : true
  const [tab, show] = usePaneTab(single ? "overview" : "workflows")
  useCrumb(detail.data ? problemTitle(detail.data) : undefined)
  const w = useTimeFormat()
  const [raw, setRaw] = useState<RawView | null>(null)
  const rawLoad = useRef<AbortController | null>(null)
  const showRaw = (view: RawView | null) => {
    rawLoad.current?.abort()
    rawLoad.current = null
    setRaw(view)
  }
  const loadExecution = async (failureId: string) => {
    const load = new AbortController()
    showRaw({ loading: true })
    rawLoad.current = load
    try {
      const json = await api(`/problems/${id}/failures/${failureId}`, { signal: load.signal })
      if (!load.signal.aborted) setRaw({ json })
    } catch (e) {
      if (!load.signal.aborted) setRaw({ failed: e })
    }
  }
  useEffect(() => () => rawLoad.current?.abort(), [])
  const canonical = detail.data?.id
  const chosen = detail.data?.selected.id
  useEffect(() => {
    if (!canonical || canonical === id || !isCurrentAddress(address)) return
    const wasWorkflow = detail.data?.affectedWorkflows.some((a) => a.id === id)
    navigate(problemPath(canonical, params.toString(), wasWorkflow ? chosen : (workflow ?? undefined)), {
      replace: true,
    })
  }, [canonical, chosen, id, navigate, address, params, workflow, detail.data])
  const gone = detail.error instanceof ApiError && detail.error.status === 404
  useEffect(() => {
    if (!gone || !workflow || !isCurrentAddress(address)) return
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.delete("workflow")
        return next
      },
      { replace: true },
    )
  }, [gone, workflow, address, setParams])
  const [merging, setMerging] = useState(false)
  const more = useRef<HTMLButtonElement>(null)
  const named = () => (detail.data ? clipped(problemTitle(detail.data)) : "the problem")
  const target = canonical ?? id
  const resolve = useProblemAction(target, "resolve", named)
  const mute = useProblemAction(target, "mute", named)
  const reopen = useProblemAction(target, "reopen", named)
  const unmute = useProblemAction(target, "unmute", named)
  const { act } = useRights()

  if (detail.isLoading) return <Loading>Loading the problem…</Loading>
  if (detail.error instanceof ApiError && detail.error.code === "regrouped" && !detail.data)
    return <Regrouped body={detail.error.body} />
  if (detail.error && !detail.data)
    return <LoadError what="this problem" error={detail.error} retry={() => detail.refetch()} />
  if (!detail.data)
    return <Empty title="This problem no longer exists.">It may have been merged into another one.</Empty>
  const p = detail.data
  const s = p.selected
  const first = s.nodeInput[0]
  const latest = s.occurrences[0]
  const choose = (aw: string) => {
    const next = currentParams()
    next.set("workflow", aw)
    next.set("tab", "overview")
    setParams(next)
  }

  const tabs: PaneTabItem[] = [
    ...(single
      ? []
      : [
          {
            value: "workflows",
            icon: ListTreeIcon,
            label: "Affected workflows",
            count: { value: p.affectedTotal, tone: "plain" as const },
          },
        ]),
    { value: "overview", icon: LayoutDashboardIcon, label: "Overview" },
    { value: "input", icon: BracesIcon, label: "Input" },
    {
      value: "occurrences",
      icon: HistoryIcon,
      label: "Occurrences",
      count: { value: s.count, tone: "plain" as const },
    },
    ...(p.sameTarget.length > 0
      ? [
          {
            value: "same",
            icon: CopyIcon,
            label: "Same target",
            count: { value: p.sameTargetTotal, tone: "plain" as const },
          },
        ]
      : []),
  ] satisfies PaneTabItem[]

  const openInN8n = latest?.url ? (
    <Button size="sm" asChild>
      <a href={latest.url} target="_blank" rel="noreferrer">
        <ExternalLink />
        <span className="@max-[34rem]/pane:sr-only">Open in n8n</span>
      </a>
    </Button>
  ) : null

  const showing = single ? null : (
    <Panel>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-pad-x py-pad-y">
        <ProblemBadge status={s.status} regression={s.regression} firstSeen={s.firstSeen} />
        <UserText className="font-semibold">{s.workflowName}</UserText>
        <span className="text-muted-foreground">
          <UserText>{s.nodeName}</UserText> ·{" "}
          <Link to={`/instances/${s.instanceId}`} className="underline">
            <UserText>{s.instanceName}</UserText>
          </Link>
        </span>
        <span className="ms-auto flex flex-wrap gap-2">
          {openInN8n}
          <Button size="sm" variant="link" onClick={() => show("workflows")}>
            All {plural(p.workflows, "workflow")}
          </Button>
        </span>
      </p>
    </Panel>
  )

  return (
    <div className="@container/pane grid min-w-0 gap-gap">
      <div className="grid gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <ProblemBadge status={p.status} regression={p.regression} firstSeen={p.firstSeen} />
          {single ? (
            <>
              <Badge variant="line">
                <UserText>{s.nodeName}</UserText>
              </Badge>
              <Link to={`/instances/${s.instanceId}`} className="text-small font-semibold underline">
                <UserText>{s.instanceName}</UserText>
              </Link>
            </>
          ) : (
            <>
              <Badge variant="line">{plural(p.workflows, "workflow")}</Badge>
              <span className="text-small font-semibold">
                <UserText>{instancesText(p)}</UserText>
              </span>
            </>
          )}
          <span className="ms-auto text-small">
            <RefreshNote live={detail} small />
          </span>
        </div>
        <div className="grid gap-2 @min-[40rem]/pane:grid-cols-[minmax(0,1fr)_auto] @min-[40rem]/pane:gap-x-2.5">
          <h2 className={cn("text-title", !single && "line-clamp-2 break-words")}>
            <UserText>{single ? s.workflowName : p.title}</UserText>
          </h2>
          <div className="flex flex-wrap gap-2 @min-[40rem]/pane:self-start">
            {!act ? null : p.status === "resolved" ? (
              <BusyButton key="reopen" size="sm" variant="primary" icon={RotateCcw} busyLabel="Reopening…" run={reopen}>
                {single ? "Reopen" : "Reopen all"}
              </BusyButton>
            ) : (
              <BusyButton
                key="resolve"
                size="sm"
                variant="primary"
                icon={CheckCircle2}
                busyLabel="Resolving…"
                run={resolve}
              >
                {single ? "Mark resolved" : "Resolve all"}
              </BusyButton>
            )}
            {!act ? null : p.status === "muted" ? (
              <BusyButton
                key="unmute"
                size="sm"
                icon={Bell}
                busyLabel="Unmuting…"
                labelClassName="@max-[34rem]/pane:sr-only"
                run={unmute}
              >
                Unmute
              </BusyButton>
            ) : p.status === "open" ? (
              <BusyButton
                key="mute"
                size="sm"
                icon={BellOff}
                busyLabel="Muting…"
                labelClassName="@max-[34rem]/pane:sr-only"
                run={mute}
              >
                Mute 24 h
              </BusyButton>
            ) : null}
            {single && openInN8n}
            {act && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button ref={more} size="sm" aria-label="More actions">
                    <Ellipsis />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuItem onSelect={() => setMerging(true)}>
                    <GitMerge /> Merge into…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
        <div className="grid gap-1.5 rounded-sm bg-fill px-3 py-2">
          <p className="flex min-w-0 flex-wrap items-center gap-2">
            <KindBadge kind={s.kind} />
            <UserText className="min-w-0 font-semibold break-words">{s.title}</UserText>
          </p>
          {s.hint && (
            <p className="text-small">
              <span className="font-semibold">Known error:</span> {s.hint}
            </p>
          )}
          {!single && (
            <p className="text-small text-muted-foreground">
              {p.mergedByHand
                ? `Merged by hand: ${plural(p.workflows, "workflow")} that may have failed for different causes.`
                : `Grouped because: the same target and reason in ${plural(p.workflows, "workflow")}.`}
            </p>
          )}
          <p className="font-mono text-small break-words text-muted-foreground">{s.errorMessage}</p>
        </div>
        {single && s.error?.description && !s.title.includes(s.error.description) && (
          <p className="text-muted-foreground">{s.error.description}</p>
        )}
      </div>

      <PaneTabs label="Problem sections" items={tabs} value={tab} onValueChange={show}>
        {!single && (
          <PaneTabPanel value="workflows">
            <Kpis className={kpisInPane}>
              <Kpi
                label={`${word(p.count, "Failure")}, all workflows`}
                icon={ActivityIcon}
                value={p.count}
                tone={p.status === "open" ? "fail" : undefined}
              />
              <Kpi label="First seen" icon={CalendarPlusIcon} value={<TimeAgo value={p.firstSeen} />} />
              <Kpi
                label="Last seen"
                icon={HistoryIcon}
                value={<TimeAgo value={p.lastSeen} />}
                hint={
                  p.status === "muted" && p.mutedUntil
                    ? `Muted until ${formatTime(p.mutedUntil, w, { seconds: false })}`
                    : undefined
                }
              />
            </Kpis>
            <Panel>
              <PanelHead
                title="Affected Workflows"
                count={n(p.affectedTotal)}
                description="One error in several workflows. Open one to see where it broke, its input and its runs."
              />
              <Table bare>
                <TableHeader>
                  <TableRow>
                    <TableHead>Workflow</TableHead>
                    <TableHead>Node</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-end">Failures</TableHead>
                    <TableHead className="text-end">Last seen</TableHead>
                    <TableHead>
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {p.affectedWorkflows.map((a) => (
                    <TableRow
                      key={a.id}
                      className="hover-row"
                      data-state={a.id === s.id ? "selected" : undefined}
                      onClick={() => choose(a.id)}
                    >
                      <TableCell className="max-w-64" data-primary>
                        <UserText className="block truncate font-semibold" title={a.workflowName}>
                          {a.workflowName}
                        </UserText>
                        {p.instances.length > 1 && (
                          <UserText className="block truncate text-meta text-muted-foreground">
                            {a.instanceName}
                          </UserText>
                        )}
                      </TableCell>
                      <TableCell className="max-w-48 truncate">
                        <UserText title={a.nodeName}>{a.nodeName}</UserText>
                      </TableCell>
                      <TableCell data-nolabel>
                        <ProblemBadge status={a.status} regression={a.regression} firstSeen={a.firstSeen} />
                      </TableCell>
                      <TableCell className="text-end font-semibold tabular-nums">{n(a.count)}</TableCell>
                      <TableCell className="text-end text-muted-foreground">
                        <When value={a.lastSeen} />
                      </TableCell>
                      <TableCell className="w-0 text-end">{act && <WorkflowActions problem={p} row={a} />}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Panel>
          </PaneTabPanel>
        )}

        <PaneTabPanel value="overview">
          {showing}
          <Kpis className={kpisInPane}>
            <Kpi
              label={word(s.count, "Failure")}
              icon={ActivityIcon}
              value={s.count}
              tone={s.status === "open" ? "fail" : undefined}
            />
            <Kpi label="First seen" icon={CalendarPlusIcon} value={<TimeAgo value={s.firstSeen} />} />
            <Kpi
              label="Last seen"
              icon={HistoryIcon}
              value={<TimeAgo value={s.lastSeen} />}
              hint={
                s.status === "muted" && s.mutedUntil
                  ? `Muted until ${formatTime(s.mutedUntil, w, { seconds: false })}`
                  : undefined
              }
            />
          </Kpis>
          {!single && s.error?.description && <p className="text-muted-foreground">{s.error.description}</p>}
          <Panel>
            <PanelHead
              title="Where It Broke"
              description="Drawn from the workflow and the run data of the latest failure."
            />
            <FlowGraph nodes={s.graph} />
          </Panel>
          {latest && (
            <Panel>
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-pad-x py-pad-y">
                <HistoryIcon aria-hidden className="size-4 text-muted-foreground" />
                <b className="font-semibold">Latest failure</b>
                <Copyable value={latest.executionId} label="Copy execution ID" className={RUN_ID}>
                  #{latest.executionId}
                </Copyable>
                <span className="text-muted-foreground">
                  {latest.mode && `${latest.mode} · `}
                  <FullTime value={ranAt(latest)} /> · <TimeAgo value={ranAt(latest)} />
                </span>
              </p>
            </Panel>
          )}
        </PaneTabPanel>

        <PaneTabPanel value="input">
          {showing}
          <Panel>
            <PanelHead
              title="Input of the Failed Node"
              description={
                s.nodeInput.length
                  ? `${plural(s.nodeInput.length, "item")}; the first is shown.`
                  : "No input was recorded."
              }
            />
            {first !== undefined &&
              flatten(first).map(([k, v]) => (
                <KV key={k} label={k}>
                  <span className="block max-w-96 truncate font-mono text-small font-normal" title={v}>
                    {v}
                  </span>
                </KV>
              ))}
            <div className="flex flex-wrap gap-x-4 border-t border-line px-pad-x py-2.5">
              <Button variant="link" onClick={() => showRaw({ json: { input: s.nodeInput, error: s.error } })}>
                Show input and stack as JSON
              </Button>
              {s.latestFailureId && (
                <Button variant="link" onClick={() => s.latestFailureId && void loadExecution(s.latestFailureId)}>
                  Show full execution
                </Button>
              )}
            </div>
          </Panel>
        </PaneTabPanel>

        <PaneTabPanel value="occurrences">
          {showing}
          <Panel>
            <PanelHead
              title="Recent Occurrences"
              count={n(s.occurrences.length)}
              description={
                s.occurrences.length < s.count
                  ? `The latest ${n(s.occurrences.length)} of ${plural(s.count, "failure")}.`
                  : undefined
              }
            />
            {s.occurrences.length === 0 ? (
              <Empty title="No runs are stored for this workflow.">
                Failures older than "Keep failed executions" were removed. The count still includes them.
              </Empty>
            ) : (
              <Table bare items>
                <ItemsHeader label="Execution" />
                <TableBody>
                  {s.occurrences.map((o) => (
                    <TableRow key={o.id}>
                      <ItemRow
                        title={
                          <span className="flex items-center gap-2">
                            <Copyable value={o.executionId} label="Copy execution ID" className={RUN_ID}>
                              #{o.executionId}
                            </Copyable>
                            {o.url && (
                              <a
                                href={o.url}
                                target="_blank"
                                rel="noreferrer"
                                aria-label={`Open execution ${o.executionId} in n8n`}
                                className="text-muted-foreground hover:text-ink"
                              >
                                <ExternalLink className="size-3.5" />
                              </a>
                            )}
                          </span>
                        }
                        end={
                          <span className="font-normal text-muted-foreground">
                            <FullTime value={ranAt(o)} />
                          </span>
                        }
                        sub={o.mode ?? undefined}
                        subEnd={<TimeAgo value={ranAt(o)} />}
                      />
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Panel>
        </PaneTabPanel>

        {p.sameTarget.length > 0 && (
          <PaneTabPanel value="same">
            <Panel>
              <PanelHead
                title={`Same Target in ${plural(p.sameTargetTotal, "Other Problem")}`}
                description={
                  <>
                    <UserText>{p.target}</UserText> also failed for another reason, or a workflow was split off by hand.
                    Each problem alerts and resolves on its own.
                    {p.sameTarget.length < p.sameTargetTotal &&
                      ` The ${n(p.sameTarget.length)} shown are the open ones first, then the latest.`}
                  </>
                }
              />
              {p.sameTarget.map((other) => (
                <RowLink
                  key={other.id}
                  to={`/problems/${other.id}`}
                  className="hover-row flex items-center gap-2.5 border-t border-line px-pad-x py-pad-y"
                >
                  <span className="grid min-w-0 gap-0.5">
                    <UserText className="truncate font-semibold" title={other.title}>
                      {other.reason ?? other.title}
                    </UserText>
                    <UserText className="truncate text-small text-muted-foreground">
                      {other.workflows > 1
                        ? `${other.workflowName} and ${plural(other.workflows - 1, "other workflow")}`
                        : `${other.workflowName} · ${other.instanceName}`}
                    </UserText>
                  </span>
                  <span className="ms-auto shrink-0">
                    <ProblemBadge status={other.status} regression={false} />
                  </span>
                </RowLink>
              ))}
            </Panel>
          </PaneTabPanel>
        )}
      </PaneTabs>

      <Dialog open={raw !== null} onOpenChange={(o) => !o && showRaw(null)}>
        <DialogContent className="md:max-w-4xl" aria-describedby={undefined}>
          <DialogHeader icon={BracesIcon}>
            <DialogTitle>Raw Data</DialogTitle>
          </DialogHeader>
          {raw && "loading" in raw ? (
            <Loading>Loading the execution…</Loading>
          ) : raw && "failed" in raw ? (
            <LoadError
              what="the execution"
              error={raw.failed}
              retry={s.latestFailureId ? () => s.latestFailureId && void loadExecution(s.latestFailureId) : undefined}
            />
          ) : raw ? (
            <pre className="min-w-0 overflow-auto rounded-sm bg-fill p-3 font-mono text-meta whitespace-pre-wrap break-words">
              {JSON.stringify(raw.json, null, 2)}
            </pre>
          ) : null}
        </DialogContent>
      </Dialog>
      <MergeDialog problem={p} open={merging} onOpenChange={setMerging} returnFocus={more} />
    </div>
  )
}

function Regrouped({ body }: { body?: Record<string, unknown> }) {
  const went = (Array.isArray(body?.problems) ? body.problems : []) as {
    id: string
    title: string
    status: ProblemRow["status"]
    instances: string[]
    workflows: string[]
  }[]
  return (
    <Panel>
      <PanelHead title="This problem was regrouped" />
      <div className="grid gap-2 px-pad-x pb-pad-y">
        <p className="text-muted-foreground">
          Problems are now grouped by what the failing node called and what went wrong there. Its workflows are in these
          problems now.
        </p>
        {went.length === 0 ? (
          <p>Its workflows no longer have problems.</p>
        ) : (
          <ul className="grid gap-1">
            {went.map((g) => (
              <li key={g.id}>
                <Link to={problemPath(g.id)} className="font-semibold underline">
                  <UserText>{g.title}</UserText>
                </Link>{" "}
                <span className="text-small text-muted-foreground">
                  <UserText>{g.workflows.join(", ")}</UserText>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  )
}

function WorkflowActions({ problem, row }: { problem: ProblemDetailData; row: AffectedRow }) {
  const [, setParams] = useSearchParams()
  const named = () => row.workflowName
  const resolve = useProblemAction(problem.id, "resolve", named, row.id)
  const mute = useProblemAction(problem.id, "mute", named, row.id)
  const reopen = useProblemAction(problem.id, "reopen", named, row.id)
  const unmute = useProblemAction(problem.id, "unmute", named, row.id)
  const split = useApiMutation<void, { ok: true; id: string }>(
    "POST",
    `/problems/${problem.id}/workflows/${row.id}/split`,
    {
      invalidate: ["/problems", "/overview", "/overview/attention"],
      success: () => `Split into a problem of its own: ${row.workflowName}`,
      failed: () => `split ${row.workflowName}`,
    },
  )
  const run = (action: () => Promise<unknown>) => () => void action().catch(() => {})
  const splitOff = async () => {
    await split.mutateAsync()
    const next = currentParams()
    if (next.get("workflow") !== row.id) return
    next.delete("workflow")
    setParams(next)
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={`Actions for ${row.workflowName}`}>
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {row.status === "resolved" ? (
          <DropdownMenuItem onSelect={run(reopen)}>
            <RotateCcw /> Reopen
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={run(resolve)}>
            <CheckCircle2 /> Mark resolved
          </DropdownMenuItem>
        )}
        {row.status === "muted" ? (
          <DropdownMenuItem onSelect={run(unmute)}>
            <Bell /> Unmute
          </DropdownMenuItem>
        ) : row.status === "open" ? (
          <DropdownMenuItem onSelect={run(mute)}>
            <BellOff /> Mute 24 h
          </DropdownMenuItem>
        ) : null}
        {problem.affectedTotal > 1 && (
          <DropdownMenuItem onSelect={run(splitOff)}>
            <SplitIcon /> Split into its own problem
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function MergeDialog({
  problem,
  open,
  onOpenChange,
  returnFocus,
}: {
  problem: ProblemDetailData
  open: boolean
  onOpenChange: (o: boolean) => void
  returnFocus: React.RefObject<HTMLElement | null>
}) {
  const navigateOut = useNavigateFromOverlay()
  const [find, setFind] = useState("")
  const candidates = useApi<ProblemList>(open ? problemsPath({ status: "all", ...(find ? { q: find } : {}) }) : null, {
    keepRows: true,
  })
  const [into, setInto] = useState("")
  const target = (into: string) => {
    const c = candidates.data?.items.find((c) => c.id === into)
    return c ? clipped(problemTitle(c)) : "the other problem"
  }
  const merge = useApiMutation<{ into: string }>("POST", `/problems/${problem.id}/merge`, {
    invalidate: ["/overview", "/overview/attention"],
    success: (b) => `Problem merged into ${target(b.into)}`,
    failed: (b) => `merge into ${target(b.into)}`,
  })
  const options = (candidates.data?.items ?? []).filter((c) => c.id !== problem.id)
  const shown = options.some((c) => c.id === into)
  useEffect(() => {
    if (into && candidates.data && !shown) setInto("")
  }, [into, candidates.data, shown])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          returnFocus.current?.focus()
        }}
      >
        <DialogHeader icon={GitMergeIcon}>
          <DialogTitle>Merge into Another Problem</DialogTitle>
          <DialogDescription>
            Its {plural(problem.workflows, "workflow moves", "workflows move")} to the chosen problem with their
            failures, and workflows that later fail with this error join it too.
          </DialogDescription>
        </DialogHeader>
        <SearchBox label="Find a problem by error or workflow" value={find} onChange={setFind} debounce />
        {candidates.isLoading ? (
          <Loading />
        ) : options.length === 0 ? (
          <Empty title={find ? `No other problem matches "${find}".` : "No other problem."}>
            {find ? "Search for another error or workflow." : "There is nothing to merge this problem into yet."}
          </Empty>
        ) : (
          <FieldPicker
            label="Problem to merge into"
            listLabel="Problems"
            placeholder="Choose a problem"
            value={into}
            onChange={setInto}
            options={options.map((c) => ({
              value: c.id,
              label: isSingle(c)
                ? `${problemTitle(c)} · ${c.title.slice(0, 60)}`
                : `${c.title.slice(0, 60)} · ${plural(c.workflows, "workflow")}`,
              search: `${c.title} ${c.errorMessage} ${workflowNames(c, 50)}`,
            }))}
          />
        )}
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <BusyButton
            variant="primary"
            disabled={!into || !shown}
            busyLabel="Merging…"
            run={async () => {
              await merge.mutateAsync({ into })
              navigateOut(`/problems/${into}`)
              onOpenChange(false)
            }}
          >
            Merge
          </BusyButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
