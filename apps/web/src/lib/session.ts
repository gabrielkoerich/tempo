import { apiUrl } from './wagmi.config'

// Prove to our API which wallet the browser controls.
//
// The wallet holds the key, so a cookie alone says nothing. SIWE closes that:
// the API issues a single-use challenge, the wallet signs it, and the API binds
// the recovered address to a session. Nothing here touches a private key, the
// signature is produced inside the wallet
export async function signIn(
  address: `0x${string}`,
  chainId: number,
  signMessage: (message: string) => Promise<`0x${string}`>,
): Promise<void> {
  const challenge = await fetch(`${apiUrl}/auth/challenge`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address, chainId }),
  })
  if (!challenge.ok) {
    throw new Error('Could not start sign-in. Try again.')
  }
  const { message } = (await challenge.json()) as { message: string }

  const signature = await signMessage(message)

  // The message is signed and submitted exactly as issued, the server compares it against what it stored, so substituting any real field would fail verification.
  const verify = await fetch(`${apiUrl}/auth`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address, message, signature }),
  })

  if (!verify.ok) {
    const body = (await verify.json().catch(() => null)) as { error?: string } | null

    throw new Error(body?.error ?? 'Could not verify your wallet.')
  }
}

export async function signOut(): Promise<void> {
  await fetch(`${apiUrl}/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => {})
}
