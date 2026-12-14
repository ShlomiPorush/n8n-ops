import { Send, Unlink } from "lucide-react"
import { useState } from "react"
import { useConfirm } from "@/components/confirm"
import { BusyButton, Panel, PanelHead, UserText } from "@/components/kit"
import { Button } from "@/components/ui/button"
import { useApi, useApiMutation } from "@/lib/api"
import { SettingRow } from "@/pages/settings"

const TELEGRAM = "/account/telegram"

type LinkState = {
  ready: boolean
  linked: { name: string | null; at: string } | null
  pending: { name: string | null; telegramUserId: number } | null
}
type Started = { url: string }
type Shown = { telegramUserId: number }

export function TelegramPanel() {
  const state = useApi<LinkState>(TELEGRAM)
  const confirm = useConfirm()
  const [started, setStarted] = useState<Started | null>(null)
  const link = useApiMutation<void, Started>("POST", `${TELEGRAM}/link`, { failed: "make a Telegram link" })
  const unlink = useApiMutation<void>("DELETE", TELEGRAM, {
    invalidate: [TELEGRAM],
    success: "Telegram unlinked",
    failed: "unlink Telegram",
  })
  const confirmLink = useApiMutation<Shown>("POST", `${TELEGRAM}/confirm`, {
    invalidate: [TELEGRAM],
    success: "Telegram linked",
    failed: "link Telegram",
  })
  const decline = useApiMutation<Shown>("POST", `${TELEGRAM}/decline`, {
    invalidate: [TELEGRAM],
    failed: "cancel the link",
  })
  const linked = state.data?.linked
  const pending = state.data?.pending
  async function askUnlink() {
    const ok = await confirm({
      title: "Unlink Telegram?",
      message: "The buttons on n8n-ops messages in Telegram stop working for you until you link again.",
      confirmLabel: "Unlink",
    })
    if (ok) unlink.mutate()
  }
  return (
    <Panel>
      <PanelHead title="Telegram" />
      <SettingRow
        label="Telegram account"
        hint="Lets you press the buttons on n8n-ops messages in Telegram, such as Resolved and Mute."
      >
        {!state.data ? null : linked ? (
          <>
            <span className="font-semibold">
              Linked
              {linked.name ? (
                <>
                  {" "}
                  to <UserText>{linked.name}</UserText>
                </>
              ) : null}
            </span>
            <Button size="sm" className="ms-2" onClick={() => void askUnlink()}>
              <Unlink aria-hidden /> Unlink
            </Button>
          </>
        ) : !state.data.ready ? (
          <span className="text-muted-foreground">An admin sets up Telegram in Settings first.</span>
        ) : (
          <BusyButton
            size="sm"
            icon={Send}
            busyLabel="Making the link…"
            run={async () => {
              const made = await link.mutateAsync()
              setStarted(made)
              window.open(made.url, "_blank", "noopener")
            }}
          >
            Link Telegram
          </BusyButton>
        )}
      </SettingRow>
      {pending && (
        <div className="grid gap-2 border-t border-line px-pad-x py-3">
          <p className="max-w-[75ch]">
            The Telegram account <UserText className="font-semibold">{pending.name ?? "without a name"}</UserText>{" "}
            pressed Start. Link it to your n8n-ops user only if it is yours.
          </p>
          <div className="flex flex-wrap gap-2">
            <BusyButton
              size="sm"
              variant="primary"
              busyLabel="Linking…"
              run={() => confirmLink.mutateAsync({ telegramUserId: pending.telegramUserId })}
            >
              Link this account
            </BusyButton>
            <Button
              size="sm"
              onClick={() => {
                setStarted(null)
                decline.mutate({ telegramUserId: pending.telegramUserId })
              }}
            >
              Not mine
            </Button>
          </div>
        </div>
      )}
      {started && !linked && !pending && (
        <div className="grid gap-2 border-t border-line px-pad-x py-3">
          <p className="max-w-[75ch] text-muted-foreground">
            Telegram opens a chat with the n8n-ops bot. Press Start there, then come back here to confirm. The link
            works for 10 minutes. If Telegram did not open,{" "}
            <a
              href={started.url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-ink underline"
            >
              open the link
            </a>
            .
          </p>
          <Button size="sm" className="justify-self-start" onClick={() => void state.refetch()}>
            I pressed Start
          </Button>
        </div>
      )}
    </Panel>
  )
}
