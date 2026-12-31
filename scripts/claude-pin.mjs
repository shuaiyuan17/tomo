// Which Claude Code this build downloads when the SDK's package of it is not installed: the lock is not published.
import { readFile, writeFile } from "node:fs/promises";
import { claudePinFromLock } from "../dist/agent/claude-install.js";

const pin = claudePinFromLock(JSON.parse(await readFile("package-lock.json", "utf-8")));
await writeFile("dist/claude-pin.json", `${JSON.stringify(pin)}\n`);
