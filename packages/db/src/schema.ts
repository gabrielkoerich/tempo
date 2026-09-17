import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

// Token amounts are 6dp base units. numeric(78,0) holds any uint256 exactly,  scale 0, so these are integers with 78 digits of precision, not decimals.  Drizzle returns them as strings, which callers convert with BigInt.
// No floating point reaches this schema.
const tokenAmount = (name: string) => numeric(name, { precision: 78, scale: 0 })

// USD in whole cents.
//
// `bigint` rather than `integer`: a 32-bit column caps at about $21.4M in a
// single row, which is a limit an issuer would eventually hit and a poor one to
// discover in production. `mode: 'number'` keeps these as JS numbers, cents
// stay far inside the safe integer range, and the branded `Cents` type in
// `@acme/shared/money` is what keeps them from being mixed up with base units.
const cents = (name: string) => bigint(name, { mode: 'number' })

// Retail vs business decides which liability bucket a holder's balance lands
// in on the admin page. Set at signup and not user-editable afterwards.
export const accountType = pgEnum('account_type', ['retail', 'business'])

export const paymentMethod = pgEnum('payment_method', ['card', 'ach'])

export const onrampStatus = pgEnum('onramp_status', [
  'created',
  'payment_authorized',
  'mint_pending',
  'minted',
  'payment_failed',
  'mint_failed',
  'expired',
])

export const offrampStatus = pgEnum('offramp_status', [
  'created',
  'awaiting_transfer',
  'transfer_detected',
  'burn_pending',
  'burned',
  'payout_sent',
  'burn_failed',
  'expired',
])

export const tokenEventKind = pgEnum('token_event_kind', [
  'transfer',
  'mint',
  'burn',
  // Transfer to the Fee Manager: ACME's fee revenue, not a user claim
  'fee',
])

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Derived from the passkey public key. Lowercase hex
    address: text('address').notNull(),
    // Null until a payment provider tells us.
    //
    // This is not something to ask the holder. In a real ramp the provider runs
    // KYC and returns the classification, so asking the user to declare it
    // collects an unverified answer to a question we are supposed to have
    // verified. It arrives with their first settled payment instead, and until
    // then the honest value is that we do not know.
    accountType: accountType('account_type'),
    displayName: text('display_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('users_address_idx').on(table.address)],
)

// Short-lived server state, and nothing else: SIWE challenges, sessions, and
// the marker that dates a session's last use. Every row carries an expiry.
//
// Disposable, as the name says. Tempo Wallet owns the passkey and we never see
// a credential, because sign-in recovers the address from a SIWE signature
// rather than from anything stored here. Losing this table signs everyone out
// and costs nothing else.
export const kvEntries = pgTable(
  'kv_entries',
  {
    key: text('key').primaryKey(),
    value: jsonb('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => [index('kv_expires_idx').on(table.expiresAt)],
)

// One row per key per window, so the count is shared by every api machine.
//
// In memory each process kept its own tally, which meant the effective limit
// multiplied by the number of instances, and the thing that starts a second
// instance is load, which is when a limit matters.
//
// A fixed window rather than a sliding one. It admits at most two limits worth
// of traffic across a boundary, which is the standard trade for an increment
// that is one statement rather than a read, a filter and a write.
export const rateLimits = pgTable(
  'rate_limits',
  {
    // scope, caller, and which window this counts
    key: text('key').primaryKey(),
    count: integer('count').notNull().default(0),
    // When this window ends, and when the row becomes collectable
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('rate_limits_expires_idx').on(table.expiresAt)],
)

export const onramps = pgTable(
  'onramps',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    // What the user paid over the stubbed USD rail
    usdCents: cents('usd_cents').notNull(),
    // What we owe them on chain, in base units
    amount: tokenAmount('amount').notNull(),
    status: onrampStatus('status').notNull().default('created'),

    // Which stubbed rail the money came over
    method: paymentMethod('method').notNull().default('card'),

    // Stubbed payment authorization reference
    paymentRef: text('payment_ref'),

    // What ACME paid the network to put this on chain, in pathUSD base units.
    //
    // The user pays no fee on an onramp: a first mint creates their account,
    // which is the most expensive thing that happens here, and they hold no
    // AcmeUSD yet to pay it with. Recorded per intent so what sponsorship
    // costs is a figure rather than an impression.
    networkFeePaid: tokenAmount('network_fee_paid'),

    // Set and committed before the rail is called, never after.
    //
    // A row is written before the charge, so one that dies in between has
    // taken no money and can be expired. A row that dies *after* the charge
    // and before the authorization commits looks identical, and expiring that
    // one would discard a payment the user made. This is what tells them
    // apart: null means the rail was never called.
    chargeAttemptedAt: timestamp('charge_attempted_at', { withTimezone: true }),

    // Written before broadcast, so a crash mid-flight still leaves something
    // to reconcile against.
    txHash: text('tx_hash'),
    // Expiring-nonce deadline. Past this with no receipt, the transaction can
    // never land, which is what makes a retry safe rather than a double-mint.
    validBefore: timestamp('valid_before', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('onramps_status_idx').on(table.status),
    index('onramps_user_idx').on(table.userId),
  ],
)

export const offramps = pgTable(
  'offramps',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    amount: tokenAmount('amount').notNull(),
    usdCents: cents('usd_cents').notNull(),
    status: offrampStatus('status').notNull().default('created'),

    // Where the dollars go. A redemption pays out to a bank account, never back
    // to a card: a card refund reverses an earlier charge, and a redemption is
    // not a reversal of anything.
    //
    // Only a provider token and the last four digits are kept. The account
    // number itself is exchanged for a token when the redemption is quoted and
    // never stored, so this table is not worth stealing.
    payoutToken: text('payout_token'),
    payoutLast4: text('payout_last4'),

    // What ACME paid the network to burn these tokens, in pathUSD base units.
    // The user pays their own fee to send them here; this is the other half
    networkFeePaid: tokenAmount('network_fee_paid'),

    // The only wallet allowed to fund this redemption, pinned when it is
    // quoted. Reading the owner's current address at settlement time would let
    // a later address change settle an older intent.
    senderAddress: text('sender_address').notNull(),

    // The user's transfer into the issuer, matched by memo
    depositTxHash: text('deposit_tx_hash'),
    // What actually arrived, which is authoritative over the quoted `amount`.
    // We can only burn and pay out what the user really sent, so a mismatch is
    // reconciled towards the chain rather than towards our own expectation.
    receivedAmount: tokenAmount('received_amount'),
    // Our burn of the received tokens. Must confirm before USD is released
    burnTxHash: text('burn_tx_hash'),
    validBefore: timestamp('valid_before', { withTimezone: true }),
    payoutRef: text('payout_ref'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),

    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('offramps_status_idx').on(table.status),
    index('offramps_user_idx').on(table.userId),
  ],
)

// Every AcmeUSD movement observed on chain. This is derived independently of
// the intent tables so the reconciler can compare the two and surface drift
// rather than trusting our own bookkeeping.
export const tokenEvents = pgTable(
  'token_events',
  {
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
    blockTime: timestamp('block_time', { withTimezone: true }).notNull(),
    kind: tokenEventKind('kind').notNull(),
    // Zero address for mints
    fromAddress: text('from_address').notNull(),
    // Zero address for burns
    toAddress: text('to_address').notNull(),
    amount: tokenAmount('amount').notNull(),
    memo: text('memo'),
    // Decoded from the memo when it carries our prefix, else null
    intentId: uuid('intent_id'),
  },
  (table) => [
    primaryKey({ columns: [table.txHash, table.logIndex] }),
    index('token_events_block_idx').on(table.blockNumber),
    index('token_events_from_idx').on(table.fromAddress),
    index('token_events_to_idx').on(table.toAddress),
    index('token_events_intent_idx').on(table.intentId),
  ],
)

// Single-row table tracking how far the indexer has scanned
export const indexerCursor = pgTable('indexer_cursor', {
  id: text('id').primaryKey(),
  lastBlock: bigint('last_block', { mode: 'bigint' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// The stubbed USD reserve. Credited when a user's payment clears, debited when
// a redemption pays out. Compared against circulating supply on the admin page:
// reserve must always cover what users can redeem.
export const reserveEntries = pgTable(
  'reserve_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Positive cents on deposit, negative on payout
    deltaCents: cents('delta_cents').notNull(),
    reason: text('reason').notNull(),
    onrampId: uuid('onramp_id').references(() => onramps.id),
    offrampId: uuid('offramp_id').references(() => offramps.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One reserve movement per intent, enforced by the database rather than by application care.
    uniqueIndex('reserve_onramp_idx').on(table.onrampId),
    uniqueIndex('reserve_offramp_idx').on(table.offrampId),
  ],
)

// Every transaction the relay broadcasts on a user's behalf, written *before*
// it goes to the network.
//
// The browser signs with its passkey and hands us the raw transaction; the hash
// is fixed at that point, so recording it first means a send stays reconcilable
// even if the browser dies immediately afterwards. The indexer later matches
// these against observed logs; anything that never confirms and is past its
// validity window can be reported rather than silently lost.
export const submissions = pgTable(
  'submissions',
  {
    txHash: text('tx_hash').primaryKey(),
    // Sender, when recoverable from the signed payload
    fromAddress: text('from_address'),
    // The JSON-RPC method the browser called
    method: text('method').notNull(),
    // True when the relay signed the fee payer payload for this transaction
    sponsored: boolean('sponsored').notNull().default(false),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
    // Set by the indexer once the transaction is observed on chain
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  },
  (table) => [index('submissions_from_idx').on(table.fromAddress)],
)
