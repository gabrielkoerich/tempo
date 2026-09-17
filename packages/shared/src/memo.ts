import { ecb } from '@noble/ciphers/aes.js'
import { hkdf } from '@noble/hashes/hkdf'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, type Hex, hexToBytes } from 'viem'

// TIP-20 memos are a fixed 32-byte field on a public chain. We put one on every
// mint, burn and redemption transfer so an onchain movement can be joined back
// to the ledger row that authorized it. That join is what makes retries
// idempotent: if a memo is already on chain, the intent is already settled.
//
// 32 bytes is the whole budget, so a structured payload is not an option. An
// authenticated ciphertext of even a small JSON object needs a nonce and a tag
// before it carries any content, which leaves nothing. We encrypt the one field
// that matters instead, and spend the rest of the budget proving we wrote it.
//
// Layout: 16-byte ciphertext | 16-byte tag.
//
// The ciphertext is the intent UUID under AES-256. A UUID is exactly one AES
// block, so it encrypts in place with no padding and no IV, and the result is
// still reversible. UUIDs are unique, so encrypting deterministically reveals
// nothing by repetition.
//
// The tag is a truncated HMAC over the ciphertext. Encrypt-then-MAC, so a memo
// is rejected before anything decrypts it. Without the tag any 32 bytes would
// decrypt to some UUID, and the indexer would have to ask the database whether
// each passing transfer meant anything.
//
// What this changes, honestly:
//
// It stops memo forgery. Previously a memo was a bare UUID behind a plaintext
// "acme" prefix, so anyone could write one that looked like ours. Now a valid
// memo is evidence we issued it. Bridges have been drained by treating
// attacker-supplied identifiers as authorization, so a memo should never be
// something an outsider can author.
//
// It unlinks the chain from our database. Intent ids appear in API paths and
// logs. Publishing them would let anyone who saw one elsewhere tie it to a
// specific transfer, amount and wallet.
//
// It does not stop replay. A memo is public once it is on chain, so anyone can
// copy one. Only the sender check in the burner stops a copied memo from
// settling someone else's redemption.

const UUID_BYTES = 16
const TAG_BYTES = 16
const MEMO_BYTES = 32

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
