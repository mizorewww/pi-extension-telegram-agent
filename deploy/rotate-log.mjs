import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { rotateLogFile } from "../dist/src/observability/log.js";

const logPath = join(process.env.TG_STATE_DIR || "/var/lib/pi-telegram-agent", "daemon.log");
rotateLogFile(logPath);
closeSync(openSync(logPath, "a", 0o600));
