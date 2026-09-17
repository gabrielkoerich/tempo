import { QueryClient } from '@tanstack/react-query'
import { Dialog } from 'accounts'
import { tempoModerato } from 'viem/tempo/chains'
import { createConfig, http } from 'wagmi'
import { tempoWallet } from 'wagmi/tempo'
import { ApiError } from './api'

// The API is the browser's only network peer.
//
// The transport points at our `/rpc` relay rather than at Tempo, so the page
// never opens a connection to the chain. Passkey signing still happens locally
// , the private key never leaves the authenticator, but filling, estimating
// and broadcasting all pass through a place we control, which is where
// submissions get recorded and fees get sponsored.
// Same origin by default. nginx proxies /api to the api process in the
// container, and vite proxies it in dev, so the session cookie is never
// cross-site and CORS never enters the picture.
// `??` is wrong for build-time config. An unset Docker ARG still produces an
// ENV, so the variable arrives as an empty string rather than undefined, and
// `??` happily keeps it
function fromEnv(value: string | undefined, fallback: string): string {
  return value && value.trim() !== '' ? value : fallback
}

export const apiUrl = fromEnv(import.meta.env.VITE_API_URL, '/api')
export const walletHost = fromEnv(import.meta.env.VITE_WALLET_HOST, 'https://wallet.tempo.xyz')

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Balances and activity come from our indexer, which follows a live
      // websocket. Refetching on focus keeps a backgrounded tab honest.
      staleTime: 5_000,
      // One retry, except where the server has already given a final answer.
      //
      // Retrying a 404 asks again for something that does not exist, and
      // retrying a 401 or 403 asks again for something we are not allowed to
      // have. Both only doubled the failed requests in the console and delayed
      // the message the user was waiting for.
      retry: (failureCount, error) => {
        const status = error instanceof ApiError ? error.status : undefined
        if (status !== undefined && status >= 400 && status < 500) {
          return false
        }
        return failureCount < 1
      },
    },
  },
})

export const config = createConfig({
  connectors: [
    // Tempo Wallet owns the passkey.
    tempoWallet({
      // `/embed` is the wallet's dialog
      host: new URL('/embed', walletHost).toString(),
      // Force the popup.
      dialog: Dialog.popup(),
      // The wallet identifies the app from the page's <link rel="icon"> and
      // <title>, not from here, so those live in index.html
      name: 'AcmeUSD',
    }),
  ],
  chains: [tempoModerato],
  multiInjectedProviderDiscovery: false,
  transports: {
    [tempoModerato.id]: http(`${apiUrl}/rpc`),
  },
})

declare module 'wagmi' {
  interface Register {
    config: typeof config
  }
}
