# Writes and approvals

Enabling writes sets the permitted file scope. The ledger owner approves each proposal separately in the browser. External clients cannot publish on their own.

<a id="enable"></a>

## Enable writes

In Overview, select Enable writes. Check the branch, entry file and proposed directory. The default directory is `data/agent_inc`.

First-time setup may add an include to the entry file and create a ledger file. Review the setup diff or inspect files in an existing directory before confirming. Routine proposals can change only editable content within the approved directory.

<a id="propose"></a>

## Propose a change set

The client needs both `ledger:read` and `ledger:propose`.

1. Read `ledger_status` to check the revision and write directory.
2. Optionally call `ledger_simulate` to inspect the effects on inventory and balance assertions.
3. Call `prepare_change_set` with the current revision and complete operation list. Show the approval link to the owner.
4. In your own BeanPilot instance, review the branch, file diff, account changes and bean-check result. Reject or approve and publish.

Account openings and related transactions can share one proposal. Each `insert` contains one dated Beancount directive. See [First transaction](example.md).

<a id="edit"></a>

## Edit a published directive

Check editability with `ledger_get_directive`. For a replacement or deletion, copy the exact `ref` and `revision` and provide a `reason`. Replacements require a new directive of the same kind. Edit owner-maintained read-only files in the original repository.

<a id="verify"></a>

## Check publication

| Status | Action |
| --- | --- |
| Awaiting approval | Open the original link and inspect the proposal |
| Rejected | This proposal will not write anything. Request a new one if needed |
| Expired preview or updated branch | Check the latest revision and existing changes before preparing another preview |
| Publishing or unknown | Inspect the original operation and Git history. Do not retry the write |
| Published | Match the commit in the receipt to Git history |

On the same MCP connection, use `proposal_get` for the proposal and `operation_get` for the receipt once an operation ID is available.
