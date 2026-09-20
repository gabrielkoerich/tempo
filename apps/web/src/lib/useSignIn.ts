import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useAccount, useConnect, useConnectors, useSignMessage } from 'wagmi'
import { signIn } from './session'

// Signing in, shared by the masthead button and the landing page.
//
// Two steps that look like one. Connecting proves the user holds the wallet;
// it proves nothing to our api, which only accepts a session bound by SIWE. So
// connect, then sign, and treat the pair as a single action, because a user who
// connected but did not sign is in a state they cannot see and cannot fix.
export type SignInState = {
  start: () => void
  busy: boolean
  label: string
  error: string | null
  available: boolean
}

export function useSignIn(): SignInState {
  const connect = useConnect()
  const connectors = useConnectors()
  const account = useAccount()
  const signMessage = useSignMessage()
  const queryClient = useQueryClient()
  const [error, setError] = useState<string | null>(null)

  const wallet = connectors.find((connector) => connector.id === 'xyz.tempo')

  const authenticate = useMutation({
    mutationFn: async (input: { address: `0x${string}`; chainId: number }) => {
      await signIn(input.address, input.chainId, (message) =>
        // A closed wallet window can leave the signature request unanswered
        // rather than rejected, and a mutation that never settles leaves the
        // button reading "Signing in…" with no error and no way back.
        withTimeout(signMessage.signMessageAsync({ message, account: input.address })),
      )
    },
    onSuccess: () => queryClient.invalidateQueries(),
    onError: (cause) => setError((cause as Error).message),
  })

  const start = () => {
    setError(null)
    // Already connected but not signed in, which happens when the wallet
    // remembers the user and our session has expired
    if (account.isConnected && account.address && account.chainId) {
      authenticate.mutate({ address: account.address, chainId: account.chainId })
      return
    }
    if (!wallet) {
      setError('Tempo Wallet is unavailable. Reload and try again.')
      return
    }
    connect.connect(
      { connector: wallet },
      {
        onSuccess: (result) => {
          const address = result.accounts[0]
          if (address) {
            authenticate.mutate({ address, chainId: result.chainId })
          }
        },
        onError: (cause) => setError(friendly((cause as Error).message)),
      },
    )
  }

  return {
    start,
    busy: connect.isPending || authenticate.isPending,
    // "Check Tempo Wallet" told the user to look at a window that had just
    // opened over the page they were reading it on. What the button should say
    // is what the button is doing.
    label: connect.isPending
      ? 'Connecting…'
      : authenticate.isPending
        ? 'Signing in…'
        : 'Sign in with Tempo',
    error,
    available: Boolean(wallet),
  }
}

// Long enough for someone to find the passkey prompt and use it, short enough
// that a lost request does not strand the button.
const SIGNATURE_TIMEOUT_MS = 90_000

export function withTimeout<T>(promise: Promise<T>, ms: number = SIGNATURE_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('The wallet did not answer. Try signing in again.')),
      ms,
    )
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

// Wallet errors are written for developers. Closing a dialog is not a failure
// worth a stack trace, so say what happened in the user's terms.
function friendly(message: string): string {
  if (/rejected|denied|closed|cancel/i.test(message)) {
    return 'Sign-in was cancelled.'
  }
  if (/popup/i.test(message)) {
    return 'Your browser blocked the wallet window. Allow popups for this site and try again.'
  }
  return message
}
