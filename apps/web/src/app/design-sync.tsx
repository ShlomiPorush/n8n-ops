import { useEffect } from "react"
import { queryClient, readAfterSave } from "@/lib/api"
import { applyDesign } from "@/lib/design"
import { ME, type Me, useMe } from "@/lib/me"

const GENERAL = "/settings/general"
const SHOWN = ["design", "timezone", "dateFormat", "timeFormat"] as const

export function DesignSync() {
  const design = useMe().data?.design
  useEffect(() => applyDesign(design), [design])
  useEffect(() => {
    const onFocus = () => readAgain()
    const onVisible = () => document.visibilityState === "visible" && readAgain()
    window.addEventListener("pageshow", onPageShow)
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.removeEventListener("pageshow", onPageShow)
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])
  return null
}

let lastRead = 0
export function readAgain(now = Date.now()) {
  if (now - lastRead < 1000) return
  lastRead = now
  void readAfterSave({ queryKey: [ME] })
}

export function onPageShow(e: Pick<PageTransitionEvent, "persisted">) {
  if (e.persisted) readAgain()
}

export function afterGeneralSave(sent: Record<string, unknown>) {
  queryClient.setQueryData<Record<string, unknown>>([GENERAL], (old) => ({ ...old, ...sent }))
  const shown = Object.fromEntries(SHOWN.filter((k) => k in sent).map((k) => [k, sent[k]]))
  queryClient.setQueryData<Me>([ME], (old) => (old ? { ...old, ...shown } : old))
  applyDesign(sent.design)
}
