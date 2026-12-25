import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Download } from "lucide-react"
import QRCode from "qrcode"
import { useEffect, useState } from "react"
import { Navigate, useNavigate, useSearchParams } from "react-router"
import { SessionGuard } from "@/app/session-guard"
import { BusyButton, LoadError, Loading, Panel } from "@/components/kit"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { PasswordInput } from "@/components/ui/password-input"
import { ApiError, api, describeError, UNREACHABLE_TEXT, useApi } from "@/lib/api"
import { authClient, authErrorText } from "@/lib/auth-client"
import { download } from "@/lib/download"
import { ME, meQuery } from "@/lib/me"
import { loginPath, sessionStarted } from "@/lib/session"
import { cn } from "@/lib/utils"
import { DestinationFields, type DestinationForm, destinationBody, destinationForm } from "../destinations"
import { AuthFrame, type TotpAnswer, TotpInput, totpAnswer } from "./shared"

type Checklist = { backupKey: boolean; telegram: boolean; storage: boolean; instance: boolean }
const adminSteps = ["Account", "Two-Factor", "Backup Key", "Telegram", "Destination"] as const
type Step = (typeof adminSteps)[number]
const userSteps: readonly Step[] = ["Two-Factor"]

export function SetupPage() {
  const status = useApi<{ hasUser: boolean }>("/setup/status")
  const hasUser = Boolean(status.data?.hasUser)
  const me = useQuery({ ...meQuery, enabled: hasUser })
  const admin = me.data?.role === "admin"
  const checklist = useApi<Checklist>(hasUser && admin ? "/setup/checklist" : null)
  const [password, setPassword] = useState("")
  const [skipped, setSkipped] = useState<Step[]>([])
  const resetting = useSearchParams()[0].has("reset")
  const navigate = useNavigate()
  const client = useQueryClient()
  useEffect(() => {
    if (me.data) sessionStarted()
  }, [me.data])

  if (status.isLoading || me.isLoading || (admin && !checklist.data && !checklist.error))
    return (
      <AuthFrame>
        <Loading />
      </AuthFrame>
    )
  if (!status.data)
    return (
      <AuthFrame>
        <Panel>
          <LoadError what="the setup" error={status.error} retry={() => status.refetch()} />
        </Panel>
      </AuthFrame>
    )
  const notSignedIn = me.error instanceof ApiError && me.error.status === 401
  if (hasUser && notSignedIn) return <Navigate to={loginPath("/", "", (me.error as ApiError).reason)} replace />

  const u = me.data
  const c = checklist.data
  let step: Step | "done" = "done"
  if (!hasUser) step = "Account"
  else if (u && !u.twoFactor) step = "Two-Factor"
  else if (c && !c.backupKey) step = "Backup Key"
  else if (c && !c.telegram && !skipped.includes("Telegram") && !resetting) step = "Telegram"
  else if (c && !c.storage && !skipped.includes("Destination") && !resetting) step = "Destination"
  if (step === "done") return <Navigate to={resetting ? "/account" : "/"} replace />

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ["/setup/status"] })
    await client.invalidateQueries({ queryKey: [ME] })
    await client.invalidateQueries({ queryKey: ["/setup/checklist"] })
  }
  const skip = (s: Step) => setSkipped([...skipped, s])
  const steps = !hasUser || admin ? adminSteps : userSteps
  const index = steps.indexOf(step)

  return (
    <AuthFrame wide>
      {u && <SessionGuard />}
      <ol aria-label="Setup steps" className="mt-4 flex flex-wrap gap-x-4 gap-y-1.5">
        {steps.map((s, i) => (
          <li
            key={s}
            aria-current={i === index ? "step" : undefined}
            className={cn(
              "flex items-center gap-1.5 text-ctl font-semibold",
              i === index ? "text-ink" : "text-muted-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "grid size-5 place-items-center rounded-full text-meta font-bold tabular-nums",
                i === index ? "bg-primary text-primary-foreground" : i < index ? "tint-ok" : "tint-muted",
              )}
            >
              {i + 1}
            </span>
            {s}
            {i < index && <span className="sr-only"> (done)</span>}
          </li>
        ))}
      </ol>
      {step === "Account" && (
        <AccountStep
          onDone={async (pw) => {
            setPassword(pw)
            await refresh()
          }}
        />
      )}
      {step === "Two-Factor" && <TwoFactorStep password={password} onDone={refresh} />}
      {step === "Backup Key" && <BackupKeyStep onDone={refresh} />}
      {step === "Telegram" && <TelegramStep onDone={refresh} onSkip={() => skip("Telegram")} />}
      {step === "Destination" && (
        <DestinationStep
          onDone={async () => {
            await refresh()
            navigate("/")
          }}
          onSkip={() => {
            skip("Destination")
            navigate("/")
          }}
        />
      )}
    </AuthFrame>
  )
}

function StepFrame({
  title,
  description,
  children,
  actions,
}: {
  title: string
  description: React.ReactNode
  children: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <section className="grid gap-gap">
      <div>
        <h1 className="text-h1">{title}</h1>
        <p className="mt-1.5 text-muted-foreground">{description}</p>
      </div>
      {children}
      {actions && <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>}
    </section>
  )
}

function AccountStep({ onDone }: { onDone: (password: string) => Promise<void> }) {
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null)
  async function submit(form: FormData) {
    let account = created
    if (!account) {
      account = { username: String(form.get("username")), password: String(form.get("password")) }
      if (account.password !== String(form.get("confirm"))) return setError("The passwords do not match.")
    }
    setBusy(true)
    setError("")
    try {
      if (!created) {
        await api("/setup/account", { method: "POST", json: account })
        setCreated(account)
      }
      const { error } = await authClient.signIn.username(account).catch(() => ({ error: { status: 0 } }))
      if (error) throw new Error(authErrorText(error))
      await onDone(account.password)
    } catch (e) {
      setError(describeError(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <StepFrame
      title="Create Your Account"
      description="This is the first admin account. Two-factor authentication is set up next and is required."
      actions={
        <BusyButton
          type="submit"
          form="account"
          variant="primary"
          busy={busy}
          busyLabel={created ? "Signing in…" : "Creating…"}
        >
          {created ? "Sign in and continue" : "Create account"}
        </BusyButton>
      }
    >
      <form
        id="account"
        onSubmit={(e) => {
          e.preventDefault()
          void submit(new FormData(e.currentTarget))
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="username">Username</FieldLabel>
            <Input
              id="username"
              name="username"
              autoComplete="username"
              required
              minLength={3}
              autoFocus
              readOnly={busy || Boolean(created)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <PasswordInput
              id="password"
              name="password"
              autoComplete="new-password"
              required
              minLength={12}
              readOnly={busy || Boolean(created)}
            />
            <FieldDescription>At least 12 characters.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="confirm">Repeat password</FieldLabel>
            <PasswordInput
              id="confirm"
              name="confirm"
              autoComplete="new-password"
              required
              readOnly={busy || Boolean(created)}
            />
          </Field>
          {created && <FieldDescription>Your account was created. Sign in to continue.</FieldDescription>}
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
      </form>
    </StepFrame>
  )
}

function TwoFactorStep({ password: known, onDone }: { password: string; onDone: () => Promise<void> }) {
  const [password, setPassword] = useState(known)
  const [uri, setUri] = useState("")
  const [qr, setQr] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function start(pw: string) {
    setBusy(true)
    setError("")
    try {
      const { data, error } = await authClient.twoFactor.enable({ password: pw })
      if (error || !data) return setError(authErrorText(error))
      if (!("totpURI" in data)) return setError("The server did not return a TOTP secret.")
      setUri(data.totpURI)
    } catch {
      setError(UNREACHABLE_TEXT)
    } finally {
      setBusy(false)
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: starts once, as soon as the password is known
  useEffect(() => {
    if (known && !uri) void start(known)
  }, [known, uri])

  useEffect(() => {
    if (uri) void QRCode.toDataURL(uri, { margin: 1, width: 200 }).then(setQr)
  }, [uri])

  async function verify(code: string): Promise<TotpAnswer> {
    setBusy(true)
    setError("")
    try {
      const { error } = await authClient.twoFactor.verifyTotp({ code })
      if (error) {
        setError(authErrorText(error))
        return totpAnswer(error)
      }
    } catch {
      setError(UNREACHABLE_TEXT)
      return "unreached"
    } finally {
      setBusy(false)
    }
    await onDone()
    return "done"
  }

  const secret = uri ? (new URL(uri).searchParams.get("secret") ?? "") : ""
  return (
    <StepFrame
      title="Set Up Two-Factor Authentication"
      description="Required. Scan the code with an authenticator app such as 1Password or Google Authenticator."
    >
      {!uri ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void start(password)
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="pw">Confirm your password</FieldLabel>
              <PasswordInput id="pw" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </Field>
            <BusyButton type="submit" variant="primary" className="justify-self-end" busy={busy} busyLabel="Checking…">
              Continue
            </BusyButton>
          </FieldGroup>
        </form>
      ) : (
        <Panel className="grid justify-items-center gap-4 p-pad-x">
          {qr && <img src={qr} alt="Two-factor QR code" className="size-48 rounded-sm bg-white p-2" />}
          <p className="text-center text-muted-foreground">
            Can't scan it? Enter this key:{" "}
            <code className="break-all text-ink" data-testid="totp-secret">
              {secret}
            </code>
          </p>
          <p className="font-semibold">Then enter the code it shows:</p>
          <TotpInput onSubmit={verify} disabled={busy} error={error} />
        </Panel>
      )}
      {error && !uri && <FieldError>{error}</FieldError>}
    </StepFrame>
  )
}

function BackupKeyStep({ onDone }: { onDone: () => Promise<void> }) {
  const [privateKey, setPrivateKey] = useState("")
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState("")

  async function generate() {
    setError("")
    try {
      const res = await api<{ privateKey: string }>("/admin/keys/backup", { method: "POST" })
      setPrivateKey(res.privateKey)
    } catch (e) {
      setError(describeError(e))
      throw e
    }
  }
  async function confirm() {
    setError("")
    try {
      await api("/admin/keys/backup/confirm", { method: "POST" })
      await onDone()
    } catch (e) {
      setError(describeError(e))
      throw e
    }
  }

  return (
    <StepFrame
      title="Your Backup Key"
      description="Backups are encrypted with a key pair. The server keeps only the public half. Save the private key now: it is shown once, and without it no backup can be restored."
      actions={
        <BusyButton variant="primary" disabled={!privateKey || !saved} busyLabel="Confirming…" run={confirm}>
          Continue
        </BusyButton>
      }
    >
      {!privateKey ? (
        <BusyButton className="justify-self-start" busyLabel="Generating…" run={generate}>
          Generate key pair
        </BusyButton>
      ) : (
        <Panel className="grid gap-3 p-pad-x">
          <pre
            className="overflow-x-auto rounded-sm bg-bg p-3 font-mono text-small whitespace-pre-wrap break-all"
            data-testid="private-key"
          >
            {privateKey}
          </pre>
          <Button className="justify-self-start" onClick={() => download("n8n-ops-backup-key.txt", `${privateKey}\n`)}>
            <Download /> Download key file
          </Button>
          <Field orientation="horizontal">
            <Checkbox id="saved" checked={saved} onCheckedChange={(v) => setSaved(v === true)} />
            <FieldLabel htmlFor="saved" className="font-normal">
              I saved the private key somewhere safe, such as a password manager
            </FieldLabel>
          </Field>
        </Panel>
      )}
      {error && <FieldError>{error}</FieldError>}
    </StepFrame>
  )
}

function OptionalStep({
  title,
  description,
  fields,
  section,
  onDone,
  onSkip,
}: {
  title: string
  description: string
  fields: { name: string; label: string; type?: string; placeholder?: string }[]
  section: string
  onDone: () => Promise<unknown>
  onSkip: () => void
}) {
  const [error, setError] = useState("")
  async function submit(form: FormData) {
    try {
      await api(`/settings/${section}`, { method: "PUT", json: Object.fromEntries(form.entries()) })
      await onDone()
    } catch (e) {
      setError(describeError(e))
    }
  }
  return (
    <StepFrame
      title={title}
      description={description}
      actions={
        <>
          <Button variant="ghost" className="me-auto" onClick={onSkip}>
            Skip for now
          </Button>
          <Button type="submit" form={section} variant="primary">
            Save and continue
          </Button>
        </>
      }
    >
      <form
        id={section}
        onSubmit={(e) => {
          e.preventDefault()
          void submit(new FormData(e.currentTarget))
        }}
      >
        <FieldGroup>
          {fields.map((f) => (
            <Field key={f.name}>
              <FieldLabel htmlFor={f.name}>{f.label}</FieldLabel>
              <Input id={f.name} name={f.name} type={f.type ?? "text"} placeholder={f.placeholder} required />
            </Field>
          ))}
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
      </form>
    </StepFrame>
  )
}

function TelegramStep({ onDone, onSkip }: { onDone: () => Promise<void>; onSkip: () => void }) {
  return (
    <OptionalStep
      title="Telegram Alerts"
      description="Where alerts go. Create a bot with @BotFather and add it to your chat or group. You can do this later in Settings."
      section="telegram"
      fields={[
        { name: "botToken", label: "Bot token", type: "password", placeholder: "123456:ABC…" },
        { name: "chatId", label: "Chat ID", placeholder: "-100…" },
      ]}
      onDone={onDone}
      onSkip={onSkip}
    />
  )
}

function DestinationStep({ onDone, onSkip }: { onDone: () => Promise<void>; onSkip: () => void }) {
  const [form, setForm] = useState<DestinationForm>(() => ({ ...destinationForm(null, "s3"), name: "Backups" }))
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  async function submit() {
    setBusy(true)
    setError("")
    try {
      await api("/destinations", { method: "POST", json: destinationBody(form, null) })
      await onDone()
    } catch (e) {
      setError(describeError(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <StepFrame
      title="Backup Destination"
      description="Where encrypted backups are written. You can add more in Settings later, such as SFTP or WebDAV."
      actions={
        <>
          <Button variant="ghost" className="me-auto" onClick={onSkip}>
            Skip for now
          </Button>
          <BusyButton
            variant="primary"
            onClick={() => void submit()}
            busy={busy}
            busyLabel="Testing…"
            disabled={!form.name.trim()}
          >
            Test and continue
          </BusyButton>
        </>
      }
    >
      <fieldset disabled={busy} className="contents">
        <DestinationFields form={form} setForm={setForm} destination={null} locked={false} only={["s3", "local"]} />
      </fieldset>
      {error && <FieldError>{error}</FieldError>}
    </StepFrame>
  )
}
