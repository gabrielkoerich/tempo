import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import type React from 'react'

// `GlobalRegistrator.register()` sets process-wide globals, so `bun test`
// runs with `--isolate` to give each file its own. Without it this leaked two
// ways: happy-dom's fetch enforced a same-origin policy on the api tests, and
// its `Request` dropped the `Cookie` header as a forbidden name, so the session
// tests read no token and never expired anything. Both depended on file order.
if (typeof document === 'undefined') {
  GlobalRegistrator.register({
    settings: { fetch: { disableSameOriginPolicy: true } },
  })
}

// Render a component with the providers it expects, and nothing else.
//
// Queries are given a client that never retries and never caches between tests,
// so a test sees exactly the state it set up rather than the previous one's.
export function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: 0 },
      mutations: { retry: false },
    },
  })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}
