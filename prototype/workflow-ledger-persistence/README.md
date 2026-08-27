# Workflow ledger and sticky mode persistence decision prototype

> **Prototype only. Not production implementation.** This artifact answers
> [Choose workflow-ledger and sticky-mode persistence semantics](https://github.com/shinitakunai/pi-poteto/issues/6),
> under
> [Wayfinder: chart the Pi pstack compatibility implementation route](https://github.com/shinitakunai/pi-poteto/issues/1).
> The complete contract below was accepted without changes. This branch remains
> a throwaway primary-source artifact, not production implementation.

## Run

```bash
npm run prototype:workflow
```

The command uses Pi 0.84.1's real `SessionManager`, extension runner,
`AgentSessionRuntime`, resource loader, lifecycle events, prompt builder, built-in
`read` tool, and a deterministic Pi faux provider. It makes zero external model
calls. Two clean runs produced byte-for-byte identical evidence.

The evidence manifest is
[`evidence/manifest.json`](evidence/manifest.json). Its SHA-256 is
`b4b63e17040b9985369d75f1d2f4836eef9fd58c46b59028722c2094d1441f7f`.
The manifest contains 22 prompt, session, and trace artifacts. Session artifacts
preserve JSONL ancestry and payloads while deterministically mapping generated
session IDs, entry IDs, timestamps, and absolute paths. Each artifact records
its bytes and SHA-256.

## Recommendation

Choose a **hybrid with one authority for each kind of state**.

1. Pi custom session entries own sticky Poteto Mode state and a non-context
   branch anchor.
2. A canonical project file at `.pi/poteto/workflows.json` owns shared workflow
   phases.
3. Session custom entries record branch-local workflow receipts. A receipt is
   evidence of what that branch observed. It is not a second workflow store.
4. Inject compact mode instructions plus the package instruction-set hash and
   root-skill path. Read package skills on demand. Do not inject the full package
   instruction body on every turn.
5. Gate the project-ledger adapter on Pi's current project-trust result. Do not
   treat trust as persistence, branch isolation, or a sandbox.

This is intentionally not seamless across the two branching systems. Pi session
branches and Git/project-file branches are different domains. Poteto should make
that boundary visible and return optimistic conflicts instead of pretending a
project file follows `/tree`.

## Tested alternatives

### Custom session entries only

**Observed strengths.** Custom entries have `id` and `parentId`, survive reload
and resume, reconstruct from `getBranch()`, and follow the selected ancestry
through `/tree`, forks, and clones. Completed and cancelled phase branches
reconstructed independently in the fixture.

**Observed failures.** A new session has no prior custom state. Other sessions
cannot see a shared head. The ledger is not an ordinary project diff. Deleting
the session deletes the only ledger.

**Verdict.** Use custom entries for sticky mode and branch receipts. Reject them
as the only workflow-phase store.

Evidence is in
[`alternatives.json`](evidence/traces/alternatives.json),
[`branch-reconstruction.json`](evidence/traces/branch-reconstruction.json), and
the canonical session JSONL files under [`evidence/sessions`](evidence/sessions).

### Reviewable project ledger only

**Observed strengths.** The file is visible across sessions, diffable, strictly
validated, canonically serialized, and independently durable from session
retention. Cross-process locking and per-phase version checks produced one
winner and one explicit conflict.

**Observed failures.** `/tree` changed the Pi session leaf while the project file
hash remained `d4fd288eda9d4ed24bc5b7f4deef567b8725e94ea1a5bfde1cb9c17a4e867ead`.
Fork and clone create session files, not project checkouts. A project file cannot
represent branch-local mode divergence. Writable delegates need the already
approved clone isolation or they can mutate a shared checkout.

**Verdict.** Use the project file for shared phases. Reject it as the only store.

Evidence is in
[`workflow-transitions.json`](evidence/traces/workflow-transitions.json) and
[`trust-atomicity-and-isolation.json`](evidence/traces/trust-atomicity-and-isolation.json).

### Hybrid with duplicate authorities

A design where session snapshots and the project file both claim to be the
current workflow state was considered and rejected without implementation. It
cannot define which copy wins after a crash, fork, or concurrent write. A
"latest timestamp wins" rule would be nondeterministic and hard to review.

**Verdict.** Reject. The selected hybrid partitions authority instead of
replicating it.

## Domain language

**Workflow ledger.** The versioned, canonical project document containing
shared phases.

**Phase.** One durable unit of workflow. A phase has a stable ID, insertion
sequence, title, optional notes, status, and optimistic version.

**Project head.** The complete workflow ledger currently stored in the active
checkout. It is shared by sessions using that checkout. It is not a Pi session
branch.

**Mode event.** A custom session entry that explicitly enables or disables
Poteto Mode.

**Branch anchor.** A custom, non-context entry appended after successful
`/tree` navigation. Pi does not persist its in-memory leaf pointer by itself.
The anchor makes the selected ancestry the last persisted path so a later
resume reopens it.

**Workflow receipt.** A custom, non-context entry recording the action, outcome,
phase version, and before/after file hashes observed on one session branch. It
is audit context, not workflow authority.

**Instruction set.** The sorted package-owned Markdown instruction files,
identified by SHA-256 over each relative path and exact bytes.

**Conflict.** A valid request that cannot transition the project head because
its ID, expected phase version, or terminal status disagrees with the current
phase. Conflicts are result data, not infrastructure exceptions.

## State invariants

- Exactly one store is authoritative for each state kind.
- Sticky mode is the latest valid mode event on the active session ancestry.
- A branch anchor never participates in model context.
- A workflow receipt never overrides the project ledger.
- Phase IDs and insertion sequences are unique and immutable.
- Phase order is insertion-sequence order.
- Phase versions start at one and increment once per semantic mutation.
- `completed` and `cancelled` are terminal. V1 has no reopen or delete action.
- Semantic no-ops do not increment a version or rewrite the file.
- The project ledger contains no timestamps, session IDs, credentials, model
  state, delegation output, or generated catalog data.
- A new Pi session starts with Poteto Mode disabled. It may read the existing
  trusted project ledger.
- Fork and clone inherit mode only when an enabling event is on the copied path.
- `/tree` changes session ancestry. It never rewinds project bytes.

## Authoritative stores

| State | Authority | Reconstruction |
|---|---|---|
| Poteto Mode enabled or disabled | `poteto-mode-v1` custom entries in Pi session JSONL | Scan `ctx.sessionManager.getBranch()` in path order |
| Durable selected `/tree` ancestry | `poteto-branch-anchor-v1` custom entry | Pi resume chooses the physically last persisted path containing the anchor |
| Shared workflow phases | `.pi/poteto/workflows.json` | Strict parse of the current trusted checkout |
| Branch-local workflow observations | `poteto-workflow-receipt-v1` custom entries | Scan the active branch; never use as project head |
| Package instructions | Package files resolved from extension `import.meta.url` | Rehash and validate at input, reload, and injection boundaries |
| Model-role policy | Pi settings under the already approved `poteto` namespace | The configuration contract from the prior decision |
| Delegation artifacts | `getAgentDir()/poteto/delegations/...` | The already approved delegation result contract |

In-memory values are projections only. Shutdown does not make them durable.

## Project ledger schema

The prototype used this V1 shape:

```json
{
  "schemaVersion": 1,
  "nextSequence": 3,
  "phases": [
    {
      "id": "build",
      "sequence": 1,
      "title": "Build the vertical slice",
      "notes": "prototype verified",
      "status": "completed",
      "version": 3
    }
  ]
}
```

Production may tighten field limits, but it should not add clocks or
session-local metadata. Unknown fields and unsupported schema versions fail
closed.

## Branch and conflict model

### Session branches

Mode reconstruction uses `getBranch()`, not `getEntries()`. The latter contains
all siblings and can restore the wrong branch. The fixture proved independent
enabled and disabled branches and actual injected prompt divergence.

Pi's JSONL format does not store a durable active-leaf pointer. A `/tree`
selection followed by immediate shutdown normally reopens the last physically
appended branch. The selected contract appends one non-context branch anchor in
`session_tree`. Reopening the JSONL then reconstructs the selected path. The
fixture proved this across reopen.

### Project branches

The project ledger follows the checkout, not the Pi session. Separate Git
checkouts have separate files. Two Pi sessions in one checkout share one project
head. Fork, clone, resume, and `/tree` do not copy or rewind it.

### Optimistic conflicts

All Poteto writers take the cross-process lock, reread the complete document,
and apply one transition against that snapshot. Existing-phase mutations require
`expectedVersion`. Unrelated phase changes may coexist because conflict checks
are phase-local. Competing updates to the same version produce one winner and
one `version-mismatch` conflict.

A conflict returns the reason, expected version, actual version, current phase,
and unchanged file hash. It writes neither project state nor a success receipt.
The caller lists the current head, decides whether its intent is still valid,
and submits a new expected version. V1 does not silently merge text fields,
reopen terminal phases, or choose last-writer-wins.

## Transition semantics

### `create`

Input requires a valid stable ID and nonempty title. Optional notes are
normalized. A new phase starts `open` at version one and receives the next
insertion sequence.

Repeating the same create after an ambiguous failure returns `unchanged` when
the existing open phase has the same canonical content. Reusing the ID with
different content or a terminal phase returns `id-exists` conflict.

### `update`

Input requires phase ID, positive `expectedVersion`, and a nonempty patch over
`title` and `notes`. Only open phases can update. Exact semantic no-ops return
`unchanged`, even when they are a retry after the first write committed. A real
change with a stale version returns `version-mismatch`.

### `list`

List returns phases in insertion order with exact versions and statuses. It does
not rewrite the file or increment versions. It reports the file digest so the
receipt and deterministic traces can identify the observed head.

### `complete`

Only an open phase with the expected version transitions to `completed` and
increments once. Repeating complete on a completed phase returns `unchanged`.
Completing a cancelled phase returns `terminal-phase` conflict.

### `cancel`

Only an open phase with the expected version transitions to `cancelled` and
increments once. Repeating cancel on a cancelled phase returns `unchanged`.
Cancelling a completed phase returns `terminal-phase` conflict.

### V1 exclusions

V1 has no delete, reopen, reorder, bulk mutation, automatic merge, timestamp
ordering, or project-ledger rollback action.

## Sticky mode lifecycle

| Operation | Pi event or command | Required behavior |
|---|---|---|
| Enable | `/poteto-mode [task]` | Validate package instructions, append enabled mode event, then dispatch an optional first task |
| First task | Extension `sendUserMessage` | User entry descends from the enable entry; active prompt is injected before the provider call |
| Turn completion | `turn_end`, `agent_end`, `agent_settled` | No mode write; state was already durable at the explicit transition |
| Reload | `session_shutdown(reload)`, then `session_start(reload)` | Recreate extension state from active ancestry, rediscover resources, and rehash instructions |
| Resume | `session_shutdown(resume)`, then `session_start(resume)` | Reconstruct the destination session branch after runtime replacement |
| Tree navigation | `session_tree` | Reconstruct selected ancestry, then append one branch anchor; never mutate the project ledger |
| Fork | `session_shutdown(fork)`, then `session_start(fork)` | New JSONL contains the path before the selected user entry; inherit only ancestral mode events |
| Clone | Same Pi events as fork | New JSONL contains the active path through the selected entry |
| New session | `session_shutdown(new)`, then `session_start(new)` | Start mode disabled; keep the shared project ledger unchanged |
| Disable | `/poteto-mode --off` | Append disabled mode event before returning; no future injection on that branch |
| Shutdown | `session_shutdown(quit)` | Cleanup only; do not rely on shutdown to persist state |

Enable and disable are idempotent. Repeating the current state does not append
noise. If first-task provider preflight fails after enablement, mode remains
enabled because the explicit state transition already succeeded.

## Prompt injection and cache invalidation

### Tested comparison

The same fixture produced these actual Pi system prompts:

| Strategy | Stable bytes | Stable prompt SHA-256 | Active injection bytes | Result |
|---|---:|---|---:|---|
| Compact hash/path plus on-demand reads | 9,594 | `92ae67a2c94126c26200f75ded66045ac27131586ef3468f1a34a8a3f85ca309` | 606 | Recommended |
| Full instruction set every active turn | 10,464 | `361d6ca376dd168a63fda384f574cc72dfeb19197dac662f47a74d4af6b046a1` | 1,476 | Rejected |

The production package instruction set will be much larger than this two-file
fixture, so the full-injection penalty grows with package size. The compact
prompt remained byte-identical across turns. Pi's faux provider recorded 2,405
cache-read tokens on the second compact turn. After one package playbook changed,
the compact prompt hash changed and cache-write usage increased as expected.

Actual prompt files and hashes are under [`evidence/prompts`](evidence/prompts).
The provider-facing measurements are in
[`prompt-and-cache.json`](evidence/traces/prompt-and-cache.json).

### Selected policy

- Inject one compact, stable active-mode block in `before_agent_start`.
- Include the instruction-set SHA-256, canonical package root, and root-skill
  path.
- Require the root skill at every new task and whenever the hash changes.
- Load referenced playbooks and skills through `read` only when needed.
- Do not send full skill bodies as repeated custom messages.
- Do not persist instruction bodies in session custom entries or the project
  ledger.

### Invalidation policy

Before enablement and before every active input, validate the required root,
canonical containment, readability, sorted relative paths, and exact bytes.
Recheck in `before_agent_start` before constructing the prompt.

- **Content changes.** A new instruction-set hash changes the compact prompt.
- **Package moves.** Content hash may remain equal, but the canonical root and
  root-skill path change, so the prompt hash changes after the new package
  runtime loads.
- **Disappear or become unreadable.** Handle the input without invoking the
  provider. Keep the mode event enabled but report readiness as blocked. A later
  successful validation recovers without rewriting mode state.
- **Reload.** Rebuild the extension runtime and resource catalog. Treat
  `await ctx.reload()` as terminal for the old handler.

The prototype moved, changed, removed, and chmod-denied actual package files.
Missing and unreadable roots both blocked before the faux provider call count
advanced.

## Project trust

When `ctx.isProjectTrusted()` is false:

- sticky mode custom entries still work because their authority is the session;
- package-owned instructions from an explicitly loaded trusted Poteto package
  may still drive mode;
- every `poteto_workflow` project-ledger action returns `untrusted` and writes
  nothing; and
- Poteto does not fall back to a global ledger or hide the existing project file.

The fixture then called Pi's ordinary built-in `read` tool and read the ledger
successfully. This is intentional evidence that project trust is not filesystem
isolation. Trust decides whether Poteto honors the project ledger. It does not
constrain same-user tools or extensions.

## Atomicity and failure behavior

A production writer should:

1. Refuse unless current Pi project trust is active.
2. Serialize mutations in process and acquire a cross-process lock scoped to
   the exact ledger path.
3. Reread and strictly parse the complete file while holding the lock.
4. Apply one pure transition with per-phase optimistic version checks.
5. Skip writes for list, no-op, conflict, or invalid input.
6. Canonically serialize without clocks or nondeterministic fields.
7. Write a temporary file in the same directory, flush it, atomically rename
   it, and flush the directory where supported.
8. Preserve the prior file mode where practical.
9. Remove temp files and keep the prior file intact on every pre-rename failure.
10. Return before/after SHA-256 and the exact transition outcome.

The fault-injected run kept the same 188 bytes and SHA-256
`88fa611e01dcad48cfa023008dc124a400b7923005026994481630787f190698`
after failure before rename. Concurrent writers produced one update and one
conflict. The final JSON parsed strictly.

Project-ledger commit and Pi session receipt append are not one transaction. The
project file is authoritative if a process dies after rename but before the
receipt or tool result. Idempotent create, update-no-op, complete, and cancel
semantics make retry converge. Startup and list can expose a file head with no
matching branch receipt rather than inventing one.

A non-cooperating editor does not honor Poteto's lock. Production should reread
and compare the reviewed digest immediately before rename, but no portable local
API removes the final check-to-rename race against arbitrary writers.

## Delegation and configuration boundaries

The approved delegate gives each writable arm an independent clone. The
prototype changed the arm's ledger and observed the parent ledger hash unchanged.
The parent workflow writer left both `.pi/settings.json` and retained delegation
output byte-identical.

Production rules:

- sanitized child delegates do not receive `poteto_workflow` unless a future
  contract explicitly grants it;
- a child writing its cloned ledger changes only that clone;
- the parent tool resolves the ledger from the parent `ctx.cwd`;
- workflow writes never share the settings writer, delegation artifact root, or
  credentials; and
- checkout isolation is not a sandbox.

## Required implementation tests

### Session and branch acceptance

- Enable with and without a first task. Assert JSONL parent ancestry.
- Reload while enabled and disabled.
- Resume each branch from disk.
- Navigate enabled to disabled siblings and back.
- Quit immediately after `/tree`; reopen and prove the branch anchor selects the
  navigated path.
- Fork before a user message and clone at the active leaf.
- Start a new session and prove mode is disabled.
- Assert custom entries never appear in `buildSessionContext()`.
- Assert receipt reconstruction uses `getBranch()`, never all entries.

### Workflow transition acceptance

- Create, exact create retry, conflicting create.
- Update, exact no-op retry, stale version, terminal update.
- List order and no-write behavior.
- Complete and repeated complete.
- Cancel and repeated cancel.
- Cross-terminal conflicts.
- Unknown fields, malformed JSON, unsupported schema, duplicate IDs, duplicate
  sequences, and invalid versions.

### Concurrency and crash acceptance

- Two processes update one phase at one version. Exactly one wins.
- Two processes update different phases. Both survive in one canonical file.
- Inject failure before write, during temp write, before rename, and after rename.
- Kill a writer while holding the lock. Prove bounded stale-lock recovery.
- Verify no temp or lock artifact survives a clean operation.
- Compare settings, delegation output, parent checkout, and sibling checkout
  hashes before and after every case.

### Prompt and resource acceptance

- Capture exact provider-facing system prompts for active and inactive turns.
- Assert stable compact prompt bytes across unchanged turns.
- Change root and nested skill bytes. Assert instruction and prompt hashes change.
- Move the package. Assert canonical path and prompt hash change.
- Remove and deny-read the root. Assert zero provider calls.
- Restore resources. Assert mode recovers without a new enable event.
- Reload and assert shutdown/start/resource event order.

### Trust acceptance

- Trusted project reads and writes the ledger.
- Untrusted project returns `untrusted` with unchanged bytes.
- Sticky mode persists in both cases.
- A built-in read in the untrusted case proves trust is not advertised as a
  sandbox.

The deterministic traces in this prototype are the minimum acceptance-trace
shape for production tests.

## Guarantees Pi 0.84.1 cannot provide by itself

- Pi custom entries are branch nodes, but Pi does not persist an active-leaf
  pointer. Poteto needs the branch-anchor workaround after `/tree`.
- Pi session forks and clones do not branch project files. Poteto cannot promise
  transparent workflow-ledger rollback with session navigation.
- Pi provides no transaction spanning project-file rename and session JSONL
  append. Exactly-once cross-store receipts are impossible.
- Pi project trust is not a sandbox and cannot isolate the ledger from built-in
  tools, arbitrary extension code, or same-user processes.
- Pi cannot make a package skill read TOCTOU-free. Instructions may change after
  validation and before the model's on-demand `read` call.
- Pi cannot guarantee atomic rename or directory-flush durability on every
  network, virtual, or unsupported filesystem.
- Pi cannot prevent a non-cooperating editor from racing the ledger writer.
- Pi's session JSONL manager is not a multi-process shared-session database.
  Two processes must not append to one session file concurrently.
- If Poteto is absent or fails to load during `/tree`, it cannot append a branch
  anchor for that navigation.

## Accepted decision

The human reviewer accepted the complete recommendation without changes:

1. Use the hybrid with one authority per state kind.
2. Project-head workflow phases intentionally do not rewind with `/tree`, fork,
   or clone.
3. New sessions start with Poteto Mode disabled while trusted project phases
   remain visible.
4. Append a non-context branch anchor after every successful `/tree` navigation.
5. Keep phases terminal and omit reopen, delete, reorder, and bulk actions in V1.
6. Use compact hash/path injection with on-demand skill reads and fail-closed
   resource preflight.
7. Treat trust as a gate on the project adapter only, never as persistence or
   isolation.
8. Treat the project file as authoritative when a crash splits its commit from
   session-receipt append.
