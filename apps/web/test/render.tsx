import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import type React from 'react'

// Registered here rather than as a global preload.
//
// Registering a DOM replaces global fetch with happy-dom's, and the api tests
// speak to a real server over that. Doing it in this module confines it to the
// files that import it, which are exactly the ones that need a document.
if (typeof document === 'undefined') {
  GlobalRegistrator.register()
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
