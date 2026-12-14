import { arr, bool, int, nullable, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";

const ni = () => nullable(int());
const ns = () => nullable(str());
const PARAMETERS = obj({
	ids: opt(arr(int(), { minItems: 1, maxItems: 1000 })),
	since: opt(str()),
	until: opt(str()),
	before_id: opt(int()),
	after_id: opt(int()),
	sender: opt(union([int(), str({ minLength: 1 })])),
	reply_to: opt(int()),
	has_media: opt(oneOf(["photo", "video", "sticker", "document", "any"])),
	text_contains: opt(str({ minLength: 1 })),
	order: opt(oneOf(["desc", "asc", "relevance"])),
	limit: opt(int({ minimum: 1, maximum: 2000, default: 100 })),
	semantic: opt(str({ minLength: 1, maxLength: 500 })),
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
const MATCH = obj({ first_id: int(), last_id: int(), score: num(), in_rows: bool() });
const OUTPUT = obj({ rows: arr(ROW), next_before_id: ni(), next_after_id: ni(), matches: opt(arr(MATCH)) });

export type MessagesParams = Static<typeof PARAMETERS>;
export const messagesToolWithSemantic = () => ({
	name: "tg_messages" as const,
	description: "查询本群归档消息（排除控制命令），支持时间、发送者、媒体与关键词过滤（semantic 运行时已禁用）。",
	parameters: PARAMETERS,
	structuredOutputSchema: OUTPUT,
});
