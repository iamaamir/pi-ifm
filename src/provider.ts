/**
 * IFM provider factory.
 *
 * Builds a native Pi `Provider` that delegates streaming to Pi's OpenAI
 * Completions adapter and owns dynamic model discovery. Streaming, tool-call
 * parsing, usage accounting, cancellation, and retries stay in Pi; this module
 * only supplies IFM-specific auth, discovery, and compatibility metadata.
 */

import {
	createProvider,
	envApiKeyAuth,
	type Model,
	openAICompletionsApi,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai/compat";
import {
	IFM_API_KEY_ENV,
	IFM_API_TOKEN_ENV,
	IFM_DEFAULT_BASE_URL,
	IFM_PROVIDER_ID,
	IFM_PROVIDER_NAME,
} from "./constants.ts";
import { createIfmDiscovery, IFM_COMPAT, type IfmChatModelDescriptor, type IfmDiscovery } from "./discovery.ts";

export interface CreateIfmProviderOptions {
	/** Share a discovery instance with the extension so `/ifm status` sees refresh state. */
	discovery?: IfmDiscovery;
	baseUrl?: string;
}

function stripTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/** Convert a plain descriptor into a Pi chat model. */
export function toIfmModel(descriptor: IfmChatModelDescriptor): Model<"openai-completions"> {
	return {
		...descriptor,
		// Keep IFM's wire contract current even for catalogs restored from an
		// older persisted version: a missing thinking flag breaks multi-turn.
		compat: { ...IFM_COMPAT, ...descriptor.compat, requiresReasoningContentOnAssistantMessages: true },
	} as Model<"openai-completions">;
}

/**
 * Provider `fetchModels` handler, exported for direct tests: pi-ai's
 * createProvider wrapper short-circuits `refreshModels` when allowNetwork is
 * false, which would otherwise hide this handler's offline-pass guard.
 */
export function createIfmFetchModels(options: {
	discovery: IfmDiscovery;
	baseUrl: string;
}): (context: RefreshModelsContext) => Promise<Model<"openai-completions">[]> {
	const { discovery, baseUrl: defaultBaseUrl } = options;

	return async (context) => {
		const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
		const storedModels = (context.stored?.models ?? [])
			.filter((model) => model.provider === IFM_PROVIDER_ID)
			.map((model) => {
				// SAFETY: stored entries are this provider's own persisted catalog,
				// written as IfmChatModelDescriptor-shaped models; ModelsStoreEntry
				// only types them as the generic AnyModel.
				const descriptor = model as unknown as IfmChatModelDescriptor;
				return { ...descriptor, baseUrl: context.baseUrl ?? descriptor.baseUrl };
			});

		// Pi refreshes in two passes: an offline/cache-only pass with
		// allowNetwork=false, then the network pass with the resolved credential.
		// Stay on the restored catalog during the offline pass: no discovery, no
		// network probe. pi-ai is a peerDependency ("*"), so we must not silently
		// depend on createProvider's wrapper short-circuiting the offline pass
		// for us.
		if (!context.allowNetwork) return storedModels.map(toIfmModel);

		// No credential: keep whatever Pi already restored.
		if (!apiKey) return storedModels.map(toIfmModel);

		const baseUrl = stripTrailingSlash(context.baseUrl ?? defaultBaseUrl);
		const models = await discovery.fetchModels({
			baseUrl,
			apiKey,
			providerId: IFM_PROVIDER_ID,
			signal: context.signal,
			storedModels,
		});
		return models.map(toIfmModel);
	};
}

/**
 * Create the native IFM provider. The provider starts with no static models and
 * fills its catalog from `GET /v1/models` through `fetchModels`, which Pi
 * persists transactionally and restores offline.
 */
export function createIfmProvider(options: CreateIfmProviderOptions = {}): Provider<"openai-completions"> {
	const discovery = options.discovery ?? createIfmDiscovery();
	const defaultBaseUrl = options.baseUrl ?? IFM_DEFAULT_BASE_URL;

	return createProvider<"openai-completions">({
		id: IFM_PROVIDER_ID,
		name: IFM_PROVIDER_NAME,
		baseUrl: defaultBaseUrl,
		auth: {
			apiKey: (() => {
				const auth = envApiKeyAuth("IFM API key", [IFM_API_TOKEN_ENV, IFM_API_KEY_ENV]);
				auth.login = async (interaction) => {
					interaction.signal.throwIfAborted();
					const key = await interaction.prompt({ type: "secret", message: "Enter IFM API key" });
					interaction.signal.throwIfAborted();
					return { type: "api_key", key: key.trim() };
				};
				return auth;
			})(),
		},
		models: [],
		api: openAICompletionsApi(),
		fetchModels: createIfmFetchModels({ discovery, baseUrl: defaultBaseUrl }),
	});
}
