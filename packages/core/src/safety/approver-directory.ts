import type { HumanProfile } from './channels/types.js'

/**
 * The people who may answer approval requests, and what each one is allowed to approve.
 *
 * Core trusts this list, not the role or the name that arrives with an answer.
 */
export interface IApproverDirectory {
  /** The person registered under this id, or null when there is none. */
  find(id: string): HumanProfile | null | Promise<HumanProfile | null>
  /** Everybody who could be asked. */
  list(): HumanProfile[] | Promise<HumanProfile[]>
}

export class InMemoryApproverDirectory implements IApproverDirectory {
  private readonly people: Map<string, HumanProfile>

  constructor(people: HumanProfile[]) {
    this.people = new Map(people.map((person) => [person.id, person]))
  }

  find(id: string): HumanProfile | null {
    return this.people.get(id) ?? null
  }

  list(): HumanProfile[] {
    return [...this.people.values()]
  }
}
