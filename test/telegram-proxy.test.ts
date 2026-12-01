// Telegram proxy invariant: HTTP CONNECT tunneling streams responses without buffering unbounded downloads or leaking secrets.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { BotApi, fetchViaHttpProxy } from "../src/telegram/api.ts";

interface ConnectProxyHandle {
	url: string;
	seenTargets: string[];
	seenAuth: (string | undefined)[];
	relayedBytes(): number;
	close(): Promise<void>;
}

async function startConnectProxy(options: { rejectStatus?: number } = {}): Promise<ConnectProxyHandle> {
	const seenTargets: string[] = [];
	const seenAuth: (string | undefined)[] = [];
	let relayed = 0;
	const sockets = new Set<Duplex>();
	const server = http.createServer((_req, res) => {
		res.writeHead(405);
		res.end();
	});
	server.on("connect", (req, clientSocket, head) => {
		seenTargets.push(req.url ?? "");
		seenAuth.push(req.headers["proxy-authorization"]);
		sockets.add(clientSocket);
		clientSocket.on("close", () => sockets.delete(clientSocket));
		if (options.rejectStatus) {
			clientSocket.end(`HTTP/1.1 ${options.rejectStatus} Proxy Rejected\r\n\r\n`);
			return;
		}
		const target = req.url ?? "";
		const sep = target.lastIndexOf(":");
		const host = target.slice(0, sep).replace(/^\[|\]$/g, "");
		const port = Number(target.slice(sep + 1));
		// Hermetic test guard: only tunnel to loopback.
		if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
			clientSocket.end("HTTP/1.1 403 Loopback Only\r\n\r\n");
			return;
		}
		const upstream = net.connect(port, host, () => {
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) {
				relayed += head.byteLength;
				upstream.write(head);
			}
			upstream.on("data", (chunk: Buffer) => {
				relayed += chunk.byteLength;
			});
			clientSocket.on("data", (chunk: Buffer) => {
				relayed += chunk.byteLength;
			});
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});
		sockets.add(upstream);
		upstream.on("close", () => sockets.delete(upstream));
		upstream.on("error", () => clientSocket.destroy());
		clientSocket.on("error", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		seenTargets,
		seenAuth,
		relayedBytes: () => relayed,
		async close() {
			for (const sock of sockets) sock.destroy();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

test("fetchViaHttpProxy tunnels JSON, FormData, proxy auth, streaming cancel, and aborts", async () => {
	let streamedChunks = 0;
	let streamAbortedEarly = false;
	const target = http.createServer(async (req, res) => {
		if (req.url === "/json" && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, echo: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
			return;
		}
		if (req.url === "/upload" && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const body = Buffer.concat(chunks).toString("utf8");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ct: req.headers["content-type"], hasHello: body.includes("hello-proxy") }));
			return;
		}
		if (req.url === "/stream") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			const chunk = Buffer.alloc(64 * 1024, 0x61);
			const interval = setInterval(() => {
				if (res.destroyed || streamedChunks >= 100) {
					clearInterval(interval);
					if (!res.destroyed) res.end();
					return;
				}
				streamedChunks++;
				res.write(chunk);
			}, 5);
			req.on("close", () => {
				clearInterval(interval);
				if (streamedChunks < 100) streamAbortedEarly = true;
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	const targetPort = (target.address() as AddressInfo).port;
	const proxy = await startConnectProxy();
	const proxyWithAuth = proxy.url.replace("http://", "http://alice:s3cr3t@");

	try {
		// JSON POST + Proxy-Authorization header; prove bytes traversed the CONNECT tunnel (no direct bypass)
		const beforeJsonBytes = proxy.relayedBytes();
		const jsonRes = await fetchViaHttpProxy(proxyWithAuth, `http://127.0.0.1:${targetPort}/json`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ping: 1 }),
		});
		assert.equal(jsonRes.status, 200);
		assert.deepEqual(await jsonRes.json(), { ok: true, echo: { ping: 1 } });
		assert.equal(proxy.seenAuth[0], `Basic ${Buffer.from("alice:s3cr3t").toString("base64")}`);
		assert.ok(proxy.relayedBytes() > beforeJsonBytes, "JSON request/response must traverse CONNECT tunnel");

		// Multipart FormData upload streamed through the CONNECT tunnel
		const beforeUploadBytes = proxy.relayedBytes();
		const form = new FormData();
		form.append("note", "hello-proxy");
		form.append("file", new Blob([new Uint8Array([1, 2, 3])]), "sample.bin");
		const uploadRes = await fetchViaHttpProxy(proxy.url, `http://127.0.0.1:${targetPort}/upload`, {
			method: "POST",
			body: form,
		});
		assert.equal(uploadRes.status, 200);
		const uploadBody = (await uploadRes.json()) as { ct: string; hasHello: boolean };
		assert.match(uploadBody.ct, /^multipart\/form-data; boundary=/);
		assert.equal(uploadBody.hasHello, true);
		assert.ok(proxy.relayedBytes() > beforeUploadBytes, "multipart upload must traverse CONNECT tunnel");

		// Streaming response: cancelling the reader stops upstream before buffering all chunks
		const beforeStreamBytes = proxy.relayedBytes();
		const streamRes = await fetchViaHttpProxy(proxy.url, `http://127.0.0.1:${targetPort}/stream`);
		assert.equal(streamRes.status, 200);
		const reader = streamRes.body!.getReader();
		const first = await reader.read();
		assert.equal(first.done, false);
		assert.ok(first.value!.byteLength > 0);
		assert.equal(first.value![0], 0x61);
		assert.ok(proxy.relayedBytes() > beforeStreamBytes, "streaming response must traverse CONNECT tunnel");
		await reader.cancel();
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(streamAbortedEarly, true);
		assert.ok(streamedChunks < 100);

		// Malformed percent-encoded credentials fail cleanly before dialing
		await assert.rejects(
			fetchViaHttpProxy("http://user:%ZZ@127.0.0.1:9/", `http://127.0.0.1:${targetPort}/json`),
			/invalid proxy credentials encoding/,
		);

		// Pre-aborted signal rejects immediately (before encoding FormData or dialing)
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		await assert.rejects(
			fetchViaHttpProxy(proxy.url, `http://127.0.0.1:${targetPort}/json`, { body: form, signal: controller.signal }),
			{ message: "cancelled" },
		);
	} finally {
		await proxy.close();
		target.closeAllConnections();
		await new Promise<void>((resolve) => target.close(() => resolve()));
	}
});

test("BotApi routes through proxy and redacts token and proxy credentials on errors", async () => {
	const proxy = await startConnectProxy({ rejectStatus: 502 });
	const secretToken = "999999:TEST_SECRET_BOT_TOKEN";
	const proxySecret = "p4ssw0rdSecret";
	const proxyWithCreds = proxy.url.replace("http://", `http://user:${proxySecret}@`);
	const api = new BotApi(secretToken, proxyWithCreds);

	try {
		await assert.rejects(api.call("getMe"), (err: unknown) => {
			assert.ok(err instanceof Error);
			assert.match(err.message, /proxy CONNECT failed: HTTP 502/);
			assert.ok(!err.message.includes(secretToken));
			assert.ok(!err.message.includes(proxySecret));
			return true;
		});
		await assert.rejects(api.downloadFile("photos/a.jpg"), /proxy CONNECT failed: HTTP 502/);
		assert.deepEqual(proxy.seenTargets, ["api.telegram.org:443", "api.telegram.org:443"]);
	} finally {
		await proxy.close();
	}

	// Direct fetch error redaction remains intact
	const directApi = new BotApi(secretToken);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => {
		throw new Error(`network down for https://api.telegram.org/bot${secretToken}/getMe`);
	}) as typeof fetch;
	try {
		await assert.rejects(directApi.call("getMe"), (err: unknown) => {
			assert.ok(err instanceof Error);
			assert.ok(!err.message.includes(secretToken));
			assert.ok(err.message.includes("[REDACTED]"));
			return true;
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("loadConfig validates optional telegram_proxy from config or .env", () => {
	const dir = mkdtempSync(join(tmpdir(), "tg-proxy-cfg-"));
	const prevEnv = process.env.telegram_proxy;
	delete process.env.telegram_proxy;
	try {
		writeFileSync(join(dir, "persona.md"), "Test persona\n");
		writeFileSync(join(dir, ".env"), "telegram_bot_token: 123:ABC\ntelegram_proxy: http://127.0.0.1:7890\n");
		writeFileSync(
			join(dir, "telegram.config.ts"),
			`export default { group_peer_id: 123456, token_env: "telegram_bot_token", persona_path: "persona.md", provider: "openai", model: "gpt-test" };\n`,
		);
		const fromEnv = loadConfig(dir, { stateDir: join(dir, "state") });
		assert.equal(fromEnv.telegramProxy, "http://127.0.0.1:7890");

		writeFileSync(
			join(dir, "telegram.config.ts"),
			`export default { group_peer_id: 123456, token_env: "telegram_bot_token", persona_path: "persona.md", provider: "openai", model: "gpt-test", telegram_proxy: "https://proxy.example:8443" };\n`,
		);
		const fromConfig = loadConfig(dir, { stateDir: join(dir, "state") });
		assert.equal(fromConfig.telegramProxy, "https://proxy.example:8443");

		writeFileSync(
			join(dir, "telegram.config.ts"),
			`export default { group_peer_id: 123456, token_env: "telegram_bot_token", persona_path: "persona.md", provider: "openai", model: "gpt-test", telegram_proxy: "socks5://127.0.0.1:1080" };\n`,
		);
		assert.throws(
			() => loadConfig(dir, { stateDir: join(dir, "state") }),
			(err: unknown) => err instanceof ConfigError && err.errors.some((e) => e.includes("telegram_proxy")),
		);

		// Credential-bearing proxy URLs are rejected in telegram.config.ts
		writeFileSync(
			join(dir, "telegram.config.ts"),
			`export default { group_peer_id: 123456, token_env: "telegram_bot_token", persona_path: "persona.md", provider: "openai", model: "gpt-test", telegram_proxy: "https://user:pass@proxy.example:8443" };\n`,
		);
		assert.throws(
			() => loadConfig(dir, { stateDir: join(dir, "state") }),
			(err: unknown) => err instanceof ConfigError && err.errors.some((e) => e.includes(".env")),
		);

		// Non-loopback credential-bearing proxy in .env requires https://
		writeFileSync(
			join(dir, "telegram.config.ts"),
			`export default { group_peer_id: 123456, token_env: "telegram_bot_token", persona_path: "persona.md", provider: "openai", model: "gpt-test" };\n`,
		);
		writeFileSync(
			join(dir, ".env"),
			"telegram_bot_token: 123:ABC\ntelegram_proxy: http://user:pass@proxy.example:8080\n",
		);
		assert.throws(
			() => loadConfig(dir, { stateDir: join(dir, "state") }),
			(err: unknown) => err instanceof ConfigError && err.errors.some((e) => e.includes("https://")),
		);

		// HTTPS credential-bearing proxy in .env is accepted
		writeFileSync(
			join(dir, ".env"),
			"telegram_bot_token: 123:ABC\ntelegram_proxy: https://user:pass@proxy.example:8443\n",
		);
		const fromHttpsAuthEnv = loadConfig(dir, { stateDir: join(dir, "state") });
		assert.equal(fromHttpsAuthEnv.telegramProxy, "https://user:pass@proxy.example:8443");
	} finally {
		if (prevEnv !== undefined) process.env.telegram_proxy = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});
