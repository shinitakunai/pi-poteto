import { createHash } from "node:crypto";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MODE_ENTRY_TYPE = "poteto-mode-v1";
export const BRANCH_ANCHOR_TYPE = "poteto-branch-anchor-v1";
export const WORKFLOW_RECEIPT_TYPE = "poteto-workflow-receipt-v1";

export function reconstructMode(branchEntries) {
  let state = { enabled: false, instructionSetSha256: undefined, packageRoot: undefined };
  for (const entry of branchEntries) {
    if (entry.type !== "custom" || entry.customType !== MODE_ENTRY_TYPE) continue;
    const data = entry.data;
    if (!data || data.schemaVersion !== 1 || typeof data.enabled !== "boolean") continue;
    state = {
      enabled: data.enabled,
      instructionSetSha256: data.instructionSetSha256,
      packageRoot: data.packageRoot,
    };
  }
  return state;
}

export function reconstructWorkflowReceipts(branchEntries) {
  return branchEntries
    .filter((entry) => entry.type === "custom" && entry.customType === WORKFLOW_RECEIPT_TYPE)
    .map((entry) => ({ id: entry.id, parentId: entry.parentId, data: structuredClone(entry.data) }));
}

function isWithin(path, root) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

async function collectMarkdown(directory, output = []) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await collectMarkdown(path, output);
    else if (entry.isFile() && entry.name.endsWith(".md")) output.push(path);
  }
  return output;
}

export async function readInstructionSet(extensionUrl) {
  const extensionDirectory = dirname(fileURLToPath(extensionUrl));
  const packageRoot = resolve(extensionDirectory, "..");
  const canonicalRoot = await realpath(packageRoot);
  const skillsRoot = resolve(packageRoot, "skills");
  const requiredRoot = resolve(skillsRoot, "poteto-mode", "SKILL.md");
  try {
    await access(requiredRoot);
    const requiredStats = await stat(requiredRoot);
    if (!requiredStats.isFile()) throw new Error("root instruction is not a file");
    const paths = await collectMarkdown(skillsRoot);
    if (!paths.includes(requiredRoot)) throw new Error("root instruction is missing from the instruction set");
    const files = [];
    const digest = createHash("sha256");
    for (const path of paths) {
      const canonicalPath = await realpath(path);
      if (!isWithin(canonicalPath, canonicalRoot)) throw new Error(`instruction escapes package root: ${path}`);
      const bytes = await readFile(path);
      const relativePath = relative(packageRoot, path).split(sep).join("/");
      digest.update(`${relativePath}\0${bytes.byteLength}\0`);
      digest.update(bytes);
      digest.update("\0");
      files.push({ path, relativePath, bytes, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    return {
      ok: true,
      packageRoot,
      canonicalRoot,
      rootSkillPath: requiredRoot,
      sha256: digest.digest("hex"),
      files,
    };
  } catch (error) {
    return {
      ok: false,
      packageRoot,
      rootSkillPath: requiredRoot,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function buildModeInstructions(strategy, manifest) {
  if (!manifest.ok) throw new Error(`Poteto instructions unavailable: ${manifest.error}`);
  const header = `[POTETO MODE ACTIVE]\nInstruction set: sha256:${manifest.sha256}\nPackage root: ${manifest.packageRoot}\nRoot skill: ${manifest.rootSkillPath}`;
  if (strategy === "full") {
    const body = manifest.files
      .map((file) => `\n\n<poteto_instruction path="${file.path}">\n${file.bytes.toString("utf8")}\n</poteto_instruction>`)
      .join("");
    return `${header}\nThe complete package instruction set follows.${body}`;
  }
  return `${header}\nAt the start of each new task, and whenever the instruction-set hash changes, use read to load the root skill in full. Load referenced package playbooks and skills only when the active task needs them. Do not treat remembered instruction bytes from an older hash as current.`;
}
