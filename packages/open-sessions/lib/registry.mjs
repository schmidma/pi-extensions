import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync, chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync,
	readSync, realpathSync, statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { helperCommands } from "./helpers.mjs";

/** An expected refusal, as distinct from an IO, flock, or SQL failure. */
export class RegistrySkip extends Error {}
export class AlreadyRunning extends RegistrySkip {}

function missing(error) {
	return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function absolute(path) {
	if (typeof path !== "string" || !isAbsolute(path)) throw new TypeError("Expected an absolute session path");
	return resolve(path);
}

// Pi can allocate a path before it writes the first entry. Resolve symlinks in
// the existing ancestor rather than acquiring a second identity for that path.
function canonical(path) {
	try { return realpathSync.native(path); }
	catch (error) {
		if (error.code !== "ENOENT" || dirname(path) === path) throw error;
		return join(canonical(dirname(path)), basename(path));
	}
}

// Large message entries (including images) aren't metadata. Stream the file
// with bounded memory; don't load a whole transcript just to find its title.
function* metadataLines(fd, size) {
	const buffer = Buffer.allocUnsafe(64 * 1024);
	let pieces = [], length = 0;
	for (let pos = 0; pos < size;) {
		const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
		if (!n) break;
		pos += n;
		const chunk = buffer.subarray(0, n);
		let start = 0;
		while (start < n) {
			const newline = chunk.indexOf(10, start);
			const end = newline < 0 ? n : newline;
			length += end - start;
			if (length <= 1024 * 1024) pieces.push(Buffer.from(chunk.subarray(start, end)));
			else pieces = [];
			if (newline < 0) break;
			yield pieces.length ? Buffer.concat(pieces).toString() : null;
			pieces = []; length = 0; start = newline + 1;
		}
	}
	if (length) yield pieces.length ? Buffer.concat(pieces).toString() : null;
}

function readSession({ path, sessionId }, withName = false) {
	let fd;
	try {
		if (realpathSync.native(path) !== path) throw new RegistrySkip("Remembered session path was redirected");
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		if (missing(error)) throw new RegistrySkip("Session file is missing");
		throw error;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new RegistrySkip("Session path is not a regular file");
		// Hard links to the same writable transcript would get separate presence locks.
		if (stat.nlink > 1) throw new RegistrySkip("Session file has multiple hard links; remove the extra links before restoring");
		let header, name;
		for (const line of metadataLines(fd, stat.size)) {
			if (line === "") continue;
			if (header && !line?.includes("session_info")) continue;
			let entry;
			try { entry = JSON.parse(line); } catch { /* Bad metadata cannot supply a header/name. */ }
			if (!header) {
				if (entry?.type !== "session" || typeof entry.id !== "string") break;
				if (entry.id !== sessionId) throw new RegistrySkip("Session file has a different session ID");
				header = entry;
				if (!withName) break;
			} else if (entry?.type === "session_info") {
				name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
			}
		}
		if (!header) throw new RegistrySkip("Invalid Pi session header");
		return { cwd: header.cwd, name };
	} finally { closeSync(fd); }
}

function checkCwd(cwd) {
	if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) {
		throw new RegistrySkip("Invalid session cwd");
	}
	try {
		if (!statSync(cwd).isDirectory()) throw new RegistrySkip("Session cwd is not a directory");
		accessSync(cwd, constants.X_OK);
	} catch (error) {
		if (missing(error)) throw new RegistrySkip("Session cwd is missing");
		throw error;
	}
}

// util-linux flock acts on a dup of our open file description. The short-lived
// helper exits; our fd holds the lock until close or process death. Only the
// designated conflict exit code means contention. Never unlink a lock inode.
function flock(fd, mode) {
	const { env, executable } = helperCommands();
	const r = spawnSync(executable("flock"), [mode, "-n", "-E", "200", "3"], {
		stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8", env,
	});
	if (r.error) throw r.error;
	if (r.status === 200) return false;
	if (r.status !== 0) throw new Error(`flock failed (${r.signal ?? r.status}): ${r.stderr?.trim()}`);
	return true;
}

function tryLock(file, mode) {
	const fd = openSync(file, "a+", 0o600);
	try { if (flock(fd, mode)) return fd; }
	catch (error) { closeSync(fd); throw error; }
	closeSync(fd);
	return null;
}

function held(file) {
	const fd = tryLock(file, "-x");
	if (fd === null) return true;
	closeSync(fd);
	return false;
}

export class Registry {
	#db;
	#dir;
	#ttl;
	#viewers = new Map();
	#attempts = new Set();

	constructor(agentDir, { claimTtlMs = 30_000 } = {}) {
		if (!Number.isSafeInteger(claimTtlMs) || claimTtlMs <= 0) throw new TypeError("Invalid claim TTL");
		this.#ttl = claimTtlMs;
		const dir = resolve(agentDir, "data", "open-sessions");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.#dir = realpathSync.native(dir);
		chmodSync(this.#dir, 0o700);
		const path = join(this.#dir, "registry.sqlite");
		this.#db = new DatabaseSync(path);
		try {
			chmodSync(path, 0o600);
			this.#db.exec(`
				PRAGMA busy_timeout = 5000;
				CREATE TABLE IF NOT EXISTS members (path TEXT PRIMARY KEY, sessionId TEXT NOT NULL) STRICT;
				CREATE TABLE IF NOT EXISTS receipts (token TEXT PRIMARY KEY, path TEXT NOT NULL, time INTEGER NOT NULL) STRICT;
				CREATE TABLE IF NOT EXISTS restores (
					path TEXT PRIMARY KEY, token TEXT NOT NULL, phase TEXT NOT NULL,
					deadline INTEGER, slot INTEGER, cwd TEXT
				) STRICT;
			`);
		} catch (error) { this.#db.close(); throw error; }
	}

	#write(fn, undo) {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.#db.exec("COMMIT");
			return result;
		} catch (error) {
			try { undo?.(); } finally { this.#db.exec("ROLLBACK"); }
			throw error;
		}
	}

	#member(path) { return this.#db.prepare("SELECT * FROM members WHERE path=?").get(path); }
	#restore(path) { return this.#db.prepare("SELECT * FROM restores WHERE path=?").get(path); }
	#key(path) {
		const supplied = absolute(path);
		// A recorded path that now redirects is stale, NOT a lookup of a
		// different member. Unrecorded aliases resolve to the canonical key.
		return this.#member(supplied) || this.#restore(supplied) ? supplied : canonical(supplied);
	}
	#lock(path, kind) {
		return join(this.#dir, `${createHash("sha256").update(path).digest("hex")}.${kind}.lock`);
	}
	#phase(row) {
		if (!row) return "superseded";
		if (row.phase === "queued" && row.deadline <= Date.now()) return "superseded";
		if (row.phase === "admitted" && !held(this.#lock(row.path, `attempt-${row.slot}`))) return "superseded";
		return row.phase;
	}
	#eligible(member) {
		if (!member) throw new RegistrySkip("Session is not a registry member");
		// A live TUI can hold presence before Pi writes the session file.
		if (held(this.#lock(member.path, "presence"))) throw new AlreadyRunning("Session is already running");
		const { cwd } = readSession(member);
		checkCwd(cwd);
		return cwd;
	}

	list() {
		// The list is advisory. Claim, admit and ack each re-read the header
		// inside their own transaction; no writer waits on a full title scan.
		return this.#db.prepare("SELECT * FROM members ORDER BY path").all().map(member => {
			const item = { ...member, status: "unknown" };
			try {
				item.status = this.#write(() => held(this.#lock(member.path, "presence"))) ? "running" : "not running";
			} catch (error) { item.unavailable = `Presence probe failed: ${error.message}`; }
			try {
				Object.assign(item, readSession(member, true));
				checkCwd(item.cwd);
			} catch (error) { item.unavailable ??= error.message; }
			return item;
		});
	}

	/** Forget only the selected membership, never the native file. */
	forget(path, expectedId) {
		this.#write(() => {
			path = this.#key(path);
			const member = this.#member(path);
			if (!member || (expectedId !== undefined && expectedId !== member.sessionId)) throw new RegistrySkip("Session membership changed");
			if (held(this.#lock(path, "presence"))) throw new AlreadyRunning("Session is still running");
			const phase = this.#phase(this.#restore(path));
			if (phase === "queued" || phase === "admitted") throw new RegistrySkip(`Restore already ${phase}`);
			this.#deleteMember(path);
		});
	}

	#deleteMember(path) {
		this.#db.prepare("DELETE FROM restores WHERE path=?").run(path);
		this.#db.prepare("DELETE FROM members WHERE path=?").run(path);
	}

	claim(path, expectedId) {
		return this.#write(() => {
			path = this.#key(path);
			const member = this.#member(path);
			if (expectedId !== undefined && member?.sessionId !== expectedId) throw new RegistrySkip("Session membership changed");
			const cwd = this.#eligible(member);
			const phase = this.#phase(this.#restore(path));
			if (phase === "queued" || phase === "admitted") throw new RegistrySkip(`Restore already ${phase}`);
			const token = randomUUID();
			// Receipts are for bounded startup observers, not durable membership.
			this.#db.prepare("DELETE FROM receipts WHERE time < ?").run(Date.now() - 60_000);
			this.#db.prepare("INSERT OR REPLACE INTO restores (path,token,phase,deadline,cwd) VALUES (?, ?, 'queued', ?, ?)")
				.run(path, token, Date.now() + this.#ttl, cwd);
			return { token, cwd, path };
		});
	}

	admit(path, token) {
		let fd = null;
		const cwd = this.#write(() => {
			path = this.#key(path);
			const row = this.#restore(path);
			if (!row || row.token !== token || this.#phase(row) !== "queued") throw new RegistrySkip("Restore is not queued for this token");
			const cwd = this.#eligible(this.#member(path));
			if (cwd !== row.cwd) throw new RegistrySkip("Session cwd changed after claim");
			// An acknowledged/superseded launcher may still hold its fd. Reuse
			// unoccupied slots only, with exactly one current token per path.
			let slot = 0;
			while ((fd = tryLock(this.#lock(path, `attempt-${slot}`), "-x")) === null) slot++;
			this.#db.prepare("UPDATE restores SET phase='admitted', deadline=NULL, slot=? WHERE path=?").run(slot, path);
			return cwd;
		}, () => { if (fd !== null) closeSync(fd); });
		const close = () => { if (this.#attempts.delete(close)) closeSync(fd); };
		this.#attempts.add(close);
		return { path, cwd, close };
	}

	outcome(path, token) {
		return this.#write(() => {
			if (this.#db.prepare("SELECT 1 FROM receipts WHERE path=? AND token=?").get(absolute(path), token)) return "acknowledged";
			const row = this.#restore(this.#key(path));
			return row && row.token === token ? this.#phase(row) : "superseded";
		});
	}

	cancel(path, token, { queuedOnly = false } = {}) {
		return this.#write(() => !!this.#db.prepare(`DELETE FROM restores WHERE path=? AND token=?
			AND (?=0 OR phase='queued')`)
			.run(this.#key(path), token, queuedOnly ? 1 : 0).changes);
	}

	/** Only pass a token for the restored child's first session_start. A refusal
	 * is terminal for that child: never retry it as an ordinary manual bind. */
	bind(path, sessionId, { previous, token, cwd } = {}) {
		const sourcePath = absolute(path);
		path = canonical(sourcePath);
		if (typeof sessionId !== "string" || !sessionId) throw new TypeError("Expected a Pi session ID");
		if (previous && !this.#viewers.has(previous)) throw new Error("Inactive previous binding");
		if (previous?.sourcePath === sourcePath && previous.path !== path) throw new RegistrySkip("Current session path was redirected");
		return this.#transition(previous, { path, sourcePath, sessionId, token, cwd });
	}

	leave(binding, { forget = false } = {}) {
		if (!this.#viewers.has(binding)) throw new Error("Inactive binding");
		if (forget) this.#transition(binding);
		else this.#release(binding);
	}

	#release(binding) {
		closeSync(this.#viewers.get(binding));
		this.#viewers.delete(binding);
	}

	#transition(previous, target) {
		let fd = null, changedPreviousLock = false;
		const result = this.#write(() => {
			let binding;
			if (target) {
				const { path, sourcePath, sessionId, token } = target;
				if (sourcePath !== path && this.#member(sourcePath)) throw new RegistrySkip("Remembered session path was redirected");
				const member = this.#member(path);
				if (member && member.sessionId !== sessionId) throw new RegistrySkip("Remembered session ID differs");
				if (token !== undefined) {
					const row = this.#restore(path);
					if (!row || row.token !== token || this.#phase(row) !== "admitted") throw new RegistrySkip("Restore is not admitted for this token");
					if (this.#eligible(member) !== row.cwd || target.cwd !== row.cwd) throw new RegistrySkip("Restored cwd does not match admission");
					// The user may quit or switch before the dispatcher first observes the ack.
					this.#db.prepare("INSERT INTO receipts VALUES (?,?,?)").run(token, path, Date.now());
				} else {
					// The manager supplies the identity for allocated but unflushed sessions.
					// An existing membership is never retargeted by filename alone.
					this.#db.prepare("INSERT OR IGNORE INTO members VALUES (?, ?)").run(path, sessionId);
				}
				this.#db.prepare("DELETE FROM restores WHERE path=?").run(path);
				if (previous?.path === path) return previous;
				fd = tryLock(this.#lock(path, "presence"), "-s");
				if (fd === null) throw new Error("Could not acquire session presence under registry transaction");
				binding = Object.freeze({ path, sourcePath, sessionId });
			}
			if (previous) {
				const oldFd = this.#viewers.get(previous);
				changedPreviousLock = true;
				// No competing participant may acquire presence until COMMIT. Upgrade
				// our own fd to distinguish the last viewer from another shared holder.
				if (flock(oldFd, "-x")) this.#deleteMember(previous.path);
				flock(oldFd, "-u");
			}
			return binding;
		}, () => {
			if (fd !== null) closeSync(fd);
			if (changedPreviousLock && !flock(this.#viewers.get(previous), "-s")) throw new Error("Could not restore previous session presence");
		});
		if (result === previous && previous) return previous;
		if (previous) this.#release(previous);
		if (result) this.#viewers.set(result, fd);
		return result;
	}

	close() {
		if (!this.#db) return;
		for (const binding of this.#viewers.keys()) this.#release(binding);
		for (const close of this.#attempts) close();
		this.#db.close();
		this.#db = null;
	}
}
