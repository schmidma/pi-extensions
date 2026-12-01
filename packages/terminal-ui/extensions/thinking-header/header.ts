import { sanitizeSingleLine } from "../shared/terminal-text.ts";

/** ATX headings need a newline or EOF; closed bold titles can also appear mid-stream. */
export class ThinkingHeader {
	private completed: string[] = [];
	private pending = "";
	private oversized = false;
	private fence: string | undefined;

	get headings(): string[] {
		// Codex can stream a whole summary as **Title** without a newline. Do not
		// wait for summary_part.done (which can arrive immediately before thinking_end).
		// This is provisional: subsequent inline prose restores the previous heading.
		const provisional = !this.fence && !this.oversized ? this.heading(this.pending, false) : undefined;
		return provisional ? [...this.completed, provisional] : [...this.completed];
	}

	push(delta: string): void {
		for (const part of delta.split(/(\n)/)) {
			if (part !== "\n") {
				// Keep arbitrarily long reasoning lines out of the UI's retained state.
				if (!this.oversized) {
					this.pending += part;
					if (this.pending.length > 4096) {
						this.pending = "";
						this.oversized = true;
					}
				}
				continue;
			}
			this.endLine();
		}
	}

	/** End this block by consuming its pending line exactly once. */
	finish(): void {
		this.endLine();
	}

	private endLine(): void {
		if (!this.oversized) this.line(this.pending.replace(/\r$/, ""));
		this.pending = "";
		this.oversized = false;
	}

	private line(line: string): void {
		const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (this.fence) {
			if (fence?.[0] === this.fence[0] && fence.length >= this.fence.length &&
				line.trim() === fence) this.fence = undefined;
			return;
		}
		if (fence) {
			this.fence = fence;
			return;
		}
		const heading = this.heading(line, true);
		if (heading) this.completed.push(heading);
	}

	private heading(line: string, allowAtx: boolean): string | undefined {
		const heading = (allowAtx ? /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/.exec(line)?.[1]?.replace(/[ \t]+#+[ \t]*$/, "") : undefined)
			?? /^ {0,3}\*\*([^*]+)\*\*[ \t]*$/.exec(line)?.[1]
			?? /^ {0,3}__([^_]+)__[ \t]*$/.exec(line)?.[1];
		return heading ? sanitizeSingleLine(heading) || undefined : undefined;
	}
}
