import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import type React from 'react'

// Registered here rather than as a global preload, but the globals it sets are
// process-wide and bun runs every test file in one process. So the api tests,
// which fetch a real server, inherit happy-dom's fetch and its same-origin
// policy. Turning that off is what keeps them from failing on file order.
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
