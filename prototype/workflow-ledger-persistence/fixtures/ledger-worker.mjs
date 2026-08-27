import { runLedgerAction } from "../lib/ledger.mjs";

const payload = JSON.parse(Buffer.from(process.argv[2], "base64url").toString("utf8"));
try {
  const result = await runLedgerAction(payload);
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
}
