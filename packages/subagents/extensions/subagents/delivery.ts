import { closeSync, fsyncSync, openSync, readFileSync } from "node:fs";
import type { CustomMessageEntryDraft, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { NOTICE_TYPE, REPORT_TYPE, mailItems, ready, reportText, type MailItem, type NoticeRecord } from "./state.ts";
import type { SubagentStore } from "./store.ts";

export interface ParentBinding {
  manager: ExtensionContext["sessionManager"];
  idle(): boolean;
  pending(): boolean;
  send(message: Omit<CustomMessageEntryDraft, "type">): void;
  error(error: unknown): void;
}
/** Pi may wrap a string in one text block; distinct blocks are not a single string. */
export function deliveryText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    return content[0].text;
  }
}
export function deliveryDraft(store: SubagentStore, item: MailItem): CustomMessageEntryDraft {
  if ("senderRunId" in item) return { type: "custom_message", customType: NOTICE_TYPE, display: true,
    content: [`Notification from subagent ${store.state.subagents[item.agentId].name} (not a final report)`,
      `agent_id: ${item.agentId}`, `run_id: ${item.senderRunId}`, `notice_id: ${item.id}`, "", item.message].join("\n"),
    details: { deliveryId: item.id, agentId: item.agentId, runId: item.senderRunId } };
  const run = item;
  return { type: "custom_message", customType: REPORT_TYPE, display: true,
    content: reportText(store.state.subagents[run.agentId], run),
    details: { deliveryId: run.id, agentId: run.agentId, runId: run.id, outcome: run.outcome?.status } };
}
function matchesNotice(store: SubagentStore, notice: NoticeRecord, entry: Pick<CustomMessageEntryDraft, "customType" | "content" | "details">): boolean {
  const details = entry.details as { deliveryId?: string; agentId?: string; runId?: string } | undefined;
  return entry.customType === NOTICE_TYPE && details?.deliveryId === notice.id && details.agentId === notice.agentId &&
    details.runId === notice.senderRunId && deliveryText(entry.content) === deliveryDraft(store, notice).content;
}
/** One immediate recipient's durable outbox and native delivery reservations. */
export class Mailbox {
  binding?: ParentBinding;
  private sent = new Set<string>();
  private drafted = new Set<string>();
  private idleRetry?: ReturnType<typeof setTimeout>;
  private compactionTransition = false;
  constructor(private store: SubagentStore, readonly ownerId: string, private fail: (error: unknown) => never,
    private flushReceipt: (fd: number) => void = fsyncSync, private changedState: () => void = () => {}) {}
  attach(binding: ParentBinding): void {
    if (this.binding && this.binding.manager !== binding.manager) throw new Error(`Subagent mailbox already has another live ${this.ownerId === this.store.rootKey ? "root " : ""}owner`);
    clearTimeout(this.idleRetry);
    this.idleRetry = undefined;
    this.binding = binding;
    this.reconcile();
    this.deliverIdle();
    if (this.compactionTransition) this.afterCompaction();
  }
  detach(): void {
    this.binding = undefined;
    clearTimeout(this.idleRetry);
    this.idleRetry = undefined;
  }
  pending(): MailItem[] {
    const state = this.store.state;
    const receiver = this.ownerId === this.store.rootKey ? null : state.subagents[this.ownerId]?.currentRun;
    const heads = new Set<string>();
    return mailItems(state).filter(item => {
      if (item.parentId !== this.ownerId || item.receiverRunId !== receiver || item.delivered || !ready(item)) return false;
      // A later native handler may remove just one draft. Offer at most the
      // oldest unreceipted item per child, even across explicit resumes.
      if (heads.has(item.agentId)) return false;
      heads.add(item.agentId);
      return !this.sent.has(item.id) && !this.drafted.has(item.id);
    });
  }
  reconcile(): void {
    const binding = this.binding;
    if (!binding) return;
    const unreceived = new Map(mailItems(this.store.state).filter(item => item.parentId === this.ownerId && ready(item) && !item.delivered).map(item => [item.id, item]));
    if (!unreceived.size) return;
    const candidates = new Map<string, MailItem>();
    for (const entry of binding.manager.getEntries()) {
      if (entry.type !== "custom_message") continue;
      const id = (entry.details as { deliveryId?: string } | undefined)?.deliveryId;
      // The visible ID in our own notice header can identify broken metadata.
      // Never use prose as proof of receipt or search other message types for IDs.
      const header = entry.customType === NOTICE_TYPE ? deliveryText(entry.content)?.split("\n\n", 1)[0] : undefined;
      const visibleId = header?.match(/^notice_id: (\S+)$/m)?.[1];
      const visible = visibleId && unreceived.get(visibleId);
      const item = visible && "senderRunId" in visible ? visible : id && unreceived.get(id);
      if (!item) continue;
      if ("senderRunId" in item) {
        if (!matchesNotice(this.store, item, entry)) {
          this.fail(new Error(`Conflicting native receipt for notice ${item.id} at ${entry.id}; delivery stopped`));
        }
      } else if (entry.customType !== REPORT_TYPE) continue; // Historical report text predates today's renderer.
      candidates.set(entry.id, item);
    }
    if (!candidates.size) return;
    const old = [...candidates.values()].map(item => ({ item, delivered: item.delivered, receiptEntryId: item.receiptEntryId }));
    try {
      const file = binding.manager.getSessionFile();
      if (!file) throw new Error("Receiver session has no file");
      const fd = openSync(file, "r");
      try {
        // Verify and flush disk receipts before acknowledging delivery; abandoned branches prove receipt, not consumption.
        const receipts = new Set<string>();
        for (const line of readFileSync(fd, "utf8").split("\n")) {
          if (!line.trim()) continue;
          const entry = JSON.parse(line);
          const item = candidates.get(entry.id);
          if (!item || entry.type !== "custom_message") continue;
          if ("senderRunId" in item) {
            if (!matchesNotice(this.store, item, entry)) {
              throw new Error(`Conflicting on-disk receipt for notice ${item.id} at ${entry.id}`);
            }
          } else if (entry.customType !== REPORT_TYPE || entry.details?.deliveryId !== item.id || JSON.stringify(entry.content) !== JSON.stringify((binding.manager.getEntry(entry.id) as CustomMessageEntryDraft).content)) continue;
          receipts.add(entry.id);
        }
        if ([...candidates.keys()].some(id => !receipts.has(id))) throw new Error("Native receiver append is missing on disk");
        this.flushReceipt(fd);
      } finally { closeSync(fd); }
      for (const [entryId, item] of candidates) { item.delivered = true; item.receiptEntryId = entryId; }
      this.store.save();
      this.changedState();
      for (const item of candidates.values()) { this.sent.delete(item.id); this.drafted.delete(item.id); }
    } catch (error) {
      for (const saved of old) { saved.item.delivered = saved.delivered; saved.item.receiptEntryId = saved.receiptEntryId; }
      this.fail(new Error(`Cannot establish durable ${this.ownerId === this.store.rootKey ? "root" : "parent"} receipt; reopen the main session for recovery: ${String(error)}`));
    }
  }
  drafts(): CustomMessageEntryDraft[] {
    this.reconcile();
    const pending = this.pending();
    for (const item of pending) this.drafted.add(item.id);
    return pending.map(item => deliveryDraft(this.store, item));
  }
  postCommit(): void {
    clearTimeout(this.idleRetry);
    this.idleRetry = undefined;
    this.compactionTransition = false;
    this.reconcile();
    this.drafted.clear();
    this.deliverIdle();
  }
  deliverIdle(): void {
    // A child continuation is owned/awaited by the coordinator, never an SDK deferred wake.
    if (this.ownerId !== this.store.rootKey) return;
    const binding = this.binding;
    if (!binding || !binding.idle() || this.sent.size) return;
    const item = this.pending()[0];
    if (!item) return;
    this.sent.add(item.id);
    try { const { type: _type, ...message } = deliveryDraft(this.store, item); binding.send(message); }
    catch (error) { this.fail(new Error(`Subagent message send failed; reopen the main session for recovery: ${String(error)}`)); }
  }
  afterCompaction(): void {
    this.compactionTransition = true;
    if (this.idleRetry || !this.binding || this.sent.size || !this.pending().length) return;
    const binding = this.binding;
    this.idleRetry = setTimeout(() => {
      this.idleRetry = undefined;
      if (this.binding !== binding) return;
      if (!binding.idle()) { this.afterCompaction(); return; }
      this.compactionTransition = false;
      try { this.postCommit(); } catch (error) { binding.error(error); }
    }, 10);
    this.idleRetry.unref();
  }
  changed(): void {
    this.reconcile();
    this.deliverIdle();
    if (this.compactionTransition) this.afterCompaction();
  }
}
