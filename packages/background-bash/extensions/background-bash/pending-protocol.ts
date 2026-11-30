// Optional structural protocol. No runtime dependency on a pending-work host.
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
export type DiscoveryResult = { mode: "standalone" } | { mode: "managed"; endpoint: PendingEndpoint } | { mode: "fault"; diagnostic: string };
export function discoverPending(events: { emit(channel: string, data: unknown): void }): DiscoveryResult {
  const offers: unknown[] = [];
  let collecting = true;
  try { events.emit(PENDING_DISCOVER, { version: PENDING_VERSION, offer: (value: unknown) => { if (collecting) offers.push(value); } }); }
  catch (error) { offers.push({ fault: String(error) }); }
  collecting = false;
  if (!offers.length) return { mode: "standalone" };
  const endpoint = offers[0] as Partial<PendingEndpoint> | null;
  try {
    if (offers.length === 1 && endpoint?.version === PENDING_VERSION && !("fault" in Object(endpoint)) && typeof endpoint.acquireScope === "function" && typeof endpoint.fail === "function") {
      return { mode: "managed", endpoint: endpoint as PendingEndpoint };
    }
  } catch { /* A malformed offer must not throw out the bash override factory. */ }
  const diagnostic = "Background bash pending-work discovery failed: incompatible or multiple hosts. Restart with compatible extensions.";
  for (const value of offers) {
    try { const host = value as Partial<PendingEndpoint> | null; if (typeof host?.fail === "function") host.fail(diagnostic); } catch { /* Keep the installed tool fail-closed. */ }
  }
  return { mode: "fault", diagnostic };
}
