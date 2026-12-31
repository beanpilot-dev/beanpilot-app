# First transaction

Use a [new practice ledger](quickstart.md) for this example. [Enable writes](approval.md#enable) and use an MCP client with proposal access.

<a id="propose"></a>

## Request a proposal

Send this request to your assistant.

> On November 30, 2026, I paid CNY 329 by debit card for a mechanical keyboard. Use Assets:Bank and Expenses:Electronics. Open missing accounts on the same day. Include the openings and purchase in one proposal and return the approval link.

<a id="review"></a>

## Review the changes

| Account | Change |
| --- | ---: |
| `Assets:Bank` | −329.00 CNY |
| `Expenses:Electronics` | +329.00 CNY |

The practice ledger has no opening bank balance. The negative amount reflects only the recorded expense. Check the opening dates, price and category in the file diff even if bean-check passes.

<a id="verify"></a>

## Verify the decision

Reject the proposal once in the browser. Confirm that the branch tip is unchanged. Request a fresh proposal, approve it and compare the commit in the receipt with Git. For the default local repository, run these commands.

```sh
git --git-dir=ledger.git rev-parse main
git --git-dir=ledger.git show --stat main
```

Run the [account query](query.md#totals) again to verify both changes.
