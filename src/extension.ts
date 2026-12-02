/**
 * pi-ifm extension entry point.
 *
 * Registers the native IFM provider, normalizes text-only request payloads for
 * IFM's wire format, reports upstream model-routing mismatches, and exposes
 * `/ifm status` and `/ifm refresh`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Provider, StreamOptions } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { IFM_API_KEY_ENV, IFM_DEFAULT_BASE_URL, IFM_PROVIDER_ID } from "./constants.ts";
import { createIfmDiscovery } from "./discovery.ts";
import { normalizeIfmRequestPayload } from "./normalize.ts";
import { createIfmProvider } from "./provider.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Count IFM chat models currently known to Pi. */
function ifmModelCount(ctx: ExtensionContext): number {
	return ctx.modelRegistry.getAll().filter((model) => model.provider === IFM_PROVIDER_ID).length;
}

/**
 * Explain when a session model scope hides IFM models. Scope is never mutated.
 */
function describeScopeWarning(ctx: ExtensionContext): string | undefined {
	if (ctx.scopedModels.length === 0) return undefined;
	const hasIfmScope = ctx.scopedModels.some((entry) => entry.model.provider === IFM_PROVIDER_ID);
	if (hasIfmScope) return undefined;
	if (ifmModelCount(ctx) === 0) return undefined;
	return (
		"IFM models are available but the current session model scope excludes them. " +
		"Run `/scoped-models` (or start with `--models ifm/*`) to include IFM."
	);
}

function formatStatus(ctx: ExtensionContext, discovery: ReturnType<typeof createIfmDiscovery>): string {
	const auth = ctx.modelRegistry.getProviderAuthStatus(IFM_PROVIDER_ID);
	const authLine = auth.configured
		? `configured${auth.label ? ` (${auth.label})` : ""}`
		: `not configured — set ${IFM_API_KEY_ENV} or run /login ${IFM_PROVIDER_ID}`;

	const state = discovery.state();
	const modelCount = ifmModelCount(ctx);
	const offline = process.env.PI_OFFLINE !== undefined;
	let catalogLine: string;
	if (state.lastSource === "network" && state.lastSuccessAt) {
		catalogLine = `live; last refresh ${new Date(state.lastSuccessAt).toISOString()}`;
	} else if (state.lastAttemptAt) {
		const success = state.lastSuccessAt ? new Date(state.lastSuccessAt).toISOString() : "never";
		catalogLine = `cached; last attempt ${new Date(state.lastAttemptAt).toISOString()}; last success ${success}`;
	} else if (modelCount > 0) {
		catalogLine = `cached (restored from Pi's catalog${offline ? "; offline mode" : ""}); no refresh this session`;
	} else {
		catalogLine = `none${offline ? " (offline mode)" : ""}; run /ifm refresh`;
	}

	const lines = [
		`IFM provider (${IFM_PROVIDER_ID})${offline ? " [offline]" : ""}`,
		`auth: ${authLine}`,
		`models: ${modelCount}`,
		`catalog: ${catalogLine}`,
		"compat: store disabled, developer role disabled, reasoning via top-level reasoning_effort",
	];
	if (state.lastError) lines.push(`discovery error: ${state.lastError}`);
	const registryError = ctx.modelRegistry.getError();
	if (registryError) lines.push(`registry error: ${registryError}`);
	const scopeWarning = describeScopeWarning(ctx);
	if (scopeWarning) lines.push(`scope: ${scopeWarning}`);
	return lines.join("\n");
}

const THINK_CLOSE_TAGS = ["</ifm|think_faster>", "</ifm|think_fast>", "</ifm|think>"];
const THINK_OPEN_TAGS = ["<ifm|think_faster>", "<ifm|think_fast>", "<ifm|think>"];

function splitOnThinkTag(text: string): [string, string] | null {
	let t = text;
	for (const open of THINK_OPEN_TAGS) {
		if (t.startsWith(open)) {
			t = t.slice(open.length);
			break;
		}
	}
	let best = -1;
	let bestLen = 0;
	for (const close of THINK_CLOSE_TAGS) {
		const i = t.indexOf(close);
		if (i !== -1 && (best === -1 || i < best)) {
			best = i;
			bestLen = close.length;
		}
	}
	if (best === -1) return null;
	return [t.slice(0, best), t.slice(best + bestLen)];
}

export function makeIfmCleaner() {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	let seenReasoningField = false;
	let emitted = false;
	let buffer = "";
	let carried = "";

	function contentLine(text: string): string {
		return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`;
	}

	function takeBuffer(): string | null {
		if (!buffer || emitted) {
			buffer = "";
			return null;
		}
		const held = buffer;
		buffer = "";
		emitted = true;
		return contentLine(held);
	}

	function rewriteLine(line: string): string[] {
		if (!line.startsWith("data: ")) return [line];
		const raw = line.slice(6);
		if (raw === "[DONE]") return [line];
		let obj: Record<string, unknown> | null = null;
		try {
			obj = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return [line];
		}
		const choices = Array.isArray(obj?.choices) ? obj.choices : [];
		const delta = (choices[0] as { delta?: Record<string, unknown> } | undefined)?.delta;
		if (!delta) return [line];

		if (delta.reasoning || delta.reasoning_content) {
			seenReasoningField = true;
			const pre = takeBuffer();
			return pre ? [pre, line] : [line];
		}

		if (typeof delta.content === "string" && delta.content !== "") {
			if (seenReasoningField || emitted) {
				emitted = true;
				return [line];
			}
			buffer += delta.content;
			const cut = splitOnThinkTag(buffer);
			if (cut) {
				const [reasoning, rest] = cut;
				buffer = "";
				emitted = true;
				const nd = { ...delta, content: rest } as Record<string, unknown>;
				if (reasoning) nd.reasoning_content = reasoning;
				const choice = choices[0] as { delta: Record<string, unknown> };
				choice.delta = nd;
				return [`data: ${JSON.stringify(obj)}`];
			}
			return [];
		}

		const pre = takeBuffer();
		return pre ? [pre, line] : [line];
	}

	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			carried += decoder.decode(chunk, { stream: true });
			const lines = carried.split("\n");
			carried = lines.pop() ?? "";
			for (const line of lines) {
				for (const out of rewriteLine(line.trimEnd())) {
					controller.enqueue(encoder.encode(`${out}\n\n`));
				}
			}
		},
		flush(controller) {
			if (carried) {
				for (const out of rewriteLine(carried.trimEnd())) {
					controller.enqueue(encoder.encode(`${out}\n\n`));
				}
			}
			const pre = takeBuffer();
			if (pre) controller.enqueue(encoder.encode(`${pre}\n\n`));
			controller.terminate();
		},
	});
}

/**
 * Fetch scoped to this provider: SSE bodies are rewritten through
 * makeIfmCleaner. Injected via stream options instead of patching
 * the process-wide fetch.
 */
export function makeIfmFetch(base: typeof fetch = globalThis.fetch.bind(globalThis)): typeof fetch {
	return async (input, init) => {
		const res = await base(input, init);
		try {
			const ct = res.headers?.get?.("content-type") ?? "";
			if (!ct.includes("event-stream") || !res.body) return res;
			return new Response(res.body.pipeThrough(makeIfmCleaner()), {
				status: res.status,
				statusText: res.statusText,
				headers: res.headers,
			});
		} catch {
			return res;
		}
	};
}

function ifmConfigPath(): string {
	const base = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	return join(base, "ifm.json");
}

function readIfmConfig(): { baseUrl?: string } {
	try {
		return JSON.parse(readFileSync(ifmConfigPath(), "utf8")) as { baseUrl?: string };
	} catch {
		return {};
	}
}

function writeIfmConfig(config: { baseUrl?: string }): void {
	const file = ifmConfigPath();
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export default async function ifmExtension(pi: ExtensionAPI): Promise<void> {
	const discovery = createIfmDiscovery();
	const config = readIfmConfig();
	const baseUrl = process.env.IFM_BASE_URL ?? config.baseUrl ?? IFM_DEFAULT_BASE_URL;
	const provider = createIfmProvider({ discovery, baseUrl });

	// Warm the catalog at startup, bounded so startup never hangs.
	if (!process.env.PI_OFFLINE) {
		const key = (process.env.IFM_API_TOKEN || process.env.IFM_API_KEY || "").trim();
		if (key) {
			try {
				await Promise.race([
					provider.refreshModels?.({
						credential: { type: "api_key", key },
						allowNetwork: true,
						signal: new AbortController().signal,
						baseUrl,
						publish: async (publication) => {
							publication.update?.();
							return true;
						},
					}),
					new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
				]);
			} catch {
				// Keep the static/last-known catalog.
			}
		}
	}

	// Repair leaked reasoning in IFM SSE streams through this provider's own
	// fetch option instead of patching the process-wide fetch.
	const ifmFetch = makeIfmFetch();
	const ifmProvider: Provider<"openai-completions"> = {
		...provider,
		stream: (model, context, options) =>
			provider.stream<"openai-completions">(model, context, {
				// Cast to the concrete options type: spreading the generic ApiStreamOptions<T>
				// taints every prop with `undefined`, which exactOptionalPropertyTypes rejects.
				...((options ?? {}) as StreamOptions),
				fetch: options?.fetch ?? ifmFetch,
			}),
		streamSimple: (model, context, options) =>
			provider.streamSimple(model, context, { ...options, fetch: options?.fetch ?? ifmFetch }),
	};
	pi.registerProvider(ifmProvider);

	pi.on("before_provider_headers", (event, ctx) => {
		if (ctx.model?.provider !== IFM_PROVIDER_ID) return;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (typeof sessionId === "string" && sessionId.length > 0) {
			event.headers = { ...event.headers, "X-Session-ID": sessionId };
		}
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.provider !== IFM_PROVIDER_ID) return;
		return normalizeIfmRequestPayload(event.payload);
	});

	pi.on("message_end", (event, ctx) => {
		const message = event?.message;
		if (message?.role !== "assistant") return;
		if (message.stopReason !== "error") return;
		if (message.provider !== IFM_PROVIDER_ID && ctx?.model?.provider !== IFM_PROVIDER_ID) return;

		const errorMessage = message.errorMessage ?? "";
		if (errorMessage.includes("context_length_exceeded")) return;
		if (!/request_too_large|exceeds the model context/i.test(errorMessage)) return;

		return {
			message: {
				...message,
				errorMessage: `context_length_exceeded: ${errorMessage}`,
			},
		};
	});

	const reportedMismatches = new Set<string>();
	pi.on("provider_stream_event", (event, ctx) => {
		if (event.provider !== IFM_PROVIDER_ID) return;
		const actual = isRecord(event.data) && typeof event.data.model === "string" ? event.data.model : undefined;
		if (!actual || actual === event.model) return;
		const key = `${event.model}\u0000${actual}`;
		if (reportedMismatches.has(key)) return;
		reportedMismatches.add(key);
		ctx.ui.notify(
			`IFM response identifies model "${actual}" while "${event.model}" was requested. ` +
				"IFM may route to an upstream model; the requested id was not changed.",
			"warning",
		);
	});

	pi.on("session_start", (_event, ctx) => {
		const warning = describeScopeWarning(ctx);
		if (warning) ctx.ui.notify(warning, "warning");
	});

	pi.registerCommand("ifm", {
		description: "IFM provider status and model catalog refresh",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "status", label: "status", description: "Show provider status" },
				{ value: "refresh", label: "refresh", description: "Refresh the model catalog" },
				{ value: "config", label: "config", description: "Configure IFM settings" },
			];
			const trimmed = prefix.trim();
			return items.filter((item) => item.value.startsWith(trimmed));
		},
		handler: async (args, ctx) => {
			const subcommand = args.trim().split(/\s+/)[0] ?? "status";

			if (subcommand === "refresh") {
				const result = await ctx.modelRegistry.refresh({ providers: [IFM_PROVIDER_ID], force: true });
				const error = result.errors.get(IFM_PROVIDER_ID);
				if (error) {
					ctx.ui.notify(`IFM refresh failed: ${error.message}`, "error");
					return;
				}
				ctx.ui.notify(`IFM catalog refreshed: ${ifmModelCount(ctx)} chat model(s).`, "info");
				return;
			}

			if (subcommand === "config") {
				const current = process.env.IFM_BASE_URL ?? readIfmConfig().baseUrl ?? IFM_DEFAULT_BASE_URL;
				if (typeof ctx.ui?.select !== "function") {
					ctx.ui.notify(`Base URL: ${current}`, "info");
					return;
				}
				const choice = await ctx.ui.select("IFM configuration", [
					`Base URL: ${current}`,
					"Set base URL",
					"Reset base URL",
					"Show current config",
				]);
				if (choice === "Set base URL" && typeof ctx.ui.input === "function") {
					const value = await ctx.ui.input("Base URL", current);
					const next = typeof value === "string" ? value.trim() : "";
					if (next.length === 0) {
						ctx.ui.notify("No value entered. Kept the current base URL.", "info");
						return;
					}
					try {
						const url = new URL(next);
						if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad protocol");
						writeIfmConfig({ baseUrl: next });
						ctx.ui.notify("Saved. Reload or restart Pi to apply the new base URL.", "info");
					} catch {
						ctx.ui.notify("Invalid URL. Kept the current base URL.", "error");
					}
				} else if (choice === "Reset base URL") {
					writeIfmConfig({});
					ctx.ui.notify("Reset. Reload or restart Pi to apply the default base URL.", "info");
				} else if (choice === "Show current config") {
					ctx.ui.notify(`Base URL: ${current}`, "info");
				}
				return;
			}

			if (subcommand === "status" || subcommand === "") {
				ctx.ui.notify(formatStatus(ctx, discovery), "info");
				return;
			}

			ctx.ui.notify("Usage: /ifm [status|refresh]", "warning");
		},
	});
}
