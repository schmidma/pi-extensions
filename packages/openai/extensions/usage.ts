import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, Text } from "@earendil-works/pi-tui";
import {
	humanize,
	type UsageSnapshot,
	type UsageWindow,
} from "./usage-client.ts";

function formatPlan(plan: string | undefined): string {
	if (!plan) return "Unknown";
	const known: Record<string, string> = {
		prolite: "Pro Lite",
		self_serve_business_usage_based: "Business (usage based)",
		enterprise_cbp_usage_based: "Enterprise (usage based)",
	};
	return (
		known[plan.toLowerCase()] ??
		humanize(plan).replace(/\b\w/g, (letter) => letter.toUpperCase())
	);
}

function formatWindow(seconds: number | undefined, fallback: string): string {
	if (!seconds || seconds <= 0) return fallback;
	const rounded = Math.round(seconds);
	if (rounded === 86_400) return "Daily";
	if (rounded === 604_800) return "Weekly";
	if (rounded === 2_592_000) return "Monthly";
	if (rounded % 86_400 === 0) {
		const days = rounded / 86_400;
		return `${days} day${days === 1 ? "" : "s"}`;
	}
	if (rounded % 3_600 === 0) {
		const hours = rounded / 3_600;
		return `${hours} hour${hours === 1 ? "" : "s"}`;
	}
	if (rounded % 60 === 0) {
		const minutes = rounded / 60;
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	return `${rounded} seconds`;
}

function formatRelativeDuration(milliseconds: number): string {
	if (milliseconds <= 0) return "now";
	const totalMinutes = Math.max(1, Math.round(milliseconds / 60_000));
	const days = Math.floor(totalMinutes / 1_440);
	const hours = Math.floor((totalMinutes % 1_440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `${days}d${hours > 0 ? ` ${hours}h` : ""}`;
	if (hours > 0) return `${hours}h${minutes > 0 ? ` ${minutes}m` : ""}`;
	return `${minutes}m`;
}

function formatReset(window: UsageWindow, now: number): string | undefined {
	const resetMilliseconds =
		window.resetAt !== undefined
			? window.resetAt * 1_000
			: window.resetAfterSeconds !== undefined
				? now + window.resetAfterSeconds * 1_000
				: undefined;
	if (resetMilliseconds === undefined) return undefined;

	const absolute = new Intl.DateTimeFormat(undefined, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	}).format(new Date(resetMilliseconds));
	return `resets ${absolute} (in ${formatRelativeDuration(resetMilliseconds - now)})`;
}

function progressBar(usedPercent: number, width = 12): string {
	const used = Math.min(
		width,
		Math.max(0, Math.round((usedPercent / 100) * width)),
	);
	return "█".repeat(used) + "░".repeat(width - used);
}

function plainText(snapshot: UsageSnapshot, now = Date.now()): string {
	const lines = [`OpenAI Codex Usage — ${formatPlan(snapshot.plan)} plan`];
	if (snapshot.groups.length === 0)
		lines.push("No usage windows were reported.");

	for (const group of snapshot.groups) {
		lines.push(
			"",
			group.name +
				(group.limit.limitReached || group.limit.allowed === false
					? " — limit reached"
					: ""),
		);
		const windows = [
			[group.limit.primary, "Primary"],
			[group.limit.secondary, "Secondary"],
		] as const;
		for (const [window, fallback] of windows) {
			if (!window) continue;
			const left = Math.max(0, 100 - window.usedPercent);
			const reset = formatReset(window, now);
			lines.push(
				`  ${formatWindow(window.windowSeconds, fallback)}  ${progressBar(window.usedPercent)} ${window.usedPercent.toFixed(0)}% used · ${left.toFixed(0)}% left${reset ? ` · ${reset}` : ""}`,
			);
		}
	}

	if (snapshot.credits) {
		const credits = snapshot.credits.unlimited
			? "unlimited"
			: snapshot.credits.hasCredits
				? `balance ${snapshot.credits.balance ?? "available"}`
				: "none";
		lines.push("", `Credits: ${credits}`);
	}
	if (snapshot.resetCredits !== undefined) {
		lines.push(`Banked resets: ${snapshot.resetCredits}`);
	}
	if (snapshot.spendControlReached) lines.push("Spend control limit reached.");
	return lines.join("\n");
}

async function showUsage(
	snapshot: UsageSnapshot,
	ctx: ExtensionCommandContext,
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(plainText(snapshot), "info");
		return;
	}

	const now = Date.now();
	await ctx.ui.custom((_tui, theme, _keybindings, done) => {
		const container = new Container();
		const border = new DynamicBorder((text: string) =>
			theme.fg("accent", text),
		);
		container.addChild(border);
		container.addChild(
			new Text(theme.fg("accent", theme.bold("OpenAI Codex Usage")), 1, 0),
		);
		container.addChild(
			new Text(theme.fg("muted", `${formatPlan(snapshot.plan)} plan`), 1, 0),
		);

		if (snapshot.groups.length === 0) {
			container.addChild(
				new Text(theme.fg("dim", "No usage windows were reported."), 1, 1),
			);
		}

		for (const group of snapshot.groups) {
			const reached = group.limit.limitReached || group.limit.allowed === false;
			const heading = reached ? `${group.name} — limit reached` : group.name;
			container.addChild(
				new Text(
					theme.fg(reached ? "error" : "text", theme.bold(heading)),
					1,
					1,
				),
			);
			const windows = [
				[group.limit.primary, "Primary"],
				[group.limit.secondary, "Secondary"],
			] as const;
			for (const [window, fallback] of windows) {
				if (!window) continue;
				const used = window.usedPercent;
				const left = Math.max(0, 100 - used);
				const color: "accent" | "warning" | "error" =
					used >= 90 ? "error" : used >= 70 ? "warning" : "accent";
				const reset = formatReset(window, now);
				const line = [
					theme.fg("muted", formatWindow(window.windowSeconds, fallback)),
					theme.fg(color, progressBar(used)),
					theme.fg(color, `${used.toFixed(0)}% used`),
					theme.fg("text", `${left.toFixed(0)}% left`),
					reset ? theme.fg("dim", reset) : undefined,
				]
					.filter((part): part is string => part !== undefined)
					.join("  ·  ");
				container.addChild(new Text(line, 2, 0));
			}
		}

		const notes: string[] = [];
		if (snapshot.credits) {
			const credits = snapshot.credits.unlimited
				? "unlimited"
				: snapshot.credits.hasCredits
					? `balance ${snapshot.credits.balance ?? "available"}`
					: "none";
			notes.push(`Credits: ${credits}`);
		}
		if (snapshot.resetCredits !== undefined) {
			notes.push(`Banked resets: ${snapshot.resetCredits}`);
		}
		if (snapshot.spendControlReached)
			notes.push("Spend control limit reached.");
		if (notes.length > 0)
			container.addChild(new Text(theme.fg("muted", notes.join("\n")), 1, 1));

		container.addChild(
			new Text(theme.fg("dim", "Press Enter or Esc to close"), 1, 0),
		);
		container.addChild(border);
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				if (
					matchesKey(data, "enter") ||
					matchesKey(data, "escape") ||
					matchesKey(data, "ctrl+c")
				) {
					done(undefined);
				}
			},
		};
	});
}

export function registerUsageCommand(
	pi: ExtensionAPI,
	refreshUsage: (ctx: ExtensionCommandContext) => Promise<UsageSnapshot>,
) {
	pi.registerCommand("usage", {
		description: "Show current OpenAI Codex usage limits",
		handler: async (_args, ctx) => {
			ctx.ui.setStatus("codex-usage", "Fetching usage…");
			try {
				await showUsage(await refreshUsage(ctx), ctx);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Could not load usage: ${message}`, "error");
			} finally {
				ctx.ui.setStatus("codex-usage", undefined);
			}
		},
	});
}
