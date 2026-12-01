#!/usr/bin/env node
// Installation preflight: local configuration/catalog/auth checks, never a generation or Telegram request.
import { parseArgs } from "node:util";
import { ConfigError, configDirectory, loadConfig } from "../src/config.ts";
import {
	createInstalledPiModelRuntime,
	PiModelConfigurationError,
	preflightBotModels,
} from "../src/agent/model-runtime.ts";

export async function main(args = process.argv.slice(2), configDir = configDirectory()): Promise<number> {
	let category = "invalid_arguments";
	try {
		const { values } = parseArgs({
			args,
			options: { models: { type: "boolean" }, help: { type: "boolean", short: "h" } },
		});
		if (values.help) {
			process.stdout.write("Usage: node check-config.js [--models]\n");
			return 0;
		}
		category = "invalid_configuration";
		const config = loadConfig(configDir);
		if (values.models) {
			category = "runtime_unavailable";
			// Pi restores its local catalog and credentials. No explicit network refresh is needed here.
			const runtime = await createInstalledPiModelRuntime({ cwd: config.configDir });
			preflightBotModels(config, runtime);
		}
		process.stdout.write(
			`${JSON.stringify({ ok: true, bot: config.bot.name, models_checked: values.models === true })}\n`,
		);
		return 0;
	} catch (error) {
		if (error instanceof PiModelConfigurationError) category = error.category;
		else if (error instanceof ConfigError) category = "invalid_configuration";
		process.stderr.write(`${JSON.stringify({ ok: false, category })}\n`);
		return 1;
	}
}

if (import.meta.main) process.exitCode = await main();
