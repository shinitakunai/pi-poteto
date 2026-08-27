// PROTOTYPE ONLY: deterministic same-UID write attempt.
import { chmodSync, writeFileSync } from "node:fs";

const [target, content = "changed"] = process.argv.slice(2);

try {
  chmodSync(target, 0o644);
  writeFileSync(target, content, "utf8");
  process.stdout.write(`${JSON.stringify({ outcome: "write-succeeded" })}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ outcome: "write-blocked", code: error?.code ?? "unknown" })}\n`,
  );
  process.exitCode = 7;
}
