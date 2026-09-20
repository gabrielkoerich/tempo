import { useCallback } from 'react'
import { useAccount, useConnect, useConnectors } from 'wagmi'

// Make sure the wallet is connected before asking it to sign.
//
// A session and a wallet connection are different things with different
// lifetimes. The session is our cookie and lasts a day; the connection lives in
// the browser and can be gone after a reload, a different tab, or the wallet
// being disconnected from its own side. Keying the app on the session is right,
// because that is what the api accepts, but it means a signed-in user can reach
// Send or Cash out with no connector behind them, and the first thing they see
// is "Connector not connected" from a library they have never heard of.
//
// Reconnecting is invisible when it works: the wallet already knows this user,
// so it returns without a prompt. It must be called from a click, though, since
// a popup opened outside a user gesture is blocked.
export function useEnsureConnected(): (expected?: string) => Promise<void> {
  const account = useAccount()
  const connect = useConnect()
  const connectors = useConnectors()

  return useCallback(
    async (expected?: string) => {
      // Connected is not enough: it has to be the same account.
      //
      // A wallet can hold several, and the one it signs with is whichever it has
      // selected, not whichever our session belongs to. When they differ the
      // transaction is signed by an address with no balance and reverts on chain,
      // after the user has approved it and paid to find out.
      const matches = (address?: string) =>
        !expected || address?.toLowerCase() === expected.toLowerCase()

      if (account.isConnected && matches(account.address)) {
        return
      }
      if (account.isConnected && !matches(account.address)) {
        throw new Error(
          `Your wallet is on a different account. Switch to ${expected?.slice(0, 6)}…${expected?.slice(-4)} and try again.`,
        )
      }
      const wallet = connectors.find((connector) => connector.id === 'xyz.tempo')
      if (!wallet) {
        throw new Error('Tempo Wallet is unavailable. Reload and try again.')
      }
      try {
        const result = await connect.connectAsync({ connector: wallet })
        if (!matches(result.accounts[0])) {
          throw new Error(
            `Your wallet is on a different account. Switch to ${expected?.slice(0, 6)}…${expected?.slice(-4)} and try again.`,
          )
        }
      } catch (cause) {
        if ((cause as Error).message.startsWith('Your wallet is on')) {
          throw cause
        }
        const message = (cause as Error).message
        // "Connector not connected. Version: @wagmi/core@3.6.5" is not a sentence
        // anyone can act on, and it names a library the user has never heard of
        throw new Error(
          /rejected|denied|closed|cancel/i.test(message)
            ? 'You closed the wallet before approving.'
            : 'Could not reach Tempo Wallet. Try again.',
        )
      }
    },
    [account.isConnected, connect, connectors, account.address],
  )
}
