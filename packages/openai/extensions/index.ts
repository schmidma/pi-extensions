import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createUsageClient } from "./usage-client.ts";
import { registerUsageCommand } from "./usage.ts";

type FastMode = "on" | "off" | "auto";
const MIN_RESETS = 2;
const STATUS_KEY = "openai-fast-mode";

function loadMode(path: string): FastMode {
	try {
		const config = JSON.parse(readFileSync(path, "utf8"));
		if (config.mode === "auto" || config.mode === "on" || config.mode === "off")
			return config.mode;
		// Preserve the original boolean setting until the next /fast change.
		if (config.enabled === true) return "on";
	} catch {
		// A missing or unreadable configuration never opts into priority.
	}
	return "off";
}

function isCodex({ model }: ExtensionContext): boolean {
	return (
		model?.provider === "openai-codex" && model.api === "openai-codex-responses"
	);
}

export default function (pi: ExtensionAPI) {
	const configPath = join(getAgentDir(), "openai-fast-mode.json");
	let mode = loadMode(configPath);
	let usage = createUsageClient();

	function active(ctx: ExtensionContext): boolean {
		if (isCodex(ctx)) {
			return (
				mode === "on" ||
				(mode === "auto" && (usage.snapshot?.resetCredits ?? 0) >= MIN_RESETS)
			);
		}
		const { model } = ctx;
		return (
			mode === "on" &&
			model?.provider === "openai" &&
			(model.api === "openai-responses" || model.api === "openai-completions")
		);
	}

	function updateStatus(ctx: ExtensionContext) {
		ctx.ui.setStatus(
			STATUS_KEY,
			active(ctx) ? ctx.ui.theme.fg("warning", "⚡ Fast") : undefined,
		);
	}

	function describe(ctx: ExtensionContext): string {
		if (mode === "off") return "Fast mode is off.";
		if (mode === "auto") {
			if (!isCodex(ctx))
				return "Fast mode: auto (inactive outside OpenAI Codex).";
			return `Fast mode: ${active(ctx) ? "on" : "off"} (auto). Banked resets: ${usage.snapshot?.resetCredits ?? "unknown"}. Requires at least ${MIN_RESETS}.`;
		}
		if (!active(ctx) || !ctx.model)
			return "Fast mode is on, but inactive for the current provider/API.";
		return `Fast mode requests priority for ${ctx.model.provider}/${ctx.model.id}.`;
	}

	async function readUsage(ctx: ExtensionContext, refresh: boolean) {
		const session = usage;
		try {
			return await session.read(ctx, refresh);
		} finally {
			if (session === usage) updateStatus(ctx);
		}
	}

	async function syncFastMode(ctx: ExtensionContext): Promise<boolean> {
		if (mode === "auto" && isCodex(ctx)) {
			try {
				const snapshot = await readUsage(ctx, false);
				// Another account or session may have replaced this lookup in flight.
				if (snapshot !== usage.snapshot) return false;
			} catch {
				// Never borrow a previous balance on failure. /usage reports the error.
				return false;
			}
		} else {
			updateStatus(ctx);
		}
		return active(ctx);
	}

	registerUsageCommand(pi, (ctx) => readUsage(ctx, true));

	pi.registerCommand("fast", {
		description:
			"OpenAI priority processing (auto, on, off, toggle, or status)",
		handler: async (args, ctx) => {
			const action = args.trim().toLowerCase() || "toggle";
			if (action !== "status") {
				let next: FastMode;
				if (action === "on" || action === "off" || action === "auto")
					next = action;
				else if (action === "toggle") {
					if (mode === "auto") await syncFastMode(ctx);
					next = mode === "on" || active(ctx) ? "off" : "on";
				} else {
					ctx.ui.notify("Usage: /fast [auto|on|off|toggle|status]", "warning");
					return;
				}
				try {
					writeFileSync(
						configPath,
						`${JSON.stringify({ mode: next }, null, 2)}\n`,
						"utf8",
					);
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					ctx.ui.notify(
						`Could not save fast-mode setting: ${message}`,
						"error",
					);
					return;
				}
				mode = next;
			}
			await syncFastMode(ctx);
			ctx.ui.notify(describe(ctx), "info");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		mode = loadMode(configPath);
		await syncFastMode(ctx);
	});
	pi.on("session_shutdown", () => {
		usage = createUsageClient();
	});
	pi.on("model_select", async (_event, ctx) => {
		await syncFastMode(ctx);
	});

	pi.on("before_provider_request", async (event, ctx) => {
		if (
			!event.payload ||
			typeof event.payload !== "object" ||
			Array.isArray(event.payload)
		)
			return;
		const priority = mode === "auto" ? await syncFastMode(ctx) : active(ctx);
		if (priority) return { ...event.payload, service_tier: "priority" };
	});
}
