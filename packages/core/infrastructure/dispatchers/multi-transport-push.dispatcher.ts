import type {
  BlindPushSignal,
  PushSubscriptionTarget
} from '../../domain/entities/space-registration.dto'
import type { PushDeliveryOutcome, PushDispatcherPort } from '../../domain/ports/relay.ports'
import { encryptWebPushPayload } from './web-push-encryption'

export interface VapidConfig {
  subject: string
  publicKeyBase64Url: string
  privateKeyJwk: JsonWebKey
}

export interface MultiTransportDispatcherOptions {
  vapid?: VapidConfig
  fetchImpl?: typeof globalThis.fetch
  ttlSeconds?: number
}

function toBase64Url(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function utf8(text: string) {
  return new TextEncoder().encode(text)
}

function toArrayBuffer(bytes: Uint8Array) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export class MultiTransportPushDispatcher implements PushDispatcherPort {
  private readonly fetchFn: typeof globalThis.fetch
  private readonly ttlSeconds: number
  private readonly vapid?: VapidConfig

  constructor(options: MultiTransportDispatcherOptions = {}) {
    const customFetch = options.fetchImpl
    this.fetchFn = ((input, init) =>
      customFetch
        ? customFetch(input, init)
        : globalThis.fetch(input, init)) as typeof globalThis.fetch
    this.ttlSeconds = options.ttlSeconds ?? 300
    this.vapid = options.vapid
  }

  async dispatch(
    targets: readonly PushSubscriptionTarget[],
    signal: BlindPushSignal
  ): Promise<PushDeliveryOutcome[]> {
    return Promise.all(targets.map((target) => this.deliverOne(target, signal)))
  }

  private async deliverOne(
    target: PushSubscriptionTarget,
    signal: BlindPushSignal
  ): Promise<PushDeliveryOutcome> {
    try {
      if (target.transport === 'webpush') {
        return await this.deliverWebPush(target, signal)
      }
      if (target.transport === 'unifiedpush') {
        return await this.deliverUnifiedPush(target, signal)
      }
      return await this.deliverWebhook(target, signal)
    } catch (err) {
      return {
        subscriptionId: target.id,
        delivered: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private async deliverWebPush(
    target: Extract<PushSubscriptionTarget, { transport: 'webpush' }>,
    signal: BlindPushSignal
  ): Promise<PushDeliveryOutcome> {
    const headers: Record<string, string> = {
      TTL: String(this.ttlSeconds),
      Urgency: 'high'
    }

    // With a writer-staged E2EE preview and subscription keys, send it as an RFC 8291 encrypted
    // payload so the device can show the real text offline. Otherwise stay a zero-payload tickle.
    let body: Uint8Array | undefined
    if (signal.preview && target.keys?.p256dh && target.keys.auth) {
      try {
        body = await encryptWebPushPayload({
          p256dh: target.keys.p256dh,
          auth: target.keys.auth,
          plaintext: utf8(
            JSON.stringify({
              v: 1,
              kind: signal.kind,
              space: signal.space,
              preview: signal.preview
            })
          )
        })
      } catch {
        body = undefined
      }
    }
    if (body) {
      headers['Content-Encoding'] = 'aes128gcm'
      headers['Content-Type'] = 'application/octet-stream'
      headers['Content-Length'] = String(body.length)
    } else {
      headers['Content-Length'] = '0'
    }

    if (this.vapid) {
      const audience = new URL(target.endpoint).origin
      const jwt = await this.signVapidJwt(audience, this.vapid)
      headers.Authorization = `vapid t=${jwt}, k=${this.vapid.publicKeyBase64Url}`
    }

    // Push providers see either nothing (tickle) or RFC 8291 ciphertext of an E2EE preview
    const res = await this.fetchFn(target.endpoint, {
      method: 'POST',
      headers,
      body: body ? toArrayBuffer(body) : '',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000)
    })

    if (res.status === 404 || res.status === 410) {
      return { subscriptionId: target.id, delivered: false, gone: true }
    }
    if (!res.ok) {
      return {
        subscriptionId: target.id,
        delivered: false,
        error: `Web Push HTTP ${res.status}`
      }
    }
    return {
      subscriptionId: target.id,
      delivered: true
    }
  }

  private async deliverUnifiedPush(
    target: Extract<PushSubscriptionTarget, { transport: 'unifiedpush' }>,
    signal: BlindPushSignal
  ): Promise<PushDeliveryOutcome> {
    const body = JSON.stringify({
      kind: signal.kind,
      space: signal.space,
      spaceRev: signal.spaceRev,
      ...(signal.preview ? { preview: signal.preview } : {})
    })
    const res = await this.fetchFn(target.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000)
    })
    if (res.status === 404 || res.status === 410) {
      return { subscriptionId: target.id, delivered: false, gone: true }
    }
    return {
      subscriptionId: target.id,
      delivered: res.ok,
      ...(!res.ok ? { error: `UnifiedPush HTTP ${res.status}` } : {})
    }
  }

  private async deliverWebhook(
    target: Extract<PushSubscriptionTarget, { transport: 'webhook' }>,
    signal: BlindPushSignal
  ): Promise<PushDeliveryOutcome> {
    const body = JSON.stringify(signal)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (target.secret) {
      headers['x-relay-signature'] = await this.computeHmacSha256(target.secret, body)
    }
    const res = await this.fetchFn(target.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000)
    })
    if (res.status === 410) {
      return { subscriptionId: target.id, delivered: false, gone: true }
    }
    return {
      subscriptionId: target.id,
      delivered: res.ok,
      ...(!res.ok ? { error: `Webhook HTTP ${res.status}` } : {})
    }
  }

  private async signVapidJwt(audience: string, vapid: VapidConfig) {
    const header = toBase64Url(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
    const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60
    const payload = toBase64Url(utf8(JSON.stringify({ aud: audience, exp, sub: vapid.subject })))
    const signingInput = `${header}.${payload}`
    const key = await crypto.subtle.importKey(
      'jwk',
      vapid.privateKeyJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign']
    )
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      toArrayBuffer(utf8(signingInput))
    )
    return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`
  }

  private async computeHmacSha256(secret: string, body: string) {
    const key = await crypto.subtle.importKey(
      'raw',
      toArrayBuffer(utf8(secret)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, toArrayBuffer(utf8(body)))
    const hex = Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    return `sha256=${hex}`
  }
}
