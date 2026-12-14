import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type BotConfig, defaultConfigPath, loadConfig } from "../config.ts";

const MODE = 0o600;
export class ConfigWriteError extends Error {}

function writeAtomic(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = join(dirname(path), `.${basename(path)}.tmp-${randomUUID()}`);
	try {
		writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", mode: MODE });
		chmodSync(tmp, MODE);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

function replaceTopLevel(source: string, field: string, value: string): string {
	const anchor = /^([ \t]*)token_env:/m.exec(source);
	if (!anchor) throw new ConfigWriteError("config source has no top-level token_env line");
	const indent = anchor[1]!;
	const rendered = JSON.stringify(value);
	const literal = new RegExp(
		`^(${indent}${field}:[ \\t]*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')(?=[ \\t]*[,\\r\\n])`,
		"m",
	);
	if (literal.test(source)) return source.replace(literal, (_m, prefix: string) => prefix + rendered);
	if (new RegExp(`^${indent}${field}:`, "m").test(source))
		throw new ConfigWriteError(`config field ${field} must be a string literal`);
	return source.replace(anchor[0], `${indent}${field}: ${rendered},\n${anchor[0]}`);
}

export function updateBotModelConfig(
	rootDir: string,
	selection: Pick<BotConfig, "provider" | "model" | "reasoningEffort">,
): { rollback(): void } {
	const root = resolve(rootDir);
	const path = defaultConfigPath(root);
	const stat = lstatSync(path);
	if (stat.isSymbolicLink() || !stat.isFile()) throw new ConfigWriteError("telegram.config.ts must be a regular file");
	const original = readFileSync(path, "utf8");
	let edited = original;
	for (const [field, value] of [
		["provider", selection.provider],
		["model", selection.model],
		["reasoning_effort", selection.reasoningEffort],
	] as const)
		edited = replaceTopLevel(edited, field, value);
	const tmp = join(root, `.telegram.config.edit-${randomUUID()}.ts`);
	writeFileSync(tmp, edited, { encoding: "utf8", flag: "wx", mode: MODE });
	try {
		loadConfig(root, { configPath: tmp });
	} finally {
		rmSync(tmp, { force: true });
	}
	writeAtomic(path, edited);
	return { rollback: () => writeAtomic(path, original) };
}
