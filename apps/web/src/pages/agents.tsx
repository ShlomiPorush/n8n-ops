import { ChevronRight, KeySquare as KeySquareIcon, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { useConfirm } from "@/components/confirm"
import { useDiscardGuard } from "@/components/discard-guard"
import { FieldPicker } from "@/components/field-picker"
import {
  BusyButton,
  Command,
  Copyable,
  Empty,
  LoadError,
  Loading,
  Locked,
  Page,
  Panel,
  PanelHead,
  UserText,
} from "@/components/kit"
import { When } from "@/components/status"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useApi, useApiMutation } from "@/lib/api"
import { loadView } from "@/lib/load-state"
import { useRights } from "@/lib/me"
import { toast } from "@/lib/toast"

type Token = {
  id: string
  name: string
  kind: "mcp" | "rest" | "agent"
  canRequestAccess: boolean
  prefix: string
  createdAt: string
  lastUsedAt: string | null
  connectedVia: "browser" | "code" | null
  redirectHost: string | null
  approvedBy: string | null
  owner: string
}

type AgentsState = {
  enabled: boolean
  base: string
  problem: string | null
  mayRequestAccess: boolean
}

export function AgentsPage() {
  const tokens = useApi<Token[]>("/admin/tokens")
  const { admin } = useRights()
  return (
    <Page
      title="Connected Agents"
      live={tokens}
      updated={false}
      description={
        admin
          ? "Agents and scripts that use n8n-ops, of every user: the ones approved, and tokens made by hand. You can disconnect or revoke any of them here."
          : "Your agents and scripts: the ones you approved, and tokens you made by hand. They see what you see. You can disconnect or revoke them here."
      }
      className="max-w-5xl"
    >
      <ConnectCard />
      <AgentsCard />
    </Page>
  )
}

function ConnectCard() {
  const state = useApi<AgentsState>("/admin/agents")
  const { admin } = useRights()
  const base = state.data?.base ?? ""
  if (state.isLoading) return null
  if (state.data && !state.data.enabled)
    return admin ? (
      <Locked title="Agents are off" to="/settings/agents" action="Open Agent Connections">
        No agent can connect or use n8n-ops while agents are off. Turn them on in Settings → Agent Connections.
      </Locked>
    ) : (
      <Locked title="Agents are off">No agent can connect while agents are off. Ask an admin to turn them on.</Locked>
    )
  if (!base || state.data?.problem)
    return admin ? (
      <Locked title="Set a public URL agents can use" to="/settings/general" action="Open General">
        {state.data?.problem ?? "Agents connect to the address people open. Set it in Settings → General."}
      </Locked>
    ) : (
      <Locked title="Agents cannot connect yet">An admin needs to set the public URL agents use.</Locked>
    )
  return (
    <Panel>
      <PanelHead
        title="Connect an Agent"
        description="The agent asks, you approve it in this browser, and it appears below. Nothing to create or paste by hand."
      />
      <Tabs defaultValue="skill" className="px-pad-x pb-5">
        <TabsList aria-label="Kind of agent">
          <TabsTrigger value="skill">Coding Agent</TabsTrigger>
          <TabsTrigger value="mcp">MCP Client</TabsTrigger>
          <TabsTrigger value="script">Script</TabsTrigger>
        </TabsList>
        <TabsContent value="skill" className="grid gap-3">
          <p className="max-w-[75ch]">
            For T3 Code, Claude Code, Codex and other agents that run commands. Paste this to the agent: it installs the
            n8n-ops skill and shows you a link and a code to approve.
          </p>
          {base.startsWith("https://") ? (
            <Command
              value={`Install the n8n-ops skill into your personal skills folder as described at ${base}/connect/skill/, then connect to n8n-ops.`}
              label="Copy the sentence for the agent"
            />
          ) : (
            <p className="text-muted-foreground">
              Agents download the skill from n8n-ops, so its public URL must start with https://.
            </p>
          )}
          <p className="text-small text-muted-foreground">
            Every agent of the same user on a computer shares one connection, so you approve it once there.
          </p>
        </TabsContent>
        <TabsContent value="mcp" className="grid gap-3">
          <p className="max-w-[75ch]">
            For apps that add MCP servers, such as Cursor or Claude Code. Add this address as an MCP server; a browser
            opens here to approve it.
          </p>
          <Labelled label="MCP address">
            <Command value={`${base}/mcp`} label="Copy the MCP address" />
          </Labelled>
          <Labelled label="In Claude Code">
            <Command
              value={`claude mcp add --transport http n8n-ops ${base}/mcp`}
              label="Copy the Claude Code command"
            />
          </Labelled>
        </TabsContent>
        <TabsContent value="script" className="grid gap-3">
          <p className="max-w-[75ch]">
            For your own programs. Ask for a code, open the link it returns and approve, then fetch the tokens with the
            device code. The README shows the whole exchange.
          </p>
          <Command
            value={`curl -s ${base}/oauth/device -d client_id=n8n-ops-cli -d resource=${base}/api/v1 -d "scope=ops:read offline_access"`}
            label="Copy the command"
          />
        </TabsContent>
      </Tabs>
    </Panel>
  )
}

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <span className="text-small font-semibold">{label}</span>
      {children}
    </div>
  )
}

function AgentsCard() {
  const tokens = useApi<Token[]>("/admin/tokens")
  const { admin } = useRights()
  const confirm = useConfirm()
  const endAll = useApiMutation<void, { ended: number }>("POST", "/admin/agents/disconnect-all", {
    invalidate: ["/admin/tokens"],
    failed: () => "disconnect every agent",
  })
  async function askEndAll() {
    const ok = await confirm({
      title: "Disconnect Every Agent?",
      message:
        "Every agent connected by approval loses access at once, with any temporary access it holds, and codes and approvals still waiting end too. Each agent can connect again only with a new approval. Tokens made by hand are kept.",
      confirmLabel: "Disconnect all",
      danger: true,
    })
    if (ok)
      endAll.mutate(undefined, {
        onSuccess: (r) => toast.success(r.ended === 1 ? "1 agent disconnected" : `${r.ended} agents disconnected`),
      })
  }
  const revoke = useApiMutation<string>("DELETE", (id) => `/admin/tokens/${id}`, {
    invalidate: ["/admin/tokens"],
    failed: (id) => {
      const t = tokens.data?.find((x) => x.id === id)
      return t?.kind === "agent" ? `disconnect ${t.name}` : `revoke the token ${t?.name ?? ""}`.trim()
    },
  })
  async function askRevoke(t: Token) {
    const agent = t.kind === "agent"
    const ok = await confirm({
      title: agent ? `Disconnect ${t.name}?` : `Revoke the Token ${t.name}?`,
      message: agent
        ? `It loses access at once, along with any temporary access it holds. It can connect again only with a new approval.${t.connectedVia === "code" ? " Every agent that shares this connection on that computer is disconnected too." : ""}`
        : "The agent or script using it loses access at once. This cannot be undone; create a new token to give access again.",
      confirmLabel: agent ? "Disconnect" : "Revoke token",
      danger: true,
    })
    if (ok)
      revoke.mutate(t.id, {
        onSuccess: () => toast.success(agent ? `${t.name} disconnected` : `Token ${t.name} revoked`),
      })
  }
  const list = tokens.data ?? []
  return (
    <>
      <Panel>
        <PanelHead
          title="Agents and Tokens"
          count={tokens.data ? list.length : undefined}
          description="Each can read n8n-ops; some may also ask for temporary access to an n8n instance, which a person approves each time."
          action={
            admin && (
              <Button size="sm" variant="danger" disabled={endAll.isPending} onClick={() => void askEndAll()}>
                <Trash2 /> Disconnect all
              </Button>
            )
          }
        />
        {loadView(tokens) === "failed" ? (
          <LoadError what="agents and tokens" error={tokens.error} retry={() => tokens.refetch()} />
        ) : loadView(tokens) === "loading" ? (
          <Loading />
        ) : list.length === 0 ? (
          <Empty title="No agent is connected.">Connect one above; it appears here once you approve it.</Empty>
        ) : (
          <Table bare>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Rights</TableHead>
                {admin && <TableHead>Owner</TableHead>}
                <TableHead>Approved</TableHead>
                <TableHead className="text-end">Last used</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((t) => (
                <TableRow key={t.id}>
                  <TableCell className="font-semibold">
                    <UserText>{t.name}</UserText>{" "}
                    {t.kind === "agent" ? (
                      <span className="text-meta font-normal text-muted-foreground">
                        {t.connectedVia === "code" ? "with a code" : "through the browser"}
                        {t.redirectHost ? ` · ${t.redirectHost}` : ""}
                      </span>
                    ) : (
                      <Copyable
                        value={t.prefix}
                        label="Copy token prefix"
                        className="text-meta font-normal text-muted-foreground"
                      >
                        {t.prefix}…
                      </Copyable>
                    )}
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-wrap gap-1">
                      <Badge variant="line">
                        {t.kind === "agent" ? "read" : t.kind === "mcp" ? "MCP token · read" : "REST token · read"}
                      </Badge>
                      {t.canRequestAccess && <Badge variant="line">may request access</Badge>}
                    </span>
                  </TableCell>
                  {admin && (
                    <TableCell>
                      <UserText>{t.owner}</UserText>
                    </TableCell>
                  )}
                  <TableCell className="text-muted-foreground">
                    <When value={t.createdAt} />
                    {t.approvedBy ? (
                      <>
                        {" "}
                        by <UserText>{t.approvedBy}</UserText>
                      </>
                    ) : t.kind !== "agent" ? (
                      " (made by hand)"
                    ) : (
                      ""
                    )}
                  </TableCell>
                  <TableCell className="text-end text-muted-foreground">
                    {t.lastUsedAt ? <When value={t.lastUsedAt} /> : "Never"}
                  </TableCell>
                  <TableCell className="text-end">
                    <Button size="sm" variant="danger" onClick={() => void askRevoke(t)}>
                      <Trash2 /> {t.kind === "agent" ? "Disconnect" : "Revoke"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
      <HandMadeToken />
    </>
  )
}

function HandMadeToken() {
  const mayRequestAccess = useApi<AgentsState>("/admin/agents").data?.mayRequestAccess === true
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [kind, setKind] = useState<"mcp" | "rest">("mcp")
  const [openedKind, setOpenedKind] = useState(kind)
  const [canRequestAccess, setCanRequestAccess] = useState(false)
  const [created, setCreated] = useState("")
  const dirty = !created && (name.trim() !== "" || kind !== openedKind || canRequestAccess)
  const guard = useDiscardGuard(dirty, () => setOpen(false))
  const create = useApiMutation<{ name: string; kind: string; canRequestAccess: boolean }, { token: string }>(
    "POST",
    "/admin/tokens",
    { invalidate: ["/admin/tokens"], failed: (b) => `create the token ${b.name}` },
  )
  return (
    <Panel>
      <details className="group/fold">
        <summary className="flex w-full cursor-pointer list-none items-center gap-2 px-pad-x py-3 text-start font-semibold select-none focus-visible:outline-offset-[-2px] [@media(hover:hover)]:hover:bg-accent [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden
            className="size-4 shrink-0 transition-transform duration-150 group-open/fold:rotate-90"
          />
          Advanced: a token made by hand
        </summary>
        <div className="grid justify-items-start gap-3 border-t border-line px-pad-x py-3">
          <p className="max-w-[75ch] text-muted-foreground">
            For a program that cannot open the approval link. The token lasts until you revoke it; store it like a
            password.
          </p>
          <Button
            onClick={() => {
              setCreated("")
              setName("")
              setOpenedKind(kind)
              setCanRequestAccess(false)
              setOpen(true)
            }}
          >
            <Plus /> New token
          </Button>
        </div>
      </details>
      <Dialog open={open} onOpenChange={guard.onOpenChange}>
        <DialogContent keepOnBackdrop>
          <DialogHeader icon={KeySquareIcon}>
            <DialogTitle>New Token</DialogTitle>
            <DialogDescription>The token is shown once. Store it where the agent or script reads it.</DialogDescription>
          </DialogHeader>
          {created ? (
            <div className="grid gap-3">
              <pre
                className="overflow-x-auto rounded-sm bg-fill p-3 font-mono text-small whitespace-pre-wrap break-all"
                data-testid="new-token"
              >
                {created}
              </pre>
              <Copyable value={created} label="Copy token">
                Copy the token
              </Copyable>
            </div>
          ) : (
            <form
              id="token"
              onSubmit={(e) => {
                e.preventDefault()
                create.mutate({ name, kind, canRequestAccess }, { onSuccess: (r) => setCreated(r.token) })
              }}
            >
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="token-name">Name</FieldLabel>
                  <Input
                    id="token-name"
                    name="name"
                    placeholder="claude-desktop"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel>Kind</FieldLabel>
                  <FieldPicker
                    label="Kind"
                    value={kind}
                    onChange={(v) => setKind(v as "mcp" | "rest")}
                    options={[
                      { value: "mcp", label: "MCP (agents)" },
                      { value: "rest", label: "REST (scripts)" },
                    ]}
                  />
                </Field>
                {mayRequestAccess && (
                  <Field orientation="horizontal">
                    <Checkbox
                      id="token-access"
                      checked={canRequestAccess}
                      onCheckedChange={(v) => setCanRequestAccess(v === true)}
                    />
                    <FieldContent>
                      <FieldLabel htmlFor="token-access">May request access to n8n instances</FieldLabel>
                      <FieldDescription>
                        The agent can ask for temporary API access to an instance for a task. Nothing is granted until a
                        person approves the request.
                      </FieldDescription>
                    </FieldContent>
                  </Field>
                )}
              </FieldGroup>
            </form>
          )}
          <DialogFooter>
            {created ? (
              <Button variant="primary" onClick={() => void guard.requestClose("finished")}>
                Done
              </Button>
            ) : (
              <>
                <Button onClick={() => void guard.requestClose()}>Cancel</Button>
                <BusyButton variant="primary" type="submit" form="token" busy={create.isPending} busyLabel="Creating…">
                  Create
                </BusyButton>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  )
}
