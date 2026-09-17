import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type React from 'react'
import { useEffect, useState } from 'react'
import { isAddress, parseUnits } from 'viem'
import { useAccount } from 'wagmi'
import { Hooks } from 'wagmi/tempo'
import { Amount, formatAmount, shortAddress } from '../components/Amount'
import { AmountInput, Card, Field, TextInput } from '../components/Form'
import { api } from '../lib/api'
import { friendlyChainError } from '../lib/errors'
import { canAfford, estimateTransferFee, gwei, maxSendable } from '../lib/fees'
import { useEnsureConnected } from '../lib/useWallet'

// Send AcmeUSD.
//
// The passkey signs in Tempo Wallet and the transaction is broadcast through
// our relay, so the browser never talks to the chain directly. The fee is shown
// before signing because it is charged on top of the amount and varies by more
// than an order of magnitude depending on whether the recipient already exists.
export function Send({
  token,
  address,
  explorer,
  onClose,
}: {
  token: `0x${string}`
  // The session's wallet, which must be the one that signs
  address: string
  explorer: string
  onClose: () => void
}): React.ReactElement {
  const account = useAccount()
  const queryClient = useQueryClient()
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [sent, setSent] = useState<string | null>(null)

  const balance = useQuery({ queryKey: ['balance'], queryFn: () => api.balance() })
  const held = BigInt(balance.data?.amount ?? '0')

  const recipientIsValid = isAddress(to, { strict: false })
  const parsed = parseAmount(amount)

  // Re-estimated per recipient: a first payment to a new address costs ~17x a
  // repeat one, and the user should see that before they commit.
  const fee = useQuery({
    queryKey: ['fee', to, parsed?.toString(), account.address],
    enabled: recipientIsValid && Boolean(account.address),
    queryFn: () => {
      if (!account.address) {
        throw new Error('no account to estimate from')
      }
      return estimateTransferFee({
        token,
        from: account.address,
        to,
        amount: parsed && parsed > 0n ? parsed : 1n,
      })
    },
    staleTime: 15_000,
    retry: false,
  })

  const transfer = Hooks.token.useTransferSync()
  const ensureConnected = useEnsureConnected()

  const send = useMutation({
    mutationFn: async () => {
      // The session outlives the wallet connection, so a signed-in user can
      // reach here with no connector behind them
      await ensureConnected(address)
      if (!parsed) {
        throw new Error('Enter an amount')
      }
      const result = await transfer.mutateAsync({
        token,
        to: to as `0x${string}`,
        amount: parsed,
        // Explicit, so the fee token is never inferred from the cascade
        feeToken: token,
      })
      return result.receipt.transactionHash
    },
    onSuccess: (hash) => setSent(hash),
  })

  useEffect(() => {
    if (sent) {
      queryClient.invalidateQueries({ queryKey: ['balance'] })
      queryClient.invalidateQueries({ queryKey: ['activity'] })
    }
  }, [sent, queryClient])

  if (sent) {
    return (
      <>
        <h1 className="title">Sent</h1>
        <p className="lede">
          <Amount base={parsed ?? 0n} /> AcmeUSD to {shortAddress(to)}.
        </p>
        <p className="hint">
          <a href={`${explorer}/tx/${sent}`} target="_blank" rel="noreferrer">
            View this payment on the block explorer
          </a>
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Back to account
          </button>
        </div>
      </>
    )
  }

  const estimated = fee.data?.fee
  const affordable =
    parsed !== null && estimated !== undefined && canAfford(held, parsed, estimated)
  const overBalance = parsed !== null && estimated !== undefined && !affordable && parsed > 0n

  return (
    <>
      <h1 className="title">Send</h1>
      <p className="lede">
        You have <Amount base={held} /> AcmeUSD.
      </p>

      <Card
        as="form"
        onSubmit={(event: React.FormEvent) => {
          event.preventDefault()
          if (recipientIsValid && affordable) {
            send.mutate()
          }
        }}
      >
        <Field
          id="to"
          label="Send to"
          hint={to !== '' && !recipientIsValid ? 'That is not a valid address.' : undefined}
        >
          <TextInput
            id="to"
            value={to}
            onChange={setTo}
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            required
          />
        </Field>

        <Field
          id="send-amount"
          label="Amount"
          action={
            estimated !== undefined && maxSendable(held, estimated) > 0n ? (
              <button
                className="plain max"
                type="button"
                onClick={() => setAmount(formatMax(maxSendable(held, estimated)))}
              >
                MAX
              </button>
            ) : null
          }
        >
          <AmountInput
            id="send-amount"
            value={amount}
            onChange={setAmount}
            unit="AcmeUSD"
            required
          />
          {fee.data && estimated !== undefined && (
            <>
              {/* Here, not on the landing page. This is where the fee is
                  actually charged, and where it is worth explaining, because it
                  moves with the recipient rather than with the amount. */}
              <details className="breakdown">
                <summary>
                  <span>Network fee, on top of the amount</span>
                  <span className="breakdown-value">
                    <Amount base={estimated} exact />
                  </span>
                </summary>
                <dl className="meta">
                  <div>
                    <dt>Gas price, live</dt>
                    <dd>{gwei(fee.data.gasPrice)} gwei</dd>
                  </div>
                  <div>
                    <dt>Gas estimated</dt>
                    <dd>{fee.data.gas.toLocaleString('en-US')}</dd>
                  </div>
                  <div>
                    <dt>Reserved, with headroom</dt>
                    <dd>{fee.data.limit.toLocaleString('en-US')}</dd>
                  </div>
                  <div>
                    <dt>Paid in</dt>
                    <dd>AcmeUSD, not a separate token</dd>
                  </div>
                  <div>
                    <dt>Paid to</dt>
                    <dd>Tempo validators. ACME takes nothing</dd>
                  </div>
                </dl>
                <p className="hint">
                  {fee.data.gas > 100_000n
                    ? 'This recipient has no account yet, so this send pays to create one. Sending to them again costs far less.'
                    : 'Tempo reserves the limit rather than the estimate, so the balance check uses the reservation.'}
                </p>
              </details>
            </>
          )}
          {fee.isLoading && recipientIsValid && <p className="hint">Estimating the fee…</p>}
        </Field>

        {overBalance && (
          <p className="notice error" role="alert">
            Not enough to cover the amount and the fee. The most you can send right now is{' '}
            <Amount base={maxSendable(held, estimated)} />.
          </p>
        )}

        <div className="actions">
          <button type="submit" disabled={!recipientIsValid || !affordable || send.isPending}>
            {send.isPending ? 'Confirming…' : 'Send'}
          </button>
          <button className="secondary" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>

        {send.error && (
          <p className="notice error" role="alert">
            {friendlyChainError(send.error)}
          </p>
        )}
      </Card>
    </>
  )
}

function parseAmount(input: string): bigint | null {
  const trimmed = input.trim()
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    return null
  }
  try {
    return parseUnits(trimmed, 6)
  } catch {
    return null
  }
}

function formatMax(value: bigint): string {
  const { whole, tail } = formatAmount(value)
  return `${whole.replace(/,/g, '')}${tail}`
}
