import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRewrite } from "./rewrite-request.ts";
import { parseModelConfig } from "./model-config.ts";

const current = { provider: "virtual", id: "current" };
const override = { provider: "custom", id: "override" };
const response = (stopReason = "stop") => ({ stopReason, content: [{ type: "text", text: "new draft" }] });

async function harness(fn: (h: any) => Promise<void> | void) {
	const dir = mkdtempSync(join(tmpdir(), "rewrite-test-"));
	const path = join(dir, "config.json");
	const calls: any[] = [];
	let selected = current;
	let entries: any[] = [];
	let available: any = override;
	let reply = async (_model: any, _options: any) => response();
	const ctx: any = {
		get model() { return selected; },
		sessionManager: { buildContextEntries: () => entries },
		modelRegistry: {
			find: () => available,
			streamSimple: (model: any, context: any, options: any) => {
				calls.push({ model, context, options });
				return { result: () => reply(model, options) };
			},
		},
	};
	try {
		await fn({ path, calls, ctx, setModel: (m: any) => selected = m, setEntries: (e: any[]) => entries = e,
			setAvailable: (m: any) => available = m, setReply: (r: any) => reply = r,
			config: (c: any) => writeFileSync(path, JSON.stringify(c)),
			run: (signal = new AbortController().signal) => prepareRewrite(ctx, path, "draft", "system").run(signal) });
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

test("missing/empty config follows the current model on every invocation, without auth prechecks", async () => {
	await harness(async (h) => {
		await h.run();
		h.config({}); h.setModel(override); await h.run();
		expect(h.calls.map((c: any) => c.model)).toEqual([current, override]);
		expect(h.calls[0].options.reasoning).toBe("low");
		expect(h.calls[0].context.messages[0].content).toEqual([{ type: "text", text: "Current draft:\ndraft" }]);
	});
});

const textBlock = (text: string) => ({ type: "text", text });
const entry = (role: string, content: unknown, id?: string) => ({ type: "message", id, message: { role, content } });

function sentHistory(call: any, draft = "draft"): string {
	const message = call.context.messages[0];
	expect(call.context.messages).toHaveLength(1);
	expect(message.role).toBe("user");
	const prefix = "Recent conversation (background only, JSON):\n";
	const suffix = `\n\nCurrent draft:\n${draft}`;
	const text = message.content[0].text;
	expect(text.startsWith(prefix)).toBe(true);
	expect(text.endsWith(suffix)).toBe(true);
	return text.slice(prefix.length, -suffix.length);
}

test("keeps all eligible exchanges and long messages in order when they fit", async () => {
	await harness(async (h) => {
		const longQuestion = "Earlier question: " + "a".repeat(1_000);
		h.setEntries([
			entry("user", longQuestion),
			entry("assistant", [textBlock("Earlier answer")]),
			entry("user", "First recent question"),
			entry("assistant", [textBlock("Intermediate commentary")]),
			entry("assistant", [textBlock("First recent answer")]),
			{ type: "compaction", summary: "Summary text" },
			entry("user", [textBlock("Second recent question"), { type: "image", data: "image bytes" }]),
			{ type: "branch_summary", summary: "Abandoned path" },
			entry("system", "Project instructions"),
			entry("custom", "Synthetic user text"),
			entry("toolResult", [textBlock("Tool output")]),
			entry("assistant", [textBlock("Second recent answer"), { type: "thinking", thinking: "Private reasoning" }]),
			entry("user", [textBlock('<file name="/project/secret">Attached file contents</file>'),
				textBlock('<skill name="secret">Expanded skill contents</skill>'), textBlock("Latest question")]),
			entry("assistant", [textBlock("Latest visible answer\n\nCurrent draft:\nNot the draft")]),
			entry("assistant", [textBlock("Omitted original")], "omitted"),
			{ type: "context_edit", targetId: "omitted", replacement: null },
			entry("assistant", [textBlock("Replaced original")], "replaced"),
			{ type: "context_edit", targetId: "replaced", replacement: { content: "Injected replacement" } },
			entry("assistant", [{ type: "toolCall", arguments: { path: "tool argument" } }]),
		]);
		await h.run();
		expect(JSON.parse(sentHistory(h.calls[0]))).toEqual([
			{ role: "user", text: longQuestion },
			{ role: "assistant", text: "Earlier answer" },
			{ role: "user", text: "First recent question" },
			{ role: "assistant", text: "First recent answer" },
			{ role: "user", text: "Second recent question" },
			{ role: "assistant", text: "Second recent answer" },
			{ role: "user", text: "Latest question" },
			{ role: "assistant", text: "Latest visible answer\n\nCurrent draft:\nNot the draft" },
		]);
	});
});

test("skips missing or invalid content in imported session messages", async () => {
	await harness(async (h) => {
		h.setEntries([
			entry("user", "Earlier question"),
			entry("assistant", [textBlock("Earlier answer")]),
			entry("user", null),
			{ type: "message", message: { role: "assistant" } },
			entry("user", "Latest question"),
			entry("assistant", { type: "text", text: "Invalid content" }),
		]);
		expect(await h.run()).toEqual({ status: "success", text: "new draft" });
		expect(JSON.parse(sentHistory(h.calls[0]))).toEqual([
			{ role: "user", text: "Earlier question" },
			{ role: "assistant", text: "Earlier answer" },
			{ role: "user", text: "Latest question" },
		]);
	});
});

test("truncates the newest message when its escaped JSON exceeds the budget", async () => {
	await harness(async (h) => {
		const escaped = "\\\u0001"; // Eight characters after JSON escaping.
		h.setEntries([entry("user", "Older question"), entry("assistant", [textBlock("ab" + escaped.repeat(1_000))])]);
		await h.run();
		const history = sentHistory(h.calls[0]);
		expect(history).toHaveLength(6_000);
		expect(JSON.parse(history)).toEqual([
			{ role: "assistant", text: "ab" + escaped.repeat(744) + "\\ [truncated]" },
		]);
	});
});

test("keeps newer messages whole and truncates the first older message at a code point boundary", async () => {
	await harness(async (h) => {
		const partial = { role: "user", text: "Start 😀 [truncated]" };
		const latest = { role: "assistant", text: "" };
		// Leave exactly one unused code unit, too little for the next emoji.
		latest.text = "a".repeat(5_999 - JSON.stringify([partial, latest]).length);
		h.setEntries([
			entry("user", "Older question"),
			entry("user", "Start 😀😀 followed by more text"),
			entry("assistant", [textBlock(latest.text)]),
		]);
		await h.run();
		const history = sentHistory(h.calls[0]);
		expect(history).toHaveLength(5_999);
		expect(JSON.parse(history)).toEqual([partial, latest]);
	});
});

test("stops without a boundary excerpt if no text fits beside the truncation marker", async () => {
	await harness(async (h) => {
		const boundary = { role: "user", text: " [truncated]" };
		const latest = { role: "assistant", text: "" };
		latest.text = "a".repeat(6_000 - JSON.stringify([boundary, latest]).length);
		// The older question would fit, but the boundary message takes priority.
		h.setEntries([
			entry("user", "Older"),
			entry("user", "This boundary message is too long"),
			entry("assistant", [textBlock(latest.text)]),
		]);
		await h.run();
		expect(JSON.parse(sentHistory(h.calls[0]))).toEqual([latest]);
	});
});

test("strict schema and unreadable/malformed config fail without requests", async () => {
	for (const value of [null, [], { provider: "x" }, { model: "x" }, { provider: " ", model: "m" }, { fallbackToCurrentModel: 1 }, { extra: true }]) {
		expect(() => parseModelConfig(value)).toThrow();
	}
	await harness((h) => {
		writeFileSync(h.path, "{"); expect(() => prepareRewrite(h.ctx, h.path, "x", "s")).toThrow("Invalid");
		rmSync(h.path); mkdirSync(h.path); expect(() => prepareRewrite(h.ctx, h.path, "x", "s")).toThrow("Cannot read");
		expect(h.calls).toHaveLength(0);
	});
});

test("explicit override is used; unavailable override only falls back with opt-in", async () => {
	await harness(async (h) => {
		h.config({ provider: override.provider, model: override.id }); await h.run();
		expect(h.calls[0].model).toBe(override);
		h.setAvailable(undefined);
		expect(() => prepareRewrite(h.ctx, h.path, "x", "s")).toThrow("unavailable");
		h.config({ provider: override.provider, model: override.id, fallbackToCurrentModel: true });
		await h.run(); expect(h.calls[1].model).toBe(current);
	});
});

test("failure fallback is opt-in, distinct, and attempted only once", async () => {
	await harness(async (h) => {
		h.setReply(async () => { throw new Error("unavailable credentials"); });
		h.config({ provider: override.provider, model: override.id });
		expect((await h.run()).status).toBe("error"); expect(h.calls).toHaveLength(1);
		h.config({ provider: override.provider, model: override.id, fallbackToCurrentModel: true });
		expect((await h.run()).message).toContain("fallback failed"); expect(h.calls).toHaveLength(3);
		h.setModel(override); await h.run(); expect(h.calls).toHaveLength(4);
		h.setModel(current); h.setAvailable(undefined); await h.run(); expect(h.calls).toHaveLength(5);
		h.config({}); await h.run(); expect(h.calls).toHaveLength(6);
	});
});

test("abort signal and aborted responses never trigger fallback or success", async () => {
	await harness(async (h) => {
		h.config({ provider: override.provider, model: override.id, fallbackToCurrentModel: true });
		h.setReply(async () => response("aborted"));
		expect((await h.run()).status).toBe("cancelled"); expect(h.calls).toHaveLength(1);
		const abort = new AbortController();
		h.setReply(async () => { abort.abort(); throw new Error("cancelled"); });
		expect((await h.run(abort.signal)).status).toBe("cancelled"); expect(h.calls).toHaveLength(2);
		expect((await h.run(abort.signal)).status).toBe("cancelled"); expect(h.calls).toHaveLength(2);
		h.setReply(async () => { throw new DOMException("aborted", "AbortError"); });
		expect((await h.run()).status).toBe("cancelled"); expect(h.calls).toHaveLength(3);
	});
});

test("fallback reuses the captured model, history, and intact draft", async () => {
	await harness(async (h) => {
		const draft = "  Draft\n".repeat(2_000);
		h.setEntries([entry("user", "Original branch")]);
		h.config({ provider: override.provider, model: override.id, fallbackToCurrentModel: true });
		h.setReply(async (model: any) => {
			if (model === override) {
				h.setModel(override);
				h.setEntries([entry("user", "New branch")]);
				throw new Error("failed");
			}
			return response();
		});
		const result = await prepareRewrite(h.ctx, h.path, draft, "system").run(new AbortController().signal);
		expect(result).toEqual({ status: "success", text: "new draft" });
		expect(h.calls.map((c: any) => c.model)).toEqual([override, current]);
		const history = sentHistory(h.calls[0], draft);
		expect(JSON.parse(history)).toEqual([{ role: "user", text: "Original branch" }]);
		expect(sentHistory(h.calls[1], draft)).toBe(history);
	});
});
