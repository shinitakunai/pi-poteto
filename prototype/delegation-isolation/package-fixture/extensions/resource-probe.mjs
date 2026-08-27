// PROTOTYPE ONLY: prove package-relative resource discovery in each install layout.
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rolePath = resolve(packageRoot, "roles", "probe", "SKILL.md");

export async function probePackageResource() {
  return {
    packageRoot,
    rolePath,
    roleRelativePath: relative(packageRoot, rolePath),
    roleContent: await readFile(rolePath, "utf8"),
  };
}

export default function resourceProbeExtension(pi) {
  pi.on("resources_discover", () => ({ skillPaths: [rolePath] }));
}
