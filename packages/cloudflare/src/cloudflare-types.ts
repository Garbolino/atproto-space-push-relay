export interface DurableObjectIdLike {
  toString(): string
}

export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike
  get(id: DurableObjectIdLike): DurableObjectStubLike
}

export interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>
  put<T = unknown>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  setAlarm?(scheduledTime: number | Date): Promise<void>
  deleteAlarm?(): Promise<void>
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike
}

export interface RelayWorkerEnv {
  PUBLIC_BASE_URL?: string
  ALLOWED_AUTHORITY_DIDS?: string
  VAPID_SUBJECT?: string
  VAPID_PUBLIC_KEY?: string
  VAPID_PRIVATE_KEY_JWK?: string
  /** ms a repoWrite waits for its writer's E2EE preview (0/unset = pure blind tickles). */
  PREVIEW_GRACE_MS?: string
  SPACE_RELAY: DurableObjectNamespaceLike
}
