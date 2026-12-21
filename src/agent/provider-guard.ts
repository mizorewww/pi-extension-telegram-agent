import type { Models } from "@earendil-works/pi-ai";

export interface GuardModelsOptions {
	timeoutMs: number;
	mainModel?: { provider: string; id: string };
	contextWindow?: number;
}

const withTimeout = (signal: AbortSignal | undefined, timeoutMs: number): AbortSignal => {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

export function guardModels(models: Models, getOptions: () => GuardModelsOptions): Models {
	const getModel: Models["getModel"] = (...args) => {
		const model = models.getModel(...args);
		const { mainModel, contextWindow: limit } = getOptions();
		const clamp =
			model && limit != null && (!mainModel || (model.provider === mainModel.provider && model.id === mainModel.id));
		return clamp ? { ...model, contextWindow: Math.min(model.contextWindow, limit) } : model;
	};
	const streamSimple: Models["streamSimple"] = (model, context, options) =>
		models.streamSimple(model, context, { ...options, signal: withTimeout(options?.signal, getOptions().timeoutMs) });
	// Pi calls completeSimple only to summarize. The clamped window sets when compaction triggers; the summary
	// itself must fit output into the real window, or a full context leaves it no room to answer.
	const completeSimple: Models["completeSimple"] = (model, context, options) =>
		models.completeSimple(models.getModel(model.provider, model.id) ?? model, context, {
			...options,
			signal: withTimeout(options?.signal, getOptions().timeoutMs),
		});
	return new Proxy(models, {
		get(target, property) {
			if (property === "getModel") return getModel;
			if (property === "streamSimple") return streamSimple;
			if (property === "completeSimple") return completeSimple;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
