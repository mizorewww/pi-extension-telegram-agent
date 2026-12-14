// Rootless Docker owns isolation; Pi owns file access, shell execution and cancellation.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";

export const BOX_WORKDIR = "/work";
export const BOX_OUTPUT_MAX_BYTES = 1024 * 1024;
export interface BoxConfig {
	name?: string;
	image: string;
	dockerHost: string;
	memory: string;
	cpus: number;
	pids: number;
	network: boolean;
	timezone?: string;
}
export type DockerResult = { code: number; stdout: Uint8Array };
export type DockerOpts = { dockerHost: string; timeoutMs: number };
export type DockerRunner = (args: readonly string[], options: DockerOpts) => Promise<DockerResult>;
export class BoxError extends Error {}

const ISOLATION = "--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --read-only".split(" ");
const SPEC_LABEL = "io.pi-telegram-agent.spec";
const DOCKER_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

export const runDocker: DockerRunner = (args, { dockerHost, timeoutMs }) =>
	new Promise((resolve) => {
		const opts = { env: DOCKER_ENV, encoding: "buffer" as const, timeout: timeoutMs, maxBuffer: BOX_OUTPUT_MAX_BYTES };
		execFile("docker", ["--host", dockerHost, ...args], opts, (err, stdout) =>
			resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout }),
		);
	});

export function normalizeBoxPath(path: string): string {
	const value = path.startsWith("/") ? path : `${BOX_WORKDIR}/${path}`;
	if (/[\0\n\r]/.test(value) || value.split("/").includes("..")) throw new BoxError("path must stay inside /work");
	const norm = `/${value
		.split("/")
		.filter((p) => p && p !== ".")
		.join("/")}`;
	if (norm !== BOX_WORKDIR && !norm.startsWith(`${BOX_WORKDIR}/`)) throw new BoxError("path must stay inside /work");
	return norm;
}

export function isolationArgs(network: boolean, volume = "tg-work", timezone?: string): string[] {
	const args = [...ISOLATION, "--network", network ? "bridge" : "none", "--env", `HOME=${BOX_WORKDIR}/.home`];
	if (timezone) args.push("--env", `TZ=${timezone}`);
	return [...args, "--volume", `${volume}:${BOX_WORKDIR}`];
}

export class WorkBox {
	readonly container: string;
	readonly volume: string;
	readonly env: ExecutionEnv;
	private lifecycle = Promise.resolve();
	private resetting: Promise<void> | null = null;
	constructor(
		private readonly config: BoxConfig,
		private readonly docker: DockerRunner = runDocker,
		environment?: ExecutionEnv,
	) {
		this.container = config.name ?? "tg-box";
		this.volume = this.container === "tg-box" ? "tg-work" : `${this.container}-work`;
		const base = ["docker", "--host", config.dockerHost, "exec", "--interactive", this.container];
		const connection = new Connection({
			command: async () => {
				await this.ensure();
				return [...base, "/usr/local/bin/pi-env"];
			},
		});
		this.env = environment ?? new RemoteExecutionEnv({ connection, id: this.volume, cwd: BOX_WORKDIR });
	}
	private call = (a: readonly string[]) => this.docker(a, { dockerHost: this.config.dockerHost, timeoutMs: 60_000 });
	private specHash(imageId = this.config.image): string {
		const c = this.config;
		const data = JSON.stringify([imageId, this.volume, c.network, c.memory, c.cpus, c.pids, c.timezone ?? ""]);
		return createHash("sha256").update(data).digest("hex").slice(0, 16);
	}
	runArgs(spec = this.specHash()): string[] {
		const c = this.config;
		const args = ["run", "--detach", "--name", this.container, "--hostname", "box"];
		args.push("--label", `${SPEC_LABEL}=${spec}`, ...isolationArgs(c.network, this.volume, c.timezone));
		args.push("--tmpfs", "/tmp:rw,nosuid,nodev,size=256m", "--memory", c.memory, "--cpus", String(c.cpus));
		args.push("--pids-limit", String(c.pids), "--workdir", BOX_WORKDIR, c.image, "sleep", "infinity");
		return args;
	}
	private exclusive(action: () => Promise<void>): Promise<void> {
		const work = this.lifecycle.then(action);
		this.lifecycle = work.catch(() => {});
		return work;
	}
	ensure = (): Promise<void> =>
		this.exclusive(async () => {
			const dec = new TextDecoder();
			const img = await this.call(["image", "inspect", "--format", "{{.Id}}", this.config.image]);
			const spec = this.specHash(img.code === 0 ? dec.decode(img.stdout).trim() : this.config.image);
			const fmt = `{{.State.Running}} {{index .Config.Labels "${SPEC_LABEL}"}}`;
			const state = await this.call(["inspect", "--format", fmt, this.container]);
			if (state.code === 0 && dec.decode(state.stdout).trim() === `true ${spec}`) return;
			if (state.code === 0) await this.call(["rm", "--force", this.container]);
			const mkdir = ["exec", this.container, "mkdir", "-p", `${BOX_WORKDIR}/.home`, `${BOX_WORKDIR}/inbox`];
			for (const args of [this.runArgs(spec), mkdir]) {
				if ((await this.call(args)).code !== 0) throw new BoxError("box start failed");
			}
		});
	interrupt = (): Promise<void> => this.exclusive(() => this.call(["kill", this.container]).then(() => {}));
	reset(): Promise<void> {
		this.resetting ??= this.exclusive(async () => {
			if ((await this.call(["rm", "--force", this.container])).code !== 0) {
				if ((await this.call(["inspect", this.container])).code === 0) throw new BoxError("box removal failed");
			}
			if ((await this.call(["volume", "rm", "--force", this.volume])).code !== 0)
				throw new BoxError("box reset failed");
		}).finally(() => {
			this.resetting = null;
		});
		return this.resetting;
	}
	async writeFile(path: string, bytes: Uint8Array): Promise<string> {
		const target = normalizeBoxPath(path);
		getOrThrow(await this.env.createDir(dirname(target), { recursive: true }, BACKGROUND_CONTEXT));
		getOrThrow(await this.env.writeFile(target, bytes, BACKGROUND_CONTEXT));
		return target;
	}
	async copyOut(path: string, maxBytes: number): Promise<{ name: string; bytes: Uint8Array }> {
		const ctx = BACKGROUND_CONTEXT;
		const real = normalizeBoxPath(getOrThrow(await this.env.canonicalPath(normalizeBoxPath(path), ctx)));
		const reader = getOrThrow(await this.env.openBinaryReader(real, { noFollow: true }, ctx));
		try {
			const info = getOrThrow(await reader.info(ctx));
			if (maxBytes < 0 || info.kind !== "file" || info.size > maxBytes)
				throw new BoxError("attachment must be a bounded regular file");
			const bytes = getOrThrow(await reader.read(0, maxBytes + 1, ctx));
			if (bytes.length > maxBytes) throw new BoxError("file too large");
			return { name: basename(real), bytes };
		} finally {
			await reader.close(ctx);
		}
	}
}
