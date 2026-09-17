// The balance sheet's arithmetic.
//
// ACME holds two kinds of asset and they are not interchangeable: dollars back
// the tokens, and pathUSD pays the network to move them. A sheet in one
// currency could not show that spending the second is what the first costs.
import { describe, expect, test } from 'bun:test'

// Mirrors BalanceSheet, which is markup around exactly this
function sheet(input: {
  reserveCents: bigint
  gasFloat: bigint
  gasSpent: bigint
  retail: bigint
  business: bigint
  unverified: bigint
  unattributed: bigint
  issuer: bigint
  feeManager: bigint
}) {
  const reserve = input.reserveCents * 10_000n
  const assets = reserve + input.gasFloat

  const customers = input.retail + input.business + input.unverified
  // Users paid these to Tempo, not to us, so they are somebody else's claim
  const liabilities = customers + input.unattributed + input.issuer + input.feeManager

  // Stated the way a company states it: what was put in, and what has been
  // earned or lost since
  const contributed = input.gasFloat + input.gasSpent
  // No revenue today, and it must be recorded rather than derived when there
  // is. See the suite below for why.
  const retained = -input.gasSpent
  const equity = contributed + retained

  return {
    assets,
    liabilities,
    contributed,
    retained,
    equity,
    claimed: liabilities + equity,
  }
}

const empty = {
  reserveCents: 0n,
  gasFloat: 0n,
  gasSpent: 0n,
  retail: 0n,
  business: 0n,
  unverified: 0n,
  unattributed: 0n,
  issuer: 0n,
  feeManager: 0n,
}

describe('both sides agree when the books are straight', () => {
  test('a funded issuer and one backed customer', () => {
    const s = sheet({
      ...empty,
      reserveCents: 2_500n,
      gasFloat: 1_000_000_000_000n,
      retail: 25_000_000n,
    })
    expect(s.assets).toBe(s.claimed)
  })

  // Every token is backed, so the dollar side cancels and equity is the float
  test('with nothing issued, equity is exactly the gas float', () => {
    const s = sheet({ ...empty, gasFloat: 500_000n })
    expect(s.equity).toBe(500_000n)
    expect(s.assets).toBe(s.claimed)
  })

  test('spending gas moves it from the float to fees paid, and still balances', () => {
    const before = sheet({
      ...empty,
      reserveCents: 2_500n,
      gasFloat: 1_000_000n,
      retail: 25_000_000n,
    })
    const after = sheet({
      ...empty,
      reserveCents: 2_500n,
      gasFloat: 1_000_000n - 30_000n,
      gasSpent: 30_000n,
      retail: 25_000_000n,
    })

    expect(before.assets).toBe(before.claimed)
    expect(after.assets).toBe(after.claimed)
    // Poorer by exactly what the network charged
    expect(before.assets - after.assets).toBe(30_000n)
    expect(after.contributed).toBe(before.contributed)
  })
})

// A negative in liabilities would say somebody owes us a claim. Expenses
// against no revenue are an accumulated deficit, and that belongs in equity.
describe('where a loss is stated', () => {
  test('liabilities are never negative', () => {
    const s = sheet({
      ...empty,
      reserveCents: 2_500n,
      gasFloat: 1_000n,
      gasSpent: 99_000n,
      retail: 25_000_000n,
    })
    expect(s.liabilities >= 0n).toBe(true)
  })

  test('gas spent is a deficit in equity, not a negative liability', () => {
    const s = sheet({ ...empty, gasFloat: 70_000n, gasSpent: 30_000n })
    expect(s.retained).toBe(-30_000n)
    expect(s.contributed).toBe(100_000n)
    expect(s.equity).toBe(70_000n)
  })

  test('with nothing spent there is no deficit to show', () => {
    expect(sheet({ ...empty, gasFloat: 100_000n }).retained).toBe(0n)
  })

  // Contributed capital is what went in, and it never falls as gas is burned
  test('spending does not reduce what was contributed', () => {
    const a = sheet({ ...empty, gasFloat: 100_000n, gasSpent: 0n })
    const b = sheet({ ...empty, gasFloat: 40_000n, gasSpent: 60_000n })
    expect(b.contributed).toBe(a.contributed)
    expect(b.equity).toBeLessThan(a.equity)
  })
})

describe('a fee a user paid is not ours', () => {
  // It left the user and went to the network's fee manager, which converts it
  // to pay validators. Counting it as equity claimed a profit nobody made.
  test('it sits in liabilities, not equity', () => {
    const s = sheet({ ...empty, reserveCents: 2_500n, retail: 24_990_000n, feeManager: 10_000n })
    expect(s.liabilities).toBe(25_000_000n)
    expect(s.equity).toBe(0n)
    expect(s.assets).toBe(s.claimed)
  })

  test('paying one does not change what ACME is worth', () => {
    const before = sheet({ ...empty, reserveCents: 2_500n, retail: 25_000_000n })
    const after = sheet({
      ...empty,
      reserveCents: 2_500n,
      retail: 24_990_000n,
      feeManager: 10_000n,
    })
    expect(after.equity).toBe(before.equity)
  })
})

describe('an unbacked token shows up as a difference', () => {
  test('supply with no reserve behind it does not balance', () => {
    const s = sheet({ ...empty, reserveCents: 0n, retail: 25_000_000n })
    expect(s.assets).not.toBe(s.claimed)
    expect(s.claimed - s.assets).toBe(25_000_000n)
  })
})

// The page's own claim: every AcmeUSD is a claim on ACME, whoever holds it.
// Fees are the case that tests it, since the holder is not a customer.
describe('a fee is still a claim', () => {
  test('it belongs in liabilities, not equity and not off the sheet', () => {
    const withFee = sheet({
      ...empty,
      reserveCents: 2_500n,
      retail: 24_990_000n,
      feeManager: 10_000n,
    })
    const withoutFee = sheet({ ...empty, reserveCents: 2_500n, retail: 25_000_000n })

    // Same dollars held, same total owed. Spending moved the claim, not its size
    expect(withFee.liabilities).toBe(withoutFee.liabilities)
    expect(withFee.equity).toBe(withoutFee.equity)
    expect(withFee.assets).toBe(withFee.claimed)
  })

  // Dropping it would leave dollars in the reserve against nothing, and the
  // sheet would stop balancing by exactly the fee
  test('leaving it off would unbalance the sheet', () => {
    const s = sheet({ ...empty, reserveCents: 2_500n, retail: 24_990_000n, feeManager: 10_000n })
    const omitted = s.liabilities - 10_000n + s.equity
    expect(omitted).not.toBe(s.assets)
    expect(s.assets - omitted).toBe(10_000n)
  })
})

// Nothing is charged today, so retained earnings are gas against no revenue.
// They go positive the day a fee is charged, and how that is computed decides
// whether this page keeps working.
describe('earnings, if ACME ever charged for this', () => {
  // Revenue as "the reserve less what is owed" reads as the obvious
  // formulation and quietly destroys the check: unbacked supply has exactly
  // that shape too, so the difference is absorbed as earnings and the two
  // sides agree however wrong the books are.
  const derived = (reserveCents: bigint, liabilities: bigint, gasSpent: bigint) => {
    const reserve = reserveCents * 10_000n
    const revenue = reserve - liabilities
    return { assets: reserve, claimed: liabilities + (revenue - gasSpent) + gasSpent }
  }

  test('deriving revenue hides unbacked supply', () => {
    // A mint nobody paid for: no reserve, 25 in claims
    const cooked = derived(0n, 25_000_000n, 0n)
    expect(cooked.assets).toBe(cooked.claimed)
  })

  test('not deriving it leaves the hole visible, which is the point', () => {
    const honest = sheet({ ...empty, reserveCents: 0n, retail: 25_000_000n })
    expect(honest.claimed - honest.assets).toBe(25_000_000n)
  })

  // So a fee has to be its own recorded entry, and then the identity holds
  // against claims plus recorded revenue rather than against claims alone
  test('a recorded fee balances and shows as earnings', () => {
    const recordedRevenue = 250_000n
    const s = sheet({ ...empty, reserveCents: 2_500n, retail: 24_750_000n })
    const withRevenue = {
      assets: s.assets,
      claimed: s.liabilities + recordedRevenue + s.equity,
    }
    expect(withRevenue.assets).toBe(withRevenue.claimed)
    expect(recordedRevenue).toBeGreaterThan(0n)
  })

  test('the label follows the sign either way', () => {
    const name = (retained: bigint) => (retained < 0n ? 'Accumulated deficit' : 'Retained earnings')
    expect(name(-30_000n)).toBe('Accumulated deficit')
    expect(name(250_000n)).toBe('Retained earnings')
    expect(name(0n)).toBe('Retained earnings')
  })
})
