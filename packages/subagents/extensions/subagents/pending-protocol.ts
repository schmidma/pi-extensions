// Optional structural protocol. Independently shipped producers carry their own copy.
// Discovery offers MUST be synchronous and faults MUST be data, not bus exceptions.
export const PENDING_DISCOVER = "pi.pending-work.discover";
export const PENDING_VERSION = 1;
export interface Completion {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}
export interface CleanupResult { status: "clean" | "unconfirmed"; diagnostic?: string }
export interface PendingLease {
  complete(message: Completion): "accepted" | "duplicate" | "closed";
  fail(diagnostic: string): void;
}
export interface PendingScope {
  register(work: { producer: string; key: string; label: string; cleanup(reason: string): Promise<CleanupResult> }): PendingLease;
  fail(diagnostic: string): void;
}
export interface PendingEndpoint {
  version: 1;
  acquireScope(): PendingScope;
  fail(diagnostic: string): void;
}
export interface Discovery { version: number; offer(value: unknown): void }
