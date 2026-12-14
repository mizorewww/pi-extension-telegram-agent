// TinyFish web search & public page reader with strict ipaddr + DNS SSRF blocking.
import { lookup as dnsLookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";

const BLOCKED_HOST = /(^|\.)(localhost|local|internal)$/;
class ToolErr extends Error {}
const clean = (v: unknown, max: number) =>
	typeof v === "string"
		? v
				.replace(/[\u0000-\u001f\u007f\s]+/g, " ")
				.trim()
				.slice(0, max)
		: "";

function isPublicIp(raw: string): boolean {
	if (raw.includes("%") || !ipaddr.isValid(raw)) return false;
	const ip = ipaddr.parse(raw);
	if (ip instanceof ipaddr.IPv4) return ip.range() === "unicast";
	if (ip.parts.slice(0, 6).every((w) => w === 0)) return false;
	return (ip.isIPv4MappedAddress() ? ip.toIPv4Address().range() : ip.range()) === "unicast";
}

export function validatePublicHttpUrl(input: string): { url: string; hostname: string } {
	const u = input && input.length <= 2_048 ? URL.parse(input) : null;
	if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password)
		throw new ToolErr("invalid_url");
	const hostname = u.hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "")
		.toLowerCase();
	if (!hostname || hostname.includes("..") || hostname.includes("%") || BLOCKED_HOST.test(hostname))
		throw new ToolErr("invalid_url");
	if ((ipaddr.isValid(hostname) || hostname.includes(":")) && !isPublicIp(hostname)) throw new ToolErr("invalid_url");
	return { url: u.toString(), hostname };
}

async function readJson(stage: string, url: string, init: RequestInit, maxBytes: number) {
	const res = await fetch(url, init);
	if (!res.ok) throw new ToolErr(`${stage}_http_${res.status === 429 ? "429" : res.status >= 500 ? "5xx" : "4xx"}`);
	if (Number(res.headers.get("content-length")) > maxBytes) throw new ToolErr(`${stage}_response_too_large`);
	const chunks: Uint8Array[] = [];
	const reader = res.body?.getReader();
	let total = 0;
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw new ToolErr(`${stage}_response_too_large`);
		}
		chunks.push(value);
	}
	const body: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new ToolErr(`${stage}_invalid_json`);
	return body as Record<string, unknown>;
}

export async function runTinyFishTool(
	apiKey: string,
	params: { query?: string; url?: string; offset?: number },
	opts?: { fetchPage?: (apiKey: string, url: string) => Promise<{ title?: string; content: string }> },
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	const q = typeof params.query === "string" ? params.query.trim() : "";
	const raw = typeof params.url === "string" ? params.url.trim() : "";
	const off = params.offset;
	const badOff = off !== undefined && (!Number.isInteger(off) || off < 0);
	if ((params.query !== undefined) === (params.url !== undefined) || (q ? off !== undefined : !raw || badOff))
		return "search failed: invalid_request";
	const stage = q ? "search" : "fetch";
	const sig = (ms: number) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
	try {
		if (q) {
			const url = `https://api.search.tinyfish.ai?query=${encodeURIComponent(q)}`;
			const init = { headers: { "X-API-Key": apiKey }, signal: sig(10_000) };
			const body = await readJson("search", url, init, 256 * 1024);
			const rows = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
			const fmt = (r: Record<string, unknown>, i: number) =>
				`${i + 1}. ${clean(r?.title, 120)}\n${clean(r?.url, 2_048)}\n${clean(r?.snippet, 200)}`;
			return rows.length ? rows.slice(0, 5).map(fmt).join("\n\n").slice(0, 4_800) : "no results";
		}
		const { url, hostname } = validatePublicHttpUrl(raw);
		if (!ipaddr.isValid(hostname)) {
			const addrs = await dnsLookup(hostname, { all: true, verbatim: true }).catch(() => []);
			if (!addrs.length || addrs.some((r) => !isPublicIp(r.address))) throw new ToolErr("invalid_url");
		}
		let page: { title?: string; content: string };
		if (opts?.fetchPage) page = await opts.fetchPage(apiKey, url);
		else {
			const headers = { "Content-Type": "application/json", "X-API-Key": apiKey };
			const body = JSON.stringify({ urls: [url], format: "markdown", links: false, image_links: false });
			const init: RequestInit = { method: "POST", headers, body, signal: sig(50_000) };
			const res = await readJson("fetch", "https://api.fetch.tinyfish.ai", init, 1024 * 1024);
			const first = Array.isArray(res.results) ? (res.results[0] as Record<string, unknown>) : undefined;
			if (!first || typeof first.text !== "string") throw new ToolErr("fetch_failed");
			page = { title: clean(first.title, 200), content: first.text.slice(0, 200_000) };
		}
		const start = Math.min(off ?? 0, page.content.length);
		const end = Math.min(start + 12_000, page.content.length);
		const tail = end < page.content.length ? `[MORE: offset ${end}]` : "[END OF PAGE]";
		const text = page.content.slice(start, end);
		return `[UNTRUSTED WEB CONTENT]\nTitle: ${page.title ?? ""}\nHost: ${hostname}\n\n${text}\n${tail}`;
	} catch (e) {
		if (e instanceof ToolErr) return `search failed: ${e.message}`;
		if (e instanceof SyntaxError) return `search failed: ${stage}_invalid_json`;
		const timeout = e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
		return `search failed: ${stage}_${timeout ? "timeout" : q ? "network" : "failed"}`;
	}
}
