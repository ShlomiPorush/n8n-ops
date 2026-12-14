import {
  Bug,
  Cpu,
  DatabaseBackup,
  KeyRound,
  LayoutDashboard,
  Plug,
  ScrollText,
  Server,
  Settings,
  UserRound,
  UsersRound,
  Workflow,
} from "lucide-react"

export type NavItem = { to: string; label: string; icon: typeof Bug; count?: "problems" | "access" }
export const operate: NavItem[] = [
  { to: "/", label: "Overview", icon: LayoutDashboard },
  { to: "/problems", label: "Problems", icon: Bug, count: "problems" },
  { to: "/instances", label: "Instances", icon: Server },
  { to: "/workflows", label: "Workflows", icon: Workflow },
  { to: "/backups", label: "Backups", icon: DatabaseBackup },
]
const connectedAgents: NavItem = { to: "/agents", label: "Connected Agents", icon: Plug }
export const agents: NavItem[] = [
  connectedAgents,
  { to: "/access", label: "Agent Access", icon: KeyRound, count: "access" },
]
export const system: NavItem[] = [
  { to: "/workers", label: "Workers", icon: Cpu },
  { to: "/settings", label: "Settings", icon: Settings },
  { to: "/users", label: "Users", icon: UsersRound },
  { to: "/audit", label: "Audit Log", icon: ScrollText },
]
const operateGroup = { label: "Operate", items: operate }
export const groups = [operateGroup, { label: "Agents", items: agents }, { label: "System", items: system }]
const otherGroups = [operateGroup, { label: "Agents", items: [connectedAgents] }]
export const groupsFor = (admin: boolean) => (admin ? groups : otherGroups)
export const personal: NavItem[] = [{ to: "/account", label: "Account", icon: UserRound }]
const you = { label: "You", items: personal }
export const pageGroups = [...groups, you]
const otherPageGroups = [...otherGroups, you]
export const pageGroupsFor = (admin: boolean) => (admin ? pageGroups : otherPageGroups)

export const isActive = (item: NavItem, pathname: string) =>
  item.to === "/" ? pathname === "/" : pathname === item.to || pathname.startsWith(`${item.to}/`)

export function pageOf(pathname: string) {
  for (const g of pageGroups) {
    const item = g.items.find((i) => isActive(i, pathname))
    if (item) return { group: g.label, item }
  }
  return null
}
