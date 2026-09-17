// The amount someone typed before they had an account.
//
// The landing page asks for an amount and then asks them to sign in. Signing in
// unmounts that screen, so without somewhere to put the number it is discarded
// and they arrive at a wallet with nothing to show for what they just did. The
// page made an offer and the app forgot it.
//
// sessionStorage rather than a URL parameter: an amount in the address bar
// survives a share or a bookmark, and an amount someone typed once is not
// something to hand to whoever they send the link to. It clears on read, so a
// second visit starts empty rather than resuming a decision made yesterday.
const KEY = 'acme.intended-amount'

export function rememberAmount(amount: string): void {
  const value = amount.trim()
  if (value) {
    sessionStorage.setItem(KEY, value)
  }
}

export function takeIntendedAmount(): string | null {
  const value = sessionStorage.getItem(KEY)
  if (value) {
    sessionStorage.removeItem(KEY)
  }
  return value
}

export function hasIntendedAmount(): boolean {
  return sessionStorage.getItem(KEY) !== null
}
