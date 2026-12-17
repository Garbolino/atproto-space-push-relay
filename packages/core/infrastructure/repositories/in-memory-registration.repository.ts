import { SpaceRegistration } from '../../domain/entities/space-registration.entity'
import type { SpaceRegistrationRepository } from '../../domain/ports/relay.ports'

export class InMemorySpaceRegistrationRepository implements SpaceRegistrationRepository {
  private readonly items = new Map<string, ReturnType<SpaceRegistration['toDto']>>()

  async findBySpace(space: string): Promise<SpaceRegistration | null> {
    const dto = this.items.get(space)
    return dto ? SpaceRegistration.fromDto(dto) : null
  }

  async save(registration: SpaceRegistration): Promise<void> {
    this.items.set(registration.space, registration.toDto())
  }

  async deleteBySpace(space: string): Promise<void> {
    this.items.delete(space)
  }
}
