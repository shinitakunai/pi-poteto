import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const SCHEMA_VERSION = 1;
const EMPTY_LEDGER = Object.freeze({ schemaVersion: SCHEMA_VERSION, nextSequence: 1, phases: [] });
const ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const LOCK_RETRY_MS = 5;
const LOCK_TIMEOUT_MS = 5_000;

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function fail(message) {
  throw new Error(message);
}

function ownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} contains unknown field: ${key}`);
  }
}

function normalizeText(value, field, { optional = false } = {}) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string") fail(`${field} must be a string`);
  const normalized = value.trim();
  if (!normalized && !optional) fail(`${field} must not be empty`);
  if (normalized.length > 500) fail(`${field} exceeds 500 characters`);
  return normalized || undefined;
}

function parsePhase(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`phases[${index}] must be an object`);
  ownKeys(value, new Set(["id", "sequence", "title", "notes", "status", "version"]), `phases[${index}]`);
  if (typeof value.id !== "string" || !ID_PATTERN.test(value.id)) fail(`phases[${index}].id is invalid`);
  if (!Number.isInteger(value.sequence) || value.sequence < 1) fail(`phases[${index}].sequence is invalid`);
  const title = normalizeText(value.title, `phases[${index}].title`);
  const notes = normalizeText(value.notes, `phases[${index}].notes`, { optional: true });
  if (!["open", "completed", "cancelled"].includes(value.status)) fail(`phases[${index}].status is invalid`);
  if (!Number.isInteger(value.version) || value.version < 1) fail(`phases[${index}].version is invalid`);
  return {
    id: value.id,
    sequence: value.sequence,
    title,
    ...(notes === undefined ? {} : { notes }),
    status: value.status,
    version: value.version,
  };
}

export function parseLedger(bytes) {
  if (bytes === undefined) return structuredClone(EMPTY_LEDGER);
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    fail(`workflow ledger is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("workflow ledger must be an object");
  ownKeys(value, new Set(["schemaVersion", "nextSequence", "phases"]), "workflow ledger");
  if (value.schemaVersion !== SCHEMA_VERSION) fail(`unsupported workflow ledger schemaVersion: ${value.schemaVersion}`);
  if (!Number.isInteger(value.nextSequence) || value.nextSequence < 1) fail("nextSequence is invalid");
  if (!Array.isArray(value.phases)) fail("phases must be an array");
  const phases = value.phases.map(parsePhase);
  const ids = new Set();
  const sequences = new Set();
  for (const phase of phases) {
    if (ids.has(phase.id)) fail(`duplicate phase id: ${phase.id}`);
    if (sequences.has(phase.sequence)) fail(`duplicate phase sequence: ${phase.sequence}`);
    if (phase.sequence >= value.nextSequence) fail(`phase sequence ${phase.sequence} is not below nextSequence`);
    ids.add(phase.id);
    sequences.add(phase.sequence);
  }
  phases.sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
  return { schemaVersion: SCHEMA_VERSION, nextSequence: value.nextSequence, phases };
}

export function serializeLedger(ledger) {
  const parsed = parseLedger(Buffer.from(JSON.stringify(ledger)));
  return Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

export function ledgerPathFor(cwd, configDirName = ".pi") {
  return resolve(cwd, configDirName, "poteto", "workflows.json");
}

async function readExisting(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      return async () => {
        await handle.close();
        await rm(lockPath, { force: true });
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) fail(`timed out acquiring workflow ledger lock: ${lockPath}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, LOCK_RETRY_MS));
    }
  }
}

async function fsyncDirectory(path) {
  let handle;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EISDIR", "EPERM"].includes(error?.code)) throw error;
  } finally {
    await handle?.close();
  }
}

async function atomicWrite(path, bytes, previousMode, fault) {
  const directory = dirname(path);
  const tempPath = join(directory, `.workflows.json.tmp-${process.pid}`);
  let handle;
  try {
    handle = await open(tempPath, "wx", previousMode ?? 0o644);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (fault === "before-rename") fail("injected failure before atomic rename");
    await rename(tempPath, path);
    if (previousMode !== undefined) await chmod(path, previousMode);
    await fsyncDirectory(directory);
  } catch (error) {
    await handle?.close();
    await rm(tempPath, { force: true });
    throw error;
  }
}

function phaseFromInput(input, sequence) {
  if (typeof input.id !== "string" || !ID_PATTERN.test(input.id)) fail("id is invalid");
  const title = normalizeText(input.title, "title");
  const notes = normalizeText(input.notes, "notes", { optional: true });
  return {
    id: input.id,
    sequence,
    title,
    ...(notes === undefined ? {} : { notes }),
    status: "open",
    version: 1,
  };
}

function sameCreate(existing, desired) {
  return existing.title === desired.title && existing.notes === desired.notes && existing.status === "open";
}

function expectedVersion(input) {
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) fail("expectedVersion must be a positive integer");
  return input.expectedVersion;
}

function findPhase(ledger, id) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) fail("id is invalid");
  return ledger.phases.find((phase) => phase.id === id);
}

function conflict(action, reason, phase, expected) {
  return {
    outcome: "conflict",
    action,
    reason,
    expectedVersion: expected,
    actualVersion: phase?.version,
    phase: phase ? structuredClone(phase) : undefined,
    changed: false,
  };
}

export function transitionLedger(ledgerInput, input) {
  const ledger = parseLedger(Buffer.from(JSON.stringify(ledgerInput)));
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("workflow input must be an object");
  const action = input.action;
  if (!["create", "update", "list", "complete", "cancel"].includes(action)) fail(`unsupported action: ${action}`);

  if (action === "list") {
    return {
      ledger,
      result: { outcome: "listed", action, changed: false, phases: structuredClone(ledger.phases) },
    };
  }

  if (action === "create") {
    const desired = phaseFromInput(input, ledger.nextSequence);
    const existing = ledger.phases.find((phase) => phase.id === desired.id);
    if (existing) {
      if (sameCreate(existing, desired)) {
        return { ledger, result: { outcome: "unchanged", action, changed: false, phase: structuredClone(existing) } };
      }
      return { ledger, result: conflict(action, "id-exists", existing) };
    }
    ledger.phases.push(desired);
    ledger.nextSequence += 1;
    return { ledger, result: { outcome: "created", action, changed: true, phase: structuredClone(desired) } };
  }

  const phase = findPhase(ledger, input.id);
  if (!phase) return { ledger, result: conflict(action, "not-found") };

  if (action === "update") {
    if (phase.status !== "open") return { ledger, result: conflict(action, "terminal-phase", phase, input.expectedVersion) };
    const patch = input.patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) fail("patch must be an object");
    ownKeys(patch, new Set(["title", "notes"]), "patch");
    const nextTitle = patch.title === undefined ? phase.title : normalizeText(patch.title, "patch.title");
    const nextNotes = patch.notes === undefined ? phase.notes : normalizeText(patch.notes, "patch.notes", { optional: true });
    if (nextTitle === phase.title && nextNotes === phase.notes) {
      return { ledger, result: { outcome: "unchanged", action, changed: false, phase: structuredClone(phase) } };
    }
    const expected = expectedVersion(input);
    if (expected !== phase.version) return { ledger, result: conflict(action, "version-mismatch", phase, expected) };
    phase.title = nextTitle;
    if (nextNotes === undefined) delete phase.notes;
    else phase.notes = nextNotes;
    phase.version += 1;
    return { ledger, result: { outcome: "updated", action, changed: true, phase: structuredClone(phase) } };
  }

  const desiredStatus = action === "complete" ? "completed" : "cancelled";
  if (phase.status === desiredStatus) {
    return { ledger, result: { outcome: "unchanged", action, changed: false, phase: structuredClone(phase) } };
  }
  if (phase.status !== "open") return { ledger, result: conflict(action, "terminal-phase", phase, input.expectedVersion) };
  const expected = expectedVersion(input);
  if (expected !== phase.version) return { ledger, result: conflict(action, "version-mismatch", phase, expected) };
  phase.status = desiredStatus;
  phase.version += 1;
  return {
    ledger,
    result: {
      outcome: desiredStatus === "completed" ? "completed" : "cancelled",
      action,
      changed: true,
      phase: structuredClone(phase),
    },
  };
}

export async function runLedgerAction({ cwd, configDirName = ".pi", input, fault, holdLockMs = 0 }) {
  const path = ledgerPathFor(cwd, configDirName);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const lockPath = `${path}.lock`;
  const release = await acquireLock(lockPath);
  try {
    const beforeBytes = await readExisting(path);
    const beforeHash = sha256(beforeBytes ?? Buffer.alloc(0));
    const beforeMode = beforeBytes === undefined ? undefined : (await stat(path)).mode & 0o777;
    const ledger = parseLedger(beforeBytes);
    if (holdLockMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, holdLockMs));
    const transition = transitionLedger(ledger, input);
    let afterBytes = beforeBytes;
    if (transition.result.changed) {
      afterBytes = serializeLedger(transition.ledger);
      await atomicWrite(path, afterBytes, beforeMode, fault);
    }
    const effectiveBytes = afterBytes ?? serializeLedger(transition.ledger);
    return {
      schemaVersion: SCHEMA_VERSION,
      path,
      beforeHash,
      afterHash: sha256(effectiveBytes),
      bytes: effectiveBytes.byteLength,
      ...transition.result,
    };
  } finally {
    await release();
  }
}
