import { readFileSync } from "node:fs";
import type { ClassifierBoolQuestion, ImageContent } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PreparedMediaImage } from "../media/vision.ts";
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
const MEDIA_NOTE = "state.media 按顺序列出附加图片所属的消息 #id 与媒体类型；判断时结合画面内容。";
const MEDIA_LABEL: Record<string, string> = { photo: "图片", sticker: "sticker" };

export type DeciderMedia = { messageId: number; kind: string; images: readonly PreparedMediaImage[] };
export type DeciderSlice = { earlier: string; recent: string; media?: readonly DeciderMedia[] };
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
	const seesImages = model.input.includes("image");
	const fill = (s: string) => s.replaceAll("{name}", name);
	const examples = config.examplesPath ? readFileSync(config.examplesPath, "utf8").trim() : "";
	const reply: ClassifierBoolQuestion = {
		type: "bool",
		instructions: fill(
			[INSTRUCTIONS, seesImages ? MEDIA_NOTE : "", examples ? `下面是判断示例：\n\n${examples}` : ""]
				.filter(Boolean)
				.join("\n\n"),
		),
		criteria: { true: fill(CRITERIA.true), false: fill(CRITERIA.false) },
	};
	return {
		seesImages,
		decide: async ({ earlier, recent, media = [] }) => {
			const images: ImageContent[] = [];
			const mediaLabels: string[] = [];
			if (seesImages) {
				for (const item of media) {
					const label = MEDIA_LABEL[item.kind] ?? `${item.kind} 截帧`;
					for (const [index, img] of item.images.entries()) {
						images.push(img.image);
						mediaLabels.push(
							item.images.length > 1 ? `#${item.messageId} 的${label} (${index + 1})` : `#${item.messageId} 的${label}`,
						);
					}
				}
			}
			const signal = AbortSignal.timeout(TIMEOUT_MS);
			try {
				const res = await runtime.classify(
					model,
					{
						state: { earlier, recent, ...(mediaLabels.length > 0 ? { media: mediaLabels } : {}) },
						...(images.length > 0 ? { images } : {}),
						questions: { reply },
					},
					{ signal, timeoutMs: TIMEOUT_MS },
				);
				if (res.stopReason === "stop" && res.answers.reply?.type === "bool") return res.answers.reply.probability;
				log.warn("decider", "failed", { category: signal.aborted ? "timeout" : "error" });
			} catch {
				log.warn("decider", "failed", { category: signal.aborted ? "timeout" : "network" });
			}
			return null;
		},
	};
}
