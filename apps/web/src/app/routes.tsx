import { Navigate, Outlet, type RouteObject } from "react-router"
import { useRights } from "@/lib/me"
import { AccessPage } from "@/pages/access"
import { AccountPage } from "@/pages/account"
import { AgentsPage } from "@/pages/agents"
import { ArchivePage } from "@/pages/archive"
import { AuditPage } from "@/pages/audit"
import { BackupsPage } from "@/pages/backups"
import { InstanceSetupPage } from "@/pages/instance-setup"
import { InstancesPage } from "@/pages/instances"
import { OverviewPage } from "@/pages/overview"
import { ProblemsPage } from "@/pages/problems"
import { SettingsPage } from "@/pages/settings"
import { UsersPage } from "@/pages/users"
import { WorkersPage } from "@/pages/workers"
import { WorkflowsPage } from "@/pages/workflows"

function AdminOnly() {
  return useRights().admin ? <Outlet /> : <Navigate to="/" replace />
}

function ActOnly() {
  return useRights().act ? <Outlet /> : <Navigate to="/" replace />
}

export const routes: RouteObject[] = [
  { index: true, element: <OverviewPage /> },
  { path: "problems/:id?", element: <ProblemsPage /> },
  { path: "instances/:id?", element: <InstancesPage /> },
  { path: "workflows", element: <WorkflowsPage /> },
  { path: "backups/:id?", element: <BackupsPage /> },
  { path: "account", element: <AccountPage /> },
  { path: "agents", element: <AgentsPage /> },
  { path: "settings/account", element: <Navigate to="/account" replace /> },
  { element: <ActOnly />, children: [{ path: "access/:id?", element: <AccessPage /> }] },
  {
    element: <AdminOnly />,
    children: [
      { path: "instances/new", element: <InstanceSetupPage /> },
      { path: "instances/:id/setup", element: <InstanceSetupPage /> },
      { path: "backups/:id/runs/:runId/:kind?/:itemId?", element: <ArchivePage /> },
      { path: "backups/:id/versions/:restoreId/:kind?/:itemId?", element: <ArchivePage /> },
      { path: "workers", element: <WorkersPage /> },
      { path: "settings/tokens", element: <Navigate to="/agents" replace /> },
      { path: "settings/:section?", element: <SettingsPage /> },
      { path: "users", element: <UsersPage /> },
      { path: "audit", element: <AuditPage /> },
    ],
  },
]
