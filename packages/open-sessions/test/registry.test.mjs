import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Registry, RegistrySkip } from "../lib/registry.mjs";

const linuxOnly = { skip: process.platform !== "linux" };

function fixture(t, options) {
	const dir = mkdtempSync(join(tmpdir(), "pi-open-sessions-"));
	const r = new Registry(dir, options);
	t.after(() => { r.close(); rmSync(dir, { recursive: true, force: true }); });
	return {
		dir, r,
		file(id, cwd = dir, entries = []) {
			const path = join(dir, `${id}.jsonl`);
			writeFileSync(path, [{ type: "session", id, cwd }, ...entries].map(x => JSON.stringify(x)).join("\n"));
			return path;
		},
	};
}

// A second OS process, not a pid/heartbeat mock. IPC supplies the barrier:
// a reply means bind/admit has committed and its transient flock helper exited.
async function peer(t, dir) {
	const url = new URL("../lib/registry.mjs", import.meta.url);
	const child = spawn(process.execPath, ["--input-type=module", "-e", `
		import { Registry, RegistrySkip } from ${JSON.stringify(url.href)};
		const r = new Registry(${JSON.stringify(dir)});
		process.on('message', ([method, ...args]) => {
			try { const value = r[method](...args); process.send({ ok: true, token: value?.token }); }
			catch (e) { process.send({ ok: false, skip: e instanceof RegistrySkip, error: e.message }); }
		});
		process.send('ready');
	`], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
	const exited = once(child, "exit");
	const kill = async () => { child.kill("SIGKILL"); await exited; };
	t.after(kill);
	const reply = () => Promise.race([
		once(child, "message").then(([msg]) => msg),
		exited.then(([code, signal]) => { throw new Error(`Peer exited: ${code ?? signal}`); }),
	]);
	assert.equal(await reply(), "ready");
	return { kill, call(...args) { const response = reply(); child.send(args); return response; } };
}

test("allocated paths use their canonical ancestor; unavailable sessions remain members without trusting replacements", linuxOnly, t => {
	const { dir, r } = fixture(t);
	const real = join(dir, "real"), alias = join(dir, "alias");
	mkdirSync(real);
	symlinkSync(real, alias);
	const path = join(real, "allocated.jsonl");
	const v = r.bind(join(alias, "allocated.jsonl"), "expected");
	assert.equal(v.path, path);
	assert.match(r.list()[0].unavailable, /missing/i);
	assert.equal(r.bind(path, "expected", { previous: v }), v);
	assert.throws(() => r.bind(path, "imposter", { previous: v }), RegistrySkip);
	r.leave(v);
	const write = (id, cwd, entries = []) => writeFileSync(path, [
		{ type: "session", id, cwd }, ...entries,
	].map(x => JSON.stringify(x)).join("\n"));
	write("another-id", dir);
	assert.match(r.list()[0].unavailable, /different session ID/);
	assert.throws(() => r.claim(path), RegistrySkip);
	write("expected", join(dir, "removed-project"));
	assert.match(r.list()[0].unavailable, /cwd is missing/);
	assert.throws(() => r.claim(path), RegistrySkip);
	write("expected", dir, [
		{ type: "session_info", name: "old" },
		{ type: "message", content: "x".repeat(1024 * 1024 + 7) },
		{ type: "session_info", name: " Δ-current " },
	]);
	assert.deepEqual(r.list(), [{ path, sessionId: "expected", status: "not running", cwd: dir, name: "Δ-current" }]);
	write("expected", dir, [{ type: "session_info", name: "old" }, { type: "session_info", name: " " }]);
	assert.equal(r.list()[0].name, undefined);
	const claim = r.claim(join(alias, "allocated.jsonl"));
	assert.equal(claim.path, path);
	assert.equal(r.cancel(claim.path, claim.token, { queuedOnly: true }), true);
});

test("retargeted session symlink cannot turn a reload into a switch", linuxOnly, t => {
	const { r, file } = fixture(t);
	const path = file("original"), replacement = file("replacement");
	const initial = r.bind(path, "original");
	rmSync(path);
	symlinkSync(replacement, path);
	assert.throws(() => r.bind(path, "replacement", { previous: initial }), RegistrySkip);
	r.leave(initial);
	assert.match(r.list()[0].unavailable, /redirected/);
	assert.throws(() => r.claim(path), RegistrySkip);
	assert.deepEqual(r.list().map(x => x.sessionId), ["original"]);
});

test("a hard link added after claim blocks admission without changing membership", linuxOnly, t => {
	const { dir, r, file } = fixture(t);
	const path = file("original"), alias = join(dir, "alias.jsonl");
	r.leave(r.bind(path, "original"));
	const { token } = r.claim(path);
	linkSync(path, alias);
	const viewer = r.bind(alias, "original"); // Manual viewers still enroll and hold presence.
	assert.throws(() => r.admit(path, token), /remove the extra links before restoring/);
	assert.equal(r.cancel(path, token, { queuedOnly: true }), true);
	r.leave(viewer);
	for (const row of r.list()) {
		assert.match(row.unavailable, /multiple hard links/);
		assert.throws(() => r.claim(row.path), RegistrySkip);
	}
	assert.deepEqual(r.list().map(row => row.path), [alias, path]);
});

test("multiple processes hold presence; switch and quit remove only the last view; SIGKILL preserves membership", linuxOnly, async t => {
	const { dir, r, file } = fixture(t);
	const a = file("a"), b = file("b"), c = file("c");
	let binding = r.bind(a, "a");
	const other = await peer(t, dir);
	assert.equal((await other.call("bind", a, "a")).ok, true);
	binding = r.bind(b, "b", { previous: binding });
	assert.deepEqual(r.list().map(row => row.status), ["running", "running"]);
	assert.throws(() => r.claim(a), RegistrySkip);
	// Failed target validation must not release the still-current binding.
	assert.throws(() => r.bind(a, "wrong", { previous: binding }), RegistrySkip);
	assert.equal(r.list()[1].status, "running");
	binding = r.bind(c, "c", { previous: binding });
	assert.deepEqual(r.list().map(row => row.path), [a, c]);
	const second = r.bind(c, "c");
	r.leave(binding, { forget: true });
	assert.equal(r.list()[1].status, "running");
	r.leave(second, { forget: true });
	await other.kill();
	assert.deepEqual(r.list().map(row => [row.path, row.status]), [[a, "not running"]]);
	const reopen = r.bind(a, "a");
	r.leave(reopen, { forget: true });
	assert.deepEqual(r.list(), []);
});

test("competing claims have a single winner; killed admission cannot ack even before a replacement claim", linuxOnly, async t => {
	const { dir, r, file } = fixture(t);
	const path = file("session");
	r.leave(r.bind(path, "session"));
	const [a, b] = await Promise.all([peer(t, dir), peer(t, dir)]);
	const results = await Promise.all([a.call("claim", path), b.call("claim", path)]);
	assert.deepEqual(results.map(x => x.ok).sort(), [false, true]);
	assert.equal(results.find(x => !x.ok).skip, true);
	const { token } = results.find(x => x.ok);
	assert.equal((await a.call("admit", path, token)).ok, true);
	assert.equal(r.outcome(path, token), "admitted");
	assert.throws(() => r.claim(path), RegistrySkip);
	await a.kill();
	assert.equal(r.outcome(path, token), "superseded");
	assert.throws(() => r.bind(path, "session", { token }), RegistrySkip);
	const fresh = r.claim(path);
	r.admit(path, fresh.token);
	assert.throws(() => r.bind(path, "session", { token }), RegistrySkip);
	assert.equal(r.cancel(path, token), false);
	assert.equal(r.list()[0].status, "not running");
	assert.equal(r.bind(path, "session", fresh).sessionId, "session");
});

test("claim TTL ends at admission; only the validated child may ack; old admitted fds do not block future attempts", linuxOnly, async t => {
	const { dir, r, file } = fixture(t, { claimTtlMs: 250 });
	const path = file("one"), other = file("two");
	r.leave(r.bind(path, "one"));
	const expired = r.claim(path);
	await delay(300);
	assert.throws(() => r.admit(path, expired.token), RegistrySkip);
	const { token } = r.claim(path);
	assert.throws(() => r.bind(path, "one", { token }), RegistrySkip);
	const admitted = r.admit(path, token);
	assert.equal(admitted.cwd, dir);
	await delay(300);
	assert.equal(r.cancel(path, token, { queuedOnly: true }), false);
	assert.equal(r.outcome(path, token), "admitted");
	assert.throws(() => r.claim(path), RegistrySkip);
	assert.throws(() => r.bind(path, "different", { token }), RegistrySkip);
	assert.throws(() => r.bind(other, "two", { token }), RegistrySkip);
	file("one", join(dir, "deleted"));
	assert.throws(() => r.bind(path, "one", { token }), RegistrySkip);
	file("one", tmpdir()); // A valid but different cwd from the wrapper's.
	assert.throws(() => r.bind(path, "one", { token }), RegistrySkip);
	file("one");
	assert.throws(() => r.bind(path, "one", { token, cwd: tmpdir() }), RegistrySkip);
	const binding = r.bind(path, "one", { token, cwd: dir });
	assert.equal(r.cancel(path, token), false);
	assert.equal(r.outcome(path, token), "acknowledged");
	assert.throws(() => r.bind(path, "one", { token }), RegistrySkip);
	r.leave(binding, { forget: true });
	assert.equal(r.outcome(path, token), "acknowledged"); // quit before the launcher observes startup
	r.leave(r.bind(path, "one"));
	const next = r.claim(path);
	file("one", tmpdir());
	assert.throws(() => r.admit(path, next.token), /cwd changed after claim/);
	file("one");
	const nextAttempt = r.admit(path, next.token);
	admitted.close();
	assert.equal(r.outcome(path, next.token), "admitted");
	nextAttempt.close();
	assert.equal(r.outcome(path, next.token), "superseded");
});

test("manual open supersedes queued/admitted children and token-scoped cancellation cannot resurrect a viewer", linuxOnly, t => {
	const { r, file } = fixture(t);
	const path = file("a");
	r.leave(r.bind(path, "a"));
	for (const admitted of [false, true]) {
		const { token } = r.claim(path);
		if (admitted) r.admit(path, token);
		const manual = r.bind(path, "a");
		assert.equal(r.outcome(path, token), "superseded");
		r.leave(manual, { forget: true });
		assert.throws(() => r.bind(path, "a", { token }), RegistrySkip);
		assert.deepEqual(r.list(), []);
		r.leave(r.bind(path, "a"));
	}
	const { token } = r.claim(path);
	r.admit(path, token);
	assert.equal(r.cancel(path, token), true);
	assert.throws(() => r.bind(path, "a", { token }), RegistrySkip);
	assert.equal(r.list()[0].status, "not running");
});

test("forget is membership-only and never races a live viewer or restore", linuxOnly, t => {
	const { r, file } = fixture(t);
	const path = file("closed");
	const viewer = r.bind(path, "closed");
	assert.throws(() => r.forget(path), /still running/);
	r.leave(viewer);
	const { token } = r.claim(path);
	assert.throws(() => r.forget(path), /queued/);
	const attempt = r.admit(path, token);
	assert.throws(() => r.forget(path), /admitted/);
	attempt.close();
	assert.throws(() => r.forget(path, "stale-id"), RegistrySkip);
	file("closed", "/nonexistent-cwd");
	r.forget(path, "closed");
	assert.deepEqual(r.list(), []);
	assert.equal(readFileSync(path, "utf8").includes("nonexistent-cwd"), true);
	assert.throws(() => r.bind(path, "closed", { token }), RegistrySkip);
});

test("probe failure is neither a viewer nor absence and never authorizes restore", linuxOnly, t => {
	const { dir, r, file } = fixture(t);
	const path = file("a");
	r.leave(r.bind(path, "a"));
	const original = process.env.PATH;
	try {
		process.env.PATH = dir; // No flock executable.
		const [row] = r.list();
		assert.equal(row.status, "unknown");
		assert.match(row.unavailable, /probe failed/i);
		assert.throws(() => r.claim(path), { code: "ENOENT" });
	} finally { process.env.PATH = original; }
	assert.equal(r.list()[0].status, "not running");
});
