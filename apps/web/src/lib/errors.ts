// What to tell someone when a transaction fails.
//
// A reverted transfer surfaced viem's full diagnostic: the hash, the calldata,
// the ABI signature, the sender, a docs link and a version string. That is
// written for whoever is debugging the contract, and printing it at the user
// tells them nothing they can act on while implying the app has come apart.
//
// The detail is not discarded, it is moved. The console is where it belongs and
// where anyone who needs it is already looking.
export function friendlyChainError(cause: unknown): string {
  const error = cause as Error
  const message = error?.message ?? ''

  // Keep the whole thing, once, where it is useful
  console.error('transaction failed', error)

  if (/user rejected|denied|cancell?ed|closed/i.test(message)) {
    return 'You cancelled that in your wallet.'
  }
  if (/different account/i.test(message)) {
    // Already written for a person, and it names what to do
    return message
  }
  if (/insufficient|exceeds balance|transfer amount exceeds/i.test(message)) {
    return 'Not enough AcmeUSD to cover the amount and the fee.'
  }
  if (/reverted/i.test(message)) {
    return 'The network rejected that transaction. Nothing was sent, and nothing was charged.'
  }
  if (/popup/i.test(message)) {
    return 'Your browser blocked the wallet window. Allow popups for this site and try again.'
  }
  if (/fetch|network|timeout|connection/i.test(message)) {
    return 'Could not reach the network. Try again in a moment.'
  }
  return 'Something went wrong. Try again in a moment.'
}
