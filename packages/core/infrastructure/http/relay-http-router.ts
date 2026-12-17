import type { PreviewRendezvous } from '../../application/preview-rendezvous'
import { SpacePushRelay } from '../../application/space-push-relay.service'
import type {
  NewPushSubscriptionTarget,
  SpaceUpdateEvent
} from '../../domain/entities/space-registration.dto'
import type {
  PushDispatcherPort,
  SpaceRegistrationRepository,
  SpaceRenewalPort
} from '../../domain/ports/relay.ports'
import { RelayError } from '../../domain/relay-security'

export interface RelayRouterDeps {
  publicBaseUrl: string
  repository: SpaceRegistrationRepository
  dispatcher: PushDispatcherPort
  renewalPort?: SpaceRenewalPort
  runtime?: string
  vapidPublicKey?: string | null
  allowedAuthorityDids?: readonly string[]
  allowInsecureTargets?: boolean
  rendezvous?: PreviewRendezvous
  previewGraceMs?: number
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization'
}

function jsonResponse(body: unknown, status: number = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS }
  })
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = (await request.json()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RelayError('Request body must be a JSON object', 'INVALID_BODY', 400)
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    if (err instanceof RelayError) throw err
    throw new RelayError('Malformed JSON body', 'INVALID_BODY', 400)
  }
}

function readBearerToken(request: Request) {
  const header = request.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ')) return ''
  return header.slice('Bearer '.length).trim()
}

export async function handleRelayRequest(
  request: Request,
  deps: RelayRouterDeps
): Promise<Response> {
  const url = new URL(request.url)

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  const relay = new SpacePushRelay({
    repository: deps.repository,
    dispatcher: deps.dispatcher,
    renewalPort: deps.renewalPort,
    allowedAuthorityDids: deps.allowedAuthorityDids,
    allowInsecureTargets: deps.allowInsecureTargets,
    rendezvous: deps.rendezvous,
    previewGraceMs: deps.previewGraceMs
  })

  try {
    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({
        ok: true,
        service: 'atproto-space-push-relay',
        ...(deps.runtime ? { runtime: deps.runtime } : {}),
        vapidPublicKey: deps.vapidPublicKey ?? null
      })
    }

    if (
      request.method === 'POST' &&
      url.pathname === '/xrpc/com.atproto.space.confirmRegistration'
    ) {
      const body = await readJsonBody(request)
      const result = await relay.confirmRegistration({
        space: String(body.space ?? ''),
        token: String(body.token ?? ''),
        challenge: String(body.challenge ?? '')
      })
      return jsonResponse(result)
    }

    if (request.method === 'POST' && url.pathname === '/xrpc/com.atproto.space.notifySpaceUpdate') {
      const body = await readJsonBody(request)
      if (!body.update || typeof body.update !== 'object') {
        throw new RelayError('Missing update payload', 'INVALID_REQUEST', 400)
      }
      const result = await relay.handleSpaceUpdate({
        space: String(body.space ?? ''),
        token: String(body.token ?? ''),
        update: body.update as SpaceUpdateEvent
      })
      return jsonResponse(result)
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/spaces/register') {
      const body = await readJsonBody(request)
      const result = await relay.registerSpace({
        space: String(body.space ?? ''),
        publicBaseUrl: deps.publicBaseUrl,
        replace: body.replace === true
      })
      return jsonResponse(result, 201)
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/spaces/subscriptions') {
      const body = await readJsonBody(request)
      const target = body.target as NewPushSubscriptionTarget | undefined
      if (!target || typeof target !== 'object') {
        throw new RelayError('Missing subscription target', 'INVALID_REQUEST', 400)
      }
      const result = await relay.addSubscription({
        space: String(body.space ?? ''),
        manageToken: readBearerToken(request),
        target
      })
      return jsonResponse(result, 201)
    }

    if (request.method === 'DELETE' && url.pathname === '/api/v1/spaces/subscriptions') {
      const body = await readJsonBody(request)
      const result = await relay.removeSubscription({
        space: String(body.space ?? ''),
        manageToken: readBearerToken(request),
        subscriptionId: String(body.subscriptionId ?? '')
      })
      return jsonResponse(result)
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/spaces/renewal') {
      const body = await readJsonBody(request)
      const result = await relay.configureRenewal({
        space: String(body.space ?? ''),
        manageToken: readBearerToken(request),
        callbackUrl: String(body.callbackUrl ?? ''),
        bearerToken: typeof body.bearerToken === 'string' ? body.bearerToken : undefined,
        intervalSeconds: typeof body.intervalSeconds === 'number' ? body.intervalSeconds : undefined
      })
      return jsonResponse(result)
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/spaces/preview') {
      const body = await readJsonBody(request)
      const result = await relay.publishPreview({
        space: String(body.space ?? ''),
        token: readBearerToken(request),
        preview: typeof body.preview === 'string' ? body.preview : ''
      })
      return jsonResponse(result)
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/spaces/test-push') {
      const body = await readJsonBody(request)
      const result = await relay.sendTestPush({
        space: String(body.space ?? ''),
        manageToken: readBearerToken(request)
      })
      return jsonResponse(result)
    }

    return jsonResponse({ error: 'NotFound' }, 404)
  } catch (err) {
    if (err instanceof RelayError) {
      return jsonResponse({ error: err.code, message: err.message }, err.statusCode)
    }
    return jsonResponse(
      { error: 'InternalError', message: err instanceof Error ? err.message : 'Unknown error' },
      500
    )
  }
}
