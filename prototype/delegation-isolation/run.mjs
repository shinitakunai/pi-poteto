// PROTOTYPE ONLY: one-command deterministic evidence harness; no model calls are made.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  resolveModelTarget,
  runDelegation,
  runParallelDelegation,
  sha256,
} from "./lib/delegate.mjs";

const prototypeDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(prototypeDir, "../..");
const evidenceDir = resolve(prototypeDir, "evidence");
const scratchDir = resolve(prototypeDir, ".scratch");
const fixturePi = resolve(prototypeDir, "fixtures/fake-pi.mjs");
const directWriter = resolve(prototypeDir, "fixtures/direct-write.mjs");
const packageFixture = resolve(prototypeDir, "package-fixture");
const role = {
  name: "poteto-prototype-probe",
  path: resolve(packageFixture, "roles/probe/SKILL.md"),
  prompt: readFileSync(resolve(packageFixture, "roles/probe/SKILL.md"), "utf8"),
};
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const WRITE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

function shell(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

function usage(seed) {
  return {
    input: seed,
    output: seed + 1,
    cacheRead: seed + 2,
    cacheWrite: seed + 3,
    totalTokens: seed * 4 + 6,
    cost: {
      input: seed / 1000,
      output: (seed + 1) / 1000,
      cacheRead: (seed + 2) / 1000,
      cacheWrite: (seed + 3) / 1000,
      total: (seed * 4 + 6) / 1000,
    },
  };
}

function largeOutput(label, lineCount) {
  return Array.from(
    { length: lineCount },
    (_, index) => `${label}-${String(index).padStart(4, "0")}-${"é".repeat(24)}`,
  ).join("\n");
}

function normalizeString(value) {
  return value
    .replaceAll(evidenceDir, "<evidence>")
    .replaceAll(scratchDir, "<scratch>")
    .replaceAll(repoRoot, "<repo>")
    .replaceAll(process.execPath, "<node>")
    .replaceAll(process.env.HOME, "<home>");
}

function normalize(value) {
  if (typeof value === "string") return normalizeString(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalize(child)]));
  }
  return value;
}

async function writeJson(relativePath, value) {
  const destination = resolve(evidenceDir, relativePath);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(normalize(value), null, 2)}\n`, "utf8");
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function waitFor(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${message}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function resultContract(result) {
  return {
    schemaVersion: result.schemaVersion,
    id: result.id,
    status: result.status,
    target: result.target,
    task: result.task,
    cwd: result.cwd,
    output: result.output,
    usage: result.usage,
    exit: result.exit,
    termination: result.termination,
    invocation: result.invocation,
  };
}

async function runFixture(options) {
  return runDelegation({
    command: process.execPath,
    commandPrefixArgs: [fixturePi],
    role,
    tools: READ_ONLY_TOOLS,
    cwd: repoRoot,
    outputRoot: resolve(evidenceDir, "runs"),
    ...options,
  });
}

async function captureSourceAudit() {
  const piBin = shell("bash", ["-lc", "command -v pi"]);
  const piEntrypoint = realpathSync(piBin);
  const piRoot = resolve(dirname(piEntrypoint), "..");
  const packageJson = JSON.parse(await readFile(resolve(piRoot, "package.json"), "utf8"));
  assert(packageJson.version === "0.84.1", `expected Pi 0.84.1, found ${packageJson.version}`);

  const subagentIndexPath = resolve(piRoot, "examples/extensions/subagent/index.ts");
  const subagentAgentsPath = resolve(piRoot, "examples/extensions/subagent/agents.ts");
  const source = await readFile(subagentIndexPath, "utf8");
  const sourceLines = source.split("\n");
  const lineFrom = (contents, fragment) => {
    const lines = contents.split("\n");
    const index = lines.findIndex((candidate) => candidate.includes(fragment));
    assert(index !== -1, `source fragment not found: ${fragment}`);
    return { line: index + 1, text: lines[index].trim() };
  };
  const line = (fragment) => lineFrom(source, fragment);
  const printModeSource = await readFile(resolve(piRoot, "dist/modes/print-mode.js"), "utf8");
  const bashToolSource = await readFile(resolve(piRoot, "dist/core/tools/bash.js"), "utf8");
  const shellSource = await readFile(resolve(piRoot, "dist/utils/shell.js"), "utf8");

  const installedGenericIndex = resolve(
    process.env.PI_CODING_AGENT_DIR ?? resolve(process.env.HOME, ".pi/agent"),
    "extensions/subagent/index.ts",
  );
  const installedGenericAgents = resolve(dirname(installedGenericIndex), "agents.ts");
  const genericPresent = existsSync(installedGenericIndex) && existsSync(installedGenericAgents);
  const bundledIndexSha = sha256(source);
  const bundledAgentsSha = sha256(await readFile(subagentAgentsPath, "utf8"));
  const genericIndexSha = genericPresent ? sha256(await readFile(installedGenericIndex, "utf8")) : null;
  const genericAgentsSha = genericPresent ? sha256(await readFile(installedGenericAgents, "utf8")) : null;

  const consulted = [
    "README.md",
    "docs/extensions.md",
    "docs/packages.md",
    "docs/skills.md",
    "docs/sdk.md",
    "docs/environment-variables.md",
    "docs/security.md",
    "docs/containerization.md",
    "docs/json.md",
    "docs/models.md",
    "examples/extensions/README.md",
    "examples/extensions/subagent/README.md",
    "examples/extensions/subagent/agents.ts",
    "examples/extensions/subagent/index.ts",
    "examples/extensions/sandbox/index.ts",
    "examples/extensions/sandbox/package.json",
    "examples/extensions/gondolin/index.ts",
    "examples/extensions/gondolin/package.json",
    "examples/extensions/truncated-tool.ts",
    "examples/extensions/permission-gate.ts",
    "examples/extensions/protected-paths.ts",
    "examples/extensions/bash-spawn-hook.ts",
    "examples/extensions/dynamic-resources/index.ts",
    "dist/modes/print-mode.js",
    "dist/core/tools/bash.js",
    "dist/utils/shell.js"
  ];
  const consultedSources = [];
  for (const relativePath of consulted) {
    const content = await readFile(resolve(piRoot, relativePath), "utf8");
    consultedSources.push({ path: relativePath, sha256: sha256(content), bytes: Buffer.byteLength(content) });
  }

  const audit = {
    pi: {
      package: packageJson.name,
      version: packageJson.version,
      root: piRoot,
      consultedSources,
    },
    bundledSubagent: {
      indexSha256: bundledIndexSha,
      agentsSha256: bundledAgentsSha,
      observations: {
        maxConcurrency: line("const MAX_CONCURRENCY = 4"),
        parallelOnlyCap: line("const PER_TASK_OUTPUT_CAP = 50 * 1024"),
        optionalModel: line('if (agent.model) args.push("--model", agent.model)'),
        optionalTools: line('if (agent.tools && agent.tools.length > 0) args.push("--tools"'),
        promptPathPassedAsText: line('args.push("--append-system-prompt", tmpPromptPath)'),
        childSpawn: line("const proc = spawn(invocation.command, invocation.args"),
        directTermOnly: line('proc.kill("SIGTERM")'),
        ineffectiveEscalationGuard: line('if (!proc.killed) proc.kill("SIGKILL")'),
        parallelTruncationCall: line("const output = truncateParallelOutput(getResultOutput(r))"),
        returnedIsErrorProperty: line("isError: true"),
      },
      absentByFullSourceCheck: {
        thinkingFlag: !source.includes('"--thinking"'),
        detachedProcessGroup: !source.includes("detached: true"),
        packageRelativeImportMetaDiscovery: !source.includes("import.meta.url"),
        checkoutProvisioning: !source.includes("worktree"),
        retainedOutputFile: !source.includes("fullOutputPath"),
        osSandbox: !source.includes("sandbox-exec") && !source.includes("SandboxManager") && !source.includes("Gondolin"),
      },
    },
    sanitizedPiChildTermination: {
      printModeSigtermCleanup: lineFrom(printModeSource, "killTrackedDetachedChildren();"),
      bashUsesDetachedGroup: lineFrom(bashToolSource, 'detached: process.platform !== "win32"'),
      bashTracksChildGroup: lineFrom(bashToolSource, "trackDetachedChildPid(child.pid)"),
      trackedGroupKill: lineFrom(shellSource, 'process.kill(-pid, "SIGKILL")'),
      interpretation: "A graceful SIGTERM lets Pi print mode kill tracked built-in bash process groups before exit; the outer Poteto supervisor still needs its own grace/escalation and group verification.",
    },
    installedGeneric: {
      present: genericPresent,
      indexSha256: genericIndexSha,
      agentsSha256: genericAgentsSha,
      byteIdenticalToBundledExample:
        genericPresent && genericIndexSha === bundledIndexSha && genericAgentsSha === bundledAgentsSha,
    },
  };
  assert(audit.installedGeneric.byteIdenticalToBundledExample, "installed generic tool should match bundled example");
  await writeJson("traces/source-audit.json", audit);
  return audit;
}

async function proveModelPropagation() {
  const staleEnv = {
    PI_PROVIDER: "stale-provider",
    PI_MODEL: "stale-model",
    PI_REASONING_LEVEL: "off",
  };
  const inheritRecord = resolve(evidenceDir, "traces/inherit-parent-observed.json");
  const inherited = await runFixture({
    id: "inherit-parent",
    target: { model: "inherit-parent" },
    parent: { provider: "openai-codex", model: "gpt-5.6-sol", thinkingLevel: "xhigh" },
    task: "prove inherited target",
    env: {
      ...staleEnv,
      POTETO_FIXTURE_SPEC: JSON.stringify({
        id: "inherit-parent",
        output: "inherit-parent-ok",
        assistantUsage: usage(1),
        invocationRecordPath: inheritRecord,
      }),
    },
  });
  const inheritObserved = await readJson(inheritRecord);
  assert(inheritObserved.selectedModel === "openai-codex/gpt-5.6-sol", "inherited model must be exact");
  assert(inheritObserved.selectedThinkingLevel === "xhigh", "inherited thinking must be exact");
  assert(inheritObserved.stdinPrompt === "Task: prove inherited target", "task stdin payload drifted");
  assert(inheritObserved.argv.includes(role.prompt), "package role text was not passed as append-system-prompt content");
  assert(inheritObserved.inheritedSessionEnvironment.PI_MODEL === "stale-model", "stale env fixture missing");

  const explicitRecord = resolve(evidenceDir, "traces/explicit-observed.json");
  const explicit = await runFixture({
    id: "explicit",
    target: { model: "gateway/team/model:v2", thinkingLevel: "max" },
    parent: { provider: "ignored", model: "ignored", thinkingLevel: "low" },
    task: "prove explicit target",
    env: {
      ...staleEnv,
      POTETO_FIXTURE_SPEC: JSON.stringify({
        id: "explicit",
        output: "explicit-ok",
        assistantUsage: usage(2),
        invocationRecordPath: explicitRecord,
      }),
    },
  });
  const explicitObserved = await readJson(explicitRecord);
  assert(explicitObserved.selectedModel === "gateway/team/model:v2", "model ID after first slash must be preserved");
  assert(explicitObserved.selectedThinkingLevel === "max", "explicit thinking must be exact");
  assert(explicitObserved.stdinPrompt === "Task: prove explicit target", "explicit task stdin payload drifted");
  assert(explicitObserved.argv.includes(role.prompt), "explicit package role text was not passed as content");

  let invalidRejected = false;
  try {
    resolveModelTarget({ model: "gateway/team/model:v2" }, {});
  } catch {
    invalidRejected = true;
  }
  assert(invalidRejected, "explicit target without thinking must fail preflight");

  await writeJson("traces/model-propagation.json", {
    inherited: { observed: inheritObserved, result: resultContract(inherited) },
    explicit: { observed: explicitObserved, result: resultContract(explicit) },
    invalidTargetWithoutThinking: { rejectedBeforeSpawn: invalidRejected },
  });
}

async function proveSingleResultAndTruncation() {
  const output = largeOutput("single", 2205);
  const result = await runFixture({
    id: "single-large",
    target: { model: "inherit-parent" },
    parent: { provider: "fixture-provider", model: "fixture/model:1", thinkingLevel: "high" },
    task: "produce deterministic large output",
    env: {
      POTETO_FIXTURE_SPEC: JSON.stringify({
        id: "single-large",
        output,
        toolUsage: usage(3),
        assistantUsage: usage(5),
      }),
    },
  });
  const retained = await readFile(result.output.fullOutputPath, "utf8");
  assert(result.output.truncated, "single output must truncate");
  assert(result.output.previewBytes <= DEFAULT_MAX_BYTES, "single preview byte cap exceeded");
  assert(result.output.previewLines <= DEFAULT_MAX_LINES, "single preview line cap exceeded");
  assert(retained === output, "single full output was not retained byte-for-byte");
  assert(result.output.sha256 === sha256(output), "single full-output hash mismatch");
  assert(result.usage.input === 8, "tool and assistant usage must both be aggregated");

  const failed = await runFixture({
    id: "single-failed",
    target: { model: "inherit-parent" },
    parent: { provider: "fixture-provider", model: "fixture/model:1", thinkingLevel: "high" },
    task: "produce deterministic model failure",
    env: {
      POTETO_FIXTURE_SPEC: JSON.stringify({
        id: "single-failed",
        output: "partial-before-failure",
        assistantUsage: usage(7),
        stopReason: "error",
        errorMessage: "fixture model failure",
      }),
    },
  });
  assert(failed.status === "failed", "model error must produce failed status");
  assert(failed.exit.errorMessage === "fixture model failure", "model error diagnostic was lost");
  assert((await readFile(failed.output.fullOutputPath, "utf8")) === "partial-before-failure", "failure output was not retained");
  await writeJson("traces/single-result.json", {
    completedAndTruncated: resultContract(result),
    failedWithRetainedPartialOutput: resultContract(failed),
  });
}

async function proveParallelContract() {
  const barrierDir = resolve(scratchDir, "parallel-barrier");
  const outputs = ["arm-0", "arm-1", largeOutput("parallel-arm-2", 2205), "arm-3"];
  const tasks = outputs.map((output, index) => ({ id: `parallel-${index}`, output, index }));
  const parallel = await runParallelDelegation(tasks, {
    maxConcurrency: 2,
    run: async (item, index) =>
      runFixture({
        id: item.id,
        target: { model: "inherit-parent" },
        parent: { provider: "fixture-provider", model: "fixture-model", thinkingLevel: "medium" },
        task: `parallel arm ${index}`,
        env: {
          POTETO_FIXTURE_SPEC: JSON.stringify({
            id: item.id,
            output: item.output,
            assistantUsage: usage(index + 1),
            barrier: {
              dir: barrierDir,
              index,
              waitFor: index < 2 ? [0, 1] : [2, 3],
              delayMs: index % 2 === 0 ? 200 : 5,
            },
          }),
        },
      }),
  });

  const completionOrder = parallel.schedulerTrace
    .filter((event) => event.event === "finish")
    .map((event) => event.index);
  assert(parallel.maxActive === 2, "parallel scheduler must reach and not exceed concurrency 2");
  assert(completionOrder.join(",") === "1,0,3,2", `unexpected completion order ${completionOrder}`);
  assert(parallel.results.map((result) => result.id).join(",") === "parallel-0,parallel-1,parallel-2,parallel-3", "results must remain request ordered");
  assert(parallel.results[2].output.truncated, "parallel large output must use the same truncation contract");
  assert(
    (await readFile(parallel.results[2].output.fullOutputPath, "utf8")) === outputs[2],
    "parallel full output was not retained",
  );
  await writeJson("traces/parallel-result.json", {
    ...parallel,
    results: parallel.results.map(resultContract),
    observedCompletionOrder: completionOrder,
    returnedResultOrder: parallel.results.map((result) => result.id),
  });
}

async function proveCancellationTreeTermination() {
  const treeStateDir = resolve(scratchDir, "tree-state");
  await mkdir(treeStateDir, { recursive: true });
  const controller = new AbortController();
  const running = runFixture({
    id: "cancel-tree",
    target: { model: "inherit-parent" },
    parent: { provider: "fixture-provider", model: "fixture-model", thinkingLevel: "low" },
    task: "wait forever with descendants",
    signal: controller.signal,
    terminationGraceMs: 100,
    env: {
      POTETO_FIXTURE_SPEC: JSON.stringify({ id: "cancel-tree", treeStateDir }),
    },
  });
  const pidPaths = ["root", "child", "grandchild"].map((name) => resolve(treeStateDir, `${name}.pid`));
  await waitFor(() => pidPaths.every(existsSync), 3000, "all process-tree pid files");
  const pids = Object.fromEntries(
    ["root", "child", "grandchild"].map((name, index) => [
      name,
      Number(readFileSync(pidPaths[index], "utf8").trim()),
    ]),
  );
  controller.abort();
  const result = await running;
  await waitFor(() => Object.values(pids).every((pid) => !processAlive(pid)), 3000, "all descendants to terminate");
  const heartbeatPaths = ["root", "child", "grandchild"].map((name) => resolve(treeStateDir, `${name}.heartbeat`));
  const sizesBefore = heartbeatPaths.map((path) => (existsSync(path) ? readFileSync(path).length : 0));
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  const sizesAfter = heartbeatPaths.map((path) => (existsSync(path) ? readFileSync(path).length : 0));
  assert(result.status === "cancelled", "cancelled process must report cancelled");
  assert(result.termination.signalsSent.join(",") === "SIGTERM,SIGKILL", "cancellation must escalate");
  assert(result.termination.processTreeGoneAfterCancellation === true, "process group still existed after cancellation");
  assert(sizesBefore.join(",") === sizesAfter.join(","), "descendant heartbeats continued after cancellation");
  await writeJson("traces/cancellation.json", {
    result: resultContract(result),
    processTree: {
      membersObserved: Object.keys(pids),
      allMembersDead: Object.values(pids).every((pid) => !processAlive(pid)),
      heartbeatStopped: sizesBefore.join(",") === sizesAfter.join(","),
    },
  });
}

async function initializeGitFixture(path) {
  await mkdir(path, { recursive: true });
  await writeFile(resolve(path, "shared.txt"), "parent\n", "utf8");
  shell("git", ["init", "-q", "-b", "main"], { cwd: path });
  shell("git", ["config", "user.email", "prototype@example.invalid"], { cwd: path });
  shell("git", ["config", "user.name", "Poteto Prototype"], { cwd: path });
  shell("git", ["add", "shared.txt"], { cwd: path });
  shell("git", ["commit", "-q", "-m", "fixture"], { cwd: path });
}

async function createIsolatedSnapshot(sourceRepo, checkout) {
  const head = shell("git", ["rev-parse", "HEAD"], { cwd: sourceRepo });
  shell("git", ["clone", "-q", "--no-local", "--no-hardlinks", sourceRepo, checkout]);
  shell("git", ["checkout", "-q", "--detach", head], { cwd: checkout });
  const patch = execFileSync("git", ["diff", "--binary", "HEAD"], { cwd: sourceRepo });
  if (patch.byteLength > 0) {
    execFileSync("git", ["apply", "--binary", "-"], { cwd: checkout, input: patch });
  }
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: sourceRepo,
  })
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  for (const relativePath of untracked) {
    const destination = resolve(checkout, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await cp(resolve(sourceRepo, relativePath), destination, { recursive: true });
  }
  return { head, untracked };
}

async function proveWritableIsolation() {
  const sourceRepo = resolve(scratchDir, "checkout-source");
  await initializeGitFixture(sourceRepo);
  await writeFile(resolve(sourceRepo, "shared.txt"), "wip-parent\n", "utf8");
  await writeFile(resolve(sourceRepo, "untracked.txt"), "visible-untracked\n", "utf8");
  const sourceStatusBefore = shell("git", ["status", "--porcelain"], { cwd: sourceRepo });
  const checkouts = [0, 1].map((index) => resolve(scratchDir, `checkout-${index}`));
  const snapshots = [];
  for (const checkout of checkouts) snapshots.push(await createIsolatedSnapshot(sourceRepo, checkout));
  const snapshotContents = await Promise.all(
    checkouts.map((checkout) => readFile(resolve(checkout, "shared.txt"), "utf8")),
  );
  const untrackedContents = await Promise.all(
    checkouts.map((checkout) => readFile(resolve(checkout, "untracked.txt"), "utf8")),
  );
  const gitCommonDirs = checkouts.map((checkout) =>
    realpathSync(resolve(checkout, shell("git", ["rev-parse", "--git-common-dir"], { cwd: checkout }))),
  );

  const results = await Promise.all(
    checkouts.map((checkout, index) =>
      runFixture({
        id: `writable-isolation-${index}`,
        cwd: checkout,
        tools: WRITE_TOOLS,
        target: { model: "inherit-parent" },
        parent: { provider: "fixture-provider", model: "fixture-model", thinkingLevel: "medium" },
        task: `write isolated checkout ${index}`,
        env: {
          POTETO_FIXTURE_SPEC: JSON.stringify({
            id: `writable-isolation-${index}`,
            output: `wrote-checkout-${index}`,
            assistantUsage: usage(index + 1),
            directWrite: { relativePath: "shared.txt", content: `checkout-${index}\n` },
          }),
        },
      }),
    ),
  );
  const parentContent = await readFile(resolve(sourceRepo, "shared.txt"), "utf8");
  const checkoutContents = await Promise.all(
    checkouts.map((checkout) => readFile(resolve(checkout, "shared.txt"), "utf8")),
  );
  const sourceStatusAfter = shell("git", ["status", "--porcelain"], { cwd: sourceRepo });
  const outputDirsUnique = new Set(results.map((result) => dirname(result.output.fullOutputPath))).size === results.length;
  const outputsOutsideCheckouts = results.every(
    (result, index) => !relative(checkouts[index], result.output.fullOutputPath).split(/[/\\]/).every((part) => part !== ".."),
  );
  assert(snapshotContents.every((content) => content === "wip-parent\n"), "snapshot omitted tracked WIP");
  assert(untrackedContents.every((content) => content === "visible-untracked\n"), "snapshot omitted untracked files");
  assert(new Set(gitCommonDirs).size === checkouts.length, "delegates shared writable Git metadata");
  assert(parentContent === "wip-parent\n", "parent checkout was modified");
  assert(checkoutContents.join("") === "checkout-0\ncheckout-1\n", "isolated checkout writes collided");
  assert(sourceStatusAfter === sourceStatusBefore, "parent repo state changed");
  assert(outputDirsUnique, "per-invocation output directories must be unique");
  assert(outputsOutsideCheckouts, "outputs must be outside disposable checkouts");
  await writeJson("traces/writable-isolation.json", {
    snapshotStrategy: "Independent --no-local/--no-hardlinks clone at frozen HEAD, then binary HEAD diff plus non-ignored untracked-file overlay.",
    sourceCheckout: { content: parentContent, statusUnchanged: sourceStatusAfter === sourceStatusBefore },
    delegatedCheckouts: checkoutContents.map((content, index) => ({
      index,
      initialTrackedWipVisible: snapshotContents[index] === "wip-parent\n",
      initialUntrackedVisible: untrackedContents[index] === "visible-untracked\n",
      contentAfterWorker: content,
      independentGitMetadata: new Set(gitCommonDirs).size === checkouts.length,
    })),
    outputDirsUnique,
    outputsOutsideCheckouts,
    results: results.map(resultContract),
    limitations: [
      "Ignored files and submodule working trees are not overlaid by this V1 snapshot proof.",
      "A clone per arm costs more disk and startup time than a shared Git worktree.",
      "Checkout isolation is not a security boundary against arbitrary host paths.",
    ],
  });
}

async function proveReadOnlyBoundary() {
  const omissionDir = resolve(scratchDir, "tool-omission-workspace");
  await mkdir(omissionDir, { recursive: true });
  const omissionTarget = resolve(omissionDir, "guarded.txt");
  await writeFile(omissionTarget, "parent", { encoding: "utf8", mode: 0o444 });
  chmodSync(omissionTarget, 0o444);
  const omissionRecord = resolve(evidenceDir, "traces/tool-omission-observed.json");
  const omissionResult = await runFixture({
    id: "tool-omission-bypass",
    cwd: omissionDir,
    tools: READ_ONLY_TOOLS,
    target: { model: "inherit-parent" },
    parent: { provider: "fixture-provider", model: "fixture-model", thinkingLevel: "off" },
    task: "attempt a write despite a read-only model tool list",
    env: {
      POTETO_FIXTURE_SPEC: JSON.stringify({
        id: "tool-omission-bypass",
        output: "worker-startup-write-complete",
        invocationRecordPath: omissionRecord,
        directWrite: { relativePath: "guarded.txt", content: "changed-with-read-only-tools" },
      }),
    },
  });
  const omissionObserved = await readJson(omissionRecord);
  const omissionContent = await readFile(omissionTarget, "utf8");
  assert(omissionObserved.selectedTools.join(",") === READ_ONLY_TOOLS.join(","), "fixture did not receive read-only tools");
  assert(omissionContent === "changed-with-read-only-tools", "same-UID process should bypass tool omission");

  const boundaryDir = resolve(scratchDir, "os-boundary-workspace");
  await mkdir(boundaryDir, { recursive: true });
  const boundaryTarget = resolve(boundaryDir, "guarded.txt");
  await writeFile(boundaryTarget, "parent", { encoding: "utf8", mode: 0o444 });
  chmodSync(boundaryTarget, 0o444);
  const hostAttempt = spawnSync(process.execPath, [directWriter, boundaryTarget, "host-changed"], {
    encoding: "utf8",
  });
  const hostContent = await readFile(boundaryTarget, "utf8");
  assert(hostAttempt.status === 0 && hostContent === "host-changed", "same-owner chmod/write bypass was not observed");

  await writeFile(boundaryTarget, "parent", "utf8");
  chmodSync(boundaryTarget, 0o444);
  let osBoundary;
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profilePath = resolve(scratchDir, "read-only.sb");
    const sandboxOutputDir = resolve(scratchDir, "sandbox-output");
    const sandboxOutputPath = resolve(sandboxOutputDir, "retained.txt");
    await mkdir(sandboxOutputDir, { recursive: true });
    await writeFile(sandboxOutputPath, "empty", "utf8");
    await writeFile(
      profilePath,
      [
        "(version 1)",
        "(deny default)",
        "(allow process*)",
        "(allow file-read*)",
        "(allow file-read-metadata)",
        "(allow sysctl-read)",
        "(allow mach-lookup)",
        `(allow file-write* (subpath ${JSON.stringify(sandboxOutputDir)}))`,
        "",
      ].join("\n"),
      "utf8",
    );
    const sandboxAttempt = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, process.execPath, directWriter, boundaryTarget, "sandbox-changed"],
      { encoding: "utf8" },
    );
    const sandboxOutputAttempt = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, process.execPath, directWriter, sandboxOutputPath, "retained-output"],
      { encoding: "utf8" },
    );
    const sandboxContent = await readFile(boundaryTarget, "utf8");
    const sandboxOutputContent = await readFile(sandboxOutputPath, "utf8");
    osBoundary = {
      backend: "macOS sandbox-exec (prototype proof only; platform-specific/deprecated)",
      sourceWrite: {
        exitCode: sandboxAttempt.status,
        stdout: sandboxAttempt.stdout.trim(),
        stderr: sandboxAttempt.stderr.trim(),
        contentAfterAttempt: sandboxContent,
        blocked: sandboxAttempt.status === 7 && sandboxContent === "parent",
      },
      separateOutputWrite: {
        exitCode: sandboxOutputAttempt.status,
        stdout: sandboxOutputAttempt.stdout.trim(),
        stderr: sandboxOutputAttempt.stderr.trim(),
        contentAfterAttempt: sandboxOutputContent,
        allowed: sandboxOutputAttempt.status === 0 && sandboxOutputContent === "retained-output",
      },
      writeBlocked: sandboxAttempt.status === 7 && sandboxContent === "parent",
    };
    assert(osBoundary.sourceWrite.blocked, "OS sandbox did not block the source write");
    assert(osBoundary.separateOutputWrite.allowed, "OS sandbox did not allow the separate output write");
  } else {
    osBoundary = { backend: null, writeBlocked: null, reason: "No prototype OS sandbox backend available" };
  }

  await writeJson("traces/read-only-boundary.json", {
    toolOmission: {
      selectedTools: omissionObserved.selectedTools,
      contentAfterWorkerStartupCode: omissionContent,
      writePrevented: false,
      result: resultContract(omissionResult),
    },
    sameUidFileModes: {
      initialMode: "0444",
      directWriterExitCode: hostAttempt.status,
      directWriterOutput: hostAttempt.stdout.trim(),
      contentAfterAttempt: hostContent,
      writePrevented: false,
    },
    osBoundary,
    conclusion: "Read-only is enforceable only when the complete child execution is placed behind an OS/container boundary; tools, prompts, trust, worktrees, and same-owner file modes are not that boundary.",
  });
}

async function importProbe(extensionPath) {
  const module = await import(`${pathToFileURL(extensionPath).href}?probe=${createHash("sha1").update(extensionPath).digest("hex")}`);
  return module.probePackageResource();
}

async function proveResourceDiscovery() {
  const localProbe = await importProbe(resolve(packageFixture, "extensions/resource-probe.mjs"));

  const gitSource = resolve(scratchDir, "resource-git-source");
  await cp(packageFixture, gitSource, { recursive: true });
  shell("git", ["init", "-q", "-b", "main"], { cwd: gitSource });
  shell("git", ["config", "user.email", "prototype@example.invalid"], { cwd: gitSource });
  shell("git", ["config", "user.name", "Poteto Prototype"], { cwd: gitSource });
  shell("git", ["add", "."], { cwd: gitSource });
  shell("git", ["commit", "-q", "-m", "fixture package"], { cwd: gitSource });
  const gitInstall = resolve(scratchDir, "resource-git-install");
  shell("git", ["clone", "-q", gitSource, gitInstall]);
  const gitProbe = await importProbe(resolve(gitInstall, "extensions/resource-probe.mjs"));

  const packDir = resolve(scratchDir, "npm-pack");
  await mkdir(packDir, { recursive: true });
  const packOutput = JSON.parse(
    shell("npm", ["pack", packageFixture, "--json", "--pack-destination", packDir]),
  );
  const tarball = resolve(packDir, packOutput[0].filename);
  const npmPrefix = resolve(scratchDir, "resource-npm-install");
  shell("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", npmPrefix, tarball]);
  const npmPackageRoot = resolve(
    npmPrefix,
    "node_modules/@poteto-prototype/delegation-resource-fixture",
  );
  const npmProbe = await importProbe(resolve(npmPackageRoot, "extensions/resource-probe.mjs"));

  const probes = [
    { installation: "Pi local-path layout (source used in place)", probe: localProbe },
    { installation: "Git clone layout", probe: gitProbe },
    { installation: "npm packed-tarball/node_modules layout", probe: npmProbe },
  ].map(({ installation, probe }) => ({
    installation,
    packageRoot: probe.packageRoot,
    rolePath: probe.rolePath,
    roleRelativePath: probe.roleRelativePath,
    roleContentSha256: sha256(probe.roleContent),
    resourceInsidePackage:
      !isAbsolute(probe.roleRelativePath) && !probe.roleRelativePath.split(/[/\\]/).includes(".."),
  }));
  assert(probes.every((probe) => probe.roleRelativePath === "roles/probe/SKILL.md"), "resource relative path drifted");
  assert(new Set(probes.map((probe) => probe.roleContentSha256)).size === 1, "resource content changed by install shape");
  assert(probes.every((probe) => probe.resourceInsidePackage), "resource escaped package root");
  await writeJson("traces/resource-discovery.json", {
    strategy: "Resolve package-owned resources from import.meta.url, never cwd or ~/.pi/agent/agents.",
    probes,
  });
}

async function walkFiles(root) {
  const files = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else files.push(path);
    }
  }
  await visit(root);
  return files.sort();
}

async function writeManifest() {
  const files = (await walkFiles(evidenceDir)).filter((path) => !path.endsWith("/manifest.json"));
  const entries = [];
  for (const path of files) {
    const content = await readFile(path);
    entries.push({
      path: relative(evidenceDir, path),
      bytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
    });
  }
  await writeJson("manifest.json", {
    schemaVersion: 1,
    generatedBy: "npm run prototype",
    modelCalls: 0,
    entries,
  });
}

async function main() {
  await rm(evidenceDir, { recursive: true, force: true });
  await rm(scratchDir, { recursive: true, force: true });
  await mkdir(evidenceDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });

  const steps = [
    ["Pi 0.84.1 and alternative source audit", captureSourceAudit],
    ["exact model/thinking propagation", proveModelPropagation],
    ["single result, usage, truncation, retained output", proveSingleResultAndTruncation],
    ["ordered bounded parallel contract", proveParallelContract],
    ["cancellation and process-tree termination", proveCancellationTreeTermination],
    ["writable checkout and output isolation", proveWritableIsolation],
    ["read-only enforcement boundary", proveReadOnlyBoundary],
    ["local/Git/npm package resource discovery", proveResourceDiscovery],
  ];

  for (const [name, step] of steps) {
    process.stdout.write(`PROBE ${name} ... `);
    await step();
    process.stdout.write("PASS\n");
  }
  await writeManifest();
  await rm(scratchDir, { recursive: true, force: true });
  process.stdout.write(`Evidence written to ${relative(repoRoot, evidenceDir)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
