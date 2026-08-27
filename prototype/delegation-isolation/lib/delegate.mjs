// PROTOTYPE ONLY: the smallest package-owned process seam needed to test the contract.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_MAX_LINES = 2000;

const ZERO_COST = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

export function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: ZERO_COST(),
  };
}

function number(value) {
  return Number.isFinite(value) ? value : 0;
}

export function addUsage(total, usage) {
  if (!usage) return total;
  total.input += number(usage.input);
  total.output += number(usage.output);
  total.cacheRead += number(usage.cacheRead);
  total.cacheWrite += number(usage.cacheWrite);
  total.totalTokens += number(
    usage.totalTokens ??
      number(usage.input) + number(usage.output) + number(usage.cacheRead) + number(usage.cacheWrite),
  );
  total.cost.input += number(usage.cost?.input);
  total.cost.output += number(usage.cost?.output);
  total.cost.cacheRead += number(usage.cost?.cacheRead);
  total.cost.cacheWrite += number(usage.cost?.cacheWrite);
  total.cost.total += number(usage.cost?.total);
  return total;
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function resolveModelTarget(target, parent) {
  if (target?.model === "inherit-parent") {
    if (!parent?.provider || !parent?.model || !THINKING_LEVELS.has(parent?.thinkingLevel)) {
      throw new Error("inherit-parent requires one concrete parent provider, model ID, and thinking level");
    }
    return {
      source: "inherit-parent",
      provider: parent.provider,
      model: parent.model,
      thinkingLevel: parent.thinkingLevel,
    };
  }

  if (!target || typeof target.model !== "string") throw new Error("explicit target requires model");
  const firstSlash = target.model.indexOf("/");
  if (firstSlash <= 0 || firstSlash === target.model.length - 1) {
    throw new Error("explicit target must be an exact provider/model identity");
  }
  if (!THINKING_LEVELS.has(target.thinkingLevel)) {
    throw new Error("explicit target requires an exact supported thinking level");
  }
  return {
    source: "explicit",
    provider: target.model.slice(0, firstSlash),
    model: target.model.slice(firstSlash + 1),
    thinkingLevel: target.thinkingLevel,
  };
}

export function buildPiInvocationArgs({ resolvedTarget, role, tools }) {
  if (!role?.name || !role?.path || !role?.prompt) throw new Error("package-owned role name, path, and prompt are required");
  if (!Array.isArray(tools) || tools.length === 0) throw new Error("an explicit child tool allowlist is required");

  return [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--skill",
    role.path,
    "--append-system-prompt",
    role.prompt,
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
    "--tools",
    tools.join(","),
    "--model",
    `${resolvedTarget.provider}/${resolvedTarget.model}`,
    "--thinking",
    resolvedTarget.thinkingLevel,
  ];
}

function assistantText(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("");
}

export function truncateForParent(text, limits = {}) {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxLines = limits.maxLines ?? DEFAULT_MAX_LINES;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const totalLines = text.length === 0 ? 0 : text.split("\n").length;
  const lineLimited = text.split("\n").slice(0, maxLines).join("\n");

  let content = "";
  let outputBytes = 0;
  for (const character of lineLimited) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (outputBytes + bytes > maxBytes) break;
    content += character;
    outputBytes += bytes;
  }

  const outputLines = content.length === 0 ? 0 : content.split("\n").length;
  const truncated = content !== text;
  return { content, truncated, totalBytes, outputBytes, totalLines, outputLines, maxBytes, maxLines };
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function endStream(stream) {
  await new Promise((resolveEnd, rejectEnd) => {
    stream.once("error", rejectEnd);
    stream.end(resolveEnd);
  });
}

function signalProcessTree(proc, signal, trace) {
  if (!proc.pid) return false;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])], {
        stdio: "ignore",
      });
    } else {
      process.kill(-proc.pid, signal);
    }
    trace.push(signal);
    return true;
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
    return false;
  }
}

function posixProcessGroupAlive(pid) {
  if (!pid || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "EPERM") return true;
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForPosixProcessGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (posixProcessGroupAlive(pid) && Date.now() < deadline) await delay(10);
  return !posixProcessGroupAlive(pid);
}

export async function runDelegation({
  id,
  command,
  commandPrefixArgs = [],
  cwd,
  outputRoot,
  target,
  parent,
  role,
  task,
  tools,
  signal,
  env = {},
  terminationGraceMs = 100,
  limits,
}) {
  const resolvedTarget = resolveModelTarget(target, parent);
  const piArgs = buildPiInvocationArgs({ resolvedTarget, role, tools });
  const stdinPrompt = `Task: ${task}`;
  const invocationDir = resolve(outputRoot, id);
  const rawEventsPath = resolve(invocationDir, "events.jsonl");
  const stderrPath = resolve(invocationDir, "stderr.txt");
  const fullOutputPath = resolve(invocationDir, "full-output.txt");
  await mkdir(invocationDir, { recursive: true, mode: 0o700 });

  const rawEvents = createWriteStream(rawEventsPath, { encoding: "utf8", mode: 0o600 });
  const rawStderr = createWriteStream(stderrPath, { encoding: "utf8", mode: 0o600 });
  const usage = zeroUsage();
  const terminationSignals = [];
  let finalOutput = "";
  let stopReason;
  let errorMessage;
  let sawFinalAssistant = false;
  let malformedJsonLines = 0;
  let lineBuffer = "";
  let stderr = "";
  let aborted = false;
  let closed = false;
  let spawnError;

  const proc = spawn(command, [...commandPrefixArgs, ...piArgs], {
    cwd,
    detached: process.platform !== "win32",
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  proc.stdin.on("error", () => {});
  proc.stdin.end(stdinPrompt);

  let resolveClose;
  const closePromise = new Promise((resolveClosed) => {
    resolveClose = resolveClosed;
  });

  const processLine = (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      malformedJsonLines += 1;
      return;
    }
    if (event.type !== "message_end" || !event.message) return;
    addUsage(usage, event.message.usage);
    const text = assistantText(event.message);
    if (event.message.role === "assistant") {
      sawFinalAssistant = true;
      finalOutput = text;
      stopReason = event.message.stopReason;
      errorMessage = event.message.errorMessage;
    }
  };

  proc.stdout.on("data", (chunk) => {
    rawEvents.write(chunk);
    lineBuffer += chunk.toString("utf8");
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? "";
    for (const line of lines) processLine(line);
  });
  proc.stderr.on("data", (chunk) => {
    rawStderr.write(chunk);
    stderr += chunk.toString("utf8");
  });
  proc.once("error", (error) => {
    spawnError = error;
  });
  proc.once("close", (code, closeSignal) => {
    closed = true;
    resolveClose({ code, signal: closeSignal });
  });

  let abortTermination;
  let processTreeGoneAfterCancellation = null;
  const terminate = async () => {
    if (abortTermination) return abortTermination;
    if (closed) return undefined;
    aborted = true;
    abortTermination = (async () => {
      signalProcessTree(proc, "SIGTERM", terminationSignals);
      if (process.platform === "win32") {
        await Promise.race([closePromise, delay(terminationGraceMs)]);
        if (!closed) signalProcessTree(proc, "SIGKILL", terminationSignals);
      } else {
        const groupExited = await waitForPosixProcessGroupExit(proc.pid, terminationGraceMs);
        if (!groupExited) signalProcessTree(proc, "SIGKILL", terminationSignals);
      }
      await closePromise;
      processTreeGoneAfterCancellation =
        process.platform === "win32"
          ? null
          : await waitForPosixProcessGroupExit(proc.pid, Math.max(terminationGraceMs, 1000));
    })();
    return abortTermination;
  };
  const onAbort = () => void terminate();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const exit = await closePromise;
  signal?.removeEventListener("abort", onAbort);
  if (abortTermination) await abortTermination;
  if (lineBuffer.trim()) processLine(lineBuffer);
  await Promise.all([endStream(rawEvents), endStream(rawStderr)]);
  await writeFile(fullOutputPath, finalOutput, { encoding: "utf8", mode: 0o600 });

  const truncation = truncateForParent(finalOutput, limits);
  const notice = truncation.truncated
    ? `\n\n[Output truncated to ${truncation.outputLines}/${truncation.totalLines} lines and ${truncation.outputBytes}/${truncation.totalBytes} bytes. Full output: ${fullOutputPath}]`
    : "";
  const protocolError =
    malformedJsonLines > 0
      ? `Child emitted ${malformedJsonLines} malformed JSON line(s)`
      : !sawFinalAssistant && !aborted
        ? "Child exited without an authoritative assistant message"
        : null;
  const status = aborted
    ? "cancelled"
    : spawnError || protocolError || exit.code !== 0 || stopReason === "error" || stopReason === "aborted"
      ? "failed"
      : "completed";

  return {
    schemaVersion: 1,
    id,
    status,
    target: resolvedTarget,
    task,
    cwd,
    output: {
      preview: `${truncation.content}${notice}`,
      truncated: truncation.truncated,
      totalBytes: truncation.totalBytes,
      totalLines: truncation.totalLines,
      previewBytes: truncation.outputBytes,
      previewLines: truncation.outputLines,
      fullOutputPath,
      sha256: sha256(finalOutput),
      rawEventsPath,
      stderrPath,
    },
    usage,
    exit: {
      code: exit.code,
      signal: exit.signal,
      stopReason: stopReason ?? null,
      errorMessage: errorMessage ?? (spawnError ? spawnError.message : protocolError),
      stderr,
    },
    termination: {
      processGroup: process.platform === "win32" ? "taskkill-tree" : "detached-posix-group",
      signalsSent: terminationSignals,
      processTreeGoneAfterCancellation,
    },
    invocation: {
      command,
      args: [...commandPrefixArgs, ...piArgs],
      stdin: stdinPrompt,
    },
  };
}

export async function runParallelDelegation(items, { maxConcurrency, run }) {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error("maxConcurrency must be a positive integer");
  }
  const results = new Array(items.length);
  const schedulerTrace = [];
  let nextIndex = 0;
  let active = 0;
  let maxActive = 0;

  const worker = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      active += 1;
      maxActive = Math.max(maxActive, active);
      schedulerTrace.push({ event: "start", index, active });
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        results[index] = {
          schemaVersion: 1,
          id: items[index]?.id ?? `item-${index}`,
          status: "infrastructure-error",
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        active -= 1;
        schedulerTrace.push({ event: "finish", index, active });
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, items.length) }, () => worker()),
  );
  const aggregateUsage = results.reduce(
    (total, result) => addUsage(total, result?.usage),
    zeroUsage(),
  );
  return {
    schemaVersion: 1,
    mode: "parallel",
    maxConcurrency,
    maxActive,
    schedulerTrace,
    results,
    usage: aggregateUsage,
  };
}
