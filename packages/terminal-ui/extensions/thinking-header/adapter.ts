import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { MouseRegion, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { ThinkingHeader } from "./header.ts";

export interface ActiveThinking {
	message: AssistantMessage;
	contentIndex: number;
}

// AssistantMessageComponent renderer internals; kept in this adapter.
interface AssistantInternals {
	lastMessage?: AssistantMessage;
	hiddenThinkingLabel: string;
	outputPad: number;
	contentContainer: { children: Component[] };
}
type ThinkingRegion = { child: Component };
const patchKey = Symbol.for("pi-terminal-ui.thinking-header.patch");

/** Keep a chronological suffix, reserving space for the newest heading first. */
function formatTrail(headings: string[], active: boolean, width: number, colors: Theme): string {
	const prefix = active ? "Thinking... " : "Thought: ";
	const available = Math.max(0, width - visibleWidth(prefix));
	const last = headings.length - 1;
	const latest = headings[last] ?? "";
	let older = "";
	if (last > 0 && visibleWidth(latest) <= available) {
		const separatorHead = " >";
		const separator = `${separatorHead} `;
		const omissionWidth = visibleWidth(`…${separatorHead}`);
		// Measure the separator's final space with the following heading so
		// combining characters see the same context as in the joined trail.
		let suffixWidth = visibleWidth(` ${latest}`);
		let start = suffixWidth + omissionWidth <= available ? last : undefined;
		for (let i = last - 1; i >= 0; i--) {
			const part = headings[i] + separatorHead;
			if (visibleWidth(part) + suffixWidth > available) break;
			if (i === 0) {
				start = 0; // The full trail fits without the omission marker.
				break;
			}
			suffixWidth += visibleWidth(` ${part}`);
			if (suffixWidth + omissionWidth <= available) start = i;
		}
		if (start !== undefined) {
			if (start > 0) older = `…${separator}`;
			if (start < last) older += headings.slice(start, last).join(separator) + separator;
		}
	}
	// Theme foreground helpers reset rather than restore enclosing colors.
	const foreground = active ? "thinkingText" : "dim";
	const label = colors.fg(foreground, prefix) + (older ? colors.fg("dim", older) : "") +
		colors.fg(foreground, truncateToWidth(latest, available, "…"));
	return truncateToWidth(label, width, "…");
}

export function installThinkingHeader(
	active: () => ActiveThinking | undefined,
	theme: () => Theme,
): () => void {
	const prototype = AssistantMessageComponent.prototype;
	const patches = prototype as unknown as { [patchKey]?: () => void };
	if (typeof prototype.render !== "function" || typeof prototype.updateContent !== "function") {
		throw new Error("Thinking header: unsupported Pi assistant renderer");
	}
	patches[patchKey]?.();
	const original = prototype.render;
	// Cache by view, source text and completion, not message identity (stream updates can clone it).
	const cache = new WeakMap<AssistantMessageComponent, { text: string; finished: boolean; headings: string[] }[]>();

	function render(this: AssistantMessageComponent, width: number): readonly string[] {
		const current = active();
		const view = this as unknown as AssistantInternals;
		if (!view.lastMessage || view.hiddenThinkingLabel !== "Thinking..." ||
			!Number.isInteger(view.outputPad) || view.outputPad < 0 ||
			!Array.isArray(view.contentContainer?.children)) return original.call(this, width);
		const activeIndex = current && current.message === view.lastMessage ? current.contentIndex : -1;

		// Core groups consecutive thinking blocks into one clickable region, skipping empty runs.
		const runs: { headings: string[]; active: boolean }[] = [];
		const content = view.lastMessage.content;
		const previous = cache.get(this) ?? [];
		const parsed: typeof previous = [];
		for (let i = 0; i < content.length; i++) {
			if (content[i].type !== "thinking") continue;
			const start = i;
			let visible = false;
			const headings: string[] = [];
			while (i < content.length && content[i].type === "thinking") {
				const text = (content[i] as { thinking: string }).thinking;
				visible ||= !!text.trim();
				const finished = i !== activeIndex;
				let entry = previous[i];
				if (!entry || entry.text !== text || entry.finished !== finished) {
					const parser = new ThinkingHeader();
					parser.push(text);
					if (finished) parser.finish();
					entry = { text, finished, headings: parser.headings };
				}
				parsed[i] = entry;
				headings.push(...entry.headings);
				i++;
			}
			if (visible) runs.push({ headings, active: activeIndex >= start && activeIndex < i });
			i--;
		}
		cache.set(this, parsed);
		const regions = view.contentContainer.children.filter(child => child instanceof MouseRegion) as unknown as ThinkingRegion[];
		// Fail closed if the host's layout changed; never rewrite Markdown (expanded thinking).
		if (regions.length !== runs.length) return original.call(this, width);

		const replaced: { region: ThinkingRegion; child: Component }[] = [];
		try {
			for (let i = 0; i < runs.length; i++) {
				const region = regions[i];
				const run = runs[i];
				if (!run.headings.length || !(region.child instanceof Text)) continue;
				const padding = Math.min(view.outputPad, Math.max(0, Math.floor((width - 1) / 2)));
				const colors = theme();
				const label = formatTrail(run.headings, run.active, Math.max(0, width - padding * 2), colors);
				replaced.push({ region, child: region.child });
				region.child = width > 0 ? new Text(colors.italic(label), padding, 0)
					: { render: () => [""], invalidate() {} };
			}
			// Leave spacing, mouse handlers, Markdown, and OSC 133 zones to the native renderer.
			return original.call(this, width);
		} finally {
			for (const { region, child } of replaced) region.child = child;
		}
	}

	const dispose = () => {
		if (prototype.render === render) prototype.render = original;
		if (patches[patchKey] === dispose) delete patches[patchKey];
	};
	prototype.render = render;
	patches[patchKey] = dispose;
	return dispose;
}
