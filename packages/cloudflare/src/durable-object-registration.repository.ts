import {
  SpaceRegistration,
  type SpaceRegistrationDto,
  type SpaceRegistrationRepository
} from 'atproto-space-push-relay'
import type { DurableObjectStorageLike } from './cloudflare-types'

const STORAGE_KEY = 'registration'

export class DurableObjectRegistrationRepository implements SpaceRegistrationRepository {
  constructor(private readonly storage: DurableObjectStorageLike) {}

  async findBySpace(space: string): Promise<SpaceRegistration | null> {
    const dto = await this.storage.get<SpaceRegistrationDto>(STORAGE_KEY)
    if (!dto || dto.space !== space) return null
    return SpaceRegistration.fromDto(dto)
  }

  async save(registration: SpaceRegistration): Promise<void> {
    await this.storage.put(STORAGE_KEY, registration.toDto())
  }

  async deleteBySpace(_space: string): Promise<void> {
    await this.storage.delete(STORAGE_KEY)
  }
}
