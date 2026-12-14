import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from "node:fs";
export type LogRecord = { schema: 1; ts: string; level: string; component: string; event: string; fields?: object };
const C = new Set<unknown>(["timeout", "network", "error"]);
const ok = ([k, v]: [string, unknown]) => Number.isFinite(v) || (k === "category" && C.has(v));
let sink = (line: string): void => {
	process.stdout.write(line);
};
export function setLogSink(next: typeof sink): () => void {
	const prev = sink;
	sink = next;
	return () => {
		sink = prev;
	};
}
export function useDaemonLog(path: string): void {
	sink = (line) => {
		if (existsSync(path) && statSync(path).size >= 8_388_608) renameSync(path, `${path}.1`);
		appendFileSync(path, line, { mode: 0o600 });
	};
}
const mk = (level: string) => (component: string, event: string, raw?: Readonly<Record<string, unknown>>) => {
	try {
		const fields = Object.fromEntries(Object.entries(raw ?? {}).filter(ok));
		sink(`${JSON.stringify({ schema: 1, ts: new Date().toISOString(), level, component, event, fields })}\n`);
	} catch {}
};
export const log = { info: mk("info"), warn: mk("warn"), error: mk("error") };
export function errorCategory(e: unknown): "timeout" | "network" | "error" {
	const s = `${String((e as any)?.name ?? "")}:${String((e as any)?.code ?? (e as any)?.cause?.code ?? "")}`;
	if (/TimeoutError|AbortError|ETIMEDOUT/.test(s)) return "timeout";
	return /FetchError|ECONN|ENOTFOUND|EAI_|EHOST|ENET|EPIPE/.test(s) ? "network" : "error";
}
export function readStructuredLogTail(p: string, bytes = 65_536, max = 100): LogRecord[] {
	const out: LogRecord[] = [];
	try {
		for (const l of readFileSync(p).subarray(-bytes).toString("utf8").split("\n"))
			try {
				out.push(JSON.parse(l));
			} catch {}
	} catch {}
	return out.filter((r) => r?.schema === 1 && typeof r.ts === "string" && typeof r.event === "string").slice(-max);
}
