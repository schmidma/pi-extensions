import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ThinkingHeader } from "./header.ts";

test("chronological headings survive arbitrary chunk boundaries without delta duplicates", () => {
	const source = "Reasoning prose.\n**First heading**\n## Second heading ###\r\n__Third heading__\n**unfinished";
	const parser = new ThinkingHeader();
	parser.push(source);
	const characterChunks = new ThinkingHeader();
	for (const char of source) {
		characterChunks.push(char);
		// Reading provisional state must not commit or duplicate it.
		characterChunks.headings;
	}
	expect(parser.headings).toEqual(["First heading", "Second heading", "Third heading"]);
	expect(characterChunks.headings).toEqual(parser.headings);
});

test("newline-free bold titles are provisional and roll back without polluting history", () => {
	const parser = new ThinkingHeader();
	parser.push("# Baseline\n");
	for (const char of "**Next title*") {
		parser.push(char);
		expect(parser.headings).toEqual(["Baseline"]);
	}
	parser.push("*");
	expect(parser.headings).toEqual(["Baseline", "Next title"]);
	parser.push(" is actually inline prose");
	expect(parser.headings).toEqual(["Baseline"]);
	parser.push("\n__Another title__");
	expect(parser.headings).toEqual(["Baseline", "Another title"]);
	parser.push("\n# Unfinished ATX");
	expect(parser.headings).toEqual(["Baseline", "Another title"]);
	parser.push("\n```md\n**Code title**");
	expect(parser.headings).toEqual(["Baseline", "Another title", "Unfinished ATX"]);
	parser.push("\n```\n**\u001b[31mSafe\u001b[0m title**");
	expect(parser.headings.at(-1)).toBe("Safe title");
	parser.push("x".repeat(5000));
	expect(parser.headings).toEqual(["Baseline", "Another title", "Unfinished ATX"]);
});

test("ignore prose/code and sanitize terminal controls without retaining unbounded lines", () => {
	const parser = new ThinkingHeader();
	parser.push("**Baseline**\n**Bold** in a paragraph\n    # Indented code\n####### Invalid\n");
	parser.push("```md\n# Code heading\n```\n~~~\n**More code**\n~~~\n");
	expect(parser.headings).toEqual(["Baseline"]);
	parser.push("# " + "x".repeat(5000));
	parser.push("\n# \u001b[31mSafe\u001b[0m \u001b]0;bad-title\u0007title\u0000\n");
	expect(parser.headings).toEqual(["Baseline", "Safe title"]);
});

test("EOF commits the pending heading once, respecting fences and line limits", () => {
	for (const [source, streaming, finished] of [
		["## Final title ###\r", [], ["Final title"]],
		["**Final title**", ["Final title"], ["Final title"]],
		["```md\n## In code", [], []],
		["## " + "x".repeat(5000), [], []],
	] as const) {
		const parser = new ThinkingHeader();
		parser.push(source);
		expect(parser.headings).toEqual(streaming);
		parser.finish();
		expect(parser.headings).toEqual(finished);
		parser.finish();
		expect(parser.headings).toEqual(finished);
	}
});

test("real Node host preserves trails, native expansion, width and lifecycle", () => {
	const result = spawnSync("node", [fileURLToPath(new URL("./host-check.mjs", import.meta.url))], {
		encoding: "utf8", timeout: 30_000,
	});
	if (result.status !== 0) throw new Error(`${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
	expect(result.stdout).toContain("Native Jiti host rendering, lifecycle, width, expansion and cleanup verified");
});
