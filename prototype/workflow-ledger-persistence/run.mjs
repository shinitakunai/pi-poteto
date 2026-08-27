// PROTOTYPE ONLY. Deterministic Pi 0.84.1 fixture; no external model calls.
import { execFile, execFileSync } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import {
  ledgerPathFor,
  parseLedger,
  runLedgerAction,
} from "./lib/ledger.mjs";
import {
  MODE_ENTRY_TYPE,
  reconstructMode,
  reconstructWorkflowReceipts,
} from "./lib/state.mjs";

const prototypeDir = dirname(new URL(import.meta.url).pathname);
const repoRoot = resolve(prototypeDir, "../..");
const evidenceDir = resolve(prototypeDir, "evidence");
const scratchDir = resolve(prototypeDir, ".scratch");
const workerPath = resolve(prototypeDir, "fixtures/ledger-worker.mjs");

let uuidSequence = 0;
crypto.randomUUID = () => {
  uuidSequence += 1;
  const prefix = uuidSequence.toString(16).padStart(8, "0");
  return `${prefix}-0000-4000-8000-${uuidSequence.toString(16).padStart(12, "0")}`;
};
let randomState = 0x12345678;
Math.random = () => {
  randomState = (1664525 * randomState + 1013904223) >>> 0;
  return randomState / 0x100000000;
};
syncBuiltinESMExports();

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function shell(command, args) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const piEntrypoint = realpathSync(shell("bash", ["-lc", "command -v pi"]));
const piRoot = resolve(dirname(piEntrypoint), "..");
const piPackage = JSON.parse(readFileSync(resolve(piRoot, "package.json"), "utf8"));
assert(piPackage.version === "0.84.1", `expected Pi 0.84.1, found ${piPackage.version}`);
const piAiRoot = resolve(piRoot, "node_modules/@earendil-works/pi-ai");

const pi = await import(pathToFileURL(resolve(piRoot, "dist/index.js")).href);
const fauxModule = await import(pathToFileURL(resolve(piAiRoot, "dist/providers/faux.js")).href);
const {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createAgentSessionRuntime,
} = pi;
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = fauxModule;

await rm(scratchDir, { recursive: true, force: true });
await rm(evidenceDir, { recursive: true, force: true });
await mkdir(scratchDir, { recursive: true });
await mkdir(evidenceDir, { recursive: true });

function normalizeString(value) {
  let normalized = value;
  for (const [sessionFile, alias] of rawSessions) {
    normalized = normalized.replaceAll(sessionFile, `<session:${alias}>`);
  }
  return normalized
    .replaceAll(scratchDir, "<scratch>")
    .replaceAll(prototypeDir, "<prototype>")
    .replaceAll(repoRoot, "<repo>")
    .replaceAll(piRoot, "<pi-0.84.1>")
    .replaceAll(process.env.HOME ?? "", "<home>");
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
  const path = resolve(evidenceDir, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(normalize(value), null, 2)}\n`, "utf8");
}

async function writeText(relativePath, text) {
  const path = resolve(evidenceDir, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, normalizeString(text), "utf8");
}

async function installPrototype(name) {
  const root = resolve(scratchDir, name);
  await mkdir(root, { recursive: true });
  await cp(resolve(prototypeDir, "extension"), resolve(root, "extension"), { recursive: true });
  await cp(resolve(prototypeDir, "lib"), resolve(root, "lib"), { recursive: true });
  await cp(resolve(prototypeDir, "skills"), resolve(root, "skills"), { recursive: true });
  return root;
}

const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
const faux = fauxProvider({
  api: "poteto-fixture",
  provider: "poteto-fixture",
  models: [{ id: "fixture-1", name: "Fixture Model", reasoning: false }],
  tokenSize: { min: 4, max: 4 },
});
modelRuntime.registerNativeProvider(faux.provider);
const fixtureModel = faux.getModel();

const promptCaptures = [];
const rawSessions = new Map();
let sessionAliasSequence = 0;

function aliasSession(file, preferred) {
  if (!file) return "ephemeral";
  if (!rawSessions.has(file)) {
    sessionAliasSequence += 1;
    rawSessions.set(file, preferred ?? `session-${sessionAliasSequence}`);
  } else if (preferred) {
    rawSessions.set(file, preferred);
  }
  return rawSessions.get(file);
}

async function createRuntimeHarness({
  cwd,
  installRoot,
  strategy,
  trusted,
  tracePath,
  sessionId,
  sessionDir,
  sessionManager,
}) {
  process.env.POTETO_PROTOTYPE_PROMPT_STRATEGY = strategy;
  process.env.POTETO_PROTOTYPE_TRACE = tracePath;
  const extensionPath = resolve(installRoot, "extension/index.ts");
  const agentDir = resolve(scratchDir, `agent-${sessionId}`);
  await mkdir(agentDir, { recursive: true });
  const sessions = sessionDir ?? resolve(agentDir, "sessions");
  await mkdir(sessions, { recursive: true });
  const initialManager = sessionManager ?? SessionManager.create(cwd, sessions, { id: sessionId });
  const createRuntime = async ({ cwd: targetCwd, sessionManager: targetManager, sessionStartEvent }) => {
    const settingsManager = SettingsManager.inMemory(
      { compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0 } },
      { projectTrusted: trusted },
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: targetCwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [extensionPath],
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPromptOverride: () => "You are the deterministic Poteto persistence fixture.",
      appendSystemPromptOverride: () => [],
    });
    await resourceLoader.reload();
    const created = await createAgentSession({
      cwd: targetCwd,
      agentDir,
      model: fixtureModel,
      thinkingLevel: "off",
      modelRuntime,
      tools: ["read", "poteto_workflow"],
      resourceLoader,
      sessionManager: targetManager,
      settingsManager,
      sessionStartEvent,
    });
    return {
      ...created,
      services: {
        cwd: targetCwd,
        agentDir,
        modelRuntime,
        settingsManager,
        resourceLoader,
        diagnostics: [],
      },
      diagnostics: [],
    };
  };
  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir,
    sessionManager: initialManager,
  });
  const bind = async (session) => {
    await session.bindExtensions({
      mode: "json",
      onError: (error) => {
        console.error("extension runtime error", error);
      },
    });
    aliasSession(session.sessionFile);
  };
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  return runtime;
}

function messageText(message) {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function latestAssistant(session) {
  const entries = session.sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message.role === "assistant") return entry.message;
  }
  return undefined;
}

function latestToolResult(session, toolName) {
  const entries = session.sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === toolName) {
      return entry;
    }
  }
  return undefined;
}

function captureResponse(label, content) {
  return (context, options) => {
    const capture = {
      label,
      sessionId: options?.sessionId,
      systemPrompt: context.systemPrompt ?? "",
      systemPromptSha256: hash(context.systemPrompt ?? ""),
      systemPromptBytes: Buffer.byteLength(context.systemPrompt ?? ""),
      messages: context.messages.map((message) => message.role),
      tools: (context.tools ?? []).map((tool) => tool.name),
    };
    promptCaptures.push(capture);
    return fauxAssistantMessage(content, { timestamp: Date.now() });
  };
}

async function promptText(runtime, label, text) {
  faux.appendResponses([captureResponse(label, `fixture response: ${label}`)]);
  await runtime.session.prompt(text);
  await runtime.session.waitForIdle();
  const capture = promptCaptures.findLast((item) => item.label === label);
  capture.usage = structuredClone(latestAssistant(runtime.session)?.usage);
  return capture;
}

async function promptTool(runtime, label, toolName, args) {
  faux.appendResponses([
    captureResponse(
      `${label}:tool-call`,
      fauxToolCall(toolName, args, { id: `call-${label.replaceAll(/[^a-z0-9]/gi, "-")}` }),
    ),
    captureResponse(`${label}:follow-up`, `fixture completed: ${label}`),
  ]);
  const first = promptCaptures.length;
  await runtime.session.prompt(`fixture tool request: ${label}`);
  await runtime.session.waitForIdle();
  const captures = promptCaptures.slice(first);
  const assistant = latestAssistant(runtime.session);
  if (captures.at(-1)) captures.at(-1).usage = structuredClone(assistant?.usage);
  const result = latestToolResult(runtime.session, toolName);
  assert(result, `${label} did not persist a ${toolName} result`);
  return { captures, result };
}

async function command(runtime, text) {
  await runtime.session.prompt(text);
  await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  await runtime.session.waitForIdle();
}

function customEntries(session, customType) {
  return session.sessionManager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === customType);
}

const installMain = await installPrototype("install-main");
const project = resolve(scratchDir, "project");
const traceMain = resolve(scratchDir, "lifecycle-main.jsonl");
await mkdir(resolve(project, ".pi"), { recursive: true });
await writeFile(resolve(project, ".pi/settings.json"), '{"fixture":true}\n', "utf8");
await mkdir(resolve(project, ".pi/poteto/delegations/fixture"), { recursive: true });
await writeFile(resolve(project, ".pi/poteto/delegations/fixture/output.txt"), "delegation-output\n", "utf8");

const mainRuntime = await createRuntimeHarness({
  cwd: project,
  installRoot: installMain,
  strategy: "compact",
  trusted: true,
  tracePath: traceMain,
  sessionId: "main-fixture",
});
const originalFile = mainRuntime.session.sessionFile;
aliasSession(originalFile, "original");

faux.appendResponses([captureResponse("first-task", "first task response")]);
await command(mainRuntime, "/poteto-mode build the fixture");
const originalEntriesAfterFirstTask = mainRuntime.session.sessionManager.getEntries();
const enableEntry = originalEntriesAfterFirstTask.find(
  (entry) => entry.type === "custom" && entry.customType === MODE_ENTRY_TYPE && entry.data?.enabled === true,
);
const firstTaskEntry = originalEntriesAfterFirstTask.find(
  (entry) => entry.type === "message" && entry.message.role === "user" && messageText(entry.message) === "build the fixture",
);
assert(enableEntry && firstTaskEntry, "first-task enable and user entries must exist");
assert(firstTaskEntry.parentId === enableEntry.id, "first task must descend from the enable entry");

const workflowResults = [];
for (const [label, input] of [
  ["create-build", { action: "create", id: "build", title: "Build the vertical slice", notes: "prototype" }],
  ["update-build", { action: "update", id: "build", expectedVersion: 1, patch: { notes: "prototype verified" } }],
  ["complete-build", { action: "complete", id: "build", expectedVersion: 2 }],
  ["complete-build-repeat", { action: "complete", id: "build", expectedVersion: 2 }],
  ["create-review", { action: "create", id: "review", title: "Review the vertical slice" }],
  ["cancel-review", { action: "cancel", id: "review", expectedVersion: 1 }],
  ["terminal-conflict", { action: "update", id: "build", expectedVersion: 3, patch: { title: "Changed too late" } }],
  ["list-phases", { action: "list" }],
]) {
  const invocation = await promptTool(mainRuntime, label, "poteto_workflow", input);
  workflowResults.push({ label, input, details: structuredClone(invocation.result.message.details) });
}

assert(workflowResults[0].details.outcome === "created", "create must create");
assert(workflowResults[1].details.outcome === "updated", "update must update");
assert(workflowResults[2].details.outcome === "completed", "complete must complete");
assert(workflowResults[3].details.outcome === "unchanged", "repeated complete must be idempotent");
assert(workflowResults[5].details.outcome === "cancelled", "cancel must cancel");
assert(workflowResults[6].details.outcome === "conflict", "terminal update must conflict");

await mainRuntime.session.reload();
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "reload must restore active mode");

const cloneSourceLeaf = mainRuntime.session.sessionManager.getLeafId();
await mainRuntime.fork(cloneSourceLeaf, { position: "at" });
const cloneFile = mainRuntime.session.sessionFile;
aliasSession(cloneFile, "clone");
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "clone must inherit active mode branch");
await command(mainRuntime, "/poteto-mode --off");
assert(!reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "clone disable must be local to clone session");

await mainRuntime.switchSession(originalFile);
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "resume must restore original active mode");
const resumedEntries = mainRuntime.session.sessionManager.getEntries();
const resumedFirstTask = resumedEntries.find(
  (entry) => entry.type === "message" && entry.message.role === "user" && messageText(entry.message) === "build the fixture",
);
assert(resumedFirstTask, "resume must retain first task");
await mainRuntime.fork(resumedFirstTask.id, { position: "before" });
const forkFile = mainRuntime.session.sessionFile;
aliasSession(forkFile, "fork-before-first-task");
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "fork before first task must inherit its parent enable entry");
assert(
  !mainRuntime.session.sessionManager.getEntries().some(
    (entry) => entry.type === "message" && entry.message.role === "user" && messageText(entry.message) === "build the fixture",
  ),
  "fork before first task must exclude selected task",
);

await mainRuntime.switchSession(originalFile);
await mainRuntime.newSession();
const newFile = mainRuntime.session.sessionFile;
aliasSession(newFile, "new-session");
assert(!reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "new session must start with mode disabled");
await mainRuntime.switchSession(originalFile);
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "resume after new must restore active mode");

const branchLeaf = mainRuntime.session.sessionManager.getLeafId();
const ledgerBeforeTree = await readFile(ledgerPathFor(project));
await command(mainRuntime, "/poteto-mode --off");
const disableEntry = customEntries(mainRuntime.session, MODE_ENTRY_TYPE).at(-1);
assert(disableEntry?.data?.enabled === false, "disable entry must be persisted");
await mainRuntime.session.navigateTree(branchLeaf, { summarize: false });
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "tree navigation before disable must restore enabled mode");
const alternateCapture = await promptText(mainRuntime, "alternate-active-branch", "continue on alternate branch");
const alternateLeaf = mainRuntime.session.sessionManager.getLeafId();
await mainRuntime.session.navigateTree(disableEntry.id, { summarize: false });
assert(!reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "tree navigation to disable branch must restore disabled mode");
const disabledCapture = await promptText(mainRuntime, "disabled-branch", "ordinary task while disabled");
await mainRuntime.session.navigateTree(alternateLeaf, { summarize: false });
assert(reconstructMode(mainRuntime.session.sessionManager.getBranch()).enabled, "returning to alternate branch must restore enabled mode");
const ledgerAfterTree = await readFile(ledgerPathFor(project));
assert(Buffer.compare(ledgerBeforeTree, ledgerAfterTree) === 0, "project ledger must not follow /tree branches");
await mainRuntime.dispose();

const lifecycleRaw = (await readFile(traceMain, "utf8"))
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const lifecycle = lifecycleRaw.map((entry, index) => ({
  sequence: index + 1,
  ...entry,
  sessionId: entry.sessionFile ? aliasSession(entry.sessionFile) : entry.sessionId,
  session: entry.sessionFile ? aliasSession(entry.sessionFile) : undefined,
}));
const lifecycleEvents = lifecycle.map((entry) => entry.event);
for (const expected of [
  "session_start",
  "mode_enabled",
  "before_agent_start",
  "turn_end",
  "agent_end",
  "agent_settled",
  "session_shutdown",
  "session_tree",
  "mode_disabled",
]) {
  assert(lifecycleEvents.includes(expected), `lifecycle trace must include ${expected}`);
}

const customOnlyManager = SessionManager.create(
  project,
  resolve(scratchDir, "custom-only-sessions"),
  { id: "custom-only" },
);
customOnlyManager.appendMessage({ role: "user", content: "custom-only fixture", timestamp: Date.now() });
customOnlyManager.appendMessage({
  role: "assistant",
  content: [{ type: "text", text: "fixture" }],
  api: "poteto-fixture",
  provider: "poteto-fixture",
  model: "fixture-1",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
  timestamp: Date.now(),
});
customOnlyManager.appendCustomEntry("phase-state", { id: "custom", status: "open", version: 1 });
const customAncestor = customOnlyManager.getLeafId();
customOnlyManager.appendCustomEntry("phase-state", { id: "custom", status: "completed", version: 2 });
const customCompletedLeaf = customOnlyManager.getLeafId();
customOnlyManager.branch(customAncestor);
customOnlyManager.appendCustomEntry("phase-state", { id: "custom", status: "cancelled", version: 2 });
const customCancelledLeaf = customOnlyManager.getLeafId();
const customOnlySourcePath = customOnlyManager.getSessionFile();
aliasSession(customOnlySourcePath, "custom-only-source");
const reconstructCustomPhase = (leaf) => {
  const branch = customOnlyManager.getBranch(leaf);
  return branch.filter((entry) => entry.type === "custom" && entry.customType === "phase-state").at(-1)?.data;
};
const customCompletedState = structuredClone(reconstructCustomPhase(customCompletedLeaf));
const customCancelledState = structuredClone(reconstructCustomPhase(customCancelledLeaf));
assert(customCompletedState.status === "completed", "custom-only completed branch must reconstruct");
assert(customCancelledState.status === "cancelled", "custom-only cancelled branch must reconstruct");
const customClonePath = customOnlyManager.createBranchedSession(customCancelledLeaf);
const customClone = SessionManager.open(customClonePath);
assert(customClone.getBranch().at(-1)?.data?.status === "cancelled", "custom-only clone must copy active branch");
const customNew = SessionManager.create(project, resolve(scratchDir, "custom-only-new"), { id: "custom-only-new" });
assert(!customNew.getBranch().some((entry) => entry.type === "custom" && entry.customType === "phase-state"), "custom-only new session must be empty");
aliasSession(customClonePath, "custom-only-clone");
aliasSession(customNew.getSessionFile(), "custom-only-new");

const conflictProject = resolve(scratchDir, "conflict-project");
await runLedgerAction({ cwd: conflictProject, input: { action: "create", id: "race", title: "Initial" } });
function runWorker(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return new Promise((resolveWorker, rejectWorker) => {
    execFile(process.execPath, [workerPath, encoded], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (stderr) rejectWorker(new Error(stderr));
      else {
        const parsed = JSON.parse(stdout.trim());
        if (error && parsed.ok) rejectWorker(error);
        else resolveWorker(parsed);
      }
    });
  });
}
const workerA = runWorker({
  cwd: conflictProject,
  input: { action: "update", id: "race", expectedVersion: 1, patch: { title: "Writer A" } },
  holdLockMs: 60,
});
await new Promise((resolveWait) => setTimeout(resolveWait, 10));
const workerB = runWorker({
  cwd: conflictProject,
  input: { action: "update", id: "race", expectedVersion: 1, patch: { title: "Writer B" } },
});
const conflictResults = await Promise.all([workerA, workerB]);
assert(conflictResults.filter((item) => item.result?.outcome === "updated").length === 1, "exactly one racing update must win");
assert(conflictResults.filter((item) => item.result?.outcome === "conflict").length === 1, "exactly one racing update must conflict");
const conflictBytes = await readFile(ledgerPathFor(conflictProject));
parseLedger(conflictBytes);

const failureProject = resolve(scratchDir, "atomic-failure-project");
await runLedgerAction({ cwd: failureProject, input: { action: "create", id: "atomic", title: "Before" } });
const failurePath = ledgerPathFor(failureProject);
const beforeFailureBytes = await readFile(failurePath);
let injectedFailure;
try {
  await runLedgerAction({
    cwd: failureProject,
    input: { action: "update", id: "atomic", expectedVersion: 1, patch: { title: "After" } },
    fault: "before-rename",
  });
} catch (error) {
  injectedFailure = error instanceof Error ? error.message : String(error);
}
const afterFailureBytes = await readFile(failurePath);
assert(injectedFailure?.includes("injected failure"), "atomic failure must be observed");
assert(Buffer.compare(beforeFailureBytes, afterFailureBytes) === 0, "failure before rename must preserve old ledger bytes");
assert(!(await readdir(dirname(failurePath))).some((name) => name.includes(".tmp-")), "atomic failure must remove temp files");

const settingsBefore = await readFile(resolve(project, ".pi/settings.json"));
const delegationBefore = await readFile(resolve(project, ".pi/poteto/delegations/fixture/output.txt"));
const parentLedgerBeforeArm = await readFile(ledgerPathFor(project));
const armProject = resolve(scratchDir, "delegation-arm/project");
await cp(project, armProject, { recursive: true });
await runLedgerAction({ cwd: armProject, input: { action: "create", id: "arm-only", title: "Delegated private phase" } });
const parentLedgerAfterArm = await readFile(ledgerPathFor(project));
assert(Buffer.compare(parentLedgerBeforeArm, parentLedgerAfterArm) === 0, "delegation clone writes must not reach parent ledger");
assert(Buffer.compare(settingsBefore, await readFile(resolve(project, ".pi/settings.json"))) === 0, "ledger writes must not mutate settings");
assert(
  Buffer.compare(delegationBefore, await readFile(resolve(project, ".pi/poteto/delegations/fixture/output.txt"))) === 0,
  "ledger writes must not mutate delegation outputs",
);

const traceUntrusted = resolve(scratchDir, "lifecycle-untrusted.jsonl");
const untrustedRuntime = await createRuntimeHarness({
  cwd: project,
  installRoot: installMain,
  strategy: "compact",
  trusted: false,
  tracePath: traceUntrusted,
  sessionId: "untrusted-fixture",
});
aliasSession(untrustedRuntime.session.sessionFile, "untrusted");
faux.appendResponses([captureResponse("untrusted-first-task", "untrusted mode response")]);
await command(untrustedRuntime, "/poteto-mode inspect without project trust");
assert(reconstructMode(untrustedRuntime.session.sessionManager.getBranch()).enabled, "sticky mode must persist independently of project trust");
const ledgerBeforeUntrustedTool = await readFile(ledgerPathFor(project));
const untrustedWorkflow = await promptTool(untrustedRuntime, "untrusted-workflow", "poteto_workflow", { action: "list" });
assert(untrustedWorkflow.result.message.details.outcome === "untrusted", "workflow tool must refuse project ledger without trust");
assert(
  Buffer.compare(ledgerBeforeUntrustedTool, await readFile(ledgerPathFor(project))) === 0,
  "untrusted workflow refusal must not write the ledger",
);
const untrustedRead = await promptTool(untrustedRuntime, "untrusted-built-in-read", "read", { path: ledgerPathFor(project) });
const untrustedReadText = untrustedRead.result.message.content
  .filter((part) => part.type === "text")
  .map((part) => part.text)
  .join("\n");
assert(untrustedReadText.includes('"schemaVersion": 1'), "project trust must not be mistaken for filesystem isolation");
await untrustedRuntime.dispose();

async function promptStrategyScenario(strategy) {
  const installRoot = await installPrototype(`install-${strategy}`);
  const tracePath = resolve(scratchDir, `lifecycle-${strategy}.jsonl`);
  const runtime = await createRuntimeHarness({
    cwd: project,
    installRoot,
    strategy,
    trusted: true,
    tracePath,
    sessionId: `${strategy}-fixture`,
  });
  aliasSession(runtime.session.sessionFile, `${strategy}-prompt-session`);
  await command(runtime, "/poteto-mode");
  const first = await promptText(runtime, `${strategy}-stable-1`, "first prompt");
  const second = await promptText(runtime, `${strategy}-stable-2`, "second prompt");
  assert(first.systemPromptSha256 === second.systemPromptSha256, `${strategy} prompt must be stable when instructions do not change`);
  const playbook = resolve(installRoot, "skills/poteto-mode/playbooks/feature.md");
  const original = await readFile(playbook, "utf8");
  await writeFile(playbook, `${original}\n4. Cache invalidation marker for ${strategy}.\n`, "utf8");
  await runtime.session.reload();
  const changed = await promptText(runtime, `${strategy}-changed`, "prompt after package instruction change");
  assert(changed.systemPromptSha256 !== second.systemPromptSha256, `${strategy} prompt hash must change with instruction bytes`);
  await writeFile(playbook, original, "utf8");
  await runtime.dispose();
  const trace = (await readFile(tracePath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const injections = trace.filter((entry) => entry.event === "before_agent_start" && entry.modeEnabled);
  return { installRoot, first, second, changed, injections, trace };
}

const compactScenario = await promptStrategyScenario("compact");
const fullScenario = await promptStrategyScenario("full");
assert(
  fullScenario.first.systemPromptBytes > compactScenario.first.systemPromptBytes + 500,
  "full injection must be materially larger than compact injection",
);
assert(compactScenario.second.usage.cacheRead > 0, "stable compact prompt must produce a cache read in faux provider evidence");
assert(compactScenario.changed.usage.cacheWrite > 0, "changed compact prompt must produce a cache write in faux provider evidence");

const movedInstall = await installPrototype("install-compact-moved");
const movedRuntime = await createRuntimeHarness({
  cwd: project,
  installRoot: movedInstall,
  strategy: "compact",
  trusted: true,
  tracePath: resolve(scratchDir, "lifecycle-moved.jsonl"),
  sessionId: "moved-fixture",
});
aliasSession(movedRuntime.session.sessionFile, "moved-prompt-session");
await command(movedRuntime, "/poteto-mode");
const movedCapture = await promptText(movedRuntime, "compact-moved", "prompt after package move");
assert(movedCapture.systemPromptSha256 !== compactScenario.first.systemPromptSha256, "package move must change injected absolute resource path and prompt hash");
await movedRuntime.dispose();

const invalidInstall = await installPrototype("install-invalid-resources");
const invalidTrace = resolve(scratchDir, "lifecycle-invalid.jsonl");
const invalidRuntime = await createRuntimeHarness({
  cwd: project,
  installRoot: invalidInstall,
  strategy: "compact",
  trusted: true,
  tracePath: invalidTrace,
  sessionId: "invalid-resource-fixture",
});
aliasSession(invalidRuntime.session.sessionFile, "invalid-resource-session");
await command(invalidRuntime, "/poteto-mode");
const invalidRoot = resolve(invalidInstall, "skills/poteto-mode/SKILL.md");
const disappeared = `${invalidRoot}.gone`;
await rename(invalidRoot, disappeared);
const callsBeforeMissing = faux.state.callCount;
faux.setResponses([captureResponse("must-not-run-missing", "unexpected")]);
await invalidRuntime.session.prompt("task while instructions are missing");
await invalidRuntime.session.waitForIdle();
assert(faux.state.callCount === callsBeforeMissing, "missing instructions must block before provider request");
faux.setResponses([]);
await rename(disappeared, invalidRoot);
await chmod(invalidRoot, 0o000);
const callsBeforeUnreadable = faux.state.callCount;
faux.setResponses([captureResponse("must-not-run-unreadable", "unexpected")]);
await invalidRuntime.session.prompt("task while instructions are unreadable");
await invalidRuntime.session.waitForIdle();
assert(faux.state.callCount === callsBeforeUnreadable, "unreadable instructions must block before provider request");
faux.setResponses([]);
await chmod(invalidRoot, 0o644);
const recoveredCapture = await promptText(invalidRuntime, "resource-recovered", "task after instruction recovery");
assert(recoveredCapture.systemPrompt.includes("[POTETO MODE ACTIVE]"), "mode must recover after resources return");
await invalidRuntime.dispose();

const instructionInvalidationTrace = (await readFile(invalidTrace, "utf8"))
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
assert(instructionInvalidationTrace.filter((entry) => entry.event === "input_blocked").length === 2, "missing and unreadable resources must both trace input_blocked");

const originalSessionManager = SessionManager.open(originalFile);
const originalBranch = originalSessionManager.getBranch();
const originalMode = reconstructMode(originalBranch);
assert(originalMode.enabled, "tree anchor must preserve the selected active branch across reopen/resume");
const originalReceipts = reconstructWorkflowReceipts(originalBranch);
const customEntryAncestry = originalSessionManager
  .getEntries()
  .filter((entry) => entry.type === "custom")
  .map((entry) => ({
    id: entry.id,
    parentId: entry.parentId,
    customType: entry.customType,
    data: entry.data,
    onActiveBranch: originalBranch.some((candidate) => candidate.id === entry.id),
  }));

const lifecycleTable = [
  ["enable", "poteto-mode command", "append enabled custom entry before optional first task", "session branch"],
  ["first task", "sendUserMessage from enable command", "first user entry descends from enabled entry; compact instructions injected", "session branch + provider request"],
  ["turn completion", "turn_end, agent_end, agent_settled", "no persistence write unless a workflow action changed state", "event trace"],
  ["reload", "session_shutdown(reload), session_start(reload)", "reconstruct from current branch; rediscover and rehash package resources", "same session file"],
  ["resume", "session_shutdown(resume), session_start(resume)", "reconstruct destination branch after runtime replacement", "destination session file"],
  ["tree navigation", "session_tree", "reconstruct from new active ancestry, then append a non-context branch anchor so resume selects it; project ledger does not rewind", "same session file"],
  ["fork", "session_shutdown(fork), session_start(fork)", "copy path before selected user entry; inherit mode only when enable is an ancestor", "new session file"],
  ["clone", "session_shutdown(fork), session_start(fork)", "copy active path through selected entry", "new session file"],
  ["new session", "session_shutdown(new), session_start(new)", "no mode entry, so disabled; project ledger remains shared", "new empty session file"],
  ["disable", "poteto-mode --off", "append disabled custom entry; no future injection on that branch", "session branch"],
  ["shutdown", "session_shutdown(quit)", "cleanup only; no shutdown-time state write", "event trace"],
].map(([operation, observedEvents, requiredBehavior, store]) => ({ operation, observedEvents, requiredBehavior, store }));

await writeJson("traces/pi-source-audit.json", {
  package: piPackage.name,
  version: piPackage.version,
  consulted: [
    "README.md",
    "docs/extensions.md",
    "docs/sessions.md",
    "docs/session-format.md",
    "docs/sdk.md",
    "docs/packages.md",
    "docs/security.md",
    "docs/containerization.md",
    "docs/skills.md",
    "docs/prompt-templates.md",
    "docs/settings.md",
    "docs/compaction.md",
    "examples/extensions/README.md",
    "examples/extensions/todo.ts",
    "examples/extensions/plan-mode/index.ts",
    "examples/extensions/preset.ts",
    "examples/extensions/tools.ts",
    "examples/extensions/reload-runtime.ts",
    "examples/extensions/project-trust.ts",
    "examples/extensions/prompt-customizer.ts",
    "examples/extensions/dynamic-resources/index.ts",
    "examples/sdk/README.md",
    "examples/sdk/03-custom-prompt.ts",
    "examples/sdk/04-skills.ts",
    "examples/sdk/06-extensions.ts",
    "examples/sdk/11-sessions.ts",
    "examples/sdk/12-full-control.ts",
    "examples/sdk/13-session-runtime.ts",
    "dist/core/session-manager.js",
    "dist/core/agent-session.js",
    "dist/core/agent-session-runtime.js",
    "dist/core/system-prompt.js",
    "dist/core/skills.js",
  ].map((path) => {
    const bytes = readFileSync(resolve(piRoot, path));
    return { path, bytes: bytes.byteLength, sha256: hash(bytes) };
  }),
  observedPlatformFacts: {
    customEntriesHaveParentIds: true,
    customEntriesExcludedFromLlmContext: true,
    treeSelectionMovesSessionLeafNotProjectFiles: true,
    forkAndCloneUseNewSessionFilesWithParentSession: true,
    reloadRecreatesExtensionRuntime: true,
    projectTrustIsInputLoadingPolicyNotSandbox: true,
  },
});

await writeJson("traces/lifecycle.json", {
  table: lifecycleTable,
  events: lifecycle,
});
await writeJson("traces/branch-reconstruction.json", {
  firstTaskAncestry: {
    enableEntryId: enableEntry.id,
    firstTaskEntryId: firstTaskEntry.id,
    firstTaskParentId: firstTaskEntry.parentId,
  },
  sessions: Object.fromEntries([...rawSessions.entries()].map(([file, alias]) => [alias, { file }])),
  originalActiveBranch: {
    leafId: originalSessionManager.getLeafId(),
    mode: originalMode,
    workflowReceipts: originalReceipts,
  },
  customEntryAncestry,
  treeDivergence: {
    activePromptContainsMode: alternateCapture.systemPrompt.includes("[POTETO MODE ACTIVE]"),
    disabledPromptContainsMode: disabledCapture.systemPrompt.includes("[POTETO MODE ACTIVE]"),
    projectLedgerHashBeforeTree: hash(ledgerBeforeTree),
    projectLedgerHashAfterTree: hash(ledgerAfterTree),
  },
  customOnly: {
    completedBranch: customCompletedState,
    cancelledBranch: customCancelledState,
    cloneBranch: customClone.getBranch().filter((entry) => entry.type === "custom").map((entry) => entry.data),
    newSessionHasState: customNew.getBranch().some((entry) => entry.type === "custom" && entry.customType === "phase-state"),
  },
});

await writeJson("traces/workflow-transitions.json", {
  transitions: workflowResults,
  finalLedger: parseLedger(await readFile(ledgerPathFor(project))),
  finalLedgerFile: {
    path: ledgerPathFor(project),
    bytes: (await readFile(ledgerPathFor(project))).byteLength,
    sha256: hash(await readFile(ledgerPathFor(project))),
    content: await readFile(ledgerPathFor(project), "utf8"),
  },
  racingWriters: conflictResults,
  racingFinalFile: { bytes: conflictBytes.byteLength, sha256: hash(conflictBytes), content: conflictBytes.toString("utf8") },
  atomicFailure: {
    error: injectedFailure,
    beforeBytes: beforeFailureBytes.byteLength,
    beforeSha256: hash(beforeFailureBytes),
    afterBytes: afterFailureBytes.byteLength,
    afterSha256: hash(afterFailureBytes),
    bytesPreserved: Buffer.compare(beforeFailureBytes, afterFailureBytes) === 0,
  },
});

const alternatives = [
  {
    alternative: "custom session entries only",
    observedStrengths: ["branch-correct in one JSONL", "reload/resume reconstruction", "fork and clone copy selected ancestry", "no project-file writer"],
    observedFailures: ["new sessions start empty", "no cross-session project head", "not a reviewable shared project artifact", "session deletion deletes the only ledger"],
    verdict: "reject for workflow phases; choose for sticky mode",
  },
  {
    alternative: "reviewable project ledger only",
    observedStrengths: ["cross-session visibility", "ordinary JSON diff", "atomic rename and optimistic conflicts", "independent of session deletion"],
    observedFailures: ["tree navigation does not rewind bytes", "fork and clone share the same file", "branch-local mode divergence is impossible", "writable workers need checkout isolation"],
    verdict: "reject as the only store",
  },
  {
    alternative: "hybrid with single authority per state kind",
    observedStrengths: ["session entries own mode and branch receipts", "project file owns shared phases", "divergence is explicit instead of silently merged", "trust can gate the project adapter without becoming a sandbox"],
    observedFailures: ["project phases cannot promise transparent session-branch rollback", "requires lock, CAS, atomic writer, and conflict UI"],
    verdict: "recommend",
  },
];
await writeJson("traces/alternatives.json", alternatives);

await writeText("prompts/compact-stable.txt", compactScenario.second.systemPrompt);
await writeText("prompts/compact-changed.txt", compactScenario.changed.systemPrompt);
await writeText("prompts/full-stable.txt", fullScenario.second.systemPrompt);
await writeText("prompts/full-changed.txt", fullScenario.changed.systemPrompt);
await writeText("prompts/compact-moved.txt", movedCapture.systemPrompt);
await writeJson("traces/prompt-and-cache.json", {
  compact: {
    stableFirst: { sha256: compactScenario.first.systemPromptSha256, bytes: compactScenario.first.systemPromptBytes, usage: compactScenario.first.usage },
    stableSecond: { sha256: compactScenario.second.systemPromptSha256, bytes: compactScenario.second.systemPromptBytes, usage: compactScenario.second.usage },
    changed: { sha256: compactScenario.changed.systemPromptSha256, bytes: compactScenario.changed.systemPromptBytes, usage: compactScenario.changed.usage },
    injections: compactScenario.injections,
  },
  full: {
    stableFirst: { sha256: fullScenario.first.systemPromptSha256, bytes: fullScenario.first.systemPromptBytes, usage: fullScenario.first.usage },
    stableSecond: { sha256: fullScenario.second.systemPromptSha256, bytes: fullScenario.second.systemPromptBytes, usage: fullScenario.second.usage },
    changed: { sha256: fullScenario.changed.systemPromptSha256, bytes: fullScenario.changed.systemPromptBytes, usage: fullScenario.changed.usage },
    injections: fullScenario.injections,
  },
  moved: {
    contentInstructionHashMatchesOriginal: movedCapture.systemPrompt.match(/Instruction set: sha256:([a-f0-9]+)/)?.[1] === compactScenario.first.systemPrompt.match(/Instruction set: sha256:([a-f0-9]+)/)?.[1],
    oldPromptSha256: compactScenario.first.systemPromptSha256,
    movedPromptSha256: movedCapture.systemPromptSha256,
    movedPromptBytes: movedCapture.systemPromptBytes,
  },
  unavailable: instructionInvalidationTrace.filter((entry) => ["input_blocked", "mode_enable_blocked"].includes(entry.event)),
  policyEvidence: {
    stableCompactPromptHash: compactScenario.first.systemPromptSha256 === compactScenario.second.systemPromptSha256,
    changedBytesInvalidateCompactPrompt: compactScenario.second.systemPromptSha256 !== compactScenario.changed.systemPromptSha256,
    moveInvalidatesPromptPath: compactScenario.first.systemPromptSha256 !== movedCapture.systemPromptSha256,
    missingAndUnreadableBlockBeforeProvider: true,
  },
});

await writeJson("traces/trust-atomicity-and-isolation.json", {
  trustedWorkflowFile: { path: ledgerPathFor(project), sha256: hash(await readFile(ledgerPathFor(project))) },
  untrusted: {
    modeRestored: true,
    workflowOutcome: untrustedWorkflow.result.message.details.outcome,
    ledgerUnchanged: Buffer.compare(ledgerBeforeUntrustedTool, await readFile(ledgerPathFor(project))) === 0,
    builtInReadStillSawLedger: untrustedReadText.includes('"schemaVersion": 1'),
    interpretation: "Trust gates Poteto's project-ledger adapter. It does not persist mode and it does not sandbox built-in tools.",
  },
  fileBoundaries: {
    settingsBeforeSha256: hash(settingsBefore),
    settingsAfterSha256: hash(await readFile(resolve(project, ".pi/settings.json"))),
    delegationOutputBeforeSha256: hash(delegationBefore),
    delegationOutputAfterSha256: hash(await readFile(resolve(project, ".pi/poteto/delegations/fixture/output.txt"))),
    parentLedgerBeforeArmSha256: hash(parentLedgerBeforeArm),
    parentLedgerAfterArmSha256: hash(parentLedgerAfterArm),
    armLedgerSha256: hash(await readFile(ledgerPathFor(armProject))),
  },
});

function canonicalizeSessionJsonl(raw, alias) {
  const records = raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const idMap = new Map();
  let entrySequence = 0;
  for (const record of records) {
    if (record.type === "session") continue;
    entrySequence += 1;
    idMap.set(record.id, `e${String(entrySequence).padStart(3, "0")}`);
  }
  const canonical = records.map((record, index) => {
    const copy = structuredClone(record);
    if (copy.type === "session") {
      copy.id = `session:${alias}`;
      copy.timestamp = "<session-created>";
      copy.cwd = normalizeString(copy.cwd);
      if (copy.parentSession) copy.parentSession = normalizeString(copy.parentSession);
      return copy;
    }
    copy.id = idMap.get(copy.id);
    copy.parentId = copy.parentId === null ? null : idMap.get(copy.parentId);
    copy.timestamp = `<entry-${String(index).padStart(3, "0")}>`;
    if (copy.targetId) copy.targetId = idMap.get(copy.targetId) ?? copy.targetId;
    if (copy.fromId) copy.fromId = idMap.get(copy.fromId) ?? copy.fromId;
    if (copy.firstKeptEntryId) copy.firstKeptEntryId = idMap.get(copy.firstKeptEntryId) ?? copy.firstKeptEntryId;
    if (copy.message?.timestamp !== undefined) copy.message.timestamp = index;
    return normalize(copy);
  });
  return `${canonical.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

const sessionEvidence = [];
for (const [source, alias] of rawSessions.entries()) {
  if (!existsSync(source)) continue;
  const destination = resolve(evidenceDir, "sessions", `${alias}.jsonl`);
  await mkdir(dirname(destination), { recursive: true });
  const raw = await readFile(source, "utf8");
  const canonical = canonicalizeSessionJsonl(raw, alias);
  await writeFile(destination, canonical, "utf8");
  const bytes = Buffer.from(canonical);
  sessionEvidence.push({
    alias,
    source,
    artifact: relative(evidenceDir, destination),
    canonicalization: "entry ids, timestamps, session ids, and absolute paths mapped deterministically; ancestry and payload bytes preserved semantically",
    bytes: bytes.byteLength,
    sha256: hash(bytes),
  });
}
sessionEvidence.sort((a, b) => a.alias.localeCompare(b.alias));
await writeJson("traces/session-files.json", sessionEvidence);

async function listArtifacts(directory, output = []) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await listArtifacts(path, output);
    else if (entry.name !== "manifest.json") output.push(path);
  }
  return output;
}
const artifacts = [];
for (const path of await listArtifacts(evidenceDir)) {
  const bytes = await readFile(path);
  artifacts.push({ path: relative(evidenceDir, path), bytes: bytes.byteLength, sha256: hash(bytes) });
}
await writeJson("manifest.json", {
  schemaVersion: 1,
  piVersion: piPackage.version,
  modelCalls: "faux provider only; zero external model calls",
  assertions: {
    firstTaskDescendsFromEnableEntry: true,
    customEntriesFollowSessionBranches: true,
    branchAnchorPreservesTreeSelectionAcrossReopen: true,
    projectLedgerDoesNotFollowSessionBranches: true,
    forksAndClonesCopyActiveCustomEntryAncestry: true,
    newSessionStartsModeDisabled: true,
    workflowTransitionsAndConflictsObserved: true,
    compactPromptStableUntilInstructionIdentityChanges: true,
    missingAndUnreadableInstructionsBlockBeforeProvider: true,
    projectTrustIsNeitherPersistenceNorIsolation: true,
    atomicFailurePreservesPreviousBytes: true,
    delegationCloneWriteLeavesParentLedgerUnchanged: true,
  },
  artifacts,
});

console.log(`Workflow persistence prototype passed: ${artifacts.length} evidence artifacts`);
console.log(`Manifest: ${relative(repoRoot, resolve(evidenceDir, "manifest.json"))}`);
