// Run in Node: Bun module mocks must not hide a duplicate Jiti/host class.
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findPiHost, resolveHostPackage } from "../../../../tests/pi-host.mjs";

const host = findPiHost("PI_SUBAGENTS_HOST");
const hostImport = name => import(pathToFileURL(resolveHostPackage(host, `@earendil-works/${name}`).entry));
const core = await hostImport("pi-coding-agent");
const tui = await hostImport("pi-tui");
const { Agent } = await hostImport("pi-agent-core");
const { processResponsesStream } = await import(pathToFileURL(`${resolveHostPackage(host, "@earendil-works/pi-ai").directory}/dist/api/openai-responses-shared.js`));
const loader = await import(pathToFileURL(`${host}/dist/core/extensions/loader.js`));
const themes = await import(pathToFileURL(`${host}/dist/modes/interactive/theme/theme.js`));
core.initTheme("dark");
const native = core.AssistantMessageComponent.prototype.render;
const extensionPath = fileURLToPath(new URL("./index.ts", import.meta.url));
const loaded = await loader.loadExtensions([extensionPath], process.cwd());
assert.deepEqual(loaded.errors, []);
const sessionManager = core.SessionManager.inMemory(process.cwd());
const runner = new core.ExtensionRunner(loaded.extensions, loaded.runtime, process.cwd(), sessionManager, {});
runner.onError(error => { throw new Error(JSON.stringify(error)); });
// Exercise real dispatch ordering without provider/network/runtime construction.
class HostSession extends core.AgentSession { _buildRuntime() {} }
const session = new HostSession({ agent: new Agent(), sessionManager, cwd: process.cwd(),
	settingsManager: core.SettingsManager.inMemory({ retry: { enabled: false } }), initialActiveToolNames: [] });
session._extensionRunner = runner;
const message = { role: "assistant", content: [{ type: "thinking", thinking: "" }],
	api: "openai-responses", provider: "openai", model: "test", timestamp: 1, stopReason: "stop",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
const thinking = text => ({ type: "thinking", thinking: text });
const view = new core.AssistantMessageComponent(undefined, true);
const history = new core.AssistantMessageComponent({ ...message, content: [thinking("## Earlier message")] }, true);
const text = (component, width = 80) => component.render(width).map(stripVTControlCharacters).join("\n");
let rendered;
session.subscribe(event => {
	if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
		view.updateContent(event.message, event.type !== "message_end");
		rendered = text(view);
	}
});
const update = (type, delta = "", contentIndex = 0, value = message) => session._handleAgentEvent({
	type: "message_update", message: { ...value }, assistantMessageEvent: { type, contentIndex, delta, partial: value },
});
const append = async delta => {
	message.content[0].thinking += delta;
	await update("thinking_delta", delta);
};
const emit = (type, fields = {}) => runner.emit({ type, ...fields });
try {
	assert.equal(core.AssistantMessageComponent.prototype.render, native);
	for (const mode of ["print", "json", "rpc"]) {
		runner.setUIContext({ theme: themes.theme }, mode);
		await emit("session_start");
		assert.equal(core.AssistantMessageComponent.prototype.render, native);
	}
	runner.setUIContext({ theme: themes.theme }, "tui");
	await emit("session_start");
	assert.notEqual(core.AssistantMessageComponent.prototype.render, native, "Jiti must patch the actual native host class");
	assert.match(text(history), /Thought: Earlier message/);
	const historyBefore = history.render(80);
	await session._handleAgentEvent({ type: "message_start", message });
	await update("thinking_start");
	await append("**Reading code**\n**Checking events**\n**Fixing parser**");
	assert.match(rendered, /Thinking\.\.\. Reading code > Checking events > Fixing parser/);
	assert.deepEqual(history.render(80), historyBefore, "another message keeps its own trail");
	assert.deepEqual(view.render(80).map(line => line.match(/\x1b\]133;[ABC]\x07/g)),
		native.call(view, 80).map(line => line.match(/\x1b\]133;[ABC]\x07/g)), "OSC zones stay native");
	assert.ok(view.render(80).join("").includes(themes.theme.fg("dim", "Reading code > Checking events > ")),
		"older headings are dimmed separately from the latest");
	assert.ok(view.render(80).join("").includes(themes.theme.fg("thinkingText", "Fixing parser")),
		"latest heading restores its own thinking foreground after dimmed history");
	assert.ok(history.render(80).join("").includes(themes.theme.fg("dim", "Earlier message")),
		"completed historical headings are dimmed");
	await update("thinking_end");
	for (const part of ["Thought: ", "Reading code > Checking events > ", "Fixing parser"]) {
		assert.ok(view.render(80).join("").includes(themes.theme.fg("dim", part)),
			"the entire completed trail is dimmed, including prefix and latest heading");
	}
	await update("thinking_start");
	assert.match(text(view, 50), /Thinking\.\.\. … > Checking events > Fixing parser/);
	assert.match(text(view, 35), /Thinking\.\.\. … > Fixing parser/);
	assert.match(text(view, 27), /Thinking\.\.\. Fixing parser/);
	assert.match(text(view, 24), /Thinking\.\.\. Fixing pa…/);
	const exactFit = new core.AssistantMessageComponent({ ...message,
		content: [thinking("## \u200b\n## é\n## 日本")] }, true);
	assert.equal(text(exactFit, 22).trim(), "Thought: \u200b > é > 日本", "the full trail can fit where a marker would not");
	assert.equal(text(exactFit, 21).trim(), "Thought: … > 日本");
	for (const padding of [0, 1, 3]) {
		view.setOutputPad(padding);
		for (const width of [1, 2, 5, 11, 20, 40, 80]) {
			const lines = view.render(width);
			assert.equal(lines.length, 2, "one spacer and one physical label line");
			assert.ok(lines.every(line => tui.visibleWidth(line) <= width), `width ${width}, padding ${padding}`);
		}
	}
	view.setOutputPad(1);
	await append(" is actually inline prose");
	assert.match(rendered, /Reading code > Checking events/);
	assert.doesNotMatch(rendered, /Fixing parser/);
	await append("\n## 新しい 👩‍💻 é " + "long ".repeat(40) + "\n");
	assert.match(rendered, /Thinking\.\.\. 新しい/);
	for (const width of [2, 12, 25, 50]) {
		assert.equal(view.render(width).length, 2);
		assert.ok(view.render(width).every(line => tui.visibleWidth(line) <= width));
	}

	// Both global expansion and the native clickable region remain native.
	view.setHideThinkingBlock(false);
	assert.deepEqual(view.render(80), native.call(view, 80));
	view.setHideThinkingBlock(true);
	const region = view.contentContainer.children.find(child => child instanceof tui.MouseRegion);
	assert.equal(region.handleMouse({ type: "click", button: "left", x: 1, y: 0 }).handled, true);
	assert.deepEqual(view.render(80), native.call(view, 80));
	view.setHideThinkingBlock(true);
	await append("## Final title");
	assert.match(rendered, /Thinking\.\.\. 新しい/);
	assert.doesNotMatch(rendered, /Final title/, "an active ATX heading still needs a line ending");
	await update("thinking_end"); // Same source text, now at EOF.
	assert.match(rendered, /Thought: … > Final title/);
	assert.equal(view.isStreaming, true, "thinking completion precedes assistant completion");
	await update("text_delta", "answer");
	assert.match(rendered, /Thought: … > Final title/);
	await session._handleAgentEvent({ type: "message_end", message });
	assert.match(rendered, /Thought: … > Final title/);

	// Distinct native runs retain independent trails; consecutive blocks share one.
	const multiple = { ...message, content: [
		thinking("**Old run**"), { type: "text", text: "answer" },
		thinking(""), thinking("## Current"), thinking("**Next**"),
		{ type: "text", text: "more" }, thinking("Reasoning without a title"),
	] };
	await update("thinking_start", "", 4, multiple);
	assert.match(rendered, /Thought: Old run/);
	assert.match(rendered, /Thinking\.\.\. Current > Next/);
	assert.equal((rendered.match(/Current/g) ?? []).length, 1);
	assert.equal((rendered.match(/Thinking\.\.\./g) ?? []).length, 2, "untitled section stays native");
	await update("thinking_end", "", 4, multiple);
	assert.match(rendered, /Thought: Current > Next/);
	view.setHideThinkingBlock(false);
	assert.deepEqual(view.render(80), native.call(view, 80));
	view.setHideThinkingBlock(true);

	// A closed bold title appears immediately, and a summary-part boundary
	// does not complete the thinking item.
	const chain = { ...message, api: "openai-codex-responses", provider: "openai-codex",
		model: "gpt-6-astra", content: [] };
	await session._handleAgentEvent({ type: "message_start", message: chain });
	let dispatch = Promise.resolve();
	const normalized = [];
	const stream = { push(event) {
		if (event.type !== "thinking_delta") normalized.push([event.type, event.contentIndex]);
		const snapshot = structuredClone(event);
		dispatch = dispatch.then(() => session._handleAgentEvent({ type: "message_update",
			message: snapshot.partial, assistantMessageEvent: snapshot }));
	} };
	const first = { id: "r1", type: "reasoning", summary: [{ type: "summary_text", text: "**First header**" }] };
	const second = { id: "r2", type: "reasoning", summary: [
		{ type: "summary_text", text: "**Next chain**" },
		{ type: "summary_text", text: "**Next summary**" },
	] };
	const fixtures = [
		[{ type: "response.output_item.added", output_index: 0, item: { ...first, summary: [] } }],
		[{ type: "response.reasoning_summary_text.delta", output_index: 0, delta: "**First header**" }, "Thinking... First header"],
		[{ type: "response.reasoning_summary_part.done", output_index: 0, summary_index: 0, part: first.summary[0] }, "Thinking... First header"],
		[{ type: "response.output_item.done", output_index: 0, item: first }, "Thought: First header"],
		[{ type: "response.output_item.added", output_index: 1, item: { ...second, summary: [] } }, "Thinking... First header"],
		[{ type: "response.reasoning_summary_text.delta", output_index: 1, delta: "**Next" }, "Thinking... First header"],
		[{ type: "response.reasoning_summary_text.delta", output_index: 1, delta: " chain**" }, "Thinking... First header > Next chain"],
		[{ type: "response.reasoning_summary_part.done", output_index: 1, summary_index: 0, part: second.summary[0] }, "Thinking... First header > Next chain"],
		[{ type: "response.reasoning_summary_text.delta", output_index: 1, delta: "**Next" }, "Thinking... First header > Next chain"],
		[{ type: "response.reasoning_summary_text.delta", output_index: 1, delta: " summary**" }, "Thinking... First header > Next chain > Next summary"],
		[{ type: "response.reasoning_summary_part.done", output_index: 1, summary_index: 1, part: second.summary[1] }, "Thinking... First header > Next chain > Next summary"],
		[{ type: "response.output_item.done", output_index: 1, item: second }, "Thought: First header > Next chain > Next summary"],
		[{ type: "response.completed", response: { status: "completed", output: [first, second] } }, "Thought: First header > Next chain > Next summary"],
	];
	async function* rawEvents() {
		for (const [event, expected] of fixtures) {
			yield event;
			await dispatch;
			if (expected === undefined) continue;
			assert.equal(text(view).trim(), expected, event.type);
			assert.equal(view.render(80).length, 2, "consecutive reasoning items share the native line");
			assert.deepEqual(history.render(80), historyBefore);
		}
	}
	await processResponsesStream(rawEvents(), chain, stream, { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
	assert.deepEqual(normalized, [["thinking_start", 0], ["thinking_end", 0], ["thinking_start", 1], ["thinking_end", 1]]);

	// Boundary cleanup drops active state, not the trail derived from each message.
	message.content = [thinking("**Retained**")];
	for (const boundary of ["message_end", "agent_end", "session_tree", "session_start"]) {
		await update("thinking_start");
		assert.match(text(view), /Thinking\.\.\. Retained/);
		if (boundary === "message_end") {
			await session._handleAgentEvent({ type: boundary, message: { ...message, stopReason: "aborted" } });
		} else await emit(boundary, { messages: [] });
		assert.match(text(view), /Thought: Retained/);
	}
	await update("thinking_start");
	await emit("session_shutdown");
	assert.equal(core.AssistantMessageComponent.prototype.render, native);
	assert.deepEqual(view.render(80), native.call(view, 80));
	await emit("session_shutdown");
	const reloaded = await loader.loadExtensions([extensionPath], process.cwd());
	assert.deepEqual(reloaded.errors, []);
	const next = new core.ExtensionRunner(reloaded.extensions, reloaded.runtime, process.cwd(), sessionManager, {});
	next.onError(error => { throw new Error(JSON.stringify(error)); });
	next.setUIContext({ theme: themes.theme }, "tui");
	try {
		await next.emit({ type: "session_start", reason: "reload" });
		assert.notEqual(core.AssistantMessageComponent.prototype.render, native);
		assert.match(text(view), /Thought: Retained/);
		const restored = new core.AssistantMessageComponent(structuredClone(chain), true);
		assert.match(text(restored), /Thought: First header > Next chain > Next summary/);
		await next.emit({ type: "message_update", message: view.lastMessage,
			assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: view.lastMessage } });
		assert.match(text(view), /Thinking\.\.\. Retained/);
	} finally {
		await next.emit({ type: "session_shutdown" });
	}
} finally {
	await emit("session_shutdown");
	session.dispose();
}
assert.equal(core.AssistantMessageComponent.prototype.render, native);
console.log("Native Jiti host rendering, lifecycle, width, expansion and cleanup verified");
