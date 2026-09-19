// A reverted transfer used to print viem's full diagnostic at the user: the
// hash, the calldata, the ABI signature, a docs link and a version string.
// None of it is actionable by the person reading it, and all of it implies the
// app has broken rather than that the network refused a transaction.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { friendlyChainError } from '../src/lib/errors'

const viemRevert = new Error(
  'Transaction with hash "0xe87018ac…" reverted. The receipt marked the transaction as "reverted". ' +
    'This could mean that the function on the contract you are trying to call threw an error. ' +
    'Request Arguments: from: 0xEDbe… to: 0x20C0… data: 0x95777d59… ' +
    'Docs: https://viem.sh/docs/contract/writeContract Version: viem@2.56.3',
)

describe('what the user is told', () => {
  test('a revert becomes one sentence', () => {
    const message = friendlyChainError(viemRevert)
    expect(message.length).toBeLessThan(120)
    expect(message).toContain('rejected that transaction')
  })

  test('none of the diagnostic reaches the screen', () => {
    const message = friendlyChainError(viemRevert)
    for (const leak of ['0x', 'viem', 'Docs:', 'Request Arguments', 'Version']) {
      expect(message).not.toContain(leak)
    }
  })

  test('a revert says nothing was charged, because nothing was', () => {
    // The tokens never moved, so the redemption never settled and the reserve
    // was never debited. Saying so is accurate rather than reassuring.
    expect(friendlyChainError(viemRevert)).toContain('nothing was charged')
  })

  test('a cancelled signature is not reported as a failure', () => {
    expect(friendlyChainError(new Error('User rejected the request'))).toContain('cancelled')
  })

  test('the wrong account keeps its own message, which says what to do', () => {
    const wrong = new Error(
      'Your wallet is on a different account. Switch to 0x9389…3860 and try again.',
    )
    expect(friendlyChainError(wrong)).toBe(wrong.message)
  })

  test('an unknown failure still gets a sentence rather than a stack', () => {
    const message = friendlyChainError(
      new Error('ENOTFOUND xyz at Object.<anonymous> (/app/x.js:1:1)'),
    )
    expect(message).not.toContain('/app/')
    expect(message.length).toBeLessThan(80)
  })
})

describe('what a button says while it waits', () => {
  test('no label sends the user looking for a window that is already open', () => {
    // "Check Tempo Wallet…" pointed at a popup that had just opened over the
    // page. A button should say what it is doing.
    const source = readFileSync('apps/web/src/lib/useSignIn.ts', 'utf8')
    expect(source).toContain('Connecting…')
    expect(source).not.toMatch(/label:[\s\S]{0,80}Check Tempo Wallet/)
  })
})
