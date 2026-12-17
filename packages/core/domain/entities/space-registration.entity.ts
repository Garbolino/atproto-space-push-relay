import {
  assertSafeTargetUrl,
  isValidSpaceUri,
  RelayError,
  randomBase64UrlToken,
  timingSafeEqualStrings
} from '../relay-security'
import type {
  PushSubscriptionTarget,
  RenewalConfigDto,
  SpaceRegistrationDto
} from './space-registration.dto'

export const DEFAULT_RENEWAL_INTERVAL_SECONDS = 480
export const MAX_SUBSCRIPTIONS_PER_SPACE = 20
const MIN_RENEWAL_INTERVAL_SECONDS = 60
const MAX_RENEWAL_INTERVAL_SECONDS = 3300
/** How long a published preview may cover the PDS repoWrite of its own write. */
export const PREVIEW_CREDIT_TTL_SECONDS = 30
const MAX_PREVIEW_CREDITS = 20
export const MAX_PREVIEWS_PER_MINUTE = 60
export const MAX_PUSH_PREVIEW_CHARS = 2048

export class SpaceRegistration {
  private constructor(
    public readonly space: string,
    public readonly notifyToken: string,
    public readonly manageToken: string,
    public lastSpaceRev: string | undefined,
    public confirmedAt: string | undefined,
    public renewal: RenewalConfigDto | undefined,
    private subscriptions: PushSubscriptionTarget[],
    public readonly createdAt: string,
    private previewCredits: string[] = [],
    private previewWindow: { startedAt: string; count: number } | undefined = undefined
  ) {}

  static create(space: string, now: Date = new Date()) {
    const trimmed = space.trim()
    if (!isValidSpaceUri(trimmed)) {
      throw new RelayError(`Invalid space URI: ${space}`, 'INVALID_SPACE_URI', 400)
    }
    return new SpaceRegistration(
      trimmed,
      randomBase64UrlToken(24),
      randomBase64UrlToken(24),
      undefined,
      undefined,
      undefined,
      [],
      now.toISOString()
    )
  }

  static fromDto(dto: SpaceRegistrationDto) {
    return new SpaceRegistration(
      dto.space,
      dto.notifyToken,
      dto.manageToken,
      dto.lastSpaceRev,
      dto.confirmedAt,
      dto.renewal ? { ...dto.renewal } : undefined,
      [...dto.subscriptions],
      dto.createdAt,
      [...(dto.previewCredits ?? [])],
      dto.previewWindow ? { ...dto.previewWindow } : undefined
    )
  }

  static assertValidPreview(preview: string) {
    if (!preview || preview.length > MAX_PUSH_PREVIEW_CHARS) {
      throw new RelayError(
        `Preview must be 1-${MAX_PUSH_PREVIEW_CHARS} characters`,
        'INVALID_PREVIEW',
        400
      )
    }
  }

  /**
   * Every published preview triggers a push, so cap them per space. Holders of the notify token
   * (the PDS and the space's writers) are trusted, but a leaked token must not become a pager.
   */
  assertPreviewRateLimit(now: Date = new Date()) {
    const nowMs = now.getTime()
    const startedMs = this.previewWindow ? Date.parse(this.previewWindow.startedAt) : Number.NaN
    if (!this.previewWindow || !(nowMs - startedMs < 60_000)) {
      this.previewWindow = { startedAt: now.toISOString(), count: 0 }
    }
    if (this.previewWindow.count >= MAX_PREVIEWS_PER_MINUTE) {
      throw new RelayError('Too many previews for this space', 'RATE_LIMITED', 429)
    }
    this.previewWindow = { ...this.previewWindow, count: this.previewWindow.count + 1 }
  }

  /** A preview push already announced a write; its upcoming PDS repoWrite needs no push. */
  addPreviewCredit(now: Date = new Date()) {
    this.dropExpiredCredits(now)
    this.previewCredits.push(
      new Date(now.getTime() + PREVIEW_CREDIT_TTL_SECONDS * 1000).toISOString()
    )
    if (this.previewCredits.length > MAX_PREVIEW_CREDITS) {
      this.previewCredits = this.previewCredits.slice(-MAX_PREVIEW_CREDITS)
    }
  }

  consumePreviewCredit(now: Date = new Date()): boolean {
    this.dropExpiredCredits(now)
    return this.previewCredits.shift() !== undefined
  }

  private dropExpiredCredits(now: Date) {
    const nowMs = now.getTime()
    this.previewCredits = this.previewCredits.filter((expiresAt) => Date.parse(expiresAt) > nowMs)
  }

  verifyNotifyToken(candidate: string) {
    return timingSafeEqualStrings(this.notifyToken, candidate)
  }

  verifyManageToken(candidate: string) {
    return timingSafeEqualStrings(this.manageToken, candidate)
  }

  markConfirmed(now: Date = new Date()) {
    this.confirmedAt = now.toISOString()
  }

  configureRenewal(input: {
    callbackUrl: string
    bearerToken?: string
    intervalSeconds?: number
    allowInsecureTargets?: boolean
  }) {
    assertSafeTargetUrl(input.callbackUrl, 'renewal callbackUrl', {
      allowInsecureTargets: input.allowInsecureTargets
    })
    const interval = input.intervalSeconds ?? DEFAULT_RENEWAL_INTERVAL_SECONDS
    if (interval < MIN_RENEWAL_INTERVAL_SECONDS || interval > MAX_RENEWAL_INTERVAL_SECONDS) {
      throw new RelayError(
        `Renewal intervalSeconds must be between ${MIN_RENEWAL_INTERVAL_SECONDS} and ${MAX_RENEWAL_INTERVAL_SECONDS}`,
        'INVALID_RENEWAL_CONFIG',
        400
      )
    }
    this.renewal = {
      callbackUrl: input.callbackUrl,
      ...(input.bearerToken ? { bearerToken: input.bearerToken } : {}),
      intervalSeconds: interval,
      ...(this.renewal?.lastRenewedAt ? { lastRenewedAt: this.renewal.lastRenewedAt } : {})
    }
  }

  markRenewed(now: Date = new Date()) {
    if (this.renewal) {
      this.renewal = { ...this.renewal, lastRenewedAt: now.toISOString() }
    }
  }

  shouldProcessSpaceRev(spaceRev: string) {
    if (!this.lastSpaceRev) return true
    return spaceRev > this.lastSpaceRev
  }

  recordSpaceRev(spaceRev: string) {
    if (this.shouldProcessSpaceRev(spaceRev)) {
      this.lastSpaceRev = spaceRev
    }
  }

  addSubscription(target: PushSubscriptionTarget) {
    const targetAddress = target.transport === 'webhook' ? target.url : target.endpoint
    const existingIndex = this.subscriptions.findIndex((s) => {
      if (s.id === target.id) return true
      if (s.transport !== target.transport) return false
      const existingAddress = s.transport === 'webhook' ? s.url : s.endpoint
      return existingAddress === targetAddress
    })
    if (existingIndex >= 0) {
      this.subscriptions[existingIndex] = target
    } else {
      if (this.subscriptions.length >= MAX_SUBSCRIPTIONS_PER_SPACE) {
        throw new RelayError(
          `Maximum of ${MAX_SUBSCRIPTIONS_PER_SPACE} subscriptions per space reached`,
          'MAX_SUBSCRIPTIONS_REACHED',
          429
        )
      }
      this.subscriptions.push(target)
    }
  }

  removeSubscription(subscriptionId: string) {
    const before = this.subscriptions.length
    this.subscriptions = this.subscriptions.filter((s) => s.id !== subscriptionId)
    return this.subscriptions.length !== before
  }

  listSubscriptions(): readonly PushSubscriptionTarget[] {
    return Object.freeze([...this.subscriptions])
  }

  toDto(): SpaceRegistrationDto {
    return {
      space: this.space,
      notifyToken: this.notifyToken,
      manageToken: this.manageToken,
      ...(this.lastSpaceRev !== undefined ? { lastSpaceRev: this.lastSpaceRev } : {}),
      ...(this.confirmedAt !== undefined ? { confirmedAt: this.confirmedAt } : {}),
      ...(this.renewal !== undefined ? { renewal: { ...this.renewal } } : {}),
      subscriptions: [...this.subscriptions],
      createdAt: this.createdAt,
      ...(this.previewCredits.length > 0 ? { previewCredits: [...this.previewCredits] } : {}),
      ...(this.previewWindow ? { previewWindow: { ...this.previewWindow } } : {})
    }
  }
}
