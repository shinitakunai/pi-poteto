import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runLedgerAction } from "../lib/ledger.mjs";
import {
  BRANCH_ANCHOR_TYPE,
  buildModeInstructions,
  MODE_ENTRY_TYPE,
  readInstructionSet,
  reconstructMode,
  WORKFLOW_RECEIPT_TYPE,
} from "../lib/state.mjs";

const extensionDirectory = dirname(fileURLToPath(import.meta.url));
const rootSkillPath = resolve(extensionDirectory, "../skills/poteto-mode/SKILL.md");
const promptStrategy = process.env.POTETO_PROTOTYPE_PROMPT_STRATEGY === "full" ? "full" : "compact";
const tracePath = process.env.POTETO_PROTOTYPE_TRACE;

const WorkflowParams = Type.Object({
  action: StringEnum(["create", "update", "list", "complete", "cancel"] as const),
  id: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  notes: Type.Optional(Type.String()),
  expectedVersion: Type.Optional(Type.Integer()),
  patch: Type.Optional(
    Type.Object({
      title: Type.Optional(Type.String()),
      notes: Type.Optional(Type.String()),
    }),
  ),
});

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function writeTrace(event: string, ctx?: ExtensionContext, extra: Record<string, unknown> = {}): void {
  if (!tracePath) return;
  appendFileSync(
    tracePath,
    `${JSON.stringify({
      event,
      sessionId: ctx?.sessionManager.getSessionId(),
      sessionFile: ctx?.sessionManager.getSessionFile(),
      leafId: ctx?.sessionManager.getLeafId(),
      ...extra,
    })}\n`,
    "utf8",
  );
}

export default function workflowPersistencePrototype(pi: ExtensionAPI): void {
  let mode = { enabled: false, instructionSetSha256: undefined as string | undefined, packageRoot: undefined as string | undefined };

  function restoreMode(ctx: ExtensionContext): void {
    mode = reconstructMode(ctx.sessionManager.getBranch());
  }

  async function currentInstructions() {
    return readInstructionSet(import.meta.url);
  }

  pi.on("resources_discover", (event) => {
    writeTrace("resources_discover", undefined, { reason: event.reason, rootSkillPath });
    return { skillPaths: [rootSkillPath] };
  });

  pi.on("session_start", async (event, ctx) => {
    restoreMode(ctx);
    const instructions = await currentInstructions();
    writeTrace("session_start", ctx, {
      reason: event.reason,
      previousSessionFile: event.previousSessionFile,
      modeEnabled: mode.enabled,
      projectTrusted: ctx.isProjectTrusted(),
      instructionState: instructions.ok ? "ready" : "blocked",
      instructionSetSha256: instructions.ok ? instructions.sha256 : undefined,
    });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    writeTrace("session_shutdown", ctx, {
      reason: event.reason,
      targetSessionFile: event.targetSessionFile,
      modeEnabled: mode.enabled,
    });
  });

  pi.on("session_tree", async (event, ctx) => {
    restoreMode(ctx);
    pi.appendEntry(BRANCH_ANCHOR_TYPE, {
      schemaVersion: 1,
      selectedLeafId: event.newLeafId,
      modeEnabled: mode.enabled,
    });
    writeTrace("session_tree", ctx, {
      oldLeafId: event.oldLeafId,
      selectedLeafId: event.newLeafId,
      anchoredLeafId: ctx.sessionManager.getLeafId(),
      modeEnabled: mode.enabled,
    });
  });

  pi.on("input", async (event, ctx) => {
    if (!mode.enabled) return;
    const instructions = await currentInstructions();
    if (!instructions.ok) {
      writeTrace("input_blocked", ctx, { source: event.source, error: instructions.error });
      ctx.ui.notify(`Poteto Mode is blocked: ${instructions.error}`, "error");
      return { action: "handled" };
    }
    writeTrace("input_ready", ctx, { source: event.source, instructionSetSha256: instructions.sha256 });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!mode.enabled) {
      writeTrace("before_agent_start", ctx, { modeEnabled: false, basePromptSha256: hash(event.systemPrompt) });
      return;
    }
    const instructions = await currentInstructions();
    if (!instructions.ok) {
      writeTrace("before_agent_start_blocked", ctx, { error: instructions.error });
      return {
        systemPrompt: `${event.systemPrompt}\n\n[POTETO MODE BLOCKED]\nPackage instructions are unavailable. Do not begin the task. Report the package resource error.`,
      };
    }
    const injected = buildModeInstructions(promptStrategy, instructions);
    const systemPrompt = `${event.systemPrompt}\n\n${injected}`;
    writeTrace("before_agent_start", ctx, {
      modeEnabled: true,
      strategy: promptStrategy,
      instructionSetSha256: instructions.sha256,
      basePromptSha256: hash(event.systemPrompt),
      injectedPromptSha256: hash(injected),
      finalPromptSha256: hash(systemPrompt),
      injectedBytes: Buffer.byteLength(injected),
    });
    return { systemPrompt };
  });

  pi.on("turn_end", async (event, ctx) => {
    writeTrace("turn_end", ctx, { turnIndex: event.turnIndex, modeEnabled: mode.enabled });
  });

  pi.on("agent_end", async (_event, ctx) => {
    writeTrace("agent_end", ctx, { modeEnabled: mode.enabled });
  });

  pi.on("agent_settled", async (_event, ctx) => {
    writeTrace("agent_settled", ctx, { modeEnabled: mode.enabled });
  });

  pi.registerCommand("poteto-mode", {
    description: "Enable, inspect, or disable sticky Poteto Mode",
    handler: async (args, ctx) => {
      const value = args.trim();
      if (value === "--status") {
        const instructions = await currentInstructions();
        writeTrace("mode_status", ctx, {
          modeEnabled: mode.enabled,
          instructionState: instructions.ok ? "ready" : "blocked",
        });
        return;
      }
      if (value === "--off") {
        if (mode.enabled) {
          pi.appendEntry(MODE_ENTRY_TYPE, { schemaVersion: 1, enabled: false, reason: "explicit-disable" });
          restoreMode(ctx);
        }
        writeTrace("mode_disabled", ctx, { modeEnabled: mode.enabled });
        return;
      }

      const instructions = await currentInstructions();
      if (!instructions.ok) {
        writeTrace("mode_enable_blocked", ctx, { error: instructions.error });
        ctx.ui.notify(`Cannot enable Poteto Mode: ${instructions.error}`, "error");
        return;
      }
      if (!mode.enabled || mode.instructionSetSha256 !== instructions.sha256 || mode.packageRoot !== instructions.packageRoot) {
        pi.appendEntry(MODE_ENTRY_TYPE, {
          schemaVersion: 1,
          enabled: true,
          reason: "explicit-enable",
          instructionSetSha256: instructions.sha256,
          packageRoot: instructions.packageRoot,
        });
        restoreMode(ctx);
      }
      writeTrace("mode_enabled", ctx, {
        modeEnabled: mode.enabled,
        instructionSetSha256: instructions.sha256,
        hasFirstTask: value.length > 0,
      });
      if (value) {
        writeTrace("first_task_dispatch", ctx, { task: value });
        pi.sendUserMessage(value);
      }
    },
  });

  pi.registerTool({
    name: "poteto_workflow",
    label: "Poteto Workflow",
    description: "Create, update, list, complete, or cancel project workflow phases with optimistic version checks",
    parameters: WorkflowParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!ctx.isProjectTrusted()) {
        const result = {
          schemaVersion: 1,
          outcome: "untrusted",
          action: params.action,
          changed: false,
          reason: "project trust is required for the reviewable project workflow ledger",
        };
        pi.appendEntry(WORKFLOW_RECEIPT_TYPE, result);
        writeTrace("workflow_result", ctx, result);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }

      const result = await runLedgerAction({ cwd: ctx.cwd, configDirName: CONFIG_DIR_NAME, input: params });
      const receipt = {
        schemaVersion: 1,
        outcome: result.outcome,
        action: result.action,
        changed: result.changed,
        phaseId: result.phase?.id,
        phaseVersion: result.phase?.version,
        beforeHash: result.beforeHash,
        afterHash: result.afterHash,
      };
      pi.appendEntry(WORKFLOW_RECEIPT_TYPE, receipt);
      writeTrace("workflow_result", ctx, receipt);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
      };
    },
  });
}
