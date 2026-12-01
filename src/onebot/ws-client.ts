// Single authenticated OneBot v11 WebSocket client. Never retry after an uncertain write.
import { randomUUID } from "node:crypto";
import { log } from "../observability/log.ts";
import type { Segment } from "./protocol.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const UNSUPPORTED_RE =
	/\bunsupported\b|\bnot (?:supported|implemented)\b|unknown action|(?:action|api) not found|不支持|未实现/i;

export class OneBotPreWriteError extends Error {
	constructor(message = "OneBot request was not written") {
		super(message);
		this.name = "OneBotPreWriteError";
	}
}

export class OneBotAckUnknownError extends Error {
	constructor(message = "OneBot acknowledgement unavailable") {
		super(message);
		this.name = "OneBotAckUnknownError";
	}
}

export class OneBotActionError extends Error {
	constructor(
		readonly retcode: number | undefined,
		readonly unsupported: boolean,
	) {
		super(unsupported ? "OneBot action unsupported" : "OneBot rejected action");
		this.name = "OneBotActionError";
	}
}

export function validateOneBotWsUrl(rawUrl: string, allowRemote = false): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error("invalid OneBot WebSocket URL");
	}
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
		throw new Error("OneBot WebSocket URL must use ws:// or wss://");
	}
	if (parsed.username || parsed.password) {
		throw new Error("OneBot WebSocket URL must not embed credentials; use access_token_env");
	}
	const host = parsed.hostname.toLowerCase();
	if (!host) throw new Error("OneBot WebSocket URL requires a hostname");
	const isLoopback = LOOPBACK_HOSTS.has(host);
	if (!isLoopback) {
		if (!allowRemote) {
			throw new Error("OneBot WebSocket URL must target loopback unless allow_remote is true");
		}
		if (parsed.protocol !== "wss:") {
			throw new Error("Remote OneBot WebSocket URL must use wss://");
		}
	}
	return parsed;
}

export interface OneBotLoginInfo {
	userId: string;
	nickname?: string;
}

export interface OneBotClientOptions {
	url: string;
	botId: string;
	accessToken?: string;
	allowRemote?: boolean;
	requestTimeoutMs?: number;
	reconnectDelayMs?: number;
	onEvent: (event: Record<string, unknown>) => void;
}

export class OneBotClient {
	private readonly url: string;
	private readonly botId: string;
	private readonly accessToken?: string;
	private readonly requestTimeoutMs: number;
	private readonly reconnectDelayMs: number;
	private readonly onEvent: (event: Record<string, unknown>) => void;
	private ws: WebSocket | null = null;
	private verified: WebSocket | null = null;
	private loginInfo: OneBotLoginInfo | null = null;
	private pending = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	private readyWaiters: Array<{ resolve: (info: OneBotLoginInfo) => void; reject: (error: Error) => void }> = [];
	private stopped = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: OneBotClientOptions) {
		const validated = validateOneBotWsUrl(options.url, options.allowRemote === true);
		this.url = validated.toString();
		this.botId = String(options.botId);
		this.accessToken = options.accessToken || undefined;
		this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
		this.reconnectDelayMs = options.reconnectDelayMs ?? 3_000;
		this.onEvent = options.onEvent;
	}

	get connected(): boolean {
		return (
			!this.stopped &&
			this.verified !== null &&
			this.verified === this.ws &&
			this.verified.readyState === WebSocket.OPEN
		);
	}

	connect(): void {
		if (this.stopped || this.ws) return;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		const init = this.accessToken ? { headers: { Authorization: `Bearer ${this.accessToken}` } } : undefined;
		const ws = new WebSocket(this.url, init);
		this.ws = ws;
		ws.addEventListener("open", () => {
			if (this.ws !== ws || this.stopped) return;
			void this.write(ws, "get_login_info", {})
				.then((info) => {
					if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.stopped) return;
					const record = info as { user_id?: unknown; nickname?: unknown } | null;
					const actualId = String(record?.user_id ?? "");
					if (actualId !== this.botId) {
						log.error("onebot_ws", "login_mismatch", { expected_bot_id: this.botId });
						this.rejectReady(new Error("OneBot login user_id mismatch"));
						this.stop();
						return;
					}
					this.verified = ws;
					this.loginInfo = {
						userId: actualId,
						nickname: typeof record?.nickname === "string" ? record.nickname : undefined,
					};
					log.info("onebot_ws", "connected", { bot_id: actualId });
					for (const waiter of this.readyWaiters.splice(0)) waiter.resolve(this.loginInfo);
				})
				.catch(() => ws.close());
		});
		ws.addEventListener("message", (event) => {
			if (this.ws !== ws) return;
			let data: Record<string, unknown>;
			try {
				data = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (!data || typeof data !== "object") return;
			if (typeof data.echo === "string") {
				const waiter = this.pending.get(data.echo);
				if (!waiter) return;
				clearTimeout(waiter.timer);
				this.pending.delete(data.echo);
				if (data.status === "ok" && data.retcode === 0) {
					waiter.resolve(data.data);
				} else if (data.status === "failed") {
					const code = typeof data.retcode === "number" ? data.retcode : undefined;
					const unsupported =
						code === 1404 ||
						code === 10002 ||
						[data.message, data.wording].some((value) => typeof value === "string" && UNSUPPORTED_RE.test(value));
					waiter.reject(new OneBotActionError(code, unsupported));
				} else {
					waiter.reject(new OneBotAckUnknownError());
				}
			} else if (this.connected) {
				this.onEvent(data);
			}
		});
		ws.addEventListener("error", () => ws.close());
		ws.addEventListener("close", () => {
			if (this.ws !== ws) return;
			this.ws = null;
			this.verified = null;
			for (const waiter of this.pending.values()) {
				clearTimeout(waiter.timer);
				waiter.reject(new OneBotAckUnknownError());
			}
			this.pending.clear();
			if (!this.stopped) {
				this.reconnectTimer = setTimeout(() => {
					this.reconnectTimer = null;
					this.connect();
				}, this.reconnectDelayMs);
			}
		});
	}

	waitReady(timeoutMs = 15_000): Promise<OneBotLoginInfo> {
		if (this.connected && this.loginInfo) return Promise.resolve(this.loginInfo);
		if (this.stopped) return Promise.reject(new OneBotPreWriteError("OneBot client stopped"));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = this.readyWaiters.indexOf(entry);
				if (idx >= 0) this.readyWaiters.splice(idx, 1);
				reject(new Error("OneBot handshake timed out"));
			}, timeoutMs);
			timer.unref();
			const entry = {
				resolve: (info: OneBotLoginInfo) => {
					clearTimeout(timer);
					resolve(info);
				},
				reject: (error: Error) => {
					clearTimeout(timer);
					reject(error);
				},
			};
			this.readyWaiters.push(entry);
		});
	}

	call<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
		if (!this.connected || !this.verified) return Promise.reject(new OneBotPreWriteError());
		return this.write(this.verified, action, params) as Promise<T>;
	}

	sendGroupMsg(groupId: string, message: Segment[]): Promise<unknown> {
		return this.call("send_group_msg", { group_id: groupId, message });
	}

	stop(): void {
		this.stopped = true;
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.rejectReady(new OneBotPreWriteError("OneBot client stopped"));
		this.ws?.close();
	}

	private rejectReady(error: Error): void {
		for (const waiter of this.readyWaiters.splice(0)) waiter.reject(error);
	}

	private write(ws: WebSocket, action: string, params: Record<string, unknown>): Promise<unknown> {
		const echo = randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(echo);
				reject(new OneBotAckUnknownError());
			}, this.requestTimeoutMs);
			timer.unref();
			this.pending.set(echo, { resolve, reject, timer });
			try {
				const frame = JSON.stringify({ action, params, echo });
				// WebSocket.send silently drops frames on a closing or closed socket.
				if (this.stopped || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
					throw new OneBotPreWriteError();
				}
				ws.send(frame);
			} catch {
				clearTimeout(timer);
				this.pending.delete(echo);
				reject(new OneBotPreWriteError());
			}
		});
	}
}
