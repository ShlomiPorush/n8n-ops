import type { Location } from "react-router"

export const currentParams = () => new URLSearchParams(window.location.search)

export function isCurrentAddress({ pathname, search, hash }: Location): boolean {
  const { location } = window
  return location.pathname === pathname && location.search === search && location.hash === hash
}
