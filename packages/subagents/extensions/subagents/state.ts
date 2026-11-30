import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

// Keep native custom types stable so historical markers and receipts remain readable.
export const NOTICE_TYPE = "subagents.notice.v1";
export const NOTICE_BYTES = 4096;
export const NOTICES_PER_RUN = 16;
export const OUTSTANDING_NOTICES = 64;
export const REPORT_TYPE = "subagents.report.v1";
export const TERMINAL_TYPE = "subagents.terminal.v1";
export interface RoleSnapshot {
  name: string;
  displayName?: string;
  description: string;
  body: string;
  promptMode: "append" | "replace";
  source: string;
}
export interface SubagentRecord {
  id: string;
  parentId: string;
  role?: RoleSnapshot;
  name: string;
  cwd: string;
  projectTrusted: boolean;
  model: string;
  requestedThinking: ThinkingLevel;
  effectiveThinking: ThinkingLevel;
  sessionFile: string;
  sessionId: string;
  generation: number;
  currentRun?: string;
}
export type OutcomeStatus = "completed" | "error" | "aborted" | "interrupted";
export interface Outcome {
  status: OutcomeStatus;
  text: string;
  diagnostic?: string;
}
interface DeliveryRecord {
  id: string;
  agentId: string;
  parentId: string;
  /** Transferred only when the immediate parent is explicitly resumed. */
  receiverRunId: string | null;
  delivered: boolean;
  receiptEntryId?: string;
  processedBy?: { runId: string; assistantEntryId: string };
}
export interface NoticeRecord extends DeliveryRecord {
  readonly senderRunId: string;
  readonly toolCallId: string;
  readonly message: string;
}
export interface RunRecord extends DeliveryRecord {
  /** Run that initiated this work; immutable, null for a direct child of the main agent. */
  parentRunId: string | null;
  phase: "running" | "waiting" | "terminal";
  generation: number;
  prompt: string;
  boundary: string | null;
  startedAt: string;
  endedAt?: string;
  outcome?: Outcome;
}
export type MailItem = RunRecord | NoticeRecord;
export interface SubagentState {
  version: 4;
  /** Append order is acceptance order, independent of sender completion. */
  notices: NoticeRecord[];
  rootKey: string;
  subagents: Record<string, SubagentRecord>;
  runs: Record<string, RunRecord>;
}
export function mailItems(state: SubagentState): MailItem[] {
  // Stable sort preserves acceptance order within a run and places its report last.
  // A newer generation cannot jump an older generation's undelivered report.
  const generation = (item: MailItem) => "senderRunId" in item ? state.runs[item.senderRunId].generation : item.generation;
  return [...state.notices, ...Object.values(state.runs)].sort((a, b) => generation(a) - generation(b));
}
export function ready(item: MailItem): boolean { return "senderRunId" in item || !!item.outcome; }
/** An inbound receipt is not consumption. Outgoing notices are never sender obligations. */
export function obligations(state: SubagentState, runId: string): MailItem[] {
  return mailItems(state).filter(item => item.receiverRunId === runId && !item.processedBy);
}
export function validateNoticeMessage(message: unknown): asserts message is string {
  if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message) > NOTICE_BYTES) {
    throw new Error(`A parent notification must be nonempty and at most ${NOTICE_BYTES} UTF-8 bytes.`);
  }
}
export const NAME_LIMIT = 80;
export function validateName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !name.trim() || name.length > NAME_LIMIT || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new Error("Subagent name must be a readable task/topic on one line, 1-80 characters, without control characters; for example, 'Review authentication'.");
  }
}
export function subagentLabel(subagent: SubagentRecord): string {
  return `${subagent.name} (${subagent.id})`;
}
export function reportText(subagent: SubagentRecord, run: RunRecord): string {
  const outcome = run.outcome!;
  return [`Subagent ${subagent.name} - ${outcome.status}`,
    `agent_id: ${subagent.id}`, `run_id: ${run.id}`,
    ...(subagent.role ? [`Role: ${subagent.role.displayName ?? subagent.role.name}`] : []),
    ...(outcome.diagnostic ? [outcome.diagnostic] : []), "", outcome.text || "[No final assistant text in this run.]"].join("\n");
}
