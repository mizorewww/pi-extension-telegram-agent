// Whether an unaddressed slice of the group deserves a turn. A Pi classifier model reads only the
// recent lines (and their images when the classifier accepts image input); it never sees the bot's
// context, so it adds nothing to the main provider prefix. Labelled examples are deployment data in
// a separate markdown file (decider.examples_path), not code.
import { readFileSync } from "node:fs";
import type { ClassifierBoolQuestion, ImageContent } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { DeciderConfig } from "../config.ts";
import type { PreparedImage } from "../media/prepare-images.ts";
import { log } from "../observability/log.ts";
import { PiModelConfigurationError } from "./model-runtime.ts";

export const DEFAULT_DECIDER_THRESHOLD = 0.18;
export const DEFAULT_DECIDER_MODEL = "openrouter/google/gemini-decision-1";
const DECIDER_TIMEOUT_MS = 10_000;

const INSTRUCTIONS =
	"你在替群聊里的 bot「{name}」判断：读完 state 里的群聊片段后，{name} 现在要不要主动说话。{name} 爱捧场，对技术和新鲜事好奇，但有分寸：没话说就安静围观，不抢话、不刷屏。片段格式：[时间] #消息id 名字 (@用户名 · bot): 内容；带「· bot」的是机器人，{name} 自己的消息也会出现。state.earlier 是上下文，state.recent 是新消息。只根据新消息判断。";

const CRITERIA = {
	true: "新消息里有向全群提出、还没人回答的问题或求助；有人在接着 {name} 之前的话聊或追问；有人分享成果或好消息值得夸，或情绪低落需要安慰且还没人接；出现 {name} 感兴趣、能帮上忙而群里还没人回应的话题。",
	false:
		"群友之间在聊，或话是对特定的人、另一个 bot 说的；问题已经被别的 bot 或群友回答；只有 bot 在互相接话（会造成刷屏循环）；只是表情、附和、单独的链接或无意义内容；{name} 刚说过话且没人接话；话题低俗、敏感或已经冷掉。",
};

const MEDIA_NOTE = "state.media 按顺序列出附加图片所属的消息 #id 与媒体类型；判断时结合画面内容。";
const MEDIA_LABEL: Record<string, string> = { photo: "图片", sticker: "sticker" };

/** Images of one recent message, labelled with its #id in the slice. */
export interface DeciderMedia {
	messageId: number;
	kind: string;
	images: PreparedImage[];
}
export interface DeciderSlice {
	earlier: string;
	recent: string;
	media: DeciderMedia[];
}
export interface Decider {
	/** Whether the classifier accepts image input; the runtime only prepares images when it does. */
	readonly seesImages: boolean;
	decide(slice: DeciderSlice): Promise<number | null>;
}

/** Startup fails when the configured Pi classifier is unknown or unauthenticated. */
export function createDecider(
	runtime: Pick<ModelRuntime, "getModelOfType" | "hasConfiguredAuth" | "classify">,
	config: DeciderConfig,
	name: string,
): Decider {
	const model = runtime.getModelOfType("classifier", config.provider, config.model);
	if (!model) throw new PiModelConfigurationError("unknown_model", config.provider, config.model, "decider");
	if (!runtime.hasConfiguredAuth(config.provider))
		throw new PiModelConfigurationError("unauthenticated_provider", config.provider, config.model, "decider");
	const seesImages = model.input.includes("image");
	const fill = (text: string) => text.replaceAll("{name}", name);
	const examples = config.examplesPath ? readFileSync(config.examplesPath, "utf8").trim() : "";
	const question: ClassifierBoolQuestion = {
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
		decide: async ({ earlier, recent, media }) => {
			const images: ImageContent[] = [];
			const mediaLabels: string[] = [];
			if (seesImages) {
				for (const item of media) {
					const label = MEDIA_LABEL[item.kind] ?? `${item.kind} 截帧`;
					for (const [index, image] of item.images.entries()) {
						images.push({
							type: "image",
							mimeType: image.mimeType,
							data: Buffer.from(image.bytes).toString("base64"),
						});
						mediaLabels.push(
							item.images.length > 1 ? `#${item.messageId} 的${label} (${index + 1})` : `#${item.messageId} 的${label}`,
						);
					}
				}
			}
			const timeout = AbortSignal.timeout(DECIDER_TIMEOUT_MS);
			try {
				const result = await runtime.classify(
					model,
					{
						state: { earlier, recent, ...(mediaLabels.length > 0 ? { media: mediaLabels } : {}) },
						...(images.length > 0 ? { images } : {}),
						questions: { reply: question },
					},
					{ signal: timeout, timeoutMs: DECIDER_TIMEOUT_MS },
				);
				const answer = result.answers.reply;
				if (result.stopReason !== "stop" || answer?.type !== "bool") {
					log.warn("decider", "failed", { outcome: timeout.aborted ? "timeout" : result.stopReason });
					return null;
				}
				return answer.probability;
			} catch {
				log.warn("decider", "failed", { outcome: timeout.aborted ? "timeout" : "network" });
				return null;
			}
		},
	};
}
