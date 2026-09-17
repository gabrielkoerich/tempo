import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { apiUrl } from './wagmi.config'

// What the server can ask us to refetch. Named for the query key it invalidates
const KINDS = ['balance', 'activity', 'onramps', 'offramps'] as const
type Kind = (typeof KINDS)[number]

// Listens for "something of yours moved" and refetches it.
//
// The stream carries no money data, only which query is stale, so nothing here
// has to be authorised past the session that opened it. The refetch goes
// through the same routes as always.
//
// Polling stays as the fallback. A stream can drop, a proxy can eat it, and a
// browser can refuse it; the timers behind these queries are long rather than
// absent for exactly that reason.
export function useChanges(address: string | undefined): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!address || typeof EventSource === 'undefined') {
      return
    }

    // withCredentials, or the session cookie does not travel and the stream
    // answers 401
    const stream = new EventSource(`${apiUrl}/events`, { withCredentials: true })

    stream.onmessage = (event) => {
      let kinds: Kind[]
      try {
        const parsed = JSON.parse(event.data) as { kinds?: string[] }
        kinds = (parsed.kinds ?? []).filter((kind): kind is Kind => KINDS.includes(kind as Kind))
      } catch {
        return
      }

      for (const kind of kinds) {
        // Prefix match, so ['balance'] reaches ['balance', address] too
        queryClient.invalidateQueries({ queryKey: [kind] })
      }
    }

    // EventSource reconnects by itself, with its own backoff. Closing here
    // would turn a recoverable drop into a permanent one.
    stream.onerror = () => {}

    return () => stream.close()
  }, [address, queryClient])
}
