import type {
  CreateOfframpRequest,
  CreateOnrampRequest,
  PaymentMethodsResponse,
} from '@acme/shared/contracts'
import { apiUrl } from './wagmi.config'

// Typed client for our API. Every read the UI performs goes through here rather
// than through an RPC call, so balances and history come from the indexer.
//
// `credentials: 'include'` matters: the passkey session is a cookie set by the
// WebAuthn handler, and the API is served from a different origin in dev.
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiUrl}${path}`, {
    ...init,
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...init?.headers },
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const message = (body as { error?: string } | null)?.error ?? response.statusText
    throw new ApiError(message, response.status)
  }
  return body as T
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export type AppConfig = {
  chainId: number
  chainName: string
  walletHost: string
  explorer: string
  confirmations: number
  tokenAddress: string | null
  issuerAddress: string | null
  ready: boolean
}

export type AccountType = 'retail' | 'business'

export type Profile = {
  id: string
  displayName: string
  // Null until a payment provider has verified who this is
  accountType: AccountType | null
  createdAt: string
}

export type Me = {
  address: string
  isAdmin: boolean
  explorer: string
  profile: Profile | null
}

export type Balance = { address: string; amount: string; decimals: number }

export type Activity = {
  txHash: string
  logIndex: number
  blockNumber: string
  blockTime: string
  // 'redemption' is derived by the API: a transfer carrying one of our
  // intents is the visible half of a cash out
  kind: 'transfer' | 'mint' | 'burn' | 'fee' | 'redemption'
  direction: 'in' | 'out' | 'self'
  counterparty: string
  amount: string
}

export type OnrampStatus =
  | 'created'
  | 'payment_authorized'
  | 'mint_pending'
  | 'minted'
  | 'payment_failed'
  | 'mint_failed'
  | 'expired'

export type Onramp = {
  id: string
  usdCents: number
  amount: string
  status: OnrampStatus
  txHash: string | null
  error: string | null
  createdAt: string
  updatedAt: string
}

export type OfframpStatus =
  | 'created'
  | 'awaiting_transfer'
  | 'transfer_detected'
  | 'burn_pending'
  | 'burned'
  | 'payout_sent'
  | 'burn_failed'
  | 'expired'

export type Offramp = {
  id: string
  amount: string
  receivedAmount: string | null
  usdCents: number
  status: OfframpStatus
  depositTxHash: string | null
  burnTxHash: string | null
  error: string | null
  expiresAt: string
  createdAt: string
  updatedAt: string
}

// Where to send tokens, and the memo that identifies the redemption
export type OfframpInstructions = { to: `0x${string}`; memo: `0x${string}` }

export type Liabilities = {
  retail: string
  business: string
  unverified: string
  feeManager: string
  issuer: string
  unattributed: string
  total: string
}

// What ACME holds to pay the network with, which is never AcmeUSD
export type NetworkFloat = {
  token: string
  accounts: { role: string; address: string; spends: string; balance: string }[]
  sponsoredCount: number
  // What we hold to pay the network with, and what we have paid it
  held: string
  spent: string
  spentOnMints: string
  spentOnBurns: string
}

export type UnattributedHolder = {
  address: string
  balance: string
  transfers: number
  firstSeen: string | null
  lastSeen: string | null
}

export type Finding = {
  kind: string
  severity: 'critical' | 'warning'
  summary: string
  amount?: string
}

export type Reconciliation = {
  checkedAt: string
  ok: boolean
  findings: Finding[]
  reserveCents: string
  supply: string
  redeemable: string
}

export const api = {
  config: () => request<AppConfig>('/config'),
  me: () => request<Me>('/me'),
  balance: (address?: string) =>
    request<Balance>(`/balance${address ? `?address=${address}` : ''}`),
  activity: (options: { address?: string; before?: string; limit?: number } = {}) => {
    const query = new URLSearchParams()
    if (options.address) {
      query.set('address', options.address)
    }
    if (options.before) {
      query.set('before', options.before)
    }
    if (options.limit) {
      query.set('limit', String(options.limit))
    }
    const suffix = query.size > 0 ? `?${query}` : ''
    return request<{ address: string; activity: Activity[]; nextCursor: string | null }>(
      `/activity${suffix}`,
    )
  },
  liabilities: (): Promise<Liabilities> => request<Liabilities>('/admin/liabilities'),
  unattributed: (): Promise<{ holders: UnattributedHolder[]; total: string }> =>
    request('/admin/unattributed'),
  reconcile: (): Promise<Reconciliation> => request<Reconciliation>('/admin/reconcile'),

  float: (): Promise<NetworkFloat> => request<NetworkFloat>('/admin/float'),

  paymentMethods: (): Promise<PaymentMethodsResponse> =>
    request<PaymentMethodsResponse>('/payment-methods'),

  createOnramp: (input: CreateOnrampRequest): Promise<{ onramp: Onramp }> =>
    request<{ onramp: Onramp }>('/onramp', { method: 'POST', body: JSON.stringify(input) }),

  onramp: (id: string): Promise<{ onramp: Onramp }> => request<{ onramp: Onramp }>(`/onramp/${id}`),

  onramps: (): Promise<{ onramps: Onramp[] }> => request<{ onramps: Onramp[] }>('/onramps'),

  createOfframp: (
    input: CreateOfframpRequest,
  ): Promise<{ offramp: Offramp; instructions: OfframpInstructions }> =>
    request<{ offramp: Offramp; instructions: OfframpInstructions }>('/offramp', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  offramp: (id: string): Promise<{ offramp: Offramp; instructions: OfframpInstructions | null }> =>
    request<{ offramp: Offramp; instructions: OfframpInstructions | null }>(`/offramp/${id}`),

  // Asking to fund, which the server can refuse. A read cannot: the progress
  // screen polls `offramp` and has to keep working after the deposit lands.
  fundOfframp: (id: string): Promise<{ offramp: Offramp; instructions: OfframpInstructions }> =>
    request<{ offramp: Offramp; instructions: OfframpInstructions }>(`/offramp/${id}/fund`, {
      method: 'POST',
    }),

  offramps: (): Promise<{ offramps: Offramp[] }> => request<{ offramps: Offramp[] }>('/offramps'),
}
