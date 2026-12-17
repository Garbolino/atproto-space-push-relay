import type { BlindPushSignal, PushSubscriptionTarget } from '../entities/space-registration.dto'
import type { SpaceRegistration } from '../entities/space-registration.entity'

export interface SpaceRegistrationRepository {
  findBySpace(space: string): Promise<SpaceRegistration | null>
  save(registration: SpaceRegistration): Promise<void>
  deleteBySpace(space: string): Promise<void>
}

export interface PushDeliveryOutcome {
  subscriptionId: string
  delivered: boolean
  gone?: boolean
  error?: string
}

export interface PushDispatcherPort {
  dispatch(
    targets: readonly PushSubscriptionTarget[],
    signal: BlindPushSignal
  ): Promise<PushDeliveryOutcome[]>
}

export interface SpaceRenewalPort {
  requestRenewal(space: string, notifyToken: string): Promise<void>
}
