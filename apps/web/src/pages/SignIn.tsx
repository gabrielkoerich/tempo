import { useQuery } from '@tanstack/react-query'
import type React from 'react'
import { useState } from 'react'
import { AddMoneyPanel } from '../components/AddMoneyPanel'
import { Card } from '../components/Form'
import { copy } from '../copy'
import { currentIssueFee } from '../lib/fees'
import { rememberAmount } from '../lib/intent'
import type { SignInState } from '../lib/useSignIn'

// The landing page quotes real numbers before asking for a wallet.
//
// `signin` is passed in, not taken from the hook. Calling useSignIn() here and
// in the masthead made two independent states, so a failure from this button
// lived in an instance nothing rendered: the click did nothing and said
// nothing.
export function SignIn({ signin }: { signin: SignInState }): React.ReactElement {
  const [amount, setAmount] = useState('100')
  // What ACME pays to put this balance on chain. Shown struck through, because
  // a cost that is absorbed is more convincing when its size is visible.
  const issueFee = useQuery({
    queryKey: ['issue-fee'],
    queryFn: currentIssueFee,
    staleTime: 60_000,
    retry: 1,
  })

  return (
    <>
      <h1 className="title">A dollar account that settles in seconds.</h1>
      <p className="lede">{copy.signIn.lede}</p>

      <Card as="section" aria-label="What you would receive">
        <AddMoneyPanel amount={amount} onAmountChange={setAmount} issueFee={issueFee.data}>
          <button
            type="button"
            className="wide"
            onClick={() => {
              // Carried across sign-in, which unmounts this screen. The next
              // one asks the same question, so asking it twice is the bug.
              rememberAmount(amount)
              signin.start()
            }}
            disabled={signin.busy || !signin.available}
          >
            {signin.label}
          </button>
        </AddMoneyPanel>
      </Card>

      <p className="hint centred">{copy.signIn.passkey}</p>

      <p className="hint centred testnet">{copy.signIn.testnet}</p>
    </>
  )
}
