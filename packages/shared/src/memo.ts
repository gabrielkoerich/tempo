import { ecb } from '@noble/ciphers/aes.js'
import { hkdf } from '@noble/hashes/hkdf'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, type Hex, hexToBytes } from 'viem'

// A 32-byte memo ties an onchain movement to the ledger row that authorized
// it, which is what makes a retry idempotent: a memo already on chain means the
// intent already settled.
//
// AES-256(intent id) followed by a truncated HMAC over that ciphertext. A UUID
// is exactly one AES block, so it needs no padding and no IV and stays
// reversible. The tag makes a memo verifiable before anything decrypts it, and
// both keys come from one secret through HKDF, because using the same bytes to
// encrypt and to authenticate weakens both.
//
// This stops an outsider authoring a memo. It does not stop them copying one,
// and nothing here tries to: the sender check in the burner is what refuses a
// replayed memo. See docs/DESIGN.md.
const UUID_BYTES = 16
const TAG_BYTES = 16
const MEMO_BYTES = 32

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type MemoKeys = { readonly cipher: Uint8Array; readonly mac: Uint8Array }

const utf8 = (value: string) => new TextEncoder().encode(value)

// Split one secret into two independent keys. Using the same bytes to encrypt
// and to authenticate is the classic way to make both weaker than either.
export function memoKeys(secret: string): MemoKeys {
  if (secret.length < 32) {
    throw new Error('MEMO_SECRET needs at least 32 characters')
  }
  const derive = (label: string) => hkdf(sha256, utf8(secret), undefined, utf8(label), 32)
  return { cipher: derive('acme/memo/cipher'), mac: derive('acme/memo/mac') }
}

// Rotating the secret invalidates every outstanding memo, so an in-flight
// redemption would stop matching. Treat it as permanent for a deployment.
export function requireMemoSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.MEMO_SECRET
  if (!secret) {
    throw new Error('missing MEMO_SECRET')
  }
  return secret
}

function tagFor(keys: MemoKeys, ciphertext: Uint8Array): Uint8Array {
  return hmac(sha256, keys.mac, ciphertext).slice(0, TAG_BYTES)
}

// Encrypt an intent UUID into a bytes32 memo
export function encodeMemo(intentId: string, keys: MemoKeys): Hex {
  if (!UUID_RE.test(intentId)) {
    throw new TypeError(`not a UUID: ${intentId}`)
  }
  const plain = hexToBytes(`0x${intentId.replace(/-/g, '')}` as Hex)
  const ciphertext = ecb(keys.cipher, { disablePadding: true }).encrypt(plain)
  const memo = new Uint8Array(MEMO_BYTES)
  memo.set(ciphertext, 0)
  memo.set(tagFor(keys, ciphertext), UUID_BYTES)
  return bytesToHex(memo)
}

// Recover the intent UUID, or null if we did not write this memo.
//
// Every failure returns null rather than throwing. The indexer runs this over
// every memo on chain, and most of them belong to other applications.
export function decodeMemo(memo: Hex | null | undefined, keys: MemoKeys): string | null {
  if (!memo) {
    return null
  }
  let raw: Uint8Array
  try {
    raw = hexToBytes(memo)
  } catch {
    return null
  }
  if (raw.length !== MEMO_BYTES) {
    return null
  }
  const ciphertext = raw.slice(0, UUID_BYTES)
  if (!equalConstantTime(raw.slice(UUID_BYTES), tagFor(keys, ciphertext))) {
    return null
  }
  const plain = ecb(keys.cipher, { disablePadding: true }).decrypt(ciphertext)
  const hex = bytesToHex(plain).slice(2)
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

// Comparing tags with === would leak the expected value one byte at a time
function equalConstantTime(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

// The all-zero memo, which TIP-20 treats as "no memo"
export const EMPTY_MEMO: Hex = `0x${'00'.repeat(MEMO_BYTES)}`
