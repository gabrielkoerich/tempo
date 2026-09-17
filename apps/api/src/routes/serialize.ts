// What a client is allowed to see of an intent.
//
// An allow list, not the row: bank tokens, account last four, sender
// addresses and user ids all live on these tables and none of them belongs
// in a response. A column added later ships nothing until it is named here.

export function serializeOnramp(row: {
  id: string
  usdCents: number
  amount: string
  status: string
  txHash: string | null
  lastError: string | null
  createdAt: Date
  updatedAt: Date
}) {
  return {
    id: row.id,
    usdCents: row.usdCents,
    amount: row.amount,
    status: row.status,
    txHash: row.txHash,
    error: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function serializeOfframp(row: {
  id: string
  amount: string
  receivedAmount: string | null
  usdCents: number
  status: string
  depositTxHash: string | null
  burnTxHash: string | null
  lastError: string | null
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}) {
  return {
    id: row.id,
    amount: row.amount,
    receivedAmount: row.receivedAmount,
    usdCents: row.usdCents,
    status: row.status,
    depositTxHash: row.depositTxHash,
    burnTxHash: row.burnTxHash,
    error: row.lastError,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}
