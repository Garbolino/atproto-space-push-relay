import type { NewPushSubscriptionTarget } from '../../domain/entities/space-registration.dto'
import type { PushDeliveryOutcome } from '../../domain/ports/relay.ports'
import { RelayError } from '../../domain/relay-security'

export interface RelayHealthResponse {
  ok: boolean
  service: string
  runtime?: string
  vapidPublicKey: string | null
}

export interface RegisterSpaceResponse {
  space: string
  notify: {
    endpoint: `${string}:${string}`
    token: string
  }
  manageToken: string
}

export interface TestPushResponse {
  delivered: number
  failed: number
  pruned: number
  subscriptionCount: number
  outcomes: PushDeliveryOutcome[]
}

export class SpacePushRelayClient {
  private readonly baseUrl: string
  private readonly fetchFn: typeof globalThis.fetch

  constructor(baseUrl: string, fetchImpl?: typeof globalThis.fetch) {
    this.baseUrl = baseUrl.trim().replace(/\/$/, '')
    this.fetchFn = ((input, init) =>
      fetchImpl ? fetchImpl(input, init) : globalThis.fetch(input, init)) as typeof globalThis.fetch
  }

  async health(): Promise<RelayHealthResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/health`, { method: 'GET' })
    return this.parseJson<RelayHealthResponse>(res, 'Relay health check failed')
  }

  async register(input: { space: string; replace?: boolean }): Promise<RegisterSpaceResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/spaces/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    })
    return this.parseJson<RegisterSpaceResponse>(res, 'Push relay registration failed')
  }

  async addSubscription(input: {
    space: string
    manageToken: string
    target: NewPushSubscriptionTarget
  }): Promise<{ subscriptionId: string; count: number }> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/spaces/subscriptions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.manageToken}`
      },
      body: JSON.stringify({ space: input.space, target: input.target })
    })
    return this.parseJson<{ subscriptionId: string; count: number }>(
      res,
      'Failed to add push subscription'
    )
  }

  async removeSubscription(input: {
    space: string
    manageToken: string
    subscriptionId: string
  }): Promise<{ removed: boolean; count: number }> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/spaces/subscriptions`, {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.manageToken}`
      },
      body: JSON.stringify({ space: input.space, subscriptionId: input.subscriptionId })
    })
    return this.parseJson<{ removed: boolean; count: number }>(
      res,
      'Failed to remove push subscription'
    )
  }

  async configureRenewal(input: {
    space: string
    manageToken: string
    callbackUrl: string
    bearerToken?: string
    intervalSeconds?: number
  }): Promise<{ space: string; intervalSeconds: number | undefined }> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/spaces/renewal`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.manageToken}`
      },
      body: JSON.stringify({
        space: input.space,
        callbackUrl: input.callbackUrl,
        ...(input.bearerToken ? { bearerToken: input.bearerToken } : {}),
        ...(input.intervalSeconds !== undefined ? { intervalSeconds: input.intervalSeconds } : {})
      })
    })
    return this.parseJson<{ space: string; intervalSeconds: number | undefined }>(
      res,
      'Failed to configure push renewal'
    )
  }

  /** Publish an opaque E2EE preview (notify-token auth) for a write that just succeeded. */
  async publishPreview(input: {
    space: string
    notifyToken: string
    preview: string
    signal?: AbortSignal
  }): Promise<{ mode: 'attached' | 'pushed'; delivered: number }> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/spaces/preview`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.notifyToken}`
      },
      body: JSON.stringify({ space: input.space, preview: input.preview }),
      ...(input.signal ? { signal: input.signal } : {})
    })
    return this.parseJson<{ mode: 'attached' | 'pushed'; delivered: number }>(
      res,
      'Failed to publish push preview'
    )
  }

  async sendTestPush(input: { space: string; manageToken: string }): Promise<TestPushResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/api/v1/spaces/test-push`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.manageToken}`
      },
      body: JSON.stringify({ space: input.space })
    })
    return this.parseJson<TestPushResponse>(res, 'Test push failed')
  }

  private async parseJson<T>(res: Response, fallbackMessage: string): Promise<T> {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string
      message?: string
    }
    if (!res.ok) {
      throw new RelayError(
        body.message ?? `${fallbackMessage} (${res.status})`,
        body.error ?? 'RELAY_HTTP_ERROR',
        res.status
      )
    }
    return body as T
  }
}
