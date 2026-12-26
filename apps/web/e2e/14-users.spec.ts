import { randomBytes } from "node:crypto"
import { type BrowserContext, expect, type Page, test } from "@playwright/test"
import { username as adminName, randomSecret, signIn } from "./helpers.ts"
import { freshTotp } from "./totp.ts"

test.describe.configure({ mode: "serial", timeout: 120_000 })

const name = `e2e-${randomBytes(4).toString("hex")}`
const email = `${name}@example.com`
const userPassword = randomSecret()
let inviteLink = ""
let secret = ""

let adminContext: BrowserContext
let admin: Page
let userContext: BrowserContext
let user: Page
const forbidden: string[] = []

const adminOnly = ["/workers", "/settings", "/users", "/audit"]
const everyone = [
  ["Overview", "/"],
  ["Problems", "/problems"],
  ["Instances", "/instances"],
  ["Workflows", "/workflows"],
  ["Backups", "/backups"],
  ["Connected Agents", "/agents"],
] as const
const operators = [...everyone, ["Agent Access", "/access"]] as const

test.beforeAll(async ({ browser }) => {
  adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  admin = await adminContext.newPage()
  await signIn(admin)
  userContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.21" },
  })
  user = await userContext.newPage()
  user.on("response", (res) => {
    const url = new URL(res.url())
    if (res.status() === 403 && url.pathname.startsWith("/api/")) forbidden.push(`${url.pathname}${url.search}`)
  })
})

test.afterAll(async () => {
  await userContext?.close()
  await adminContext?.close()
})

const row = (who: string) => admin.getByTestId("user-row").filter({ has: admin.getByText(who, { exact: true }) })

async function rowAction(who: string, action: string) {
  await admin.goto("/users")
  await row(who)
    .getByRole("button", { name: `Actions for ${who}` })
    .click()
  await admin.getByRole("menuitem", { name: action }).click()
}

async function signInAsUser() {
  await user.getByLabel("Username").fill(name)
  await user.getByLabel("Password", { exact: true }).fill(userPassword)
  await user.getByRole("button", { name: "Continue" }).click()
}

const navLink = (p: Page, to: string) => p.getByRole("navigation", { name: "Main" }).locator(`a[href="${to}"]`)

test("an admin adds a user and copies an invite link", async () => {
  await admin.goto("/users")
  await expect(navLink(admin, "/users")).toBeVisible()
  await expect(row(adminName)).toContainText("Admin")
  await row(adminName)
    .getByRole("button", { name: `Actions for ${adminName}` })
    .click()
  await expect(admin.getByRole("menuitem", { name: "Edit email" })).toBeVisible()
  await expect(admin.getByRole("menuitem", { name: "Change role" })).toHaveCount(0)
  await expect(admin.getByRole("menuitem", { name: "Disable" })).toHaveCount(0)
  await admin.keyboard.press("Escape")

  await admin.getByRole("button", { name: "Add user" }).click()
  const dialog = admin.getByRole("dialog", { name: "Add a User" })
  await dialog.getByLabel("Username").fill(name)
  await dialog.getByLabel("Email").fill(email)
  await dialog.getByRole("button", { name: /^Role:/ }).click()
  await admin.getByRole("option", { name: /^Operator/ }).click()
  await dialog.getByRole("radio", { name: "All instances" }).click()
  await dialog.getByRole("button", { name: "Add user" }).click()

  const invite = admin.getByRole("dialog", { name: `Invite ${name}` })
  await invite.getByRole("button", { name: "Copy invite link" }).click()
  const link = invite.getByTestId("invite-link")
  await expect(link).toContainText("/reset-password?token=")
  const url = new URL(((await link.textContent()) ?? "").trim())
  inviteLink = `${url.pathname}${url.search}`
  await invite.getByRole("button", { name: "Done" }).click()

  await expect(row(name)).toContainText("Invited")
  await expect(row(name)).toContainText("Operator")
  await expect(row(name)).toContainText("All")
})

test("the invited user chooses a password with the link", async () => {
  await user.goto(inviteLink)
  await expect(user.getByRole("heading", { name: "Choose a Password" })).toBeVisible()
  await user.getByLabel("New password").fill(userPassword)
  await user.getByLabel("Repeat password").fill(`${userPassword}x`)
  await user.getByRole("button", { name: "Set password" }).click()
  await expect(user.getByText("The passwords do not match.")).toBeVisible()
  await user.getByLabel("Repeat password").fill(userPassword)
  await user.getByRole("button", { name: "Set password" }).click()
  await expect(user).toHaveURL(/\/login\?password=set$/)
  await expect(user.getByText("Your password is set.")).toBeVisible()

  const again = randomSecret()
  await user.goto(inviteLink)
  await user.getByLabel("New password").fill(again)
  await user.getByLabel("Repeat password").fill(again)
  await user.getByRole("button", { name: "Set password" }).click()
  await expect(user.getByText("This link no longer works. Ask an admin for a new one.")).toBeVisible()
})

test("at the first sign-in the user sets up two-factor, and sees no admin pages", async () => {
  await user.goto("/login")
  await signInAsUser()
  await expect(user).toHaveURL(/\/setup$/)
  await expect(user.getByRole("list", { name: "Setup steps" }).getByRole("listitem")).toHaveCount(1)
  await expect(user.getByRole("heading", { name: "Set Up Two-Factor Authentication" })).toBeVisible()
  await user.getByLabel("Confirm your password").fill(userPassword)
  await user.getByRole("button", { name: "Continue" }).click()
  secret = (await user.getByTestId("totp-secret").textContent()) ?? ""
  expect(secret).toMatch(/^[A-Z2-7]+=*$/)
  await user.getByLabel("Two-factor code").fill(await freshTotp(secret))
  await expect(user.getByRole("heading", { name: "Overview" })).toBeVisible()

  for (const [, to] of operators) await expect(navLink(user, to)).toBeVisible()
  for (const to of adminOnly) await expect(navLink(user, to)).toHaveCount(0)
  await expect(user.locator('[data-slot="workers-status"]')).toHaveCount(0)
  await expect(user.getByRole("heading", { name: "Recent Activity" })).toHaveCount(0)

  await admin.goto("/users")
  await expect(row(name)).toContainText("Active")
})

test("an operator moves through every page without a refused request", async () => {
  for (const [label, to] of operators) {
    await navLink(user, to).click()
    await expect(user.getByRole("heading", { name: label, exact: true }).first()).toBeVisible()
  }
  await user.goto("/workflows")
  await expect(user.getByRole("button", { name: "Refresh now" })).toBeVisible()

  const list = (await (await user.request.get("/api/instances")).json()) as {
    instances: { id: string; setupState: string }[]
  }
  const instance = list.instances.find((i) => i.setupState === "complete")
  if (instance) {
    await user.goto(`/instances/${instance.id}`)
    const sections = user.getByRole("tablist", { name: "Instance sections" })
    await expect(sections).toBeVisible()
    await expect(sections.getByRole("tab", { name: "Settings" })).toHaveCount(0)
    for (const tab of ["Problems", "Health", "Backups", "Access", "Overview"]) {
      await sections.getByRole("tab", { name: new RegExp(`^${tab}`) }).click()
      await expect(sections.getByRole("tab", { name: new RegExp(`^${tab}`) })).toHaveAttribute("aria-selected", "true")
    }
    await expect(user.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0)
    await user.goto(`/backups/${instance.id}`)
    await expect(user.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0)
  }

  for (const path of ["/users", "/settings/general", "/workers", "/audit", "/instances/new"]) {
    await user.goto(path)
    await expect(user).toHaveURL(/\/$/)
    await expect(user.getByRole("heading", { name: "Overview" })).toBeVisible()
  }
  await user.goto("/account")
  await user.getByText("Forgot your password?").click()
  await expect(user.getByText(`dist/cli.js reset-password ${name.toLowerCase()}`)).toBeVisible()
  await user.waitForTimeout(1_500)
  expect(forbidden).toEqual([])
})

test("an operator's agent asks for access, and the operator approves it on Agent Access", async () => {
  const made = await user.request.post("/api/admin/tokens", {
    data: { name: `${name}-agent`, kind: "rest", canRequestAccess: true },
  })
  expect(made.ok()).toBe(true)
  const { token } = (await made.json()) as { token: string }
  const asked = await fetch(`${process.env.E2E_BASE_URL ?? "http://localhost:8080"}/api/v1/access-requests`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      reason: "Check the nightly sync",
      minutes: 15,
      instances: [{ instance: "e2e-n8n", scopes: ["workflow:read"] }],
    }),
  })
  expect(asked.status, await asked.clone().text()).toBe(201)
  const { data } = (await asked.json()) as { data: { id: string } }
  await user.goto(`/access/${data.id}`)
  await user.getByRole("button", { name: "Approve" }).click()
  await expect(user.getByText("Access approved")).toBeVisible()
  const decided = (await (await user.request.get(`/api/access/${data.id}`)).json()) as {
    status: string
    decidedBy: string
  }
  expect(decided).toMatchObject({ status: "approved", decidedBy: name })
  expect(forbidden).toEqual([])
})

test("a role change signs the user out, and a viewer cannot refresh", async () => {
  await rowAction(name, "Change role")
  const dialog = admin.getByRole("dialog", { name: `Change the Role of ${name}` })
  await dialog.getByRole("button", { name: /^Role:/ }).click()
  await admin.getByRole("option", { name: /^Viewer/ }).click()
  await dialog.getByRole("button", { name: "Change role" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(row(name)).toContainText("Viewer")

  await user.goto("/workflows")
  await expect(user).toHaveURL(/\/login\?.*next=%2Fworkflows/)
  await signInAsUser()
  await user.getByLabel("Two-factor code").fill(await freshTotp(secret))
  await expect(user).toHaveURL(/\/workflows$/)
  await expect(user.getByRole("heading", { name: "Workflows", exact: true }).first()).toBeVisible()
  await expect(user.getByRole("button", { name: "Refresh now" })).toHaveCount(0)
  await user.goto("/problems")
  await expect(user.getByRole("button", { name: "Mark resolved" })).toHaveCount(0)
  await expect(navLink(user, "/access")).toHaveCount(0)
  await user.goto("/access")
  await expect(user).toHaveURL(/\/$/)
  await user.waitForTimeout(1_000)
  expect(forbidden).toEqual([])
})

test("a user limited to one instance is signed out and then sees only that instance", async () => {
  const all = (await (await admin.request.get("/api/instances")).json()) as {
    instances: { id: string; name: string }[]
  }
  const [kept] = all.instances
  expect(all.instances.length).toBeGreaterThan(1)
  if (!kept) throw new Error("no instance")
  await rowAction(name, "Choose instances")
  const dialog = admin.getByRole("dialog", { name: `Instances of ${name}` })
  await dialog.getByRole("radio", { name: "Chosen instances" }).click()
  await dialog.getByLabel(kept.name, { exact: true }).check()
  await dialog.getByRole("button", { name: "Save" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(row(name)).toContainText(kept.name)

  await user.goto("/instances")
  await expect(user).toHaveURL(/\/login\?.*next=%2Finstances/)
  await signInAsUser()
  await user.getByLabel("Two-factor code").fill(await freshTotp(secret))
  await expect(user).toHaveURL(new RegExp(`/instances/${kept.id}$`))
  const seen = (await (await user.request.get("/api/instances")).json()) as { instances: { name: string }[] }
  expect(seen.instances.map((i) => i.name)).toEqual([kept.name])
  const other = all.instances.find((i) => i.id !== kept.id)
  expect((await user.request.get(`/api/instances/${other?.id}`)).status()).toBe(404)
  await user.waitForTimeout(1_000)
  expect(forbidden).toEqual([])
})

test("a disabled user is signed out and cannot sign in", async () => {
  await rowAction(name, "Disable")
  await admin.getByRole("alertdialog").getByRole("button", { name: "Disable user" }).click()
  await expect(row(name)).toContainText("Disabled")

  expect((await user.request.get("/api/session/me")).status()).toBe(401)
  await user.goto("/login")
  await signInAsUser()
  await expect(user.getByText("This account is disabled. Ask an admin to enable it.")).toBeVisible()
  await expect(user).toHaveURL(/\/login$/)
})
