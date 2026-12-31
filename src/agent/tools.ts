import { arr, bool, int, nullable, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";

const ni = () => nullable(int());
const ns = () => nullable(str());
const BASE_PARAMS = {
	ids: opt(arr(int(), { minItems: 1, maxItems: 1000 })),
	since: opt(str()),
	until: opt(str()),
	before_id: opt(int()),
	after_id: opt(int()),
	sender: opt(union([int(), str({ minLength: 1 })])),
	reply_to: opt(int()),
	has_media: opt({ ...oneOf(["photo", "video", "sticker", "document", "any"]), type: "string" }),
	text_contains: opt(str({ minLength: 1 })),
	order: opt({ ...oneOf(["desc", "asc", "relevance"]), type: "string" }),
	limit: opt(int({ minimum: 1, maximum: 2000, default: 100 })),
} as const;
const PARAMETERS = obj(BASE_PARAMS);
const SEMANTIC_PARAMETERS = obj({
	...BASE_PARAMS,
	semantic: opt(
		str({
			minLength: 1,
			maxLength: 500,
			description: "自然语言描述要找的内容，按语义相关度返回完整对话段；不是关键词匹配。",
		}),
	),
});
const ROW = obj({
	id: int(),
	date: str(),
	ts: int(),
	edited: bool(),
	sender: obj({ id: ni(), name: ns(), username: ns(), alias: ns(), is_bot: bool() }),
	text: ns(),
	reply_to: ni(),
	quote: ns(),
	forwarded: bool(),
	media: nullable(obj({ kind: str(), description: ns(), file_name: ns(), file_size: ni() })),
});
const BASE_OUTPUT = { rows: arr(ROW), next_before_id: ni(), next_after_id: ni() } as const;
const OUTPUT = obj(BASE_OUTPUT);
const SEMANTIC_OUTPUT = obj({
	...BASE_OUTPUT,
	matches: opt(arr(obj({ first_id: int(), last_id: int(), score: num(), in_rows: bool() }))),
});

const BASE_DESCRIPTION = "查询本群归档消息（排除控制命令），支持时间、发送者、媒体与关键词过滤。";
const SEMANTIC_DESCRIPTION = `${BASE_DESCRIPTION}
semantic 用自然语言描述按意思召回已索引对话段（最近约半小时尚未索引）；返回最相关对话段的完整非控制消息，matches 列出最多 10 段（first_id/last_id/score/in_rows）。可与其他筛选组合（只保留含命中消息的对话段），不能与 order 同用且无翻页游标；score 仅作本次排序，需读 rows 判断相关性；记得原词/专名/梗时用 text_contains。`;

export type MessagesParams = Static<typeof SEMANTIC_PARAMETERS>;
export const messagesTool = () => ({
	name: "tg_messages" as const,
	description: BASE_DESCRIPTION,
	parameters: PARAMETERS,
	structuredOutputSchema: OUTPUT,
});
export const messagesToolWithSemantic = () => ({
	name: "tg_messages" as const,
	description: SEMANTIC_DESCRIPTION,
	parameters: SEMANTIC_PARAMETERS,
	structuredOutputSchema: SEMANTIC_OUTPUT,
});
