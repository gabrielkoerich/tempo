// The send screen, rendered.
//
// No browser: happy-dom plus testing-library, inside the normal bun run. The
// wallet and the api are stubbed with `mock.module`, so nothing signs, nothing
// is fetched, and no session is needed.
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { renderWithQuery } from './render'

const balance = mock(async () => ({ amount: '100000000' }))

mock.module('wagmi', () => ({
  useAccount: () => ({ address: `0x${'a1'.repeat(20)}`, isConnected: true, chainId: 42431 }),
}))
mock.module('wagmi/tempo', () => ({
  Hooks: {
    token: {
      useTransferSync: () => ({ mutateAsync: mock(async () => ({})), isPending: false }),
    },
  },
}))
mock.module('../src/lib/useWallet', () => ({
  useEnsureConnected: () => mock(async () => {}),
}))
mock.module('../src/lib/fees', () => ({
  estimateTransferFee: mock(async () => ({
    fee: 3_921n,
    gas: 38_284n,
    limit: 45_940n,
    gasPrice: 85_350_000_000n,
  })),
  canAfford: (held: bigint, amount: bigint, fee: bigint) => amount > 0n && amount + fee <= held,
  maxSendable: (held: bigint, fee: bigint) => (held - fee > 0n ? held - fee : 0n),
  gwei: () => '85.35',
}))
mock.module('../src/lib/api', () => ({ api: { balance } }))

const { Send } = await import('../src/pages/Send')

const props = {
  token: `0x${'20c0'.repeat(10)}` as `0x${string}`,
  address: `0x${'a1'.repeat(20)}`,
  explorer: 'https://explore.testnet.tempo.xyz',
  onClose: () => {},
}

describe('the send screen', () => {
  beforeEach(() => {
    balance.mockClear()
  })

  test('it renders without a wallet, a session or a network', () => {
    const { container } = renderWithQuery(<Send {...props} />)
    expect(container.textContent).toContain('Send')
  })

  test('it asks for a recipient and an amount', () => {
    const { container } = renderWithQuery(<Send {...props} />)
    expect(container.textContent).toContain('Send to')
    expect(container.textContent).toContain('Amount')
  })

  // Sending to nobody is the easiest mistake to make
  test('sending is refused until a recipient is valid', () => {
    const { container } = renderWithQuery(<Send {...props} />)
    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
    expect(submit?.disabled).toBe(true)
  })
})
