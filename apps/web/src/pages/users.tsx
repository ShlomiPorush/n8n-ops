import {
  Ban,
  Ellipsis,
  Link2,
  Mail,
  Pencil,
  Plus,
  Server,
  ShieldCheck,
  UserCheck,
  UserPlus,
  UsersRound,
} from "lucide-react"
import { useState } from "react"
import { useConfirm } from "@/components/confirm"
import { useDiscardGuard } from "@/components/discard-guard"
import { FieldPicker } from "@/components/field-picker"
import { BusyButton, Copyable, Empty, LoadError, Loading, Page, Panel, PanelHead, UserText } from "@/components/kit"
import { StatusTag, Tone, When } from "@/components/status"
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ApiError, describeError, useApi, useApiMutation } from "@/lib/api"
import { loadView } from "@/lib/load-state"
import { type Role, useMe } from "@/lib/me"
import { n } from "@/lib/numbers"
import { toast } from "@/lib/toast"

const USERS = "/users"

type User = {
  id: string
  username: string
  email: string | null
  role: Role
  status: "active" | "invited" | "disabled"
  twoFactor: boolean
  instances: InstanceAccess
  createdAt: string
}
type InstanceAccess = { all: boolean; ids: string[] }
type InstanceName = { id: string; name: string }
type Invitee = Pick<User, "id" | "username" | "email">
type UserList = { users: User[]; canEmail: boolean }
type Invited = { kind: "mailed" } | { kind: "copy"; link: string }

const roleLabels: Record<Role, string> = { admin: "Admin", operator: "Operator", viewer: "Viewer" }

const roleOptions = [
  { value: "viewer", label: "Viewer", hint: "Reads its instances and changes nothing." },
  { value: "operator", label: "Operator", hint: "Also runs backups, refreshes and problem actions on its instances." },
  {
    value: "admin",
    label: "Admin",
    hint: "Reaches every instance and manages users, settings, agents, workers and restores.",
  },
]

const everyInstance: InstanceAccess = { all: true, ids: [] }

function useInstanceNames() {
  return useApi<{ instances: InstanceName[] }>("/instances").data?.instances ?? []
}

function reachText(u: Pick<User, "role" | "instances">, names: InstanceName[]) {
  if (u.role === "admin" || u.instances.all) return "All"
  const chosen = names.filter((i) => u.instances.ids.includes(i.id)).map((i) => i.name)
  if (!chosen.length) return "None"
  return chosen.length <= 2 ? chosen.join(", ") : `${chosen.length} instances`
}

type Opened =
  | { kind: "add" }
  | { kind: "invite"; user: User }
  | { kind: "role"; user: User }
  | { kind: "email"; user: User }
  | { kind: "instances"; user: User }
  | null

export function UsersPage() {
  const list = useApi<UserList>(USERS)
  const me = useMe().data
  const view = loadView(list)
  const [opened, open] = useState<Opened>(null)
  const names = useInstanceNames()
  const close = () => open(null)
  const users = list.data?.users ?? []
  const canEmail = list.data?.canEmail ?? false
  return (
    <Page
      title="Users"
      live={list}
      description="Who signs in to n8n-ops and what each may do. Viewers read their instances, operators also run backups, refreshes and problem actions on them, and admins manage everything."
      actions={
        <Button variant="primary" onClick={() => open({ kind: "add" })}>
          <Plus /> Add user
        </Button>
      }
    >
      <Panel>
        <PanelHead title="People" count={list.data ? n(users.length) : undefined} />
        {view === "failed" ? (
          <LoadError what="users" error={list.error} retry={() => list.refetch()} />
        ) : view === "loading" ? (
          <Loading>Loading users…</Loading>
        ) : users.length === 0 ? (
          <Empty title="No users yet.">Add a user to invite them.</Empty>
        ) : (
          <Table bare>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Instances</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Two-factor</TableHead>
                <TableHead>Added</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.map((u) => (
                <TableRow key={u.id} data-testid="user-row">
                  <TableCell className="whitespace-normal" data-primary>
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <UserText className="font-semibold">{u.username}</UserText>
                      {u.id === me?.id && <Badge variant="line">you</Badge>}
                    </span>
                    <span className="block text-small break-all text-muted-foreground">
                      {u.email ? <UserText>{u.email}</UserText> : "No email"}
                    </span>
                  </TableCell>
                  <TableCell>{roleLabels[u.role]}</TableCell>
                  <TableCell className="whitespace-normal">{reachText(u, names)}</TableCell>
                  <TableCell>
                    <StatusTag kind="user" status={u.status} />
                  </TableCell>
                  <TableCell>
                    {u.twoFactor ? <Tone tone="ok">On</Tone> : <Tone tone="muted">Not set up</Tone>}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    <When value={u.createdAt} />
                  </TableCell>
                  <TableCell className="w-0 text-end" data-wide>
                    <UserActions user={u} self={u.id === me?.id} open={open} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
      {opened?.kind === "add" && <AddUserDialog canEmail={canEmail} onClose={close} />}
      {opened?.kind === "invite" && <InviteDialog user={opened.user} canEmail={canEmail} onClose={close} />}
      {opened?.kind === "role" && <RoleDialog user={opened.user} onClose={close} />}
      {opened?.kind === "email" && <EmailDialog user={opened.user} onClose={close} />}
      {opened?.kind === "instances" && <InstancesDialog user={opened.user} names={names} onClose={close} />}
    </Page>
  )
}

function UserActions({ user: u, self, open }: { user: User; self: boolean; open: (next: Opened) => void }) {
  const confirm = useConfirm()
  const disable = useApiMutation<void>("POST", `/users/${u.id}/disable`, {
    invalidate: [USERS],
    success: `${u.username} disabled`,
    failed: `disable ${u.username}`,
  })
  const enable = useApiMutation<void>("POST", `/users/${u.id}/enable`, {
    invalidate: [USERS],
    success: `${u.username} enabled`,
    failed: `enable ${u.username}`,
  })
  async function askDisable() {
    const ok = await confirm({
      title: `Disable ${u.username}?`,
      message:
        "They are signed out at once and cannot sign in. Their agent connections and API tokens stop working. You can enable them again later.",
      confirmLabel: "Disable user",
      danger: true,
    })
    if (ok) disable.mutate()
  }
  const invited = u.status === "invited"
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={`Actions for ${u.username}`}>
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {invited && (
          <DropdownMenuItem onSelect={() => open({ kind: "invite", user: u })}>
            <Link2 /> Invite again
          </DropdownMenuItem>
        )}
        {!self && (
          <DropdownMenuItem onSelect={() => open({ kind: "role", user: u })}>
            <ShieldCheck /> Change role
          </DropdownMenuItem>
        )}
        {u.role !== "admin" && (
          <DropdownMenuItem onSelect={() => open({ kind: "instances", user: u })}>
            <Server /> Choose instances
          </DropdownMenuItem>
        )}
        {!invited && (
          <DropdownMenuItem onSelect={() => open({ kind: "email", user: u })}>
            <Pencil /> Edit email
          </DropdownMenuItem>
        )}
        {!self && (
          <>
            <DropdownMenuSeparator />
            {u.status === "disabled" ? (
              <DropdownMenuItem onSelect={() => enable.mutate()}>
                <UserCheck /> Enable
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem variant="destructive" onSelect={() => void askDisable()}>
                <Ban /> Disable
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function fieldProblems(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError) || !error.issues?.length) return {}
  return Object.fromEntries(error.issues.map((i) => [String(i.path[0]), i.message]))
}

function AddUserDialog({ canEmail, onClose }: { canEmail: boolean; onClose: () => void }) {
  const [username, setUsername] = useState("")
  const [email, setEmail] = useState("")
  const [role, setRole] = useState<Role>("viewer")
  const [reach, setReach] = useState<InstanceAccess>({ all: false, ids: [] })
  const names = useInstanceNames()
  const [created, setCreated] = useState<Invitee | null>(null)
  const [error, setError] = useState("")
  const [problems, setProblems] = useState<Record<string, string>>({})
  const add = useApiMutation<
    { username: string; email?: string; role: Role; instances: InstanceAccess },
    { id: string }
  >("POST", USERS, {
    invalidate: [USERS],
    quiet: true,
  })
  const dirty =
    !created &&
    (username.trim() !== "" || email.trim() !== "" || role !== "viewer" || reach.all || reach.ids.length > 0)
  const guard = useDiscardGuard(dirty, onClose)
  async function submit() {
    setError("")
    setProblems({})
    const typed = email.trim()
    const body = {
      username: username.trim(),
      ...(typed ? { email: typed } : {}),
      role,
      instances: role === "admin" ? everyInstance : reach,
    }
    try {
      const { id } = await add.mutateAsync(body)
      setCreated({ id, username: body.username, email: typed || null })
    } catch (e) {
      const found = fieldProblems(e)
      setProblems(found)
      setError(Object.keys(found).length ? "Check the fields above." : `The user was not added: ${describeError(e)}`)
    }
  }
  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent keepOnBackdrop className="md:max-w-[520px]">
        <DialogHeader icon={UserPlus}>
          <DialogTitle>{created ? `Invite ${created.username}` : "Add a User"}</DialogTitle>
          <DialogDescription>
            {created
              ? `${created.username} is added. They choose a password with an invite link, then set up two-factor at the first sign-in.`
              : "They get an invite link to choose a password. The username cannot be changed later."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <InviteChoice user={created} canEmail={canEmail} />
        ) : (
          <form
            id="add-user"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <FieldGroup className="gap-3">
              <Field data-invalid={problems.username ? true : undefined}>
                <FieldLabel htmlFor="user-name">Username</FieldLabel>
                <Input
                  id="user-name"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="off"
                  required
                  minLength={3}
                  maxLength={32}
                  aria-invalid={problems.username ? true : undefined}
                  autoFocus
                />
                <FieldDescription>3 to 32 letters, digits, dots, dashes or underscores.</FieldDescription>
                {problems.username && <FieldError>Username: {problems.username}.</FieldError>}
              </Field>
              <Field data-invalid={problems.email ? true : undefined}>
                <FieldLabel htmlFor="user-email">Email (optional)</FieldLabel>
                <Input
                  id="user-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="off"
                  aria-invalid={problems.email ? true : undefined}
                />
                <FieldDescription>Needed to send the invite by email. Without it, you copy the link.</FieldDescription>
                {problems.email && <FieldError>Email: {problems.email}.</FieldError>}
              </Field>
              <Field>
                <FieldLabel htmlFor="user-role">Role</FieldLabel>
                <FieldPicker
                  id="user-role"
                  label="Role"
                  value={role}
                  onChange={(v) => setRole(v as Role)}
                  options={roleOptions}
                />
                <FieldDescription>{roleOptions.find((o) => o.value === role)?.hint}</FieldDescription>
              </Field>
              {role !== "admin" && (
                <Field>
                  <FieldLabel>Instances</FieldLabel>
                  <InstancePicker id="new-user" names={names} value={reach} onChange={setReach} />
                </Field>
              )}
              {error && <FieldError>{error}</FieldError>}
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
              <BusyButton type="submit" form="add-user" variant="primary" busy={add.isPending} busyLabel="Adding…">
                Add user
              </BusyButton>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function InviteDialog({ user, canEmail, onClose }: { user: User; canEmail: boolean; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="md:max-w-[520px]">
        <DialogHeader icon={Link2}>
          <DialogTitle>Invite {user.username} Again</DialogTitle>
          <DialogDescription>A new link works for 72 hours. Earlier links stop working.</DialogDescription>
        </DialogHeader>
        <InviteChoice user={user} canEmail={canEmail} />
        <DialogFooter>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function InviteChoice({ user, canEmail }: { user: Invitee; canEmail: boolean }) {
  const [result, setResult] = useState<Invited | null>(null)
  const invite = useApiMutation<{ delivery: "email" | "copy" }, Invited>("POST", `/users/${user.id}/invite`, {
    invalidate: [USERS],
    failed: (b) => (b.delivery === "email" ? `send the invite to ${user.username}` : "make an invite link"),
  })
  if (result?.kind === "mailed")
    return (
      <p>
        The invite went to <UserText className="font-semibold">{user.email}</UserText>. Its link works for 72 hours.
      </p>
    )
  if (result?.kind === "copy")
    return (
      <div className="grid min-w-0 gap-2">
        <p>
          Send this link to {user.username} yourself, for example in a direct message. It works for 72 hours. They sign
          in with the username <UserText className="font-semibold">{user.username}</UserText>.
        </p>
        <pre
          className="overflow-x-auto rounded-sm bg-fill p-3 font-mono text-small whitespace-pre-wrap break-all"
          data-testid="invite-link"
        >
          {result.link}
        </pre>
        <Copyable value={result.link} label="Copy the invite link" className="justify-self-start">
          Copy the link
        </Copyable>
      </div>
    )
  return (
    <div className="grid gap-2">
      {!canEmail && (
        <p className="text-muted-foreground">
          Sending invites by email needs the SMTP server and the public URL in Settings. Copy the link instead.
        </p>
      )}
      {canEmail && !user.email && (
        <p className="text-muted-foreground">{user.username} has no email address. Copy the link instead.</p>
      )}
      <div className="flex flex-wrap gap-2">
        {canEmail && user.email && (
          <BusyButton
            variant="primary"
            icon={Mail}
            busyLabel="Sending…"
            run={async () => setResult(await invite.mutateAsync({ delivery: "email" }))}
          >
            Send invite
          </BusyButton>
        )}
        <BusyButton
          variant={canEmail ? undefined : "primary"}
          icon={Link2}
          busyLabel="Making the link…"
          run={async () => setResult(await invite.mutateAsync({ delivery: "copy" }))}
        >
          Copy invite link
        </BusyButton>
      </div>
    </div>
  )
}

function RoleDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const [role, setRole] = useState<Role>(user.role)
  const [error, setError] = useState("")
  const save = useApiMutation<{ role: Role }>("PUT", `/users/${user.id}/role`, { invalidate: [USERS], quiet: true })
  const guard = useDiscardGuard(role !== user.role, onClose)
  async function submit() {
    setError("")
    try {
      await save.mutateAsync({ role })
      toast.success(`${user.username} is now ${roleLabels[role]}`)
      void guard.requestClose("saved")
    } catch (e) {
      setError(`The role was not changed: ${describeError(e)}`)
    }
  }
  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent keepOnBackdrop className="md:max-w-[480px]">
        <DialogHeader icon={ShieldCheck}>
          <DialogTitle>Change the Role of {user.username}</DialogTitle>
          <DialogDescription>
            They are signed out and sign in again with the new role. A role with fewer rights also ends their agent
            connections.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor="change-role">Role</FieldLabel>
            <FieldPicker
              id="change-role"
              label="Role"
              value={role}
              onChange={(v) => setRole(v as Role)}
              options={roleOptions}
            />
            <FieldDescription>{roleOptions.find((o) => o.value === role)?.hint}</FieldDescription>
          </Field>
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
        <DialogFooter>
          <Button onClick={() => void guard.requestClose()}>Cancel</Button>
          <BusyButton
            variant="primary"
            busy={save.isPending}
            busyLabel="Saving…"
            disabled={role === user.role}
            onClick={() => void submit()}
          >
            Change role
          </BusyButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EmailDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const [email, setEmail] = useState(user.email ?? "")
  const [error, setError] = useState("")
  const save = useApiMutation<{ email: string }>("PATCH", `/users/${user.id}`, { invalidate: [USERS], quiet: true })
  const changed = email.trim() !== (user.email ?? "")
  const guard = useDiscardGuard(changed, onClose)
  async function submit() {
    setError("")
    try {
      await save.mutateAsync({ email: email.trim() })
      toast.success(`Email of ${user.username} saved`)
      void guard.requestClose("saved")
    } catch (e) {
      const problem = fieldProblems(e).email
      setError(problem ? `The email was not saved: ${problem}.` : `The email was not saved: ${describeError(e)}`)
    }
  }
  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent keepOnBackdrop className="md:max-w-[480px]">
        <DialogHeader icon={UsersRound}>
          <DialogTitle>Email of {user.username}</DialogTitle>
          <DialogDescription>Where n8n-ops sends this user's mail.</DialogDescription>
        </DialogHeader>
        <form
          id="user-email-form"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor="edit-email">Email</FieldLabel>
              <Input
                id="edit-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoFocus
              />
            </Field>
            {error && <FieldError>{error}</FieldError>}
          </FieldGroup>
        </form>
        <DialogFooter>
          <Button onClick={() => void guard.requestClose()}>Cancel</Button>
          <BusyButton
            type="submit"
            form="user-email-form"
            variant="primary"
            busy={save.isPending}
            busyLabel="Saving…"
            disabled={!changed}
          >
            Save
          </BusyButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function InstancePicker({
  id,
  names,
  value,
  onChange,
}: {
  id: string
  names: InstanceName[]
  value: InstanceAccess
  onChange: (value: InstanceAccess) => void
}) {
  return (
    <div className="grid gap-3">
      <ToggleGroup
        type="single"
        segmented
        aria-label="Instances"
        value={value.all ? "all" : "chosen"}
        onValueChange={(v) => v && onChange({ ...value, all: v === "all" })}
      >
        <ToggleGroupItem value="chosen">Chosen instances</ToggleGroupItem>
        <ToggleGroupItem value="all">All instances</ToggleGroupItem>
      </ToggleGroup>
      {value.all ? (
        <p className="text-muted-foreground">Every instance, also the ones added later.</p>
      ) : names.length === 0 ? (
        <p className="text-muted-foreground">No instance yet. Add instances first, or choose all instances.</p>
      ) : (
        <div className="grid gap-2">
          {names.map((i) => (
            <label key={i.id} htmlFor={`${id}-${i.id}`} className="flex min-w-0 cursor-pointer items-center gap-2.5">
              <Checkbox
                id={`${id}-${i.id}`}
                checked={value.ids.includes(i.id)}
                onCheckedChange={(v) =>
                  onChange({ ...value, ids: v === true ? [...value.ids, i.id] : value.ids.filter((x) => x !== i.id) })
                }
              />
              <UserText className="min-w-0 truncate font-medium">{i.name}</UserText>
            </label>
          ))}
          {!value.ids.length && <p className="text-muted-foreground">With no instance chosen, they see nothing yet.</p>}
        </div>
      )}
    </div>
  )
}

const sameAccess = (a: InstanceAccess, b: InstanceAccess) =>
  a.all === b.all && (a.all || (a.ids.length === b.ids.length && a.ids.every((id) => b.ids.includes(id))))

function InstancesDialog({ user, names, onClose }: { user: User; names: InstanceName[]; onClose: () => void }) {
  const [reach, setReach] = useState<InstanceAccess>(user.instances)
  const [error, setError] = useState("")
  const save = useApiMutation<InstanceAccess>("PUT", `/users/${user.id}/instances`, {
    invalidate: [USERS],
    quiet: true,
  })
  const changed = !sameAccess(reach, user.instances)
  const guard = useDiscardGuard(changed, onClose)
  async function submit() {
    setError("")
    try {
      await save.mutateAsync(reach.all ? everyInstance : reach)
      toast.success(`Instances of ${user.username} saved`)
      void guard.requestClose("saved")
    } catch (e) {
      setError(`The instances were not saved: ${describeError(e)}`)
    }
  }
  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent keepOnBackdrop className="md:max-w-[480px]">
        <DialogHeader icon={Server}>
          <DialogTitle>Instances of {user.username}</DialogTitle>
          <DialogDescription>
            What {user.username} sees and acts on. Taking an instance away signs them out and ends their agent
            connections.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup className="gap-3">
          <InstancePicker id="edit-user" names={names} value={reach} onChange={setReach} />
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
        <DialogFooter>
          <Button onClick={() => void guard.requestClose()}>Cancel</Button>
          <BusyButton
            variant="primary"
            busy={save.isPending}
            busyLabel="Saving…"
            disabled={!changed}
            onClick={() => void submit()}
          >
            Save
          </BusyButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
