// Unit/replay tests are hermetic even when a developer's real .env is present.
// Local loopback servers remain available for protocol-level integration tests.

import { isIPv4, Socket } from "node:net";
import { setLogSink } from "../src/observability/log.ts";

// Production writes JSONL to stdout. Tests capture individual events explicitly and keep the
// default suite output quiet, including high-volume boundedness fixtures.
setLogSink(() => {});

process.env.PI_OFFLINE = "1";
const nativeFetch = globalThis.fetch.bind(globalThis);

function isLoopback(hostname: string): boolean {
	const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	return normalized === "::1" || (isIPv4(normalized) && normalized.startsWith("127."));
}

// Node HTTP clients can bypass fetch. Accept only literal loopback addresses for TCP.
Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
	apply(target, socket, args) {
		const params = Array.isArray(args[0]) ? args[0] : args;
		const opts = params[0];
		const host = typeof opts === "object" ? opts.host : typeof params[1] === "string" ? params[1] : undefined;
		if (host !== undefined && !isLoopback(host)) throw new Error("external network is disabled in npm test");
		return Reflect.apply(target, socket, args);
	},
});
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
	let target: URL;
	try {
		target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
	} catch {
		return nativeFetch(input, { ...init, redirect: "error" });
	}
	if ((target.protocol === "http:" || target.protocol === "https:") && !isLoopback(target.hostname)) {
		return Promise.reject(new Error("external network is disabled in npm test"));
	}
	return nativeFetch(input, { ...init, redirect: "error" });
}) as typeof fetch;
