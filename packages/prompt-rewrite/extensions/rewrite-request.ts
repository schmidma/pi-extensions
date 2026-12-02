import type { UserMessage } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadModelConfig } from "./model-config.ts";

export type RewriteResult =
	| { status: "success"; text: string }
	| { status: "cancelled" }
	| { status: "error"; message: string };

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function cancelled(signal: AbortSignal, error: unknown): boolean {
	return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

const MAX_HISTORY_LENGTH = 6_000;

function truncatedExcerpt(role: "user" | "assistant", text: string, budget: number): string | undefined {
	const marker = " [truncated]";
	let remaining = budget - JSON.stringify({ role, text: marker }).length;
	let end = 0;
	// Iterate whole code points and count their JSON-escaped length without the quotes.
	for (const char of text) {
		remaining -= JSON.stringify(char).length - 2;
		if (remaining < 0) break;
		end += char.length;
	}
	return end ? JSON.stringify({ role, text: text.slice(0, end) + marker }) : undefined;
}

function recentConversation(entries: readonly SessionEntry[]): string | undefined {
	const excerpts: string[] = [];
	const edited = new Set<string>();
	let hasReply = false;
	let remaining = MAX_HISTORY_LENGTH - 2; // JSON array brackets

	// Walk newest first so the budget favors recent text and tool-heavy turns
	// contribute only their latest conversational reply.
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "context_edit") {
			edited.add(entry.targetId);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			hasReply = false;
		} else if (message.role !== "assistant" || hasReply || message.stopReason === "error" || message.stopReason === "aborted") {
			continue;
		}
		// Neither omitted originals nor extension-authored replacements are dialogue.
		if (edited.has(entry.id)) continue;
		const { role, content } = message;
		// Older or imported session entries may not have valid content.
		if (typeof content !== "string" && !Array.isArray(content)) continue;
		const parts = typeof content === "string" ? [content] :
			content.flatMap((block) => block.type === "text" ? [block.text] : []);
		// Pi embeds CLI file attachments and expanded skills in ordinary text blocks.
		// Drop the entire block rather than risk forwarding part of an embedded file.
		const text = parts.filter((part) => !/<(?:file|skill) name=/.test(part)).join("\n").trim();
		if (!text) continue;
		if (excerpts.length) remaining--; // JSON array separator
		const excerpt = text.length <= remaining ? JSON.stringify({ role, text }) : undefined;
		if (!excerpt || excerpt.length > remaining) {
			const partial = truncatedExcerpt(role, text, remaining);
			if (partial) excerpts.push(partial);
			break;
		}
		excerpts.push(excerpt);
		remaining -= excerpt.length;
		if (role === "assistant") hasReply = true;
	}

	return excerpts.length ? `[${excerpts.reverse().join(",")}]` : undefined;
}

// Capture the current model and conversation once per shortcut invocation.
export function prepareRewrite(ctx: ExtensionContext, configPath: string, original: string, systemPrompt: string) {
	const current = ctx.model;
	const config = loadModelConfig(configPath);
	const override = config.provider !== undefined && config.model !== undefined;
	const distinct = override && current !== undefined &&
		(current.provider !== config.provider || current.id !== config.model);
	const fallback = config.fallbackToCurrentModel === true && distinct;
	const configured = override ? ctx.modelRegistry.find(config.provider!, config.model!) : current;
	const initial = configured ?? (fallback ? current : undefined);
	if (!initial) {
		throw new Error(override ? `Configured rewrite model unavailable: ${config.provider}/${config.model}` : "No rewrite model available");
	}
	const background = recentConversation(ctx.sessionManager.buildContextEntries());
	const message: UserMessage = {
		role: "user",
		content: [{ type: "text", text: background
			? `Recent conversation (background only, JSON):\n${background}\n\nCurrent draft:\n${original}`
			: `Current draft:\n${original}` }],
		timestamp: Date.now(),
	};
	return {
		model: initial,
		async run(signal: AbortSignal): Promise<RewriteResult> {
			const request = async (model: typeof initial): Promise<RewriteResult> => {
				if (signal.aborted) return { status: "cancelled" };
				const response = await ctx.modelRegistry.streamSimple(
					model,
					{ systemPrompt, messages: [message] },
					{ reasoning: "low", signal },
				).result();
				if (signal.aborted || response.stopReason === "aborted") return { status: "cancelled" };
				if (response.stopReason !== "stop") {
					throw new Error(`Model stopped before completing (${response.stopReason})`);
				}
				const text = response.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
				if (!text.trim()) throw new Error("Model returned an empty rewrite");
				return { status: "success", text };
			};
			try {
				return await request(initial);
			} catch (initialError) {
				if (cancelled(signal, initialError)) return { status: "cancelled" };
				// An unavailable override already selected current; do not retry it.
				if (!fallback || !configured || !current) {
					return { status: "error", message: errorMessage(initialError) };
				}
				try {
					return await request(current);
				} catch (fallbackError) {
					if (cancelled(signal, fallbackError)) return { status: "cancelled" };
					return { status: "error", message: `Configured model failed (${errorMessage(initialError)}); fallback failed (${errorMessage(fallbackError)})` };
				}
			}
		},
	};
}
