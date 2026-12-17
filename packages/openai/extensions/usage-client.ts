import { Buffer } from "node:buffer";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROVIDER_ID = "openai-codex";
const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api";
const CACHE_MS = 60_000;
const AUTO_TIMEOUT_MS = 3_000;
const USAGE_TIMEOUT_MS = 15_000;
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

type JsonObject = Record<string, unknown>;

export type UsageWindow = {
	usedPercent: number;
	windowSeconds?: number;
	resetAfterSeconds?: number;
	resetAt?: number;
};

type UsageLimit = {
	allowed?: boolean;
	limitReached?: boolean;
	primary?: UsageWindow;
	secondary?: UsageWindow;
};

type UsageGroup = {
	name: string;
	limit: UsageLimit;
};

export type UsageSnapshot = {
	plan?: string;
	groups: UsageGroup[];
	credits?: {
		hasCredits?: boolean;
		unlimited?: boolean;
		balance?: string;
	};
	spendControlReached?: boolean;
	resetCredits?: number;
};

function asObject(value: unknown): JsonObject | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as JsonObject)
		: undefined;
}

function asNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
	return values.find((value) => value !== undefined);
}

function parseWindow(value: unknown): UsageWindow | undefined {
	const object = asObject(value);
	if (!object) return undefined;

	const usedPercent = firstDefined(
		asNumber(object.used_percent),
		asNumber(object.usedPercent),
	);
	if (usedPercent === undefined) return undefined;

	const windowMinutes = asNumber(object.window_minutes);
	return {
		usedPercent: Math.min(100, Math.max(0, usedPercent)),
		windowSeconds: firstDefined(
			asNumber(object.limit_window_seconds),
			asNumber(object.window_seconds),
			asNumber(object.windowSeconds),
			windowMinutes !== undefined ? windowMinutes * 60 : undefined,
		),
		resetAfterSeconds: firstDefined(
			asNumber(object.reset_after_seconds),
			asNumber(object.resetAfterSeconds),
		),
		resetAt: firstDefined(
			asNumber(object.reset_at),
			asNumber(object.resets_at),
			asNumber(object.resetAt),
		),
	};
}

function parseLimit(value: unknown): UsageLimit | undefined {
	const object = asObject(value);
	if (!object) return undefined;

	const primary = parseWindow(object.primary_window ?? object.primary);
	const secondary = parseWindow(object.secondary_window ?? object.secondary);
	const allowed = asBoolean(object.allowed);
	const limitReached = firstDefined(
		asBoolean(object.limit_reached),
		asBoolean(object.limitReached),
	);

	if (
		!primary &&
		!secondary &&
		allowed === undefined &&
		limitReached === undefined
	)
		return undefined;
	return { allowed, limitReached, primary, secondary };
}

export function humanize(value: string): string {
	if (!/[_-]/.test(value)) return value;
	return value
		.replace(/[_-]+/g, " ")
		.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function parseSnapshot(value: unknown): UsageSnapshot {
	const object = asObject(value);
	if (!object)
		throw new Error("The usage service returned an invalid response.");

	const groups: UsageGroup[] = [];
	const mainLimit = parseLimit(object.rate_limit ?? object.rateLimits);
	if (mainLimit) groups.push({ name: "Codex", limit: mainLimit });

	for (const key of [
		"code_review_rate_limit",
		"code_review_rate_limits",
	] as const) {
		const codeReviewLimit = parseLimit(object[key]);
		if (codeReviewLimit) {
			groups.push({ name: "Code review", limit: codeReviewLimit });
			break;
		}
	}

	const additional =
		object.additional_rate_limits ?? object.additionalRateLimits;
	if (Array.isArray(additional)) {
		for (const item of additional) {
			const details = asObject(item);
			const limit = parseLimit(details?.rate_limit ?? details?.rateLimit);
			if (!details || !limit) continue;
			const displayName =
				asString(details.limit_name) ?? asString(details.limitName);
			const meteredFeature = asString(details.metered_feature);
			groups.push({
				name:
					displayName ??
					(meteredFeature ? humanize(meteredFeature) : "Additional limit"),
				limit,
			});
		}
	}

	const creditDetails = asObject(object.credits);
	const spendControl = asObject(object.spend_control ?? object.spendControl);
	const resetCreditDetails = asObject(
		object.rate_limit_reset_credits ?? object.rateLimitResetCredits,
	);
	const count = asNumber(
		resetCreditDetails?.available_count ?? resetCreditDetails?.availableCount,
	);

	return {
		plan: asString(object.plan_type ?? object.planType),
		groups,
		credits: creditDetails
			? {
					hasCredits: asBoolean(
						creditDetails.has_credits ?? creditDetails.hasCredits,
					),
					unlimited: asBoolean(creditDetails.unlimited),
					balance: asString(creditDetails.balance),
				}
			: undefined,
		spendControlReached: asBoolean(spendControl?.reached),
		resetCredits:
			count !== undefined && Number.isSafeInteger(count) && count >= 0
				? count
				: undefined,
	};
}

function extractAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("invalid token");
		const payload = JSON.parse(
			Buffer.from(parts[1]!, "base64url").toString("utf8"),
		) as JsonObject;
		const auth = asObject(payload[JWT_CLAIM_PATH]);
		const accountId = asString(auth?.chatgpt_account_id);
		if (!accountId) throw new Error("missing account ID");
		return accountId;
	} catch {
		throw new Error(
			"Could not read the ChatGPT account ID from the OpenAI login token. Run /login again.",
		);
	}
}

function usageUrl(baseUrl: string): string {
	let normalized = baseUrl.trim().replace(/\/+$/, "");
	if (/^https:\/\/(chatgpt\.com|chat\.openai\.com)$/i.test(normalized)) {
		normalized += "/backend-api";
	}
	return normalized.includes("/backend-api")
		? `${normalized}/wham/usage`
		: `${normalized}/api/codex/usage`;
}

async function responseError(response: Response): Promise<string> {
	if (response.status === 401 || response.status === 403) {
		return "OpenAI authentication failed. Run /login again.";
	}

	try {
		const body = asObject(await response.json());
		const error = asObject(body?.error);
		const message =
			asString(error?.message) ??
			asString(body?.message) ??
			asString(body?.detail);
		if (message) return message;
	} catch {
		// Use the status fallback below.
	}
	return `Usage request failed (${response.status} ${response.statusText || "HTTP error"}).`;
}

async function usageRequest(ctx: ExtensionContext) {
	const resolved = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
	const token = resolved?.auth.apiKey;
	if (!token) {
		throw new Error(
			"No OpenAI Codex login found. Run /login and select OpenAI Codex.",
		);
	}

	const accountId = extractAccountId(token);
	const baseUrl =
		resolved.auth.baseUrl ??
		ctx.modelRegistry.getProvider(PROVIDER_ID)?.baseUrl ??
		DEFAULT_BASE_URL;
	const headers = new Headers();
	for (const [name, value] of Object.entries(resolved.auth.headers ?? {})) {
		if (value !== null) headers.set(name, value);
	}
	headers.set("Accept", "application/json");
	headers.set("Authorization", `Bearer ${token}`);
	headers.set("ChatGPT-Account-Id", accountId);
	headers.set("User-Agent", "pi-usage-extension");
	headers.set("originator", "pi");

	return { accountId, url: usageUrl(baseUrl), headers };
}

async function fetchUsage(
	url: string,
	headers: Headers,
	signal: AbortSignal,
): Promise<UsageSnapshot> {
	const response = await fetch(url, { headers, signal });
	if (!response.ok) throw new Error(await responseError(response));
	return parseSnapshot((await response.json()) as unknown);
}

type UsageLookup = {
	accountId: string;
	url: string;
	result: Promise<UsageSnapshot>;
	expiresAt?: number;
	snapshot?: UsageSnapshot;
};

// A session-local cache shared by /usage and the request hook. Never reuse
// a previous account's balance or keep requesting priority after a failed read.
export function createUsageClient() {
	let latest: UsageLookup | undefined;
	let nextRead = 0;
	let lastAuth = 0;

	async function read(ctx: ExtensionContext, refresh = false) {
		// Each caller has one budget, including auth and any shared fetch.
		const signal = AbortSignal.timeout(
			refresh ? USAGE_TIMEOUT_MS : AUTO_TIMEOUT_MS,
		);
		const timeout = new Promise<never>((_, reject) => {
			signal.addEventListener(
				"abort",
				() => reject(new Error("The usage request timed out.")),
				{ once: true },
			);
		});

		// Auth can finish out of order. An older login must neither publish a
		// balance nor invalidate one after a newer read resolved its account.
		const id = ++nextRead;
		let request;
		try {
			request = await Promise.race([usageRequest(ctx), timeout]);
		} catch (error) {
			if (id > lastAuth) {
				lastAuth = id;
				latest = undefined;
			}
			throw error;
		}
		// A superseded /usage can still show its own result, but cannot
		// update the cache used for priority decisions.
		const superseded = id < lastAuth;
		if (superseded && !refresh)
			throw new Error("A newer usage lookup superseded this one.");
		if (!superseded) lastAuth = id;

		const { accountId, url, headers } = request;
		// /usage starts a fresh request rather than inheriting auto's short deadline.
		if (!refresh && latest?.accountId === accountId && latest.url === url) {
			if (latest.expiresAt === undefined)
				return Promise.race([latest.result, timeout]);
			if (Date.now() < latest.expiresAt) return latest.result;
		}

		const lookup: UsageLookup = {
			accountId,
			url,
			result: Promise.race([fetchUsage(url, headers, signal), timeout]),
		};
		if (!superseded) latest = lookup;
		try {
			lookup.snapshot = await lookup.result;
			return lookup.snapshot;
		} finally {
			// Cache failures too, so an outage doesn't stall every model request.
			lookup.expiresAt = Date.now() + CACHE_MS;
		}
	}

	return {
		read,
		get snapshot() {
			return latest?.snapshot;
		},
	};
}
