import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CustomMessageEntryDraft, EventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { PENDING_DISCOVER, PENDING_VERSION, type Completion, type Discovery, type PendingEndpoint, type PendingScope } from "./pending-protocol.ts";

interface Work {
  id: string;
  registration: Parameters<PendingScope["register"]>[0];
  state: "running" | "ready" | "delivered" | "processed";
  signature?: string;
  draft?: CustomMessageEntryDraft;
  drafted?: boolean;
}
interface RunScope { id: string; open: boolean; work: Map<string, Work>; fault?: string; cleanup?: Promise<string | undefined> }

/** Ephemeral obligations and resource ownership, never a persistent work scheduler. */
export class PendingWorkHost {
  private current?: RunScope;
  private closed = false;
  private fault?: string;
  private manager?: SessionManager;
  readonly endpoint: PendingEndpoint = {
    version: PENDING_VERSION,
    acquireScope: () => this.acquireScope(),
    fail: diagnostic => this.fail(diagnostic),
  };
  constructor(bus: EventBus, private changed: () => void, private failed: () => void, private cleanupMs = 6000) {
    // Installed before resource loading: file factories precede inline factories.
    bus.on(PENDING_DISCOVER, data => {
      const request = data as Discovery;
      if (typeof request?.offer !== "function") return;
      request.offer(request.version === PENDING_VERSION ? this.endpoint : {
        version: PENDING_VERSION, fault: "Unsupported pending-work protocol", fail: this.endpoint.fail,
      });
    });
  }
  bind(manager: SessionManager): void { this.manager = manager; }
  begin(id: string): void {
    if (this.closed || this.fault) throw new Error(this.diagnostic ?? "Pending-work host is closed");
    if (this.current?.id === id) {
      if (!this.current.open) throw new Error("Pending-work run is closed");
      return;
    }
    if (this.current?.open && this.current.work.size) throw new Error("Previous pending-work run has not been finalized");
    if (this.current) this.current.open = false;
    this.current = { id, open: true, work: new Map() };
  }
  get diagnostic(): string | undefined { return this.current?.fault ?? this.fault; }
  get pending(): boolean { return [...this.current?.work.values() ?? []].some(work => work.state !== "processed"); }
  get ready(): boolean { return [...this.current?.work.values() ?? []].some(work => work.state === "ready"); }
  get unprocessed(): boolean { return [...this.current?.work.values() ?? []].some(work => work.state === "delivered"); }
  private notify(): void { try { this.changed(); } catch (error) { this.fail(String(error)); } }
  fail(diagnostic: string): void {
    if (this.closed) return;
    const text = `Pending work failed: ${String(diagnostic).slice(0, 4096)}`;
    if (this.current?.open) { this.current.fault ??= text; this.current.open = false; }
    else this.fault ??= text;
    // Never throw into process callbacks or the event bus.
    try { this.failed(); } catch { /* The recorded fault is authoritative. */ }
    try { this.changed(); } catch { /* Coordinator also checks the fault at settlement. */ }
  }
  private acquireScope(): PendingScope {
    const run = this.current;
    if (this.closed || !run?.open || this.diagnostic) throw new Error(this.diagnostic ?? "No open pending-work run");
    const active = () => !this.closed && this.current === run && run.open;
    const fail = (diagnostic: string) => { if (active()) this.fail(diagnostic); };
    return {
      fail,
      register: registration => {
        if (!active()) throw new Error("Pending-work scope is closed or stale");
        if (!registration || !registration.producer || !registration.key || typeof registration.label !== "string" || typeof registration.cleanup !== "function") {
          fail("Invalid registration"); throw new Error("Invalid pending-work registration");
        }
        const key = JSON.stringify([registration.producer, registration.key]);
        if (run.work.has(key)) { fail("Duplicate registration"); throw new Error("Duplicate pending-work registration"); }
        const work: Work = { id: `pending-${randomUUID()}`, registration: { ...registration }, state: "running" };
        run.work.set(key, work);
        return {
          fail,
          complete: message => {
            if (!active()) return "closed";
            let signature: string;
            try {
              signature = JSON.stringify(message);
              if (!message || typeof message.content !== "string" || typeof message.customType !== "string" || typeof message.display !== "boolean" || Buffer.byteLength(message.content) > 64 * 1024 || Buffer.byteLength(signature) > 256 * 1024) throw new Error("Invalid or oversized completion");
            } catch (error) { fail(String(error)); throw error; }
            if (work.signature !== undefined) {
              if (work.signature === signature) return "duplicate";
              fail("Conflicting completion"); throw new Error("Conflicting pending-work completion");
            }
            work.signature = signature;
            const copy = JSON.parse(signature) as Completion;
            work.draft = { ...copy, type: "custom_message", content: `[Pending work completion ${work.id}]\n${copy.content}`,
              details: { ...(copy.details && typeof copy.details === "object" && !Array.isArray(copy.details) ? copy.details : { producerDetails: copy.details }), pendingWorkId: work.id } };
            work.state = "ready";
            this.notify();
            return "accepted";
          },
        };
      },
    };
  }
  private disk<T>(check: (entries: any[]) => T): T {
    const file = this.manager?.getSessionFile();
    if (!file) throw new Error("Pending-work receiver has no native transcript");
    const fd = openSync(file, "r");
    try {
      const value = check(readFileSync(fd, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)));
      fsyncSync(fd);
      return value;
    } finally { closeSync(fd); }
  }
  reconcile(): void {
    if (!this.current?.open) return;
    const entries = this.manager?.getEntries() ?? [];
    const received = [...this.current.work.values()].filter(work => work.state === "ready" && entries.some(entry =>
      entry.type === "custom_message" && (entry.details as { pendingWorkId?: string })?.pendingWorkId === work.id && entry.content === work.draft?.content));
    if (received.length) this.disk(disk => {
      for (const work of received) if (!disk.some(entry => entry.type === "custom_message" && entry.details?.pendingWorkId === work.id && entry.content === work.draft?.content)) throw new Error("Pending-work receipt is missing on disk");
    });
    for (const work of received) work.state = "delivered";
  }
  drafts(): CustomMessageEntryDraft[] {
    if (!this.current?.open || this.diagnostic) return [];
    this.reconcile();
    const ready = [...this.current.work.values()].filter(work => work.state === "ready" && !work.drafted);
    for (const work of ready) work.drafted = true;
    return ready.map(work => structuredClone(work.draft!));
  }
  postCommit(): void {
    this.reconcile();
    for (const work of this.current?.work.values() ?? []) {
      if (this.current?.open && work.drafted && work.state === "ready") throw new Error("Pending-work completion did not reach a verified native receipt");
      work.drafted = false;
    }
  }
  prepare(input: AgentMessage[]): { messages: AgentMessage[]; reports: { id: string; content: string }[] } {
    this.reconcile();
    const messages = [...input];
    const reports = [...this.current?.work.values() ?? []].filter(work => work.state === "delivered").map(work => {
      const { type: _type, ...draft } = work.draft!;
      if (!messages.some(message => message.role === "custom" && message.content === draft.content)) {
        messages.push({ ...draft, role: "custom", timestamp: Date.now() });
      }
      return { id: work.id, content: draft.content as string };
    });
    return { messages, reports };
  }
  processed(ids: string[], assistantEntryId: string): void {
    if (!ids.length) return;
    const work = [...this.current?.work.values() ?? []].filter(item => ids.includes(item.id));
    if (work.length !== ids.length || work.some(item => item.state !== "delivered")) throw new Error("Invalid pending-work processing acknowledgement");
    this.disk(entries => {
      if (!entries.some(entry => entry.id === assistantEntryId && entry.type === "message" && entry.message.role === "assistant" && ["stop", "toolUse"].includes(entry.message.stopReason))) throw new Error("Pending-work response is missing on disk");
    });
    for (const item of work) item.state = "processed";
  }
  finalize(reason: string): Promise<string | undefined> {
    const run = this.current;
    if (!run) return Promise.resolve(this.fault);
    run.open = false; // Close ownership before invoking arbitrary producer cleanup.
    return run.cleanup ??= (async () => {
      const errors = await Promise.all([...run.work.values()].map(async work => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            Promise.resolve().then(() => work.registration.cleanup(reason)),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Cleanup confirmation timed out")), this.cleanupMs); }),
          ]);
          if (result?.status !== "clean") return `${work.registration.label}: ${result?.diagnostic ?? "cleanup unconfirmed"}`;
        } catch (error) { return `${work.registration.label}: ${String(error)}`; }
        finally { clearTimeout(timer); }
      }));
      return errors.filter(Boolean).join("\n") || undefined;
    })();
  }
  close(): Promise<string | undefined> {
    this.closed = true;
    // Keep advertising the closed endpoint on this private bus. An unsupported
    // child reload must not rediscover 'no host' and expose standalone bash.
    return this.finalize("runtime shutdown");
  }
}
