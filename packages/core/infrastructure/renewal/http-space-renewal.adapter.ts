import type { SpaceRegistrationRepository, SpaceRenewalPort } from '../../domain/ports/relay.ports'

export class HttpSpaceRenewalAdapter implements SpaceRenewalPort {
  private readonly fetchFn: typeof globalThis.fetch

  constructor(
    private readonly repository: SpaceRegistrationRepository,
    private readonly publicBaseUrl: string,
    fetchImpl?: typeof globalThis.fetch
  ) {
    this.fetchFn = ((input, init) =>
      fetchImpl ? fetchImpl(input, init) : globalThis.fetch(input, init)) as typeof globalThis.fetch
  }

  async requestRenewal(space: string, notifyToken: string): Promise<void> {
    const registration = await this.repository.findBySpace(space)
    if (!registration?.renewal) return

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (registration.renewal.bearerToken) {
      headers.authorization = `Bearer ${registration.renewal.bearerToken}`
    }

    await this.fetchFn(registration.renewal.callbackUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        space,
        notify: {
          endpoint: this.publicBaseUrl.replace(/\/$/, ''),
          token: notifyToken
        }
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000)
    })
  }
}
