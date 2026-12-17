import { beforeEach, describe, expect, it } from 'bun:test'
import {
  type BlindPushSignal,
  handleRelayRequest,
  InMemorySpaceRegistrationRepository,
  MAX_PREVIEWS_PER_MINUTE,
  MultiTransportPushDispatcher,
  PreviewRendezvous,
  type PushDispatcherPort
} from './index'
import { encryptWebPushPayload } from './infrastructure/dispatchers/web-push-encryption'

const SPACE_URI = 'at:space/did:plc:exampleauthority00000000/com.example.chat/room-1'
const BASE_URL = 'https://relay.example.test'

function postJson(path: string, body: unknown, bearer?: string) {
  return new Request(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {})
    },
    body: JSON.stringify(body)
  })
}

function repoWrite(spaceRev: string) {
  return {
    $type: 'com.atproto.space.defs#repoWrite',
    repo: 'did:plc:exampleauthority00000000',
    repoRev: spaceRev,
    spaceRev
  }
}

const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const ab = (bytes: Uint8Array) =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const key = await crypto.subtle.importKey('raw', ab(ikm), 'HKDF', false, ['deriveBits'])
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: ab(salt), info: ab(info) },
      key,
      len * 8
    )
  )
}

/** Independent user-agent side of RFC 8291 / RFC 8188, as a browser would run it. */
async function decryptAsUserAgent(
  body: Uint8Array,
  ua: CryptoKeyPair,
  authSecret: Uint8Array
): Promise<string> {
  const salt = body.slice(0, 16)
  const idLen = body[20] ?? 0
  const asPublic = body.slice(21, 21 + idLen)
  const ciphertext = body.slice(21 + idLen)
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey))
  const asKey = await crypto.subtle.importKey(
    'raw',
    ab(asPublic),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  )
  const ecdh = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: asKey } as EcdhKeyDeriveParams,
      ua.privateKey,
      256
    )
  )
  const enc = new TextEncoder()
  const keyInfo = new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPublic, ...asPublic])
  const ikm = await hkdf(authSecret, ecdh, keyInfo, 32)
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)
  const key = await crypto.subtle.importKey('raw', ab(cek), 'AES-GCM', false, ['decrypt'])
  const record = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ab(nonce) }, key, ab(ciphertext))
  )
  expect(record[record.length - 1]).toBe(0x02)
  return new TextDecoder().decode(record.slice(0, -1))
}

async function newUserAgent() {
  const ua = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits'
  ])) as CryptoKeyPair
  const auth = crypto.getRandomValues(new Uint8Array(16))
  const p256dh = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey)))
  return { ua, auth, p256dh, authB64: b64u(auth) }
}

describe('push previews', () => {
  let repository: InMemorySpaceRegistrationRepository
  let signals: BlindPushSignal[]
  let dispatcher: PushDispatcherPort

  beforeEach(() => {
    repository = new InMemorySpaceRegistrationRepository()
    signals = []
    dispatcher = {
      dispatch: async (targets, signal) => {
        signals.push(signal)
        return targets.map((t) => ({ subscriptionId: t.id, delivered: true }))
      }
    }
  })

  async function register(previewGraceMs = 20) {
    const deps = {
      publicBaseUrl: BASE_URL,
      repository,
      dispatcher,
      rendezvous: new PreviewRendezvous(),
      previewGraceMs
    }
    const res = await handleRelayRequest(
      postJson('/api/v1/spaces/register', { space: SPACE_URI }),
      deps
    )
    const reg = (await res.json()) as { notify: { token: string }; manageToken: string }
    return { deps, notifyToken: reg.notify.token, manageToken: reg.manageToken }
  }

  function notify(deps: Parameters<typeof handleRelayRequest>[1], token: string, rev: string) {
    return handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token,
        update: repoWrite(rev)
      }),
      deps
    )
  }

  function publish(deps: Parameters<typeof handleRelayRequest>[1], token: string, preview: string) {
    return handleRelayRequest(
      postJson('/api/v1/spaces/preview', { space: SPACE_URI, preview }, token),
      deps
    )
  }

  it('preview first: pushes it immediately and does not push its repoWrite again', async () => {
    const { deps, notifyToken, manageToken } = await register()

    expect((await publish(deps, manageToken, 'x')).status).toBe(403)
    expect((await publish(deps, notifyToken, 'x'.repeat(5000))).status).toBe(400)

    const res = await publish(deps, notifyToken, 'sealed-1')
    expect(((await res.json()) as { mode: string }).mode).toBe('pushed')
    expect(signals.map((s) => s.preview)).toEqual(['sealed-1'])

    // The repoWrite of that same write is covered by the preview push
    await notify(deps, notifyToken, 'rev-1')
    expect(signals).toHaveLength(1)

    // A later unrelated write (e.g. from the PWA) gets its normal blind push after the grace period
    await notify(deps, notifyToken, 'rev-2')
    expect(signals.map((s) => s.preview)).toEqual(['sealed-1', undefined])
  })

  it('repoWrite first: waits for the preview and sends a single push carrying it', async () => {
    const { deps, notifyToken } = await register(1000)

    const pending = notify(deps, notifyToken, 'rev-1')
    await new Promise((r) => setTimeout(r, 30))
    const res = await publish(deps, notifyToken, 'sealed-late')
    expect(((await res.json()) as { mode: string }).mode).toBe('attached')
    await pending

    expect(signals.map((s) => s.preview)).toEqual(['sealed-late'])

    // No credit was left behind, so the next write is pushed normally
    await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token: notifyToken,
        update: repoWrite('rev-2')
      }),
      { ...deps, previewGraceMs: 0 }
    )
    expect(signals.map((s) => s.preview)).toEqual(['sealed-late', undefined])
  })

  it('rate limits previews per space', async () => {
    const { deps, notifyToken } = await register()
    const registration = await repository.findBySpace(SPACE_URI)
    for (let i = 0; i < MAX_PREVIEWS_PER_MINUTE; i++) registration?.assertPreviewRateLimit()
    if (registration) await repository.save(registration)
    expect((await publish(deps, notifyToken, 'one-too-many')).status).toBe(429)
    expect(signals).toHaveLength(0)
  })

  it('expired credits never swallow a later write', async () => {
    await register()
    const registration = await repository.findBySpace(SPACE_URI)
    registration?.addPreviewCredit(new Date(Date.now() - 120_000))
    expect(registration?.consumePreviewCredit()).toBe(false)
  })

  it('RFC 8291 payload decrypts on the user agent side', async () => {
    const { ua, auth, p256dh, authB64 } = await newUserAgent()
    const body = await encryptWebPushPayload({
      p256dh,
      auth: authB64,
      plaintext: new TextEncoder().encode('{"hello":"phone"}')
    })
    expect(await decryptAsUserAgent(body, ua, auth)).toBe('{"hello":"phone"}')
  })

  it('sends an encrypted payload only when the subscription has keys and a preview exists', async () => {
    const { ua, auth, p256dh, authB64 } = await newUserAgent()
    const sent: Array<{ url: string; headers: Record<string, string>; body: Uint8Array }> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const raw = init?.body
      sent.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array()
      })
      return new Response(null, { status: 201 })
    }) as unknown as typeof globalThis.fetch
    const multi = new MultiTransportPushDispatcher({ fetchImpl })
    const createdAt = new Date().toISOString()
    const signal: BlindPushSignal = {
      kind: 'repo_write',
      space: SPACE_URI,
      receivedAt: createdAt,
      preview: 'sealed-preview'
    }

    await multi.dispatch(
      [
        {
          id: 'with-keys',
          transport: 'webpush',
          endpoint: 'https://push.example/a',
          keys: { p256dh, auth: authB64 },
          createdAt
        },
        { id: 'no-keys', transport: 'webpush', endpoint: 'https://push.example/b', createdAt }
      ],
      signal
    )

    const withKeys = sent.find((r) => r.url.endsWith('/a'))
    const withoutKeys = sent.find((r) => r.url.endsWith('/b'))
    expect(withKeys?.headers['Content-Encoding']).toBe('aes128gcm')
    const decoded = JSON.parse(
      await decryptAsUserAgent(withKeys?.body ?? new Uint8Array(), ua, auth)
    )
    expect(decoded).toEqual({
      v: 1,
      kind: 'repo_write',
      space: SPACE_URI,
      preview: 'sealed-preview'
    })
    expect(withoutKeys?.headers['Content-Length']).toBe('0')
    expect(withoutKeys?.body.length).toBe(0)
  })
})
