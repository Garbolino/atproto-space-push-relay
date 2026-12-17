/**
 * RFC 8291 (Message Encryption for Web Push) with the RFC 8188 "aes128gcm" content coding.
 *
 * Only the browser that owns the subscription (p256dh/auth) can read the payload; the push
 * provider sees ciphertext. The relay only ever puts a writer-published preview in here, which
 * apps encrypt end to end with their own keys, so neither the relay nor the provider can read it.
 */

const RECORD_SIZE = 4096

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function buf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  lengthBytes: number
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(info) },
    key,
    lengthBytes * 8
  )
  return new Uint8Array(bits)
}

const encoder = new TextEncoder()

export interface WebPushEncryptionInput {
  /** Subscription `keys.p256dh`: base64url uncompressed P-256 point (65 bytes). */
  p256dh: string
  /** Subscription `keys.auth`: base64url 16-byte secret. */
  auth: string
  plaintext: Uint8Array
  /** Test hooks: inject the ephemeral key pair and salt. */
  ephemeralKeyPair?: CryptoKeyPair
  salt?: Uint8Array
}

export async function encryptWebPushPayload(input: WebPushEncryptionInput): Promise<Uint8Array> {
  const uaPublic = base64UrlToBytes(input.p256dh)
  const authSecret = base64UrlToBytes(input.auth)
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid p256dh subscription key')
  }
  if (authSecret.length < 16) {
    throw new Error('Invalid auth subscription secret')
  }
  // 1 delimiter byte + 16 byte GCM tag must fit in one record
  if (input.plaintext.length + 17 > RECORD_SIZE) {
    throw new Error('Web Push payload too large')
  }

  const asKeyPair =
    input.ephemeralKeyPair ??
    ((await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits'
    ])) as CryptoKeyPair)
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey))
  const uaKey = await crypto.subtle.importKey(
    'raw',
    buf(uaPublic),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  )
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaKey } as EcdhKeyDeriveParams,
      asKeyPair.privateKey,
      256
    )
  )

  const keyInfo = concat(encoder.encode('WebPush: info\0'), uaPublic, asPublic)
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32)

  const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(16))
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12)

  const aesKey = await crypto.subtle.importKey('raw', buf(cek), 'AES-GCM', false, ['encrypt'])
  // Single (last) record: plaintext followed by the 0x02 delimiter, no extra padding
  const record = concat(input.plaintext, new Uint8Array([0x02]))
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(nonce) }, aesKey, buf(record))
  )

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length)
  header.set(salt, 0)
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false)
  header[20] = asPublic.length
  header.set(asPublic, 21)
  return concat(header, ciphertext)
}
