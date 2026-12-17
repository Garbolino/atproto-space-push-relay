import type {
  BlindPushSignal,
  NewPushSubscriptionTarget,
  PushSubscriptionTarget,
  SpaceUpdateEvent
} from '../domain/entities/space-registration.dto'
import { SpaceRegistration } from '../domain/entities/space-registration.entity'
import type {
  PushDeliveryOutcome,
  PushDispatcherPort,
  SpaceRegistrationRepository,
  SpaceRenewalPort
} from '../domain/ports/relay.ports'
import {
  assertSafeTargetUrl,
  extractSpaceAuthorityDid,
  isValidSpaceUri,
  RelayError
} from '../domain/relay-security'
import { type PreviewRendezvous, sharedPreviewRendezvous } from './preview-rendezvous'

export interface SpacePushRelayDeps {
  repository: SpaceRegistrationRepository
  dispatcher: PushDispatcherPort
  renewalPort?: SpaceRenewalPort
  allowedAuthorityDids?: readonly string[]
  allowInsecureTargets?: boolean
  rendezvous?: PreviewRendezvous
  /**
   * How long a repoWrite without a preview credit waits for the writer's preview. 0 (default)
   * keeps the relay a pure blind tickle relay for apps whose writers never publish previews.
   */
  previewGraceMs?: number
}

export const DEFAULT_PREVIEW_GRACE_MS = 0

export class SpacePushRelay {
  private readonly repository: SpaceRegistrationRepository
  private readonly dispatcher: PushDispatcherPort
  private readonly renewalPort?: SpaceRenewalPort
  private readonly allowedAuthorityDids: Set<string> | null
  private readonly allowInsecureTargets: boolean
  private readonly rendezvous: PreviewRendezvous
  private readonly previewGraceMs: number

  constructor(deps: SpacePushRelayDeps) {
    this.rendezvous = deps.rendezvous ?? sharedPreviewRendezvous
    this.previewGraceMs = deps.previewGraceMs ?? DEFAULT_PREVIEW_GRACE_MS
    this.repository = deps.repository
    this.dispatcher = deps.dispatcher
    this.renewalPort = deps.renewalPort
    const cleaned = (deps.allowedAuthorityDids ?? []).map((d) => d.trim()).filter(Boolean)
    this.allowedAuthorityDids = cleaned.length > 0 ? new Set(cleaned) : null
    this.allowInsecureTargets = deps.allowInsecureTargets === true
  }

  async registerSpace(input: { space: string; publicBaseUrl: string; replace?: boolean }) {
    const trimmed = input.space.trim()
    if (!isValidSpaceUri(trimmed)) {
      throw new RelayError(`Invalid space URI: ${input.space}`, 'INVALID_SPACE_URI', 400)
    }
    if (this.allowedAuthorityDids) {
      const authorityDid = extractSpaceAuthorityDid(trimmed)
      if (!authorityDid || !this.allowedAuthorityDids.has(authorityDid)) {
        throw new RelayError(
          'Space authority DID is not permitted on this relay',
          'FORBIDDEN_AUTHORITY',
          403
        )
      }
    }
    const existing = await this.repository.findBySpace(trimmed)
    if (existing && !input.replace) {
      throw new RelayError(
        'Space is already registered on this relay',
        'SPACE_ALREADY_REGISTERED',
        409
      )
    }
    const registration = SpaceRegistration.create(input.space)
    await this.repository.save(registration)
    return {
      space: registration.space,
      notify: {
        endpoint: input.publicBaseUrl.replace(/\/$/, '') as `${string}:${string}`,
        token: registration.notifyToken
      },
      manageToken: registration.manageToken
    }
  }

  async confirmRegistration(input: {
    space: string
    token: string
    challenge: string
    now?: Date
  }) {
    if (!input.challenge.trim()) {
      throw new RelayError('Missing registration challenge', 'INVALID_REQUEST', 400)
    }
    const registration = await this.requireNotifyAuth(input.space, input.token)
    registration.markConfirmed(input.now)
    await this.repository.save(registration)
    return { challenge: input.challenge }
  }

  async addSubscription(input: {
    space: string
    manageToken: string
    target: NewPushSubscriptionTarget
  }) {
    const registration = await this.requireManageAuth(input.space, input.manageToken)
    const id = input.target.id?.trim() || crypto.randomUUID()
    const createdAt = new Date().toISOString()

    let fullTarget: PushSubscriptionTarget
    if (input.target.transport === 'webpush') {
      this.assertHttpUrl(input.target.endpoint, 'webpush endpoint')
      fullTarget = {
        id,
        transport: 'webpush',
        endpoint: input.target.endpoint,
        ...(input.target.keys ? { keys: input.target.keys } : {}),
        createdAt
      }
    } else if (input.target.transport === 'unifiedpush') {
      this.assertHttpUrl(input.target.endpoint, 'unifiedpush endpoint')
      fullTarget = {
        id,
        transport: 'unifiedpush',
        endpoint: input.target.endpoint,
        createdAt
      }
    } else {
      this.assertHttpUrl(input.target.url, 'webhook url')
      fullTarget = {
        id,
        transport: 'webhook',
        url: input.target.url,
        ...(input.target.secret ? { secret: input.target.secret } : {}),
        createdAt
      }
    }

    registration.addSubscription(fullTarget)
    await this.repository.save(registration)
    return { subscriptionId: fullTarget.id, count: registration.listSubscriptions().length }
  }

  async removeSubscription(input: { space: string; manageToken: string; subscriptionId: string }) {
    const registration = await this.requireManageAuth(input.space, input.manageToken)
    const removed = registration.removeSubscription(input.subscriptionId)
    if (removed) {
      await this.repository.save(registration)
    }
    return { removed, count: registration.listSubscriptions().length }
  }

  async configureRenewal(input: {
    space: string
    manageToken: string
    callbackUrl: string
    bearerToken?: string
    intervalSeconds?: number
  }) {
    const registration = await this.requireManageAuth(input.space, input.manageToken)
    registration.configureRenewal({
      callbackUrl: input.callbackUrl,
      bearerToken: input.bearerToken,
      intervalSeconds: input.intervalSeconds,
      allowInsecureTargets: this.allowInsecureTargets
    })
    await this.repository.save(registration)
    return {
      space: registration.space,
      intervalSeconds: registration.renewal?.intervalSeconds
    }
  }

  async sendTestPush(input: { space: string; manageToken: string; now?: Date }) {
    const registration = await this.requireManageAuth(input.space, input.manageToken)
    const now = input.now ?? new Date()
    const signal: BlindPushSignal = {
      kind: 'repo_write',
      space: registration.space,
      spaceRev: `test-${now.getTime()}`,
      receivedAt: now.toISOString()
    }
    const result = await this.deliverAndPrune(registration, signal, false)
    return {
      delivered: result.delivered,
      failed: result.outcomes.filter((o) => !o.delivered && !o.gone).length,
      pruned: result.pruned,
      subscriptionCount: registration.listSubscriptions().length,
      outcomes: result.outcomes
    }
  }

  async handleSpaceUpdate(input: {
    space: string
    token: string
    update: SpaceUpdateEvent
    now?: Date
  }) {
    const registration = await this.requireNotifyAuth(input.space, input.token)
    const receivedAt = (input.now ?? new Date()).toISOString()
    const { update } = input

    if (update.$type === 'com.atproto.space.defs#repoWrite') {
      if (!registration.shouldProcessSpaceRev(update.spaceRev)) {
        return { deduplicated: true, delivered: 0, pruned: 0 }
      }
      registration.recordSpaceRev(update.spaceRev)
      // The writer already announced this write with its own preview push
      const covered = registration.consumePreviewCredit(input.now)
      await this.repository.save(registration)
      if (covered) {
        return { deduplicated: false, delivered: 0, pruned: 0, coveredByPreview: true }
      }

      // The writer's preview may still be in flight (it is published after the write succeeds)
      const preview = await this.rendezvous.wait(registration.space, this.previewGraceMs)
      const fresh = (await this.repository.findBySpace(registration.space)) ?? registration
      const signal: BlindPushSignal = {
        kind: 'repo_write',
        space: fresh.space,
        repo: update.repo,
        spaceRev: update.spaceRev,
        receivedAt,
        ...(preview ? { preview } : {})
      }
      const res = await this.deliverAndPrune(fresh, signal, false)
      return { deduplicated: false, delivered: res.delivered, pruned: res.pruned }
    }

    if (update.$type === 'com.atproto.space.defs#repoRemoved') {
      if (!registration.shouldProcessSpaceRev(update.spaceRev)) {
        return { deduplicated: true, delivered: 0, pruned: 0 }
      }
      registration.recordSpaceRev(update.spaceRev)
      const signal: BlindPushSignal = {
        kind: 'repo_removed',
        space: registration.space,
        repo: update.repo,
        spaceRev: update.spaceRev,
        receivedAt
      }
      const res = await this.deliverAndPrune(registration, signal, true)
      return { deduplicated: false, delivered: res.delivered, pruned: res.pruned }
    }

    if (update.$type === 'com.atproto.space.notifySpaceUpdate#registrationExpired') {
      if (this.renewalPort) {
        await this.renewalPort.requestRenewal(registration.space, registration.notifyToken)
      }
      registration.recordSpaceRev(update.spaceRev)
      const signal: BlindPushSignal = {
        kind: 'registration_expired',
        space: registration.space,
        spaceRev: update.spaceRev,
        receivedAt
      }
      const res = await this.deliverAndPrune(registration, signal, true)
      return { deduplicated: false, delivered: res.delivered, pruned: res.pruned }
    }

    if (update.$type === 'com.atproto.space.notifySpaceUpdate#spaceDeleted') {
      const signal: BlindPushSignal = {
        kind: 'space_deleted',
        space: registration.space,
        receivedAt
      }
      const outcomes = await this.dispatcher.dispatch(registration.listSubscriptions(), signal)
      await this.repository.deleteBySpace(registration.space)
      return {
        deduplicated: false,
        delivered: outcomes.filter((o) => o.delivered).length,
        pruned: 0
      }
    }

    throw new RelayError('Unsupported space update type', 'UNSUPPORTED_UPDATE', 400)
  }

  /**
   * A writer holding the space's notify token publishes an opaque, end-to-end encrypted preview
   * right after its write succeeds. It either rides on the repoWrite push that is already waiting
   * for it, or is pushed now and leaves a credit so that write's repoWrite is not pushed again.
   * Either way the text always belongs to a write that really happened.
   */
  async publishPreview(input: { space: string; token: string; preview: string; now?: Date }) {
    SpaceRegistration.assertValidPreview(input.preview)
    const registration = await this.requireNotifyAuth(input.space, input.token)
    const now = input.now ?? new Date()
    registration.assertPreviewRateLimit(now)
    await this.repository.save(registration)
    if (this.rendezvous.offer(registration.space, input.preview)) {
      return { mode: 'attached' as const, delivered: 0, pruned: 0 }
    }
    registration.addPreviewCredit(now)
    const signal: BlindPushSignal = {
      kind: 'repo_write',
      space: registration.space,
      receivedAt: now.toISOString(),
      preview: input.preview
    }
    const res = await this.deliverAndPrune(registration, signal, true)
    return {
      mode: 'pushed' as const,
      delivered: res.delivered,
      pruned: res.pruned,
      // Operator diagnostics only: subscription ids and transport errors, never content
      failures: res.outcomes
        .filter((o) => !o.delivered && !o.gone)
        .map((o) => ({ subscriptionId: o.subscriptionId, error: o.error }))
    }
  }

  async runRenewalAlarm(space: string, now: Date = new Date()) {
    const registration = await this.repository.findBySpace(space)
    if (!registration || !registration.renewal) {
      return { renewed: false, nextDelayMs: null }
    }
    if (this.renewalPort) {
      await this.renewalPort.requestRenewal(registration.space, registration.notifyToken)
    }
    registration.markRenewed(now)
    await this.repository.save(registration)
    return {
      renewed: true,
      nextDelayMs: registration.renewal.intervalSeconds * 1000
    }
  }

  async getAlarmSchedule(space: string): Promise<{ exists: boolean; nextDelayMs: number | null }> {
    const registration = await this.repository.findBySpace(space)
    if (!registration) return { exists: false, nextDelayMs: null }
    return {
      exists: true,
      nextDelayMs: registration.renewal ? registration.renewal.intervalSeconds * 1000 : null
    }
  }

  private async deliverAndPrune(
    registration: SpaceRegistration,
    signal: BlindPushSignal,
    alwaysSave: boolean
  ): Promise<{ delivered: number; pruned: number; outcomes: PushDeliveryOutcome[] }> {
    const outcomes = await this.dispatcher.dispatch(registration.listSubscriptions(), signal)
    let pruned = 0
    for (const outcome of outcomes) {
      if (outcome.gone && registration.removeSubscription(outcome.subscriptionId)) {
        pruned += 1
      }
    }
    if (alwaysSave || pruned > 0) {
      await this.repository.save(registration)
    }
    return {
      delivered: outcomes.filter((o) => o.delivered).length,
      pruned,
      outcomes
    }
  }

  private async requireManageAuth(space: string, manageToken: string) {
    const registration = await this.repository.findBySpace(space.trim())
    if (!registration || !registration.verifyManageToken(manageToken)) {
      throw new RelayError('Unauthorized space management token', 'UNAUTHORIZED', 403)
    }
    return registration
  }

  private async requireNotifyAuth(space: string, notifyToken: string) {
    const registration = await this.repository.findBySpace(space.trim())
    if (!registration || !registration.verifyNotifyToken(notifyToken)) {
      throw new RelayError('Unrecognized notification token', 'INVALID_TOKEN', 403)
    }
    return registration
  }

  private assertHttpUrl(raw: string, label: string) {
    assertSafeTargetUrl(raw, label, { allowInsecureTargets: this.allowInsecureTargets })
  }
}
