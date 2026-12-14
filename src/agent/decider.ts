import { readFileSync } from "node:fs";
import type { ClassifierBoolQuestion } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { log } from "../observability/log.ts";
import { PiModelConfigurationError } from "./model-runtime.ts";

export const DEFAULT_DECIDER_THRESHOLD = 0.18;
export const DEFAULT_DECIDER_MODEL = "openrouter/google/gemini-decision-1";
const TIMEOUT_MS = 10_000;
const INSTRUCTIONS =
	"替群聊 bot「{name}」判断：根据 state.recent 新消息（state.earlier 为上下文），{name} 现在要不要主动说话。爱捧场、好奇但有分寸，没话说就安静围观。格式：[时间] #消息id 名字 (@用户名 · bot): 内容。";
const CRITERIA = {
	true: "向全群提问求助且无人答；接着 {name} 的话追问；分享好消息值得夸或低落需安慰；{name} 感兴趣能帮上忙且无人接。",
	false:
		"对特定人/别的 bot 说；问题已被答；仅 bot 互接；纯表情/附和/链接/无意义；{name} 刚说话无人接；低俗敏感或冷场。",
};

export type DeciderSlice = { earlier: string; recent: string; media?: readonly unknown[] };
export type Decider = { readonly seesImages: boolean; decide(slice: DeciderSlice): Promise<number | null> };

export function createDecider(
	runtime: Pick<ModelRuntime, "getModelOfType" | "hasConfiguredAuth" | "classify">,
	config: { provider: string; model: string; examplesPath: string | null },
	name: string,
): Decider {
	const model = runtime.getModelOfType("classifier", config.provider, config.model);
	if (!model) throw new PiModelConfigurationError("unknown_model", config.provider, config.model, "decider");
	if (!runtime.hasConfiguredAuth(config.provider))
		throw new PiModelConfigurationError("unauthenticated_provider", config.provider, config.model, "decider");
	const fill = (s: string) => s.replaceAll("{name}", name);
	const examples = config.examplesPath ? readFileSync(config.examplesPath, "utf8").trim() : "";
	const reply: ClassifierBoolQuestion = {
		type: "bool",
		instructions: fill(examples ? `${INSTRUCTIONS}\n\n下面是判断示例：\n\n${examples}` : INSTRUCTIONS),
		criteria: { true: fill(CRITERIA.true), false: fill(CRITERIA.false) },
	};
	return {
		seesImages: false,
		decide: async ({ earlier, recent }) => {
			const signal = AbortSignal.timeout(TIMEOUT_MS);
			try {
				const res = await runtime.classify(
					model,
					{ state: { earlier, recent }, questions: { reply } },
					{ signal, timeoutMs: TIMEOUT_MS },
				);
				if (res.stopReason === "stop" && res.answers.reply?.type === "bool") return res.answers.reply.probability;
				log.warn("decider", "failed", { outcome: signal.aborted ? "timeout" : res.stopReason });
			} catch {
				log.warn("decider", "failed", { outcome: signal.aborted ? "timeout" : "network" });
			}
			return null;
		},
	};
}
