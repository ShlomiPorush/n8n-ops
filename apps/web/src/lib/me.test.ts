import { describe, expect, it } from "vitest"
import { groupsFor, pageGroupsFor } from "@/app/nav"
import { rightsOf } from "./me"

describe("what each role may do", () => {
  it("lets an admin do everything, an operator act, and a viewer only read", () => {
    expect(rightsOf("admin")).toEqual({ admin: true, act: true })
    expect(rightsOf("operator")).toEqual({ admin: false, act: true })
    expect(rightsOf("viewer")).toEqual({ admin: false, act: false })
    expect(rightsOf(undefined)).toEqual({ admin: false, act: false })
  })

  it("shows the Agents and System pages only to admins", () => {
    const paths = (admin: boolean) => groupsFor(admin).flatMap((g) => g.items.map((i) => i.to))
    expect(paths(true)).toEqual(
      expect.arrayContaining(["/agents", "/access", "/workers", "/settings", "/users", "/audit"]),
    )
    expect(paths(false)).toEqual(["/", "/problems", "/instances", "/workflows", "/backups"])
    expect(pageGroupsFor(false).flatMap((g) => g.items.map((i) => i.to))).toContain("/account")
  })
})
