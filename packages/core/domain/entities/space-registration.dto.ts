export type NewPushSubscriptionTarget =
  | {
      id?: string
      transport: 'webpush'
      endpoint: string
      keys?: {
        p256dh: string
        auth: string
      }
    }
  | {
      id?: string
      transport: 'unifiedpush'
      endpoint: string
    }
  | {
      id?: string
      transport: 'webhook'
      url: string
      secret?: string
    }

export type PushSubscriptionTarget =
  | {
      id: string
      transport: 'webpush'
      endpoint: string
      keys?: {
        p256dh: string
        auth: string
      }
      createdAt: string
    }
  | {
      id: string
      transport: 'unifiedpush'
      endpoint: string
      createdAt: string
    }
  | {
      id: string
      transport: 'webhook'
      url: string
      secret?: string
      createdAt: string
    }

export interface RenewalConfigDto {
  callbackUrl: string
  bearerToken?: string
  intervalSeconds: number
  lastRenewedAt?: string
}

export interface SpaceRegistrationDto {
  space: string
  notifyToken: string
  manageToken: string
  /**
   * Expiry times of writes already announced by a writer-published preview push. The PDS
   * repoWrite for such a write must not trigger a second (blind) push.
   */
  previewCredits?: string[]
  /** Fixed-window rate limit for writer-published previews (each one triggers a push). */
  previewWindow?: { startedAt: string; count: number }
  lastSpaceRev?: string
  confirmedAt?: string
  renewal?: RenewalConfigDto
  subscriptions: PushSubscriptionTarget[]
  createdAt: string
}

export type SpaceUpdateEvent =
  | {
      $type: 'com.atproto.space.defs#repoWrite'
      repo: string
      repoRev: string
      spaceRev: string
      prevSpaceRev?: string
    }
  | {
      $type: 'com.atproto.space.defs#repoRemoved'
      repo: string
      spaceRev: string
      prevSpaceRev?: string
    }
  | {
      $type: 'com.atproto.space.notifySpaceUpdate#registrationExpired'
      spaceRev: string
    }
  | {
      $type: 'com.atproto.space.notifySpaceUpdate#spaceDeleted'
    }

export interface BlindPushSignal {
  kind: 'repo_write' | 'repo_removed' | 'registration_expired' | 'space_deleted'
  space: string
  repo?: string
  spaceRev?: string
  receivedAt: string
  /** Opaque E2EE preview published by the writer; forwarded inside the push payload. */
  preview?: string
}
