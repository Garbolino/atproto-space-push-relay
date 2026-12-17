#!/usr/bin/env bun
/**
 * Self-contained local demo of the full atproto-space-push-relay protocol:
 * 1. Register an ATProto Space on the relay
 * 2. Subscribe an HMAC-signed webhook target (and verify endpoint deduplication)
 * 3. Simulate the PDS `confirmRegistration` challenge-response handshake
 * 4. Trigger a diagnostic `test-push`
 * 5. Simulate PDS `notifySpaceUpdate` (`repoWrite`) and verify stale `spaceRev` deduplication
 */
import assert from 'node:assert/strict'
import {
  handleRelayRequest,
  InMemorySpaceRegistrationRepository,
  MultiTransportPushDispatcher
} from '../packages/core'

const SPACE_URI = 'at:space/did:plc:demoauthority00000000000/com.example.chat/general'
const WEBHOOK_SECRET = 'demo-hmac-secret-key'

async function verifyHmacSha256(secret: string, body: string, signatureHeader: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))
  const expected = `sha256=${Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')}`
  return expected === signatureHeader
}

async function main() {
  const receivedEvents: Array<{ signatureValid: boolean; payload: Record<string, unknown> }> = []

  const webhookReceiver = Bun.serve({
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      const sig = req.headers.get('x-relay-signature') ?? ''
      const signatureValid = await verifyHmacSha256(WEBHOOK_SECRET, raw, sig)
      receivedEvents.push({
        signatureValid,
        payload: JSON.parse(raw) as Record<string, unknown>
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
  })

  const repository = new InMemorySpaceRegistrationRepository()
  const dispatcher = new MultiTransportPushDispatcher()
  let relayBaseUrl = ''

  const relayServer = Bun.serve({
    port: 0,
    fetch: (req) =>
      handleRelayRequest(req, {
        publicBaseUrl: relayBaseUrl,
        repository,
        dispatcher,
        allowInsecureTargets: true
      })
  })
  relayBaseUrl = `http://localhost:${relayServer.port}`
  const receiverUrl = `http://localhost:${webhookReceiver.port}/hook`

  try {
    console.log(`[Demo] Relay running at ${relayBaseUrl}`)

    // 1. Register Space
    const regRes = await fetch(`${relayBaseUrl}/api/v1/spaces/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space: SPACE_URI })
    })
    const reg = (await regRes.json()) as {
      notify: { endpoint: string; token: string }
      manageToken: string
    }
    assert.equal(regRes.status, 201)
    console.log('[1/5] Registered Space -> notify endpoint:', reg.notify.endpoint)

    // 2. Add webhook subscription (twice to prove automatic endpoint deduplication)
    const addSub = async () =>
      (
        await fetch(`${relayBaseUrl}/api/v1/spaces/subscriptions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${reg.manageToken}`
          },
          body: JSON.stringify({
            space: SPACE_URI,
            target: { transport: 'webhook', url: receiverUrl, secret: WEBHOOK_SECRET }
          })
        })
      ).json() as Promise<{ subscriptionId: string; count: number }>

    const sub1 = await addSub()
    const sub2 = await addSub()
    assert.equal(sub1.count, 1)
    assert.equal(sub2.count, 1)
    console.log('[2/5] Subscribed webhook target (deduplicated count:', sub2.count, ')')

    // 3. Simulate PDS confirmRegistration handshake
    const confirmRes = await fetch(`${relayBaseUrl}/xrpc/com.atproto.space.confirmRegistration`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        space: SPACE_URI,
        token: reg.notify.token,
        challenge: 'pds-challenge-abc123'
      })
    })
    const confirmBody = (await confirmRes.json()) as { challenge: string }
    assert.equal(confirmRes.status, 200)
    assert.equal(confirmBody.challenge, 'pds-challenge-abc123')
    console.log('[3/5] PDS confirmRegistration challenge echoed cleanly')

    // 4. Send diagnostic test push
    const testRes = await fetch(`${relayBaseUrl}/api/v1/spaces/test-push`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${reg.manageToken}`
      },
      body: JSON.stringify({ space: SPACE_URI })
    })
    const testBody = (await testRes.json()) as { delivered: number; failed: number }
    assert.equal(testBody.delivered, 1)
    assert.equal(receivedEvents[0]?.signatureValid, true)
    console.log('[4/5] Test push delivered with valid HMAC-SHA256 signature!')

    // 5. Simulate PDS notifySpaceUpdate (fresh spaceRev -> delivered; duplicate -> deduplicated)
    const sendUpdate = async (spaceRev: string) =>
      (
        await fetch(`${relayBaseUrl}/xrpc/com.atproto.space.notifySpaceUpdate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            space: SPACE_URI,
            token: reg.notify.token,
            update: {
              $type: 'com.atproto.space.defs#repoWrite',
              repo: 'did:plc:writer000000000000000000',
              repoRev: '3n4rev0000001',
              spaceRev
            }
          })
        })
      ).json() as Promise<{ deduplicated: boolean; delivered: number }>

    const fresh = await sendUpdate('3n4space000001')
    const duplicate = await sendUpdate('3n4space000001')
    assert.equal(fresh.deduplicated, false)
    assert.equal(fresh.delivered, 1)
    assert.equal(duplicate.deduplicated, true)
    assert.equal(receivedEvents.length, 2)
    assert.equal(receivedEvents[1]?.signatureValid, true)
    console.log('[5/5] PDS notifySpaceUpdate delivered (1) and duplicate spaceRev dropped cleanly!')
    console.log('\nDemo passed! Blind signal received:', receivedEvents[1]?.payload)
  } finally {
    relayServer.stop(true)
    webhookReceiver.stop(true)
  }
}

main().catch((err) => {
  console.error('Demo failed:', err)
  process.exit(1)
})
