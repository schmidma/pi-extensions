import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { renderStatusline } from "../../terminal-ui/extensions/minimal-statusline.ts";
import openai from "../extensions/index.ts";

const codex = { provider: "openai-codex", api: "openai-codex-responses" };
const originalDir = process.env.PI_CODING_AGENT_DIR;
let dir: string;
let restoreFetch: () => void;

afterEach(() => {
	restoreFetch();
	setSystemTime();
	if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalDir;
	rmSync(dir, { recursive: true, force: true });
});

function session(config: object) {
	dir = mkdtempSync(join(tmpdir(), "pi-fast-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	const account = {
		id: "first",
		resets: 2 as number | undefined,
		offline: false,
	};
	const requests = spyOn(globalThis, "fetch").mockImplementation(async () => {
		if (account.offline) throw new Error("offline");
		return Response.json({
			rate_limit_reset_credits: {
				available_count: account.resets,
				applicable_available_count: 0,
			},
		});
	});
	restoreFetch = () => requests.mockRestore();
	expect(getAgentDir()).toBe(dir);
	writeFileSync(join(dir, "openai-fast-mode.json"), JSON.stringify(config));
	const events: Record<string, Function> = {};
	const commands: Record<string, Function> = {};
	const statuses = new Map<string, string>();
	const notices: string[] = [];
	const ctx = {
		model: codex,
		modelRegistry: {
			async getProviderAuth() {
				const claims = {
					"https://api.openai.com/auth": { chatgpt_account_id: account.id },
				};
				const payload = Buffer.from(JSON.stringify(claims)).toString(
					"base64url",
				);
				return {
					auth: {
						apiKey: `test.${payload}.test`,
						baseUrl: "https://example.invalid",
					},
				};
			},
		},
		ui: {
			setStatus(key: string, value?: string) {
				if (value === undefined) statuses.delete(key);
				else statuses.set(key, value);
			},
			theme: { fg: (_: string, text: string) => text },
			notify: (text: string) => notices.push(text),
		},
	};
	openai({
		on: (name: string, handler: Function) => (events[name] = handler),
		registerCommand: (name: string, cmd: { handler: Function }) =>
			(commands[name] = cmd.handler),
	} as any);
	return {
		account,
		requests,
		notices,
		ctx,
		emit: (name: string) => events[name]({}, ctx),
		command: (name: string, args = "") => commands[name](args, ctx),
		request: () =>
			events.before_provider_request({ payload: { model: "test" } }, ctx),
		fastVisible: () =>
			renderStatusline(120, {
				modelId: "test",
				reasoning: false,
				thinkingLevel: undefined,
				cwd: dir,
				branch: null,
				pullRequest: undefined,
				extensionStatuses: statuses,
				piLensStatus: {
					diagnostics: new Map(),
					pendingPaths: new Set(),
					hasSnapshot: false,
					sequence: -1,
				},
				contextPercent: 0,
				sessionName: undefined,
			})
				.join("")
				.includes(" fast"),
	};
}

test("auto keeps the footer and request tier in sync across expiry and /usage", async () => {
	const s = session({ mode: "auto" });
	setSystemTime(1_800_000_000_000);
	await s.emit("session_start");
	expect(s.fastVisible()).toBe(true);
	s.account.resets = 1;
	expect(await s.request()).toEqual({
		model: "test",
		service_tier: "priority",
	});
	expect(s.requests).toHaveBeenCalledTimes(1);
	setSystemTime(Date.now() + 60_000);
	expect(await Promise.all([s.request(), s.request()])).toEqual([
		undefined,
		undefined,
	]);
	expect(s.requests).toHaveBeenCalledTimes(2);
	expect(s.fastVisible()).toBe(false);
	await s.command("fast", "status");
	expect(s.notices.at(-1)).toContain("Banked resets: 1");
	s.account.resets = 2;
	await s.command("usage");
	expect(s.fastVisible()).toBe(true);
	expect((await s.request()).service_tier).toBe("priority");
	expect(s.requests).toHaveBeenCalledTimes(3);
});

test("a changed account, missing count or failed refresh cannot retain priority", async () => {
	const s = session({ mode: "auto" });
	await s.emit("session_start");
	s.account.id = "second";
	s.account.resets = 0;
	expect(await s.request()).toBeUndefined();
	expect(s.fastVisible()).toBe(false);
	for (const failure of [{ resets: undefined }, { offline: true }]) {
		s.account.resets = 2;
		await s.command("usage");
		expect(s.fastVisible()).toBe(true);
		Object.assign(s.account, failure);
		await s.command("usage");
		expect(s.fastVisible()).toBe(false);
		expect(await s.request()).toBeUndefined();
		await s.command("fast", "status");
		expect(s.notices.at(-1)).toContain("unknown");
	}
});

test.each(["first", "second"])(
	"/usage for account %s supersedes an in-flight auto check",
	async (accountId) => {
		const s = session({ mode: "auto" });
		const first = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		s.requests.mockImplementationOnce(() => {
			started.resolve();
			return first.promise;
		});
		const pending = s.request();
		await started.promise;
		s.account.id = accountId;
		await s.command("usage");
		first.resolve(
			Response.json({ rate_limit_reset_credits: { available_count: 0 } }),
		);
		expect(await pending).toBeUndefined();
		expect(s.fastVisible()).toBe(true);
		expect((await s.request()).service_tier).toBe("priority");
	},
);

test.each(["success", "failure"])(
	"late authentication %s cannot replace a newer account",
	async (outcome) => {
		const s = session({ mode: "auto" });
		const registry = s.ctx.modelRegistry;
		const first = await registry.getProviderAuth();
		const delayed = Promise.withResolvers<typeof first>();
		spyOn(registry, "getProviderAuth").mockImplementationOnce(
			() => delayed.promise,
		);
		const pending = s.request();
		s.account.id = "second";
		await s.command("usage");
		if (outcome === "failure") delayed.reject(new Error("expired login"));
		else delayed.resolve(first);
		expect(await pending).toBeUndefined();
		expect(s.fastVisible()).toBe(true);
		expect((await s.request()).service_tier).toBe("priority");
		expect(s.requests).toHaveBeenCalledTimes(1);
	},
);

test("a failed auto login does not cancel /usage or let it restore priority", async () => {
	const s = session({ mode: "auto" });
	const registry = s.ctx.modelRegistry;
	const login = await registry.getProviderAuth();
	const delayed = Promise.withResolvers<typeof login>();
	spyOn(registry, "getProviderAuth")
		.mockImplementationOnce(() => delayed.promise)
		.mockRejectedValueOnce(new Error("login timed out"));
	const command = s.command("usage");
	expect(await s.request()).toBeUndefined();
	delayed.resolve(login);
	await command;
	expect(s.notices.at(-1)).toContain("Banked resets: 2");
	expect(s.fastVisible()).toBe(false);
});

test("auto stops waiting for a slow /usage refresh without cancelling it", async () => {
	const s = session({ mode: "auto" });
	const refresh = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<void>();
	s.requests.mockImplementationOnce(() => {
		started.resolve();
		return refresh.promise;
	});
	const command = s.command("usage");
	await started.promise;
	const pending = s.request();
	expect(await pending).toBeUndefined();
	expect(s.fastVisible()).toBe(false);
	refresh.resolve(
		Response.json({ rate_limit_reset_credits: { available_count: 2 } }),
	);
	await command;
	expect(s.fastVisible()).toBe(true);
	expect(s.requests).toHaveBeenCalledTimes(1);
});

test("manual modes preserve API support; persisted auto only applies to Codex", async () => {
	const s = session({ enabled: true });
	s.ctx.model = { provider: "openai", api: "openai-responses" };
	await s.emit("session_start");
	expect((await s.request()).service_tier).toBe("priority");
	await s.command("fast", "auto");
	await s.emit("session_shutdown");
	await s.emit("session_start");
	expect(s.fastVisible()).toBe(false);
	expect(await s.request()).toBeUndefined();
	expect(s.requests).not.toHaveBeenCalled();
	s.ctx.model = codex;
	await s.emit("model_select");
	expect(s.fastVisible()).toBe(true);
	await s.command("fast");
	expect(s.fastVisible()).toBe(false);
	expect(await s.request()).toBeUndefined();
});
