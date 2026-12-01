import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installThinkingHeader, type ActiveThinking } from "./adapter.ts";

export default function thinkingHeaderExtension(pi: ExtensionAPI): void {
	let dispose: (() => void) | undefined;
	let active: ActiveThinking | undefined;
	const clear = () => { active = undefined; };

	pi.on("session_start", (_event, ctx) => {
		clear();
		dispose?.();
		dispose = undefined;
		if (ctx.mode === "tui" && ctx.hasUI) {
			dispose = installThinkingHeader(() => active, () => ctx.ui.theme);
		}
	});
	pi.on("message_start", clear);
	pi.on("message_update", (event) => {
		if (!dispose || event.message.role !== "assistant") return;
		const update = event.assistantMessageEvent;
		if (update.type === "thinking_start" || update.type === "thinking_delta") {
			active = { message: event.message, contentIndex: update.contentIndex };
		} else if (update.type === "thinking_end") {
			// The assistant can keep streaming text/tools after thinking has finished.
			clear();
		} else if (active) {
			active.message = event.message;
		}
	});
	pi.on("message_end", clear);
	pi.on("agent_end", clear);
	pi.on("session_tree", clear);
	pi.on("session_shutdown", () => {
		clear();
		dispose?.();
		dispose = undefined;
	});
}
