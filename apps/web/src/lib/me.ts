import { queryOptions, useQuery } from "@tanstack/react-query"
import { api } from "./api"

export const ME = "/session/me"

export type Role = "admin" | "operator" | "viewer"

export type Me = {
  id: string
  username: string
  role: Role
  twoFactor: boolean
  design?: string
  timezone?: string
  dateFormat?: string
  timeFormat?: string
}

export const meQuery = queryOptions({
  queryKey: [ME],
  queryFn: () => api<Me>(ME),
  staleTime: 5 * 60_000,
  refetchOnWindowFocus: false,
})

export function useMe() {
  return useQuery(meQuery)
}

export const rightsOf = (role: Role | undefined) => ({
  admin: role === "admin",
  act: role === "admin" || role === "operator",
})

export function useRights() {
  return rightsOf(useMe().data?.role)
}
