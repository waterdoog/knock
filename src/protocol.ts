/**
 * knock — an internal agent network.
 *
 * Everyone runs an agent on their own laptop that already knows their work.
 * knock lets one person's agent ask another's, without either of them handing
 * over access to everything.
 *
 * Three parts:
 *   hub    company infrastructure. Directory, grants, routing, audit.
 *   desk   a daemon on each laptop. Holds that person's files and answers.
 *   knock  the CLI people actually type into.
 *
 * The hub decides whether Alice may knock on Dana at all. Dana's desk decides
 * what the resulting turn may read. Both decisions are SharedOS; neither trusts
 * the other's answer.
 */

export type PersonId = string;

export interface Person {
  readonly id: PersonId;
  readonly handle: string;
  readonly name: string;
  readonly team: string;
  /** What this person's desk is willing to be asked about, in their words. */
  readonly answers: string;
}

/** A desk that has registered and is holding the door open. */
export interface Presence {
  readonly person: PersonId;
  readonly reachable: boolean;
  readonly lastSeen: string;
}

export interface KnockRequest {
  readonly id: string;
  readonly from: PersonId;
  readonly to: PersonId;
  readonly question: string;
  /** Why, in the asker's words. Becomes the grant purpose, so it is not decoration. */
  readonly purpose: string;
  readonly askedAt: string;
}

export type KnockOutcome =
  | { readonly status: "answered"; readonly answer: string; readonly readFiles: readonly string[] }
  | { readonly status: "refused"; readonly reason: string; readonly requestId?: string }
  | { readonly status: "waiting"; readonly deliverWhenBack: true }
  | { readonly status: "failed"; readonly reason: string };

/** What a desk sends back. The read list is the receipt, not a courtesy. */
export interface DeskAnswer {
  readonly knockId: string;
  readonly status: "answered" | "refused" | "failed";
  readonly answer?: string;
  readonly readFiles?: readonly string[];
  readonly reason?: string;
}

/** Alice's agent was refused, so it asks for what it needed. Dana decides. */
export interface AccessRequest {
  readonly id: string;
  readonly from: PersonId;
  readonly to: PersonId;
  readonly path: readonly string[];
  readonly actions: readonly string[];
  readonly purpose: string;
  readonly because: string;
  readonly requestedAt: string;
  readonly state: "pending" | "approved" | "declined";
}

export interface GrantSummary {
  readonly id: string;
  readonly to: PersonId;
  readonly path: readonly string[];
  readonly actions: readonly string[];
  readonly purpose: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}
