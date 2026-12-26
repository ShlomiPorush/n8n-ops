import { QueryClientProvider } from "@tanstack/react-query"
import { ThemeProvider } from "next-themes"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { createBrowserRouter, Navigate } from "react-router"
import { RouterProvider } from "react-router/dom"
import "./index.css"
import { routes } from "@/app/routes"
import { AppShell, RequireAuth } from "@/app/shell"
import { ConfirmProvider } from "@/components/confirm"
import { Toaster } from "@/components/ui/toaster"
import { TooltipProvider } from "@/components/ui/tooltip"
import { queryClient } from "@/lib/api"
import { pinDesign } from "@/lib/design"
import { LoginPage } from "@/pages/auth/login"
import { ResetPasswordPage } from "@/pages/auth/reset-password"
import { SetupPage } from "@/pages/auth/setup"
import { ConnectApprovePage } from "@/pages/connect"

if (import.meta.env.DEV) pinDesign(new URLSearchParams(window.location.search).get("design"))

const router = createBrowserRouter([
  { path: "/login", element: <LoginPage /> },
  { path: "/setup", element: <SetupPage /> },
  { path: "/reset-password", element: <ResetPasswordPage /> },
  {
    element: <RequireAuth />,
    children: [
      { path: "/connect/approve/:uid", element: <ConnectApprovePage /> },
      { element: <AppShell />, children: routes },
    ],
  },
  { path: "*", element: <Navigate to="/" replace /> },
])

function Root() {
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      storageKey="n8n-ops-theme"
    >
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <ConfirmProvider>
            <RouterProvider router={router} />
          </ConfirmProvider>
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  )
}

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root element")
createRoot(root).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
