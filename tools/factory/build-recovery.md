# Recovery of configured build triggers

The default runner configuration does not enable a build trigger. For a configured one, the worker reports each completed chunk in the original Engine run's assistant output:

```
FACTORY-OUTPUT <factoryReceipt> <chunk> <40 lowercase hex digits>
```

The receipt is the `factoryReceipt` from the trigger packet, not a Git branch or a run selected by time. The Engine authenticates the run read; the worker attests to its own output. This is not a signature or a guarantee that the worker's claim is truthful. The runner checks that exactly one line for that receipt/chunk names the immutable commit found by the repository check. It also checks the repository, base, target, allowed paths and test recorded before dispatch. A later branch tip, missing worker output, conflicting lines or an old fire without its build intent is **not** evidence. An existing trigger that does not report revisions will hold; do not guess a SHA or replay its work.

The production done-test runs on separate base and patched source copies, without `.git`, in Bubblewrap namespaces. It sees only its copy at `/src`, an empty home, temporary files and the installed system tools. The trusted runtime directories must not contain publisher credentials or the checkout. Required tools must be installed under the exposed system paths. No bootstrap or network package installation happens inside the test. On a host that cannot start this isolation, the worker remains reserved: there is no unsandboxed fallback or automatic retry of the build.

## Publication journal

The local single-writer store owns `publication:v2` for a job. The journal retains the fire/dispatch/run, repo, target, base, exact produced commit and tree, patch digest, test result and usage. Publication creates a job ref at the already verified commit instead of staging or constructing another commit after the test. Before attempting the first ref or PR write, the runner checks the destination and persists its intent. It reads back the exact ref and original PR (repository, target, branch, head, trusted author, operation body, number and provider ID). It does not replace a pre-existing ref, retarget a PR or recreate an effect whose acknowledgement is missing.

The gate subprocess evaluates that PR without posting. A cut before a durable evaluation may repeat the read-only evaluation; it does not repeat publication. The runner then separately journals and reconciles one commit status. An ambiguous write with no matching readback remains held; an absence is not permission to retry. Merge credit additionally requires a successful bound status, the recorded merged PR, a merge result with the tested tree and its inclusion on the intended target. A squash or rebase may change the commit ID; a merge that also changes the complete tree is held rather than guessed from the branch name.

Only one publication may claim the job ref. A second proved member is explicitly deferred in `publication-deferred:<fire-id>` without a failure, charge, new builder send or ref update. There is no automatic multi-chunk integration. An operator must reconcile deferred work against the new base; deleting a journal or branch marker is not a recovery procedure. Legacy `published:<chunk>` values do not authorize a gate or merge.

For example, if A's PR write commits but its reply is lost, the runner can recover A's exact PR, evaluate its gate and record A's original 17/2 usage once. B stays open at 0/0. If the PR's target, commit or owner action no longer matches, the runner leaves the reservation in place and sends nothing.

## Dispatcher compatibility and issue ownership

New Dispatcher terminal replies are wrapped as `{"dispatcherFollowOnV2": {…}}`. The current writer recognizes that shape and can finish the strike and retry after reopening. Earlier writers do not recognize it and leave the operation pending. This is not a general writable downgrade guarantee: drain pending work with the originating compatible writer, or keep the rollback read-only. Do not rewrite or unwrap stored receipts. A legacy terminal with an unknown strike phase stays held. A name in today's pool cannot identify an owner missing from a historical claim.

Acceptance journals a comment or close before writing it. After an uncertain attempt, a missing body might mean the owner edited or removed it. Only the exact trusted body can acknowledge the comment. For a partly completed close, authoritative history with no close/reopen may authorize closing without another comment. An owner reopen is not reversed.
