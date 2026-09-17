import { useCallback, useEffect, useState } from 'react'

// Screens as URLs.
//
// Navigation was component state, so the address bar never moved. Reloading
// dropped you back at the wallet mid-payment, the back button left the app
// entirely, and no screen could be linked to or reopened. On a page where
// people check a balance and then reload to see if it changed, that is the
// wrong behaviour to have by default.
//
// The History API rather than a router. Six paths, one level of nesting and one
// parameter, so a dependency would still buy indirection rather than
// capability.
export type Screen = 'wallet' | 'add' | 'send' | 'cash-out' | 'admin'

// A screen, and for `cash-out` which redemption is being watched.
//
// A redemption outlives the tab it was started in: the tokens are on chain and
// the burn and payout happen in a worker. Without an id in the URL, closing the
// page was the end of the only view of it, and the only honest thing left to
// say was to check back later on a screen that could not show it.
export type Route = { screen: Screen; id?: string }

const PATHS: Record<Screen, string> = {
  wallet: '/',
  add: '/add-money',
  send: '/send',
  'cash-out': '/cash-out',
  admin: '/admin',
}

const SCREENS = Object.entries(PATHS) as [Screen, string][]

// Only where the id belongs to something durable and server-side. A screen with
// nothing to look up gets no id, so `/send/anything` stays a 'send'.
const TAKES_ID: Screen[] = ['cash-out']

export function pathFor(route: Route): string {
  const base = PATHS[route.screen]
  return route.id && TAKES_ID.includes(route.screen) ? `${base}/${route.id}` : base
}

// Anything unrecognised is the wallet. A stale or mistyped link should land
// somewhere usable rather than on an error.
export function routeFor(pathname: string): Route {
  const exact = SCREENS.find(([, path]) => path === pathname)
  if (exact) {
    return { screen: exact[0] }
  }

  const nested = SCREENS.find(
    ([screen, path]) => TAKES_ID.includes(screen) && pathname.startsWith(`${path}/`),
  )
  if (nested) {
    const id = pathname.slice(nested[1].length + 1)
    // Checked here rather than on the screen, so a malformed link lands on the
    // list instead of on a lookup that can only fail
    if (/^[0-9a-f-]{36}$/i.test(id)) {
      return { screen: nested[0], id }
    }
    return { screen: nested[0] }
  }

  return { screen: 'wallet' }
}

export function useScreen(): [Route, (next: Screen | Route) => void] {
  const [route, setRoute] = useState<Route>(() =>
    typeof window === 'undefined' ? { screen: 'wallet' } : routeFor(window.location.pathname),
  )

  // The back and forward buttons move between screens rather than out of the app
  useEffect(() => {
    const onPop = () => setRoute(routeFor(window.location.pathname))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const go = useCallback((next: Screen | Route) => {
    const target = typeof next === 'string' ? { screen: next } : next
    setRoute(target)
    const path = pathFor(target)
    if (window.location.pathname !== path) {
      // pushState, so each screen is its own history entry and back returns to
      // the one before rather than skipping the whole visit
      window.history.pushState(null, '', path)
    }
  }, [])

  return [route, go]
}
