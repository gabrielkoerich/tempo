import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Hooks } from 'wagmi/tempo'
import { api, type Offramp } from './api'
import { useEnsureConnected } from './useWallet'

const SETTLED: Offramp['status'][] = ['payout_sent', 'expired']

export type Redemption = {
  offramp: Offramp | undefined
  start: (input: { amount: bigint; routingNumber: string; accountNumber: string }) => void
  starting: boolean
  error: Error | null
  missing: boolean
  // Sending the tokens again for a quote that already exists. Closing the
  // wallet leaves a perfectly good redemption nobody funded, and its memo and
  // destination stay valid until it expires, so there is nothing to re-quote
  fund: () => void
  funding: boolean
  // A transfer left this tab, confirmed or not. The status stays
  // `awaiting_transfer` until the chain is indexed, so without this the button
  // comes back live and a second click funds the same redemption twice
  funded: boolean
  fundError: Error | null
}

// Quoting, funding and following one redemption.
//
// Quote and transfer are separate signatures, so a failure between them leaves
// a redemption to retry rather than money in limbo.
export function useRedemption({
  token,
  address,
  watching,
  onWatch,
}: {
  token: `0x${string}`
  address: string
  watching?: string | undefined
  onWatch: (id: string) => void
}): Redemption {
  const queryClient = useQueryClient()
  const [intentId, setIntentId] = useState<string | null>(watching ?? null)
  const transfer = Hooks.token.useTransferSync()
  const ensureConnected = useEnsureConnected()

  const quote = useMutation({
    mutationFn: async (input: { amount: bigint; routingNumber: string; accountNumber: string }) => {
      // Before anything durable exists, so a quote is never left unfundable
      await ensureConnected(address)

      const id = intentId ?? crypto.randomUUID()
      setIntentId(id)
      const created = await api.createOfframp({
        id,
        amount: input.amount.toString(),
        bank: { routingNumber: input.routingNumber, accountNumber: input.accountNumber },
      })

      // After the row exists and before the passkey prompt, which is the window
      // where the tab actually gets closed
      onWatch(id)

      await transfer.mutateAsync({
        token,
        to: created.instructions.to,
        amount: input.amount,
        memo: created.instructions.memo,
        feeToken: token,
      })
      return created
    },
  })

  const intent = useQuery({
    // Nested under the plural, so a push that invalidates 'offramps' reaches
    // this one too. React Query prefix-matches on the first element, so a
    // singular key here was served by nothing but its own timer.
    queryKey: ['offramps', intentId],
    queryFn: () => api.offramp(intentId as string),
    enabled: Boolean(intentId) && (quote.isSuccess || Boolean(watching)),
    // The stream drives this now. The timer is what covers a dropped stream,
    // and it stops entirely once there is nothing left to wait for.
    refetchInterval: (query) => {
      const status = query.state.data?.offramp.status
      return status && SETTLED.includes(status) ? false : 15_000
    },
  })

  const offramp = intent.data?.offramp ?? quote.data?.offramp
  const instructions = intent.data?.instructions ?? quote.data?.instructions

  const refund = useMutation({
    mutationFn: async () => {
      if (!offramp || !instructions) {
        throw new Error('nothing to send')
      }
      await ensureConnected(address)
      // The server decides whether this may be funded. It refuses once a
      // deposit has arrived, which is the only stop there is: the wallet
      // broadcasts its own transfers and the relay never sees them.
      const allowed = await api.fundOfframp(offramp.id)
      await transfer.mutateAsync({
        token,
        // From the server's answer, not from the polled read, so the transfer
        // is built from what was just authorised
        to: allowed.instructions.to,
        amount: BigInt(allowed.offramp.amount),
        memo: allowed.instructions.memo,
        feeToken: token,
      })
    },
  })

  useEffect(() => {
    if (offramp?.status === 'payout_sent') {
      queryClient.invalidateQueries({ queryKey: ['balance'] })
      queryClient.invalidateQueries({ queryKey: ['activity'] })
    }
  }, [offramp?.status, queryClient])

  return {
    offramp,
    start: quote.mutate,
    starting: quote.isPending,
    error: quote.error,
    missing: Boolean(watching) && intent.isError,
    fund: refund.mutate,
    funding: refund.isPending,
    // A transfer left this tab. The chain has not confirmed it yet, so the
    // status is still `awaiting_transfer` and the button would otherwise come
    // back live: a second click funds the same redemption twice, and those
    // tokens strand at the issuer with no intent to settle them.
    funded: quote.isSuccess || refund.isSuccess,
    fundError: refund.error,
  }
}
