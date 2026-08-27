// PROTOTYPE ONLY: descendants that ignore SIGTERM so process-group escalation is observable.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [kind, stateDir] = process.argv.slice(2);
writeFileSync(`${stateDir}/${kind}.pid`, `${process.pid}\n`, "utf8");
process.on("SIGTERM", () => {});
setInterval(() => appendFileSync(`${stateDir}/${kind}.heartbeat`, "."), 20);

if (kind === "child") {
  spawn(process.execPath, [fileURLToPath(import.meta.url), "grandchild", stateDir], {
    stdio: "ignore",
  });
}

await new Promise(() => {});
