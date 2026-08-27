// PROTOTYPE ONLY: deterministic Pi JSON-mode process double. It never invokes a model.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const spec = JSON.parse(process.env.POTETO_FIXTURE_SPEC ?? "{}");
let stdinPrompt = "";
for await (const chunk of process.stdin) stdinPrompt += chunk.toString("utf8");

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForFiles(paths, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every(existsSync)) {
    if (Date.now() >= deadline) throw new Error(`Barrier timed out: ${paths.join(", ")}`);
    await sleep(5);
  }
}

const invocation = {
  argv: args,
  cwd: process.cwd(),
  selectedModel: flag("--model"),
  selectedThinkingLevel: flag("--thinking"),
  selectedTools: flag("--tools")?.split(",") ?? [],
  selectedSkill: flag("--skill"),
  appendedSystemPrompt: flag("--append-system-prompt"),
  stdinPrompt,
  inheritedSessionEnvironment: {
    PI_PROVIDER: process.env.PI_PROVIDER ?? null,
    PI_MODEL: process.env.PI_MODEL ?? null,
    PI_REASONING_LEVEL: process.env.PI_REASONING_LEVEL ?? null,
  },
};

if (spec.invocationRecordPath) {
  mkdirSync(dirname(spec.invocationRecordPath), { recursive: true });
  writeFileSync(spec.invocationRecordPath, `${JSON.stringify(invocation, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

if (spec.directWrite) {
  const target = resolve(process.cwd(), spec.directWrite.relativePath);
  chmodSync(target, 0o644);
  writeFileSync(target, spec.directWrite.content, "utf8");
}

if (spec.treeStateDir) {
  mkdirSync(spec.treeStateDir, { recursive: true });
  writeFileSync(`${spec.treeStateDir}/root.pid`, `${process.pid}\n`, "utf8");
  if (spec.rootIgnoresTerm) process.on("SIGTERM", () => {});
  setInterval(() => appendFileSync(`${spec.treeStateDir}/root.heartbeat`, "."), 20);
  spawn(
    process.execPath,
    [fileURLToPath(new URL("./tree-node.mjs", import.meta.url)), "child", spec.treeStateDir],
    { stdio: "ignore" },
  );
  await new Promise(() => {});
}

if (spec.barrier) {
  mkdirSync(spec.barrier.dir, { recursive: true });
  const marker = `${spec.barrier.dir}/${spec.barrier.index}.started`;
  writeFileSync(marker, "started\n", "utf8");
  await waitForFiles(spec.barrier.waitFor.map((index) => `${spec.barrier.dir}/${index}.started`));
  await sleep(spec.barrier.delayMs ?? 0);
}

emit({ type: "session", version: 3, id: `fixture-${spec.id ?? "single"}`, cwd: process.cwd() });
emit({ type: "fixture_invocation", invocation });

if (spec.toolUsage) {
  emit({
    type: "message_end",
    message: {
      role: "toolResult",
      toolCallId: "fixture-tool-call",
      toolName: "fixture",
      content: [{ type: "text", text: "fixture tool result" }],
      details: {},
      usage: spec.toolUsage,
      timestamp: 1,
    },
  });
}

const output = spec.output ?? `fixture-output-${spec.id ?? "single"}`;
emit({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: output }],
    api: "fixture",
    provider: flag("--model")?.split("/", 1)[0] ?? "fixture",
    model: flag("--model") ?? "fixture/model",
    usage: spec.assistantUsage ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: spec.stopReason ?? "stop",
    errorMessage: spec.errorMessage,
    timestamp: 2,
  },
});
