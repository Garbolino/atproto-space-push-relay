import { beforeEach, describe, expect, it } from 'bun:test'
import {
  type BlindPushSignal,
  HttpSpaceRenewalAdapter,
  handleRelayRequest,
  InMemorySpaceRegistrationRepository,
  MAX_SUBSCRIPTIONS_PER_SPACE,
  MultiTransportPushDispatcher,
  type PushDeliveryOutcome,
  type PushDispatcherPort,
  type PushSubscriptionTarget,
  SpacePushRelay,
  SpacePushRelayClient,
  type SpaceRenewalPort
} from './index'

const AUTHORITY_DID = 'did:plc:exampleauthority00000000'
const SPACE_URI = `at:space/${AUTHORITY_DID}/com.example.chat/room-1`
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

describe('atproto-space-push-relay', () => {
  let repository: InMemorySpaceRegistrationRepository
  let deliveredSignals: Array<{
    targets: readonly PushSubscriptionTarget[]
    signal: BlindPushSignal
  }>
  let nextOutcomes: PushDeliveryOutcome[] | undefined
  let renewedSpaces: string[]
  let dispatcher: PushDispatcherPort
  let renewalPort: SpaceRenewalPort

  beforeEach(() => {
    repository = new InMemorySpaceRegistrationRepository()
    deliveredSignals = []
    nextOutcomes = undefined
    renewedSpaces = []

    dispatcher = {
      dispatch: async (targets, signal) => {
        deliveredSignals.push({ targets, signal })
        if (nextOutcomes) return nextOutcomes
        return targets.map((t) => ({ subscriptionId: t.id, delivered: true }))
      }
    }
    renewalPort = {
      requestRenewal: async (space) => {
        renewedSpaces.push(space)
      }
    }
  })

  it('registers space, confirms PDS challenge, fans out repoWrite, and deduplicates stale spaceRev', async () => {
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher, renewalPort }

    const regRes = await handleRelayRequest(
      postJson('/api/v1/spaces/register', { space: SPACE_URI }),
      deps
    )
    expect(regRes.status).toBe(201)
    const reg = (await regRes.json()) as {
      space: string
      notify: { endpoint: string; token: string }
      manageToken: string
    }
    expect(reg.notify.endpoint).toBe(BASE_URL)

    // Add a subscription with manageToken (wrong token rejected)
    const badSubRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: { transport: 'unifiedpush', endpoint: 'https://up.test/sub1' }
        },
        'wrong-token'
      ),
      deps
    )
    expect(badSubRes.status).toBe(403)

    const subRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: { id: 'phone-1', transport: 'unifiedpush', endpoint: 'https://up.test/sub1' }
        },
        reg.manageToken
      ),
      deps
    )
    expect(subRes.status).toBe(201)

    // PDS confirms registration
    const confirmRes = await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.confirmRegistration', {
        space: SPACE_URI,
        token: reg.notify.token,
        challenge: 'chal-xyz-123'
      }),
      deps
    )
    expect(confirmRes.status).toBe(200)
    expect(await confirmRes.json()).toEqual({ challenge: 'chal-xyz-123' })

    // Invalid token rejected on notifySpaceUpdate
    const badNotify = await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token: 'forged-token',
        update: {
          $type: 'com.atproto.space.defs#repoWrite',
          repo: 'did:plc:agent1',
          repoRev: '3n4rev1',
          spaceRev: '3n4srev1'
        }
      }),
      deps
    )
    expect(badNotify.status).toBe(403)

    // Valid repoWrite triggers blind fan-out
    const notifyRes = await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token: reg.notify.token,
        update: {
          $type: 'com.atproto.space.defs#repoWrite',
          repo: 'did:plc:agent1',
          repoRev: '3n4rev1',
          spaceRev: '3n4srev2'
        }
      }),
      deps
    )
    expect(notifyRes.status).toBe(200)
    expect(await notifyRes.json()).toEqual({ deduplicated: false, delivered: 1, pruned: 0 })
    expect(deliveredSignals).toHaveLength(1)
    expect(deliveredSignals[0]?.signal.kind).toBe('repo_write')

    // Replaying same or older spaceRev is deduplicated
    const replayRes = await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token: reg.notify.token,
        update: {
          $type: 'com.atproto.space.defs#repoWrite',
          repo: 'did:plc:agent1',
          repoRev: '3n4rev1',
          spaceRev: '3n4srev2'
        }
      }),
      deps
    )
    expect(await replayRes.json()).toEqual({ deduplicated: true, delivered: 0, pruned: 0 })
    expect(deliveredSignals).toHaveLength(1)
  })

  it('prunes gone subscriptions, triggers renewal on registrationExpired, and cleans up on spaceDeleted', async () => {
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher, renewalPort }
    const reg = (await (
      await handleRelayRequest(postJson('/api/v1/spaces/register', { space: SPACE_URI }), deps)
    ).json()) as { notify: { token: string }; manageToken: string }

    await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: { id: 'dead-device', transport: 'webpush', endpoint: 'https://push.test/dead' }
        },
        reg.manageToken
      ),
      deps
    )
    await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: { id: 'live-device', transport: 'webpush', endpoint: 'https://push.test/live' }
        },
        reg.manageToken
      ),
      deps
    )

    nextOutcomes = [
      { subscriptionId: 'dead-device', delivered: false, gone: true },
      { subscriptionId: 'live-device', delivered: true }
    ]

    const expRes = await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token: reg.notify.token,
        update: {
          $type: 'com.atproto.space.notifySpaceUpdate#registrationExpired',
          spaceRev: '3n4srev9'
        }
      }),
      deps
    )
    expect(await expRes.json()).toEqual({ deduplicated: false, delivered: 1, pruned: 1 })
    expect(renewedSpaces).toEqual([SPACE_URI])

    const updated = await repository.findBySpace(SPACE_URI)
    expect(updated?.listSubscriptions().map((s) => s.id)).toEqual(['live-device'])

    // spaceDeleted cleans up storage
    nextOutcomes = undefined
    const delRes = await handleRelayRequest(
      postJson('/xrpc/com.atproto.space.notifySpaceUpdate', {
        space: SPACE_URI,
        token: reg.notify.token,
        update: { $type: 'com.atproto.space.notifySpaceUpdate#spaceDeleted' }
      }),
      deps
    )
    expect(delRes.status).toBe(200)
    expect(await repository.findBySpace(SPACE_URI)).toBeNull()
  })

  it('signs real Web Push VAPID ES256 JWTs and HMAC webhooks via pure WebCrypto', async () => {
    const keypair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify'
    ])
    const privateKeyJwk = await crypto.subtle.exportKey('jwk', keypair.privateKey)
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keypair.publicKey))
    const publicKeyBase64Url = Buffer.from(rawPub).toString('base64url')

    const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const hdrs: Record<string, string> = {}
      const rawHeaders = init?.headers as Record<string, string> | undefined
      if (rawHeaders) {
        for (const [k, v] of Object.entries(rawHeaders)) {
          hdrs[k.toLowerCase()] = v
        }
      }
      captured.push({ url, headers: hdrs, body: String(init?.body ?? '') })
      if (url.includes('/gone')) return new Response(null, { status: 410 })
      return new Response(null, { status: 201 })
    }) as typeof globalThis.fetch

    const multi = new MultiTransportPushDispatcher({
      fetchImpl: mockFetch,
      vapid: {
        subject: 'mailto:relay@example.test',
        publicKeyBase64Url,
        privateKeyJwk
      }
    })

    const outcomes = await multi.dispatch(
      [
        {
          id: 'wp-1',
          transport: 'webpush',
          endpoint: 'https://web.push.apple.com/sub-abc',
          createdAt: new Date().toISOString()
        },
        {
          id: 'wp-gone',
          transport: 'webpush',
          endpoint: 'https://web.push.apple.com/gone',
          createdAt: new Date().toISOString()
        },
        {
          id: 'wh-1',
          transport: 'webhook',
          url: 'https://hooks.example.test/space-hook',
          secret: 'my-hmac-secret',
          createdAt: new Date().toISOString()
        }
      ],
      {
        kind: 'repo_write',
        space: SPACE_URI,
        repo: 'did:plc:agent1',
        spaceRev: '3n4srev10',
        receivedAt: new Date().toISOString()
      }
    )

    expect(outcomes).toEqual([
      { subscriptionId: 'wp-1', delivered: true },
      { subscriptionId: 'wp-gone', delivered: false, gone: true },
      { subscriptionId: 'wh-1', delivered: true }
    ])

    const wpCall = captured.find((c) => c.url.includes('/sub-abc'))
    expect(wpCall?.headers.authorization).toStartWith('vapid t=')
    expect(wpCall?.headers['content-length']).toBe('0')

    const whCall = captured.find((c) => c.url.includes('/space-hook'))
    expect(whCall?.headers['x-relay-signature']).toStartWith('sha256=')
    expect(whCall?.body).toContain(SPACE_URI)
  })

  it('configures renewal callback and invokes HttpSpaceRenewalAdapter on alarm', async () => {
    const renewalCalls: Array<{ url: string; auth: string | null; body: unknown }> = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const hdrs = (init?.headers ?? {}) as Record<string, string>
      renewalCalls.push({
        url,
        auth: hdrs.authorization ?? null,
        body: JSON.parse(String(init?.body ?? '{}'))
      })
      return new Response('{}', { status: 200 })
    }) as typeof globalThis.fetch

    const httpRenewal = new HttpSpaceRenewalAdapter(repository, BASE_URL, mockFetch)
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher, renewalPort: httpRenewal }

    const reg = (await (
      await handleRelayRequest(postJson('/api/v1/spaces/register', { space: SPACE_URI }), deps)
    ).json()) as { notify: { token: string }; manageToken: string }

    const cfgRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/renewal',
        {
          space: SPACE_URI,
          callbackUrl: 'https://renewer.example.test/renew',
          bearerToken: 'renew-secret-123',
          intervalSeconds: 480
        },
        reg.manageToken
      ),
      deps
    )
    expect(cfgRes.status).toBe(200)
    expect(await cfgRes.json()).toEqual({ space: SPACE_URI, intervalSeconds: 480 })

    const relay = new SpacePushRelay({ repository, dispatcher, renewalPort: httpRenewal })
    const alarmRes = await relay.runRenewalAlarm(SPACE_URI)
    expect(alarmRes).toEqual({ renewed: true, nextDelayMs: 480_000 })
    expect(renewalCalls).toHaveLength(1)
    expect(renewalCalls[0]?.auth).toBe('Bearer renew-secret-123')
    expect(renewalCalls[0]?.body).toEqual({
      space: SPACE_URI,
      notify: { endpoint: BASE_URL, token: reg.notify.token }
    })
  })

  it('deduplicates repeated Web Push subscriptions for the same endpoint', async () => {
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher }
    const reg = (await (
      await handleRelayRequest(postJson('/api/v1/spaces/register', { space: SPACE_URI }), deps)
    ).json()) as { manageToken: string }

    const subPayload = {
      space: SPACE_URI,
      target: {
        transport: 'webpush',
        endpoint: 'https://push.example.test/same-device'
      }
    }
    const first = (await (
      await handleRelayRequest(
        postJson('/api/v1/spaces/subscriptions', subPayload, reg.manageToken),
        deps
      )
    ).json()) as { count: number }
    const second = (await (
      await handleRelayRequest(
        postJson('/api/v1/spaces/subscriptions', subPayload, reg.manageToken),
        deps
      )
    ).json()) as { count: number }

    expect(first.count).toBe(1)
    expect(second.count).toBe(1)
  })

  it('exercises full typed SpacePushRelayClient against in-memory router including test-push', async () => {
    const deps = {
      publicBaseUrl: BASE_URL,
      repository,
      dispatcher,
      runtime: 'test',
      vapidPublicKey: 'test-vapid-pub'
    }
    const inMemoryFetch = ((input: string | URL | Request, init?: RequestInit) =>
      handleRelayRequest(
        new Request(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          init
        ),
        deps
      )) as typeof globalThis.fetch

    const client = new SpacePushRelayClient(BASE_URL, inMemoryFetch)
    const health = await client.health()
    expect(health).toEqual({
      ok: true,
      service: 'atproto-space-push-relay',
      runtime: 'test',
      vapidPublicKey: 'test-vapid-pub'
    })

    const reg = await client.register({ space: SPACE_URI })
    const sub = await client.addSubscription({
      space: SPACE_URI,
      manageToken: reg.manageToken,
      target: { transport: 'webpush', endpoint: 'https://push.example.test/client-sub' }
    })
    expect(sub.count).toBe(1)

    const testPush = await client.sendTestPush({
      space: SPACE_URI,
      manageToken: reg.manageToken
    })
    expect(testPush.delivered).toBe(1)
    expect(testPush.failed).toBe(0)
    expect(testPush.subscriptionCount).toBe(1)
  })

  it('enforces allowedAuthorityDids and rejects unauthorized DIDs with 403', async () => {
    const deps = {
      publicBaseUrl: BASE_URL,
      repository,
      dispatcher,
      allowedAuthorityDids: [AUTHORITY_DID]
    }

    const invalidUriRes = await handleRelayRequest(
      postJson('/api/v1/spaces/register', { space: 'not-a-space-uri' }),
      deps
    )
    expect(invalidUriRes.status).toBe(400)

    const forbiddenRes = await handleRelayRequest(
      postJson('/api/v1/spaces/register', {
        space: 'at:space/did:plc:unauthorized0000000000000/com.example.chat/other'
      }),
      deps
    )
    expect(forbiddenRes.status).toBe(403)
    expect(((await forbiddenRes.json()) as { error: string }).error).toBe('FORBIDDEN_AUTHORITY')

    const allowedRes = await handleRelayRequest(
      postJson('/api/v1/spaces/register', { space: SPACE_URI }),
      deps
    )
    expect(allowedRes.status).toBe(201)
  })

  it('caps subscriptions per space at MAX_SUBSCRIPTIONS_PER_SPACE while allowing idempotent updates', async () => {
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher }
    const reg = (await (
      await handleRelayRequest(postJson('/api/v1/spaces/register', { space: SPACE_URI }), deps)
    ).json()) as { manageToken: string }

    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_SPACE; i += 1) {
      const res = await handleRelayRequest(
        postJson(
          '/api/v1/spaces/subscriptions',
          {
            space: SPACE_URI,
            target: {
              transport: 'webpush',
              endpoint: `https://push.example.test/device-${i}`
            }
          },
          reg.manageToken
        ),
        deps
      )
      expect(res.status).toBe(201)
    }

    // Re-registering an existing endpoint succeeds (deduplicated)
    const dedupRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: {
            transport: 'webpush',
            endpoint: 'https://push.example.test/device-0'
          }
        },
        reg.manageToken
      ),
      deps
    )
    expect(dedupRes.status).toBe(201)

    // Exceeding the cap returns 429
    const overflowRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: {
            transport: 'webpush',
            endpoint: 'https://push.example.test/device-overflow'
          }
        },
        reg.manageToken
      ),
      deps
    )
    expect(overflowRes.status).toBe(429)
    expect(((await overflowRes.json()) as { error: string }).error).toBe(
      'MAX_SUBSCRIPTIONS_REACHED'
    )
  })

  it('blocks non-HTTPS and private/loopback target URLs by default while allowing FCM/APNs endpoints', async () => {
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher }
    const reg = (await (
      await handleRelayRequest(postJson('/api/v1/spaces/register', { space: SPACE_URI }), deps)
    ).json()) as { manageToken: string }

    const blockedUrls = [
      'http://hooks.example.test/insecure',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal',
      'https://192.168.1.10/router',
      'https://[::1]/loopback',
      'https://[fc00::1]/ula',
      'https://[fe80::1]/link-local'
    ]
    for (const url of blockedUrls) {
      const subRes = await handleRelayRequest(
        postJson(
          '/api/v1/spaces/subscriptions',
          { space: SPACE_URI, target: { transport: 'webhook', url } },
          reg.manageToken
        ),
        deps
      )
      expect(subRes.status).toBe(400)

      const renewRes = await handleRelayRequest(
        postJson('/api/v1/spaces/renewal', { space: SPACE_URI, callbackUrl: url }, reg.manageToken),
        deps
      )
      expect(renewRes.status).toBe(400)
    }

    // Real public push providers (including fcm.googleapis.com starting with "fc") must be allowed
    const fcmRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        {
          space: SPACE_URI,
          target: { transport: 'webpush', endpoint: 'https://fcm.googleapis.com/fcm/send/abc123' }
        },
        reg.manageToken
      ),
      deps
    )
    expect(fcmRes.status).toBe(201)

    // Explicit opt-in allows localhost targets for local dev/tests
    const devRes = await handleRelayRequest(
      postJson(
        '/api/v1/spaces/subscriptions',
        { space: SPACE_URI, target: { transport: 'webhook', url: 'http://localhost:9999/hook' } },
        reg.manageToken
      ),
      { ...deps, allowInsecureTargets: true }
    )
    expect(devRes.status).toBe(201)
  })

  it('does not reflect upstream response bodies in Web Push error outcomes', async () => {
    const keypair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify'
    ])
    const privateKeyJwk = await crypto.subtle.exportKey('jwk', keypair.privateKey)
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keypair.publicKey))
    const publicKeyBase64Url = Buffer.from(rawPub).toString('base64url')

    const mockFetch = (async () =>
      new Response('SENSITIVE-UPSTREAM-INTERNAL-BODY', {
        status: 502
      })) as unknown as typeof globalThis.fetch

    const multi = new MultiTransportPushDispatcher({
      fetchImpl: mockFetch,
      vapid: {
        subject: 'mailto:relay@example.test',
        publicKeyBase64Url,
        privateKeyJwk
      }
    })

    const outcomes = await multi.dispatch(
      [
        {
          id: 'wp-fail',
          transport: 'webpush',
          endpoint: 'https://web.push.apple.com/failing',
          createdAt: new Date().toISOString()
        }
      ],
      {
        kind: 'repo_write',
        space: SPACE_URI,
        receivedAt: new Date().toISOString()
      }
    )

    expect(outcomes).toEqual([
      {
        subscriptionId: 'wp-fail',
        delivered: false,
        error: 'Web Push HTTP 502'
      }
    ])
  })

  it('sets redirect: manual on all outbound push and renewal requests to prevent redirect SSRF', async () => {
    const redirects: Array<{ url: string; redirect: RequestRedirect | undefined }> = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      redirects.push({ url, redirect: init?.redirect })
      return new Response(null, {
        status: 307,
        headers: { location: 'http://127.0.0.1/secret' }
      })
    }) as typeof globalThis.fetch

    const multi = new MultiTransportPushDispatcher({ fetchImpl: mockFetch })
    const outcomes = await multi.dispatch(
      [
        {
          id: 'wp-redir',
          transport: 'webpush',
          endpoint: 'https://push.example.test/redir',
          createdAt: new Date().toISOString()
        },
        {
          id: 'up-redir',
          transport: 'unifiedpush',
          endpoint: 'https://up.example.test/redir',
          createdAt: new Date().toISOString()
        },
        {
          id: 'wh-redir',
          transport: 'webhook',
          url: 'https://hooks.example.test/redir',
          createdAt: new Date().toISOString()
        }
      ],
      {
        kind: 'repo_write',
        space: SPACE_URI,
        receivedAt: new Date().toISOString()
      }
    )

    expect(outcomes).toEqual([
      { subscriptionId: 'wp-redir', delivered: false, error: 'Web Push HTTP 307' },
      { subscriptionId: 'up-redir', delivered: false, error: 'UnifiedPush HTTP 307' },
      { subscriptionId: 'wh-redir', delivered: false, error: 'Webhook HTTP 307' }
    ])

    const httpRenewal = new HttpSpaceRenewalAdapter(repository, BASE_URL, mockFetch)
    const deps = { publicBaseUrl: BASE_URL, repository, dispatcher, renewalPort: httpRenewal }
    const reg = (await (
      await handleRelayRequest(postJson('/api/v1/spaces/register', { space: SPACE_URI }), deps)
    ).json()) as { manageToken: string }
    await handleRelayRequest(
      postJson(
        '/api/v1/spaces/renewal',
        { space: SPACE_URI, callbackUrl: 'https://renewer.example.test/redir' },
        reg.manageToken
      ),
      deps
    )
    const relay = new SpacePushRelay({ repository, dispatcher, renewalPort: httpRenewal })
    await relay.runRenewalAlarm(SPACE_URI)

    expect(redirects).toHaveLength(4)
    expect(redirects.every((r) => r.redirect === 'manual')).toBe(true)
  })
})
