import {
  HttpSpaceRenewalAdapter,
  handleRelayRequest,
  isValidSpaceUri,
  MultiTransportPushDispatcher,
  SpacePushRelay,
  type VapidConfig
} from 'atproto-space-push-relay'
import type { DurableObjectStateLike, RelayWorkerEnv } from './cloudflare-types'
import { DurableObjectRegistrationRepository } from './durable-object-registration.repository'

const SPACE_META_KEY = 'spaceMeta'

interface StoredDoMeta {
  space: string
  publicBaseUrl: string
}

function parseVapidConfig(env: RelayWorkerEnv): VapidConfig | undefined {
  if (!env.VAPID_SUBJECT || !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY_JWK) {
    return undefined
  }
  return {
    subject: env.VAPID_SUBJECT,
    publicKeyBase64Url: env.VAPID_PUBLIC_KEY,
    privateKeyJwk: JSON.parse(env.VAPID_PRIVATE_KEY_JWK) as JsonWebKey
  }
}

function parsePreviewGraceMs(env: RelayWorkerEnv): number {
  const parsed = Number(env.PREVIEW_GRACE_MS)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 5000) : 0
}

function parseAllowedAuthorityDids(env: RelayWorkerEnv): string[] | undefined {
  const raw = env.ALLOWED_AUTHORITY_DIDS?.trim()
  if (!raw) return undefined
  const dids = raw
    .split(/[\s,]+/)
    .map((d) => d.trim())
    .filter(Boolean)
  return dids.length > 0 ? dids : undefined
}

export class SpaceRelayDurableObject {
  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: RelayWorkerEnv
  ) {}

  async fetch(request: Request): Promise<Response> {
    const publicBaseUrl = this.env.PUBLIC_BASE_URL ?? new URL(request.url).origin
    const spaceHeader = request.headers.get('x-space-uri') ?? ''
    const allowedAuthorityDids = parseAllowedAuthorityDids(this.env)

    const repository = new DurableObjectRegistrationRepository(this.state.storage)
    const dispatcher = new MultiTransportPushDispatcher({
      vapid: parseVapidConfig(this.env)
    })
    const renewalPort = new HttpSpaceRenewalAdapter(repository, publicBaseUrl)

    const response = await handleRelayRequest(request, {
      publicBaseUrl,
      repository,
      dispatcher,
      renewalPort,
      allowedAuthorityDids,
      previewGraceMs: parsePreviewGraceMs(this.env),
      runtime: 'cloudflare',
      vapidPublicKey: this.env.VAPID_PUBLIC_KEY ?? null
    })

    const pathname = new URL(request.url).pathname
    if (
      pathname.endsWith('confirmRegistration') ||
      pathname.endsWith('notifySpaceUpdate') ||
      pathname.endsWith('test-push') ||
      pathname.endsWith('/spaces/preview')
    ) {
      const bodyPreview = await response
        .clone()
        .text()
        .catch(() => '')
      console.log(
        JSON.stringify({
          event: pathname,
          status: response.status,
          result: bodyPreview.slice(0, 400)
        })
      )
    }

    // Only persist DO metadata and alarms for genuinely registered spaces
    if (spaceHeader) {
      const relay = new SpacePushRelay({ repository, dispatcher, renewalPort })
      const schedule = await relay.getAlarmSchedule(spaceHeader)
      if (!schedule.exists) {
        await this.state.storage.delete(SPACE_META_KEY)
        await this.state.storage.deleteAlarm?.()
      } else {
        await this.state.storage.put<StoredDoMeta>(SPACE_META_KEY, {
          space: spaceHeader,
          publicBaseUrl
        })
        if (schedule.nextDelayMs && this.state.storage.setAlarm) {
          await this.state.storage.setAlarm(Date.now() + schedule.nextDelayMs)
        }
      }
    }

    return response
  }

  async alarm(): Promise<void> {
    const meta = await this.state.storage.get<StoredDoMeta>(SPACE_META_KEY)
    const publicBaseUrl = this.env.PUBLIC_BASE_URL ?? meta?.publicBaseUrl
    if (!meta?.space || !publicBaseUrl) return

    const repository = new DurableObjectRegistrationRepository(this.state.storage)
    const dispatcher = new MultiTransportPushDispatcher({
      vapid: parseVapidConfig(this.env)
    })
    const renewalPort = new HttpSpaceRenewalAdapter(repository, publicBaseUrl)
    const relay = new SpacePushRelay({ repository, dispatcher, renewalPort })

    const result = await relay.runRenewalAlarm(meta.space)
    if (result.nextDelayMs && this.state.storage.setAlarm) {
      await this.state.storage.setAlarm(Date.now() + result.nextDelayMs)
    }
  }
}

export default {
  async fetch(request: Request, env: RelayWorkerEnv): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'atproto-space-push-relay',
          runtime: 'cloudflare',
          vapidPublicKey: env.VAPID_PUBLIC_KEY ?? null
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'access-control-allow-origin': '*'
          }
        }
      )
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization'
        }
      })
    }

    // Route every space-scoped request to the Durable Object keyed by `body.space`
    const rawBody = await request.text()
    let space = ''
    try {
      const parsed = JSON.parse(rawBody) as { space?: unknown }
      if (typeof parsed.space === 'string') space = parsed.space.trim()
    } catch {
      return new Response(
        JSON.stringify({ error: 'INVALID_BODY', message: 'Malformed JSON body' }),
        {
          status: 400,
          headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
        }
      )
    }

    if (!space) {
      return new Response(
        JSON.stringify({ error: 'INVALID_REQUEST', message: 'Missing "space"' }),
        {
          status: 400,
          headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
        }
      )
    }

    if (!isValidSpaceUri(space)) {
      return new Response(
        JSON.stringify({ error: 'INVALID_SPACE_URI', message: 'Invalid space URI' }),
        {
          status: 400,
          headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
        }
      )
    }

    const id = env.SPACE_RELAY.idFromName(space)
    const stub = env.SPACE_RELAY.get(id)
    const headers = new Headers(request.headers)
    headers.set('x-space-uri', space)
    const forwarded = new Request(request.url, {
      method: request.method,
      headers,
      body: rawBody
    })
    return stub.fetch(forwarded)
  }
}
