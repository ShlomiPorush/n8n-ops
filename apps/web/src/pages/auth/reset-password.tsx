import { useEffect, useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router"
import { BusyButton } from "@/components/kit"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { PasswordInput } from "@/components/ui/password-input"
import { UNREACHABLE_TEXT } from "@/lib/api"
import { authClient, authErrorText } from "@/lib/auth-client"
import { AuthFrame } from "./shared"

const LINK_GONE = "This link no longer works. Ask an admin for a new one."

const linkGone = (error: { status?: number; code?: string }) =>
  error.status === 400 && !error.code?.startsWith("PASSWORD_")

export function ResetPasswordPage() {
  const token = useSearchParams()[0].get("token") ?? ""
  const navigate = useNavigate()
  const [error, setError] = useState("")
  const [gone, setGone] = useState(!token)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    document.title = "Choose a Password · n8n-ops"
  }, [])

  if (gone)
    return (
      <AuthFrame title="Choose a Password" description={LINK_GONE}>
        <Button asChild className="justify-self-start">
          <Link to="/login">Go to sign-in</Link>
        </Button>
      </AuthFrame>
    )

  async function submit(form: FormData) {
    const password = String(form.get("password"))
    if (password !== String(form.get("confirm"))) return setError("The passwords do not match.")
    setBusy(true)
    setError("")
    try {
      const { error } = await authClient.resetPassword({ newPassword: password, token })
      if (error) {
        if (linkGone(error)) return setGone(true)
        return setError(authErrorText(error))
      }
      navigate("/login?password=set", { replace: true })
    } catch {
      setError(UNREACHABLE_TEXT)
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthFrame
      title="Choose a Password"
      description="You were invited to n8n-ops. Choose your password, then sign in and set up two-factor authentication."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit(new FormData(e.currentTarget))
        }}
      >
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="password">New password</FieldLabel>
            <PasswordInput
              id="password"
              name="password"
              autoComplete="new-password"
              required
              minLength={12}
              autoFocus
              readOnly={busy}
            />
            <FieldDescription>At least 12 characters.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="confirm">Repeat password</FieldLabel>
            <PasswordInput id="confirm" name="confirm" autoComplete="new-password" required readOnly={busy} />
          </Field>
          {error && <FieldError>{error}</FieldError>}
          <BusyButton type="submit" variant="primary" busy={busy} busyLabel="Saving…">
            Set password
          </BusyButton>
        </FieldGroup>
      </form>
    </AuthFrame>
  )
}
