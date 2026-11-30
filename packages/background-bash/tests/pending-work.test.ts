import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { PendingWorkHost } from "../../subagents/extensions/subagents/pending-work.ts";
import { discoverPending, PENDING_DISCOVER, type PendingScope } from "../extensions/background-bash/pending-protocol.ts";
import backgroundBash from "../extensions/background-bash/index.ts";
import { Runtime, type StartOptions } from "../extensions/background-bash/runtime.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture(cleanupMs = 50) {
  const directory = mkdtempSync("/var/tmp/pi-pending-pair-");
  const bus = createEventBus();
  const host = new PendingWorkHost(bus, () => {}, () => {}, cleanupMs);
  const manager = SessionManager.create(directory, directory);
  manager.appendMessage({ role: "user", content: "owner", timestamp: 1 });
  host.bind(manager); host.begin("run-one");
  const runtime = new Runtime(`${directory}/logs`, undefined, 50);
  let notifications = 0;
  runtime.bind({ persist() {}, notify() { notifications++; } });
  cleanups.push(async () => { await host.close(); await runtime.shutdown(); rmSync(directory, { recursive: true, force: true }); });
  return { bus, host, manager, runtime, notifications: () => notifications };
}
function processReady(f: ReturnType<typeof fixture>) {
  for (const draft of f.host.drafts()) f.manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
  f.host.postCommit();
  const input = f.host.prepare([]); // Simulates a compacted projection, not receipt loss.
  expect(input.messages.length).toBeGreaterThan(0);
  const response = f.manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "processed" }],
    api: "test", provider: "test", model: "test", stopReason: "stop", timestamp: 2,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  f.host.processed(input.reports.map(report => report.id), response);
}
for (const route of ["explicit", "automatic", "manual", "waitFor"] as const) for (const reject of [false, true]) {
  test(`actual pair registers before ${route} acknowledgement; rejection=${reject}`, async () => {
    const f = fixture();
    const discovered = discoverPending(f.bus);
    expect(discovered.mode).toBe("managed");
    if (discovered.mode !== "managed") throw new Error("Missing host");
    const original = discovered.endpoint.acquireScope();
    const order: string[] = [];
    const scope: PendingScope = { fail: original.fail, register(work) {
      order.push("register");
      if (reject) throw new Error("registration rejected");
      return original.register(work);
    } };
    const options: StartOptions = { toolCallId: route, command: "printf READY; exec sleep .1", cwd: f.runtime.directory,
      shell: "/bin/bash", shellArgs: ["-c"], autoPromoteMs: 10,
      ...(route === "explicit" ? { background: true } : route === "waitFor" ? { waitFor: "READY" } : {}),
      managed: { scope, completion: snapshot => ({ customType: "pair", content: `${snapshot.status}: ${snapshot.output}`, display: true }) } };
    const job = f.runtime.start(options);
    if (route === "manual") job.promote();
    if (reject) {
      await expect(job.result).rejects.toThrow("registration rejected");
      expect(job.background).toBe(false);
      expect(job.probeGroup()).toBe(false);
      expect(f.host.diagnostic).toContain("registration rejected");
    } else {
      expect((await job.result).background).toBe(true); order.push("ack");
      expect(order).toEqual(["register", "ack"]);
      expect(f.host.pending).toBe(true);
      await job.done;
      expect(f.host.ready).toBe(true);
      expect(f.host.pending).toBe(true);
      processReady(f);
      expect(f.host.pending).toBe(false);
      expect(await f.host.finalize("completed")).toBeUndefined();
    }
    expect(f.notifications()).toBe(0);
  });
}

test("private discovery is optional, incompatible/multiple offers install a fail-closed bash override", async () => {
  const f = fixture();
  expect(discoverPending(createEventBus())).toEqual({ mode: "standalone" });
  for (const mode of ["incompatible", "multiple", "fault", "malformed"]) {
    const bus = createEventBus();
    let failures = 0;
    const offer: any = { ...f.host.endpoint, fail() { failures++; } };
    if (mode === "incompatible") offer.version = 99;
    if (mode === "fault") offer.fault = "Host unavailable";
    if (mode === "malformed") Object.defineProperty(offer, "version", { get() { throw new Error("Malformed offer"); } });
    bus.on(PENDING_DISCOVER, (request: any) => request.offer(offer));
    if (mode === "multiple") bus.on(PENDING_DISCOVER, (request: any) => request.offer(f.host.endpoint));
    const tools = new Map<string, any>();
    backgroundBash({ events: bus, on() {}, registerTool(tool: any) { tools.set(tool.name, tool); }, registerShortcut() {}, registerCommand() {}, registerMessageRenderer() {} } as any);
    expect(tools.has("bash")).toBe(true);
    await expect(tools.get("bash").execute("blocked", { command: "touch must-not-spawn" })).rejects.toThrow("discovery failed");
    expect(failures).toBe(1);
  }
});

test("leases keep cleanup after processing, close before finalization, and reject conflicting completions", async () => {
  const f = fixture();
  const scope = f.host.endpoint.acquireScope();
  let cleaned = 0;
  let release!: () => void;
  const lease = scope.register({ producer: "test", key: "one", label: "resource", cleanup: async () => {
    cleaned++; await new Promise<void>(resolve => { release = resolve; }); return { status: "clean" };
  } });
  const message = { customType: "pair", content: "full completion", display: true };
  expect(lease.complete(message)).toBe("accepted");
  expect(lease.complete(message)).toBe("duplicate");
  processReady(f);
  expect(cleaned).toBe(0);
  const finalizing = f.host.finalize("completed");
  expect(f.host.finalize("completed")).toBe(finalizing);
  expect(lease.complete(message)).toBe("closed");
  expect(() => scope.register({ producer: "test", key: "late", label: "late", cleanup: async () => ({ status: "clean" }) })).toThrow("stale");
  await Promise.resolve(); release();
  expect(await finalizing).toBeUndefined();
  expect(cleaned).toBe(1);
  f.host.begin("run-two");
  expect(() => scope.register({ producer: "test", key: "old", label: "old", cleanup: async () => ({ status: "clean" }) })).toThrow("stale");
  const next = f.host.endpoint.acquireScope().register({ producer: "test", key: "one", label: "next", cleanup: async () => ({ status: "clean" }) });
  next.complete(message);
  expect(() => next.complete({ ...message, content: "conflict" })).toThrow("Conflicting");
  expect(f.host.diagnostic).toContain("Conflicting");
});

test("consuming a shell result retains descendant-group cleanup until owner finalization", async () => {
  const f = fixture(1500);
  const job = f.runtime.start({ toolCallId: "descendants", command: "sleep 30 & echo $!", cwd: f.runtime.directory,
    shell: "/bin/bash", shellArgs: ["-c"], background: true,
    managed: { scope: f.host.endpoint.acquireScope(), completion: snapshot => ({ customType: "pair", content: snapshot.output, display: true }) } });
  const shellResult = await job.done;
  expect(job.probeGroup()).toBe(true);
  processReady(f);
  expect(job.probeGroup()).toBe(true);
  const diagnostic = await f.host.finalize("completed");
  // A zombie can briefly retain a pgid. In that case success must be withheld,
  // rather than claiming confirmed cleanup merely because the shell exited.
  if (job.probeGroup()) expect(diagnostic).toContain("cleanup");
  else expect(diagnostic).toBeUndefined();
  expect(["cleared", "leftover-stuck"]).toContain(job.killOutcome);
  expect(job.snapshot()).toEqual(shellResult);
  expect(f.notifications()).toBe(0);
});

test("closed hosts remain discoverable and malformed acquired scopes never fall back to standalone", async () => {
  const f = fixture();
  await f.host.close();
  expect(discoverPending(f.bus).mode).toBe("managed");
  const bus = createEventBus();
  let failed = false;
  bus.on(PENDING_DISCOVER, (request: any) => request.offer({ version: 1, acquireScope: () => undefined, fail() { failed = true; } }));
  const tools = new Map<string, any>();
  backgroundBash({ events: bus, on() {}, registerTool(tool: any) { tools.set(tool.name, tool); }, registerShortcut() {}, registerCommand() {}, registerMessageRenderer() {} } as any);
  await expect(tools.get("bash").execute("invalid-scope", { command: "must-not-spawn" })).rejects.toThrow("Invalid pending-work scope");
  expect(failed).toBe(true);
});

test("foreground-only work creates no obligation; cleanup failures and timeouts are explicit", async () => {
  const f = fixture();
  const scope = f.host.endpoint.acquireScope();
  const job = f.runtime.start({ toolCallId: "foreground", command: "true", cwd: f.runtime.directory, shell: "/bin/bash", shellArgs: ["-c"],
    managed: { scope, completion: () => { throw new Error("Foreground must not complete a lease"); } } });
  await job.done;
  expect(f.host.pending).toBe(false);
  scope.register({ producer: "test", key: "unconfirmed", label: "unconfirmed", cleanup: async () => ({ status: "unconfirmed", diagnostic: "group remains" }) });
  scope.register({ producer: "test", key: "hung", label: "hung", cleanup: () => new Promise(() => {}) });
  const diagnostic = await f.host.finalize("error");
  expect(diagnostic).toContain("group remains");
  expect(diagnostic).toContain("timed out");
  expect(f.notifications()).toBe(0);
});
