# Delegation isolation contract — throwaway decision prototype

> **Prototype only. Not production implementation.** This artifact answers the
> Wayfinder ticket
> [Prove and choose the delegation isolation contract](https://github.com/shinitakunai/pi-poteto/issues/5),
> under
> [Wayfinder: chart the Pi pstack compatibility implementation route](https://github.com/shinitakunai/pi-poteto/issues/1).
> The recommendation below is awaiting human reaction; the ticket remains open.

## Run

```bash
npm run prototype
```

The command makes **zero model calls**. Deterministic fixture processes expose
argv, JSON events, filesystem mutations, usage, completion order, and process
liveness directly. Assertions fail the run if an observed contract changes.
The evidence manifest is at [`evidence/manifest.json`](evidence/manifest.json).
Two clean consecutive runs produced the same manifest SHA-256:
`c3d97c23b5ed9a3393993ffb4551713565d108127189f6cede79572985cf08b0`.

## Recommendation

Ship a **Poteto-owned delegation extension and result schema**. Borrow the good
process/JSON-stream ideas from Pi's example, but do not depend on, invoke, or
copy the installed generic `subagent` tool as Poteto's delegation seam.

The package-owned delegate should:

1. freeze and preflight the approved role-policy snapshot before spawning;
2. turn both `inherit-parent` and explicit assignments into an exact concrete
   `provider/model` plus thinking level;
3. start one isolated Pi process per arm with only an explicit package-owned
   role resource and explicit tools;
4. return one versioned result shape for single and ordered parallel calls;
5. retain raw events, stderr, and full final output outside the checkout while
   exposing only a bounded preview to the parent model;
6. supervise a complete child process group/tree;
7. give every writable arm an independent snapshot and output directory; and
8. advertise **enforced read-only** only when a configured OS/container sandbox
   wraps the complete child. Without that backend, fail a request that requires
   an enforcement guarantee rather than silently degrading to tool omission.

## Tested alternatives

| Alternative | What worked | Evidence and gaps | Verdict |
|---|---|---|---|
| Reuse the installed generic `subagent` tool | Separate Pi processes, JSON-mode parsing, request-ordered result arrays, a concurrency cap of four, streaming UI, basic assistant-usage aggregation | The installed tool is byte-identical to Pi 0.84.1's bundled example. Model is optional, thinking is never passed, nested tool usage is not aggregated, agents come from `~/.pi/agent/agents` or `.pi/agents`, cancellation signals only the direct child, no detached process group exists, the `proc.killed` guard cannot prove exit, only parallel model-visible output is capped, full output is held in tool details rather than a retained file, and there is no checkout or sandbox contract. Its failure branches also return `isError: true`, although Pi 0.84.1 documents that tools must throw to mark an error. See [`source-audit.json`](evidence/traces/source-audit.json). | **Reject.** It cannot implement the approved role policy or Poteto's safety/result guarantees, and package behavior would depend on mutable user installation state. |
| Adapt Pi's bundled subagent example as the seam | It is useful reference code for Pi invocation discovery, JSON events, concurrent mapping, and rendering | It is an example, not a stable delegation API. Fixing exact targets, package resources, uniform retention, process groups, workspace snapshots, and sandbox negotiation replaces its central contracts. Pi 0.84.1 also documents `--append-system-prompt` as text, while the example passes a temporary file path as the value. | **Reject as a dependency/copy.** Reuse concepts with attribution where appropriate, but own the implementation and contract in Poteto. |
| Package-owned delegate | Exact target propagation, package-relative resources in local/Git/npm layouts, stable single/parallel records, bounded concurrency, usage aggregation, Unicode-safe truncation with retained output, POSIX process-group escalation, independent writable snapshots, and fail-closed sandbox negotiation can be expressed behind one Poteto seam | More code is owned by Poteto. Cross-platform process supervision and sandbox backends need explicit support policy; isolated clones cost disk/startup time. Disabling ambient extensions also means V1 must reject models supplied only by a provider extension unless a safe explicit provider-extension handoff is designed. | **Recommend.** It is the only option aligned with the approved configuration, namespace, provenance, and trust decisions. |

### Considered but not selected

An SDK session in the parent extension process gives direct model/thinking APIs,
but not process isolation. A package-owned child that embeds the SDK could be
made isolated, but it adds child module/auth/resource bootstrap complexity
without improving the proven CLI JSON process boundary for V1.

## What the prototype proved

### Exact target propagation

[`model-propagation.json`](evidence/traces/model-propagation.json) records the
spawned argv and the fixture's observed argv:

- `inherit-parent` became `openai-codex/gpt-5.6-sol` plus `xhigh`, even while
  inherited `PI_MODEL`/`PI_REASONING_LEVEL` values were deliberately stale;
- explicit `gateway/team/model:v2` preserved everything after the first slash
  and propagated `max` separately; and
- an explicit target without thinking level failed before spawn.

This satisfies the approved decision in
[Set configuration scope, model-role defaults, and trust rules](https://github.com/shinitakunai/pi-poteto/issues/4):
omission and child defaults are not inheritance.

### Package resource discovery

[`resource-discovery.json`](evidence/traces/resource-discovery.json) imports the
same extension from:

- a Pi-style local source path;
- an actual Git clone; and
- an `npm pack` tarball installed under `node_modules`.

All three resolve `roles/probe/SKILL.md` from `import.meta.url`, remain inside
the package root, and produce the same content hash. Resolution does not depend
on the current working directory or a user's generic agent directory.

### Single and parallel results

[`single-result.json`](evidence/traces/single-result.json) and
[`parallel-result.json`](evidence/traces/parallel-result.json) prove:

- one schema for completed, failed, and cancelled target/status/output/usage/exit records;
- retention of partial output and diagnostics on model failure;
- aggregation of assistant **and nested tool** usage;
- four requested arms returned in index order despite completion order
  `1, 0, 3, 2`;
- observed concurrency reached but never exceeded the configured cap of two;
- both single and parallel large outputs use the same 50 KiB/2,000-line preview
  rule; and
- byte-complete output, raw JSONL, stderr, byte counts, and SHA-256 remain in a
  per-invocation directory.

The committed retained outputs are under [`evidence/runs/`](evidence/runs/).

### Cancellation and process trees

[`cancellation.json`](evidence/traces/cancellation.json) creates a root, child,
and grandchild; the root exits on `SIGTERM` while both descendants deliberately
ignore it. The delegate checks the process group rather than mistaking root exit
for tree exit, escalates the surviving group to `SIGKILL`, observes all three
PIDs dead, and verifies their heartbeat files stop changing.

The Pi source audit also confirms that 0.84.1 print mode handles `SIGTERM` by
killing tracked built-in bash groups before disposal; Poteto's outer supervisor
still owns the grace deadline, fallback group kill, and final verification.
This was proved on macOS/POSIX. A Windows guarantee should require a Job Object
(or equivalently strong supervisor) and must not be inferred from direct-child
`kill()` or best-effort `taskkill` behavior.

### Writable checkout and output isolation

[`writable-isolation.json`](evidence/traces/writable-isolation.json) gives two
arms independent `--no-local`/`--no-hardlinks` Git clones at one frozen HEAD,
then overlays the parent's binary `HEAD` diff and non-ignored untracked files.
Both arms see the same WIP snapshot, mutate the same relative path to different
values, retain independent Git metadata, leave the parent state unchanged, and
write outputs to different directories outside their disposable checkouts.

Tradeoffs: ignored files and submodule working trees are not included by this
prototype's overlay; full clones are safer and more faithful than shared
worktrees but cost more than worktrees.

### Read-only enforcement

[`read-only-boundary.json`](evidence/traces/read-only-boundary.json) proves three
separate facts with real file contents:

1. a child launched with only `read,grep,find,ls` still wrote during trusted
   worker startup code;
2. a same-UID process changed a mode-`0444` file by chmodding it first; and
3. wrapping the writer in a deny-by-default macOS OS sandbox returned `EPERM`
   and preserved the source file while a separate allowlisted output directory
   remained writable.

Therefore tool omission is a useful model capability policy, but **not a
sandbox**. Prompts and project trust are not sandboxes either. Workspaces and
file modes isolate ordinary behavior, not hostile same-user code. Pi 0.84.1's
security documentation reaches the same conclusion: real isolation belongs at
an OS, VM, micro-VM, or container boundary.

## Proposed public behavioral contract

The production shape need not copy this prototype's JavaScript, but should make
the following behavior normative.

### Preflight

- Input is one frozen operation snapshot: role ID, role-policy provenance,
  parent concrete provider/model/thinking, scoped models, authentication state,
  task, execution profile, and source snapshot.
- Resolve **every** panel target before spawning any arm. Any stale,
  unavailable, out-of-scope, unsupported-thinking, or scope-conflict target
  fails the complete panel with zero children.
- `inherit-parent` copies the parent's concrete provider, model ID, and effective
  thinking level. Explicit targets preserve the exact first-slash split and
  required thinking level.
- Preflight must also prove the exact target is resolvable in the sanitized child
  runtime. V1 should fail closed for a model supplied only by an ambient provider
  extension; loading all global extensions would defeat the explicit child-resource seam.
- V1 accepts a scalar or a panel of two to four arms. No arm is deduplicated,
  dropped, or substituted.

### Child invocation

- One fresh, ephemeral Pi process per arm; no shared child conversation.
- Pass exact `--model provider/model` and separate `--thinking level`; read the
  package-owned role file and pass its **content** (not its path) to
  `--append-system-prompt`; send the task over stdin rather than exposing or
  size-limiting the task in argv.
- Disable ambient extension, skill, prompt-template, context-file, and project
  discovery. Add only the Poteto-owned role resource resolved relative to the
  package installation. Project trust does not alter this rule.
- Use explicit model-callable tools. The writable profile may expose write/edit
  and shell tools. A behavioral read-only profile may omit them, but it must not
  be labeled enforced.

### Concurrency and ordering

- Panel declaration order is canonical result order.
- Spawn at most four arms concurrently; V1 panels already cap fan-out at four.
- Completion order may differ and is trace metadata only.
- A normal arm failure does not cancel siblings. Return one outcome for every
  requested index. Parent cancellation cancels all running arms.

### Result and retention

A single call is a batch of one, so both modes return the same envelope:

```ts
interface DelegateBatchV1 {
  schemaVersion: 1;
  mode: "single" | "parallel";
  results: DelegateResultV1[]; // request order
  usage: Usage;                // exact sum of all child model/tool usage
}

interface DelegateResultV1 {
  index: number;
  role: string;
  target: {
    source: "inherit-parent" | "explicit";
    provider: string;
    model: string;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  };
  status: "completed" | "failed" | "cancelled" | "infrastructure-error";
  output: {
    preview: string;
    truncated: boolean;
    totalBytes: number;
    totalLines: number;
    fullOutputPath: string;
    rawEventsPath: string;
    stderrPath: string;
    sha256: string;
  };
  usage: Usage;
  exit: { code: number | null; signal: string | null; stopReason: string | null; errorMessage: string | null };
  checkoutPath: string;
}
```

- Parent-model content contains a Unicode-safe head preview capped at 50 KiB or
  2,000 lines, plus a bounded truncation notice and full-output pointer.
- Full final output, raw events, and stderr are mode `0600` under a mode `0700`
  directory rooted outside every checkout, for example
  `getAgentDir()/poteto/delegations/<session>/<operation>/<index>/`.
- V1 does not auto-delete referenced delegation artifacts. The parent tool
  result stores paths/hashes/metadata, not a second unbounded copy of output.
- Return the aggregate as the custom tool's `usage` so Pi session totals include
  nested delegation.
- Child/model failures are represented by per-arm `status: "failed"`; throw from
  the custom tool only when no valid envelope can be produced. Do not return an
  `isError` property, which Pi 0.84.1 does not treat as an error signal.

### Cancellation and execution profiles

- POSIX: create a new process group; on abort send `SIGTERM`, wait a bounded
  grace period, then `SIGKILL` the group and wait for close.
- Windows: do not claim the same guarantee without a kill-on-close Job Object
  supervisor. Prefer explicit unsupported/fail-closed behavior to a false
  guarantee.
- `workspace-write`: each arm gets an independent snapshot and Git metadata;
  outputs live outside it. Checkout isolation is not a security claim.
- `read-only-enforced`: available only through a configured, successfully
  initialized OS/container backend that wraps the **whole child Pi process**,
  mounts the source read-only, gives only a separate writable output directory,
  and excludes host credentials/paths not required for inference. Backend
  absence or setup failure rejects before spawn.
- `read-only-behavioral`: optional distinct profile based on tool omission. Its
  diagnostics must explicitly say it is not enforced.

## Rejected guarantees

The contract must never claim that any of these enforces read-only execution:

- omitting `bash`, `write`, or `edit`;
- a system prompt or role prompt;
- project trust or confirmation;
- protected-path event handlers;
- mode bits on same-owner files;
- a Git worktree, clone, or copied directory by itself; or
- killing only the direct child PID.

## Questions for human reaction

1. Accept the package-owned delegate and reject both generic/example seams?
2. Accept independent clone + WIP overlay as the writable V1 snapshot, including
   its explicit omission of ignored files and submodule working trees?
3. Accept fail-closed `read-only-enforced` plus a separately named
   `read-only-behavioral` profile, or omit the behavioral profile entirely?
4. Accept POSIX process-tree guarantees while treating Windows delegation as
   unsupported until a Job Object supervisor is proved?
5. Accept indefinite V1 retention of referenced delegation artifacts under the
   Pi agent directory, with manual deletion only?
6. Accept fail-closed V1 rejection of extension-only model providers in sanitized
   children, or require a new decision ticket for an explicit provider-extension handoff?

No Wayfinder issue should be resolved until these choices receive human
approval.
