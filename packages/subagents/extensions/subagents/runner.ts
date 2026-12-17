import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, type AgentSession, type ModelRuntime, type ExtensionAPI, type ExtensionError, type CustomMessageEntryDraft } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { EligibleModel } from "./configuration.ts";
import { childSettings } from "./child-settings.ts";
import { childProvider } from "./child-provider.ts";
import type { ParentBinding } from "./delivery.ts";
import { readChildEntries } from "./store.ts";
import { TERMINAL_TYPE, type RunRecord, type Outcome, type SubagentRecord } from "./state.ts";
import { AgentSessionSource, type TranscriptSource } from "./source.ts";
import { PendingWorkHost } from "./pending-work.ts";

export interface ChildHooks {
  register(pi: ExtensionAPI): void;
  beforeSettle(outcome: "completed" | "aborted" | "error"): CustomMessageEntryDraft[];
  postCommit(): void;
  prepare(messages: AgentMessage[]): { messages: AgentMessage[]; reports: { id: string; content: string }[] };
  processed(reportIds: string[], assistantEntryId: string): void;
  pendingChanged?(): void;
}
export interface ChildRuntime {
  readonly source: TranscriptSource;
  readonly idle: boolean;
  /** Last appended entry, independent of the active branch's leaf. */
  readonly boundary: string | null;
  readonly binding?: ParentBinding;
  readonly pending?: PendingWorkHost;
  readonly reusable?: boolean;
  run(run: RunRecord): Promise<Outcome>;
  continueCycle?(run: RunRecord, entries: CustomMessageEntryDraft[], guidance: string[]): Promise<Outcome>;
  steer(message: string): boolean | void;
  abort?(): void;
  marker(runId: string, outcome: Outcome): void;
  shutdown(): Promise<void>;
}
export interface ChildRuntimeFactory {
  readonly configurationKey?: object;
  readonly agentDir?: string;
  readonly models?: EligibleModel[];
  create(record: SubagentRecord, directory: string, resume: boolean, hooks?: ChildHooks): Promise<ChildRuntime>;
}
// Out-of-band identity survives Pi's context cloning without adding model prose.
// A transform that removes it cannot prove that this exact guidance was seen.
type GuidanceMessage = Extract<AgentMessage, { role: "user" }> & { __piSubagentsGuidanceId?: string };
function messageText(message: AgentMessage): string {
  if (!("content" in message)) return "";
  return typeof message.content === "string" ? message.content : message.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}
function completedText(messages: AgentMessage[]): string {
  const parts: { label: string; text: string }[] = [];
  let initialInput = true, assistantCount = 0;
  for (const message of messages) {
    if (message.role === "user") {
      if (initialInput) { initialInput = false; continue; }
      parts.push({ label: "User input / continuation", text: messageText(message) });
    } else if (message.role === "assistant" && ["stop", "toolUse"].includes(message.stopReason)) {
      const text = messageText(message);
      if (text) parts.push({ label: `Assistant message ${++assistantCount}`, text });
    }
  }
  if (!assistantCount) return "";
  if (parts.length === 1) return parts[0].text;
  return parts.map(part => `[${part.label}]\n${part.text}`).join("\n\n");
}
// Native defaults are selected by SettingsManager, not an execution allowlist.
export const CHILD_TOOLS = ["read", "bash", "edit", "write"];
export class NativeChildFactory implements ChildRuntimeFactory {
  constructor(readonly agentDir: string, private runtime: ModelRuntime, private model: (selection: string) => Model<any>, readonly models?: EligibleModel[]) {}
  get configurationKey(): object { return this.runtime; }
  async create(record: SubagentRecord, directory: string, resume: boolean, hooks?: ChildHooks): Promise<ChildRuntime> {
    let manager: SessionManager;
    if (resume) {
      readChildEntries(record);
      manager = SessionManager.open(record.sessionFile, directory, record.cwd);
    } else {
      manager = SessionManager.create(record.cwd, directory);
      // Persist the native header so preflight failures also have a native transcript.
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const fd = openSync(manager.getSessionFile()!, "wx", 0o600);
      try { writeFileSync(fd, `${JSON.stringify(manager.getHeader())}\n`); fsyncSync(fd); }
      finally { closeSync(fd); }
      manager = SessionManager.open(manager.getSessionFile()!, directory, record.cwd);
      record.sessionFile = manager.getSessionFile()!;
      record.sessionId = manager.getSessionId();
    }
    const settings = await childSettings(record.cwd, this.agentDir, record.projectTrusted);
    const provider = await childProvider(this.runtime, this.agentDir, this.model(record.model));
    let activity: "completed" | "aborted" | "error" = "completed";
    let runtime: NativeChildRuntime | undefined;
    const eventBus = createEventBus();
    const pending = new PendingWorkHost(eventBus, () => hooks?.pendingChanged?.(), () => runtime?.abort());
    const loader = new DefaultResourceLoader({
      cwd: record.cwd, agentDir: this.agentDir, settingsManager: settings, eventBus,
      extensionFactories: [pi => {
        pi.on("before_agent_start", event => {
          const instructions = `${record.role ? `${record.role.body}\n\n` : ""}You are a subagent. Return your full final report, question, or blocker as ordinary assistant prose to your immediate parent.`;
          if (record.role?.promptMode === "replace") event.systemPromptOptions.customPrompt = instructions;
          else event.systemPromptOptions.appendSystemPrompt += `\n\n${instructions}`;
        });
        hooks?.register(pi);
        pi.on("session_tree", () => pending.fail("Managed-child navigation is unsupported"));
        pi.on("session_shutdown", event => { if (event.reason !== "quit") pending.fail("Independent managed-child reload or session replacement is unsupported"); });
        pi.on("turn_end", (event, ctx) => {
          if (event.message.role !== "assistant" || !["stop", "toolUse"].includes(event.message.stopReason) || ctx.signal?.aborted) return;
          const entries = [...hooks?.beforeSettle("completed") ?? [], ...pending.drafts()];
          if (entries.length) return { entries: [...event.entries, ...entries], continue: true };
        });
        pi.on("agent_before_settle", event => {
          // Close BEFORE Pi's final queue check, not in notification-only
          // agent_settled (whose extension handlers can already be too late).
          runtime?.closeSteering();
          activity = event.outcome;
          const entries = [...hooks?.beforeSettle(event.outcome) ?? [], ...(event.outcome === "completed" ? pending.drafts() : [])];
          if (entries.length) return { entries: [...event.entries, ...entries], continue: true };
        });
        pi.on("turn_start", () => hooks?.postCommit());
        pi.on("agent_end", () => { hooks?.postCommit(); pending.postCommit(); });
      }],
    });
    await loader.reload();
    const { session, modelFallbackMessage } = await createAgentSession({ cwd: record.cwd, agentDir: this.agentDir,
      modelRuntime: provider.runtime, model: this.model(record.model), thinkingLevel: record.requestedThinking,
      scopedModels: this.models, settingsManager: settings, resourceLoader: loader, sessionManager: manager,
      excludeTools: ["ask_user_question"] });
    let shutdownErrors: unknown[] | undefined;
    let bindingStarted = false;
    const onError = (event: ExtensionError) => {
      const error = new Error(event.error);
      // Only the owned shutdown dispatch may continue past failed handlers.
      if (shutdownErrors && event.event === "session_shutdown") shutdownErrors.push(error);
      else throw error;
    };
    const emitShutdown = async (errors: unknown[]) => {
      // Setup may fail before bindExtensions installs the normal error callback.
      const unsubscribe = bindingStarted ? undefined : session.extensionRunner.onError(onError);
      shutdownErrors = errors;
      try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
      finally { shutdownErrors = undefined; unsubscribe?.(); }
    };
    try {
      if (modelFallbackMessage) throw new Error("Native child model selection changed unexpectedly");
      provider.restore(session); // Factory registrations have now been flushed.
      bindingStarted = true;
      await session.bindExtensions({ mode: "print", onError });
      provider.restore(session); // session_start may also register providers.
      record.effectiveThinking = session.thinkingLevel;
      pending.bind(session.sessionManager);
      runtime = new NativeChildRuntime(session, pending, () => activity, () => { activity = "completed"; }, emitShutdown, hooks, provider.check);
      return runtime;
    } catch (error) {
      const errors: unknown[] = [error];
      try { await pending.close(); } catch (error) { errors.push(error); }
      try { await emitShutdown(errors); } catch (error) { errors.push(error); }
      try { session.dispose(); } catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, `Child initialization failed: ${errors.map(String).join("; ")}`);
    }
  }
}
class NativeChildRuntime implements ChildRuntime {
  readonly source: AgentSessionSource;
  readonly binding: ParentBinding;
  private disposed = false;
  private prompting?: Promise<void>;
  private acceptingSteering = false;
  private guidance: { id: string; text: string; message?: GuidanceMessage; delivered: boolean }[] = [];
  constructor(private session: AgentSession, readonly pending: PendingWorkHost, private activity: () => "completed" | "aborted" | "error", private reset: () => void,
    private emitShutdown: (errors: unknown[]) => Promise<void>, hooks?: ChildHooks,
    checkModel: (model: Model<any> | undefined) => void = () => {}) {
    this.source = new AgentSessionSource(session);
    this.binding = { manager: session.sessionManager, idle: () => this.idle, pending: () => session.agent.hasQueuedMessages(),
      send: message => { void session.sendCustomMessage(message); }, error: error => { throw error; } };
    session.subscribe(event => {
      if (event.type === "agent_settled") this.closeSteering();
      else if (event.type === "turn_start") this.acceptingSteering = true;
      else if (event.type === "message_end" && event.message.role === "user") {
        // Session listeners run after extension replacement but BEFORE native
        // persistence. Bind a continuation's newly emitted prompt here, not by
        // matching old input in a later request (identical steers are valid).
        const message = event.message as GuidanceMessage;
        const item = this.guidance.find(item => !item.delivered && (message.__piSubagentsGuidanceId === item.id ||
          (!item.message && messageText(message) === item.text)));
        if (item) {
          message.__piSubagentsGuidanceId = item.id;
          item.message = message;
          item.delivered = true;
        }
      }
    });
    const prepare = session.agent.prepareRequest;
    let candidateReports: { id: string; content: string }[] = [];
    let requestedReports: string[] = [];
    let candidateWork: { id: string; content: string }[] = [];
    let requestedWork: string[] = [];
    let requestedGuidance: typeof this.guidance = [];
    session.agent.prepareRequest = async (request, signal) => {
      candidateReports = [];
      candidateWork = [];
      requestedReports = [];
      requestedWork = [];
      requestedGuidance = [];
      if (this.disposed) throw new Error("Child runtime shut down before request");
      // A custom-triggered run emits turn_start before persisting its starting
      // completion. Verify receipts here, after all request messages are committed.
      pending.postCommit();
      checkModel(session.model);
      checkModel(request.model);
      const prepared = await prepare?.(request, signal);
      checkModel(session.model);
      checkModel(prepared?.model ?? request.model);
      if (this.disposed) throw new Error("Child runtime shut down during request preparation");
      const context = prepared?.context ?? request.context;
      const restored = hooks?.prepare(context.messages) ?? { messages: context.messages, reports: [] };
      candidateReports = restored.reports;
      const work = pending.prepare(restored.messages);
      candidateWork = work.reports;
      return { ...prepared, context: { ...context, messages: work.messages } };
    };
    // Native context transforms follow prepareRequest. Verify full report content
    // at the public provider boundary rather than confusing projection with input.
    const stream = session.agent.streamFunction;
    session.agent.streamFunction = (model, context, options) => {
      // Compaction/summaries share this public function but have separate routing
      // IDs. Auxiliary extension model calls do not pass through it at all.
      if (options?.sessionId !== session.sessionId) return stream(model, context, options);
      requestedReports = [];
      requestedWork = [];
      requestedGuidance = [];
      checkModel(session.model);
      checkModel(model); // Context transforms run after prepareRequest.
      requestedReports = candidateReports.filter(report => context.messages.some(message => message.role === "user" &&
        (typeof message.content === "string" ? message.content === report.content : message.content.some(block => block.type === "text" && block.text === report.content))))
        .map(report => report.id);
      requestedWork = candidateWork.filter(work => context.messages.some(message => message.role === "user" &&
        (typeof message.content === "string" ? message.content === work.content : message.content.some(block => block.type === "text" && block.text === work.content)))).map(work => work.id);
      if (requestedWork.length !== candidateWork.length) throw new Error("Pending-work completion was removed before normalized provider-adapter input");
      // This proves normalized provider-adapter input, not raw HTTP inclusion or
      // comprehension. onPayload/before_provider_request remain trusted transforms.
      requestedGuidance = this.guidance.filter(item => item.delivered && context.messages.some(message =>
        message.role === "user" && (message as GuidanceMessage).__piSubagentsGuidanceId === item.id && messageText(message) === item.text));
      const onPayload = options.onPayload;
      return stream(model, context, { ...options, onPayload: async (...args) => {
        try {
          checkModel(session.model);
          const payload = await onPayload?.(...args);
          checkModel(session.model);
          return payload;
        } catch (error) { requestedReports = []; requestedWork = []; requestedGuidance = []; throw error; }
      } });
    };
    // AgentSession subscribes first and persists before this awaited Agent listener.
    // Session.subscribe/message_end itself runs BEFORE persistence, so is unsuitable.
    session.agent.subscribe(event => {
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const reports = requestedReports;
      const work = requestedWork;
      const guidance = requestedGuidance;
      requestedReports = [];
      requestedWork = [];
      requestedGuidance = [];
      if (!["stop", "toolUse"].includes(event.message.stopReason)) return;
      this.guidance = this.guidance.filter(item => !guidance.includes(item));
      if (!reports.length && !work.length) return;
      const entry = session.sessionManager.getBranch().find(entry => entry.type === "message" && entry.message === event.message);
      if (!entry) throw new Error("Successful assistant response has no persisted entry");
      if (reports.length) hooks?.processed(reports, entry.id);
      pending.processed(work, entry.id);
    });
  }
  get idle(): boolean { return this.session.isIdle && !this.prompting; }
  get reusable(): boolean { return !this.disposed && !this.pending.diagnostic; }
  get boundary(): string | null { return this.session.sessionManager.getEntries().at(-1)?.id ?? null; }
  run(run: RunRecord): Promise<Outcome> { return this.cycle(run, run.prompt); }
  continueCycle(run: RunRecord, entries: CustomMessageEntryDraft[], guidance: string[]): Promise<Outcome> {
    return this.cycle(run, guidance.length ? guidance.join("\n\n") : undefined, entries, guidance.length > 0);
  }
  private async cycle(run: RunRecord, prompt: string | undefined, drafts: CustomMessageEntryDraft[] = [], verifyInput = false): Promise<Outcome> {
    if (this.prompting) throw new Error("A native child cycle is already reserved");
    const boundary = this.boundary;
    if (this.disposed) return { status: "interrupted", text: "", diagnostic: "Child runtime is shut down." };
    this.pending.begin(run.id);
    this.reset();
    this.guidance = verifyInput && prompt !== undefined ? [{ id: randomUUID(), text: prompt, delivered: false }] : [];
    this.acceptingSteering = true;
    let failure: unknown;
    let recoveryFailure: { status: "error" | "aborted"; diagnostic: string } | undefined;
    let maintenanceDiagnostic: string | undefined;
    const unsubscribe = this.session.subscribe(event => {
      if (event.type === "compaction_end" && !event.result) {
        if (event.reason === "threshold" && !event.willRetry) maintenanceDiagnostic = event.errorMessage ?? "Threshold compaction cancelled";
        else recoveryFailure = { status: event.aborted ? "aborted" : "error", diagnostic: event.errorMessage ?? "Compaction recovery cancelled" };
      } else if (event.type === "auto_retry_end" && !event.success) {
        recoveryFailure = { status: this.disposed ? "aborted" : "error", diagnostic: event.finalError ?? "Automatic retry failed" };
      } else if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "stop") {
        recoveryFailure = undefined;
        maintenanceDiagnostic = undefined;
      }
    });
    this.prompting = (async () => {
      if (prompt === undefined && !drafts.length) throw new Error("No completion entries or guidance are available for native continuation.");
      for (const [index, { type: _type, ...message }] of drafts.entries()) {
        // Append the batch first; only its final completion starts and awaits a
        // native run when there is no real guidance to prompt with.
        await this.session.sendCustomMessage(message, { triggerTurn: prompt === undefined && index === drafts.length - 1 });
      }
      if (prompt !== undefined) await this.session.prompt(prompt, { expandPromptTemplates: false, source: "extension" });
    })();
    try { await this.prompting; }
    catch (error) { failure = error; }
    finally { unsubscribe(); this.prompting = undefined; this.acceptingSteering = false; }
    const entries = this.session.sessionManager.getEntries();
    const offset = boundary === null ? 0 : entries.findIndex(entry => entry.id === boundary) + 1;
    if (boundary !== null && offset === 0) return { status: "error", text: "", diagnostic: "Run boundary is missing from the native session." };
    const assistant = entries.slice(offset).flatMap(entry => entry.type === "message" ? [entry.message] : [])
      .reverse().find(message => message.role === "assistant");
    const incomplete = assistant && !["stop", "error", "aborted"].includes(assistant.stopReason);
    let status: Outcome["status"] = failure ? "error" : recoveryFailure?.status ?? (assistant?.stopReason === "error" ? "error" : assistant?.stopReason === "aborted" ? "aborted" : assistant?.stopReason === "stop" && maintenanceDiagnostic ? "completed" : this.activity());
    if ((incomplete && status !== "aborted") || (!assistant && status === "completed")) status = "error";
    const unprocessed = status === "completed" && this.guidance.length > 0;
    if (unprocessed) status = "error";
    // Read finalized history, not the compacted/edited model-context projection.
    // The append-history watermark survives waiting cycles and excludes prior
    // resumes even if their entries are after the active branch's leaf.
    const runOffset = run.boundary === null ? 0 : entries.findIndex(entry => entry.id === run.boundary) + 1;
    if (run.boundary !== null && runOffset === 0) return { status: "error", text: "", diagnostic: "Logical run boundary is missing from the native session." };
    return { status, text: status === "completed" ? completedText(entries.slice(runOffset).flatMap(entry => entry.type === "message" ? [entry.message] : [])) : "",
      diagnostic: failure ? String(failure) : recoveryFailure?.diagnostic ?? assistant?.errorMessage ??
        (unprocessed ? "Accepted guidance was not included in a successful assistant response; explicit resume is required." :
          incomplete ? `Incomplete terminal stop reason: ${assistant.stopReason}` : !assistant ? "No canonical assistant response in this run." : maintenanceDiagnostic) };
  }
  closeSteering(): void { this.acceptingSteering = false; }
  steer(text: string): boolean {
    if (this.disposed || !this.acceptingSteering) return false;
    const id = randomUUID();
    const message: GuidanceMessage = { role: "user", content: text, timestamp: Date.now(), __piSubagentsGuidanceId: id };
    this.guidance.push({ id, text, message, delivered: false });
    this.session.agent.steer(message);
    return true;
  }
  abort(): void {
    this.disposed = true;
    this.closeSteering();
    void this.pending.close(); // Closes registration synchronously; cleanup is awaited by finalization/shutdown.
    this.session.agent.abort();
  }
  marker(runId: string, outcome: Outcome): void {
    this.session.clearQueue();
    this.session.sessionManager.appendCustomEntry(TERMINAL_TYPE, { runId, outcome });
    const fd = openSync(this.session.sessionFile!, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  private shutdownPromise?: Promise<void>;
  shutdown(): Promise<void> { return this.shutdownPromise ??= this.close(); }
  private async close(): Promise<void> {
    const errors: unknown[] = [];
    // Every owned cleanup must run, even when an extension's error callback throws.
    // Await native work before disposal; a rejected abort is not proof of idleness.
    for (const cleanup of [
      () => this.abort(),
      () => this.session.abort(),
      () => this.prompting?.catch(() => undefined), // cycle() owns prompt failures.
      () => this.session.waitForIdle(),
      () => this.session.clearQueue(),
      async () => { const diagnostic = await this.pending.close(); if (diagnostic) throw new Error(diagnostic); },
      () => this.emitShutdown(errors),
      () => this.source.dispose(),
      () => this.session.dispose(),
    ]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, `Child shutdown failed: ${errors.map(String).join("; ")}`);
  }
}
