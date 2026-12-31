# Query the ledger

Requires `ledger:read`. Call `ledger_status` first. To keep several queries on the same revision, pass its `head_sha` as `expected_head_sha` in each request.

<a id="totals"></a>

## Group positions by account

Call `ledger_query` with a single read-only BQL statement in `bql`.

```json
{
  "bql": "SELECT account, sum(position) GROUP BY account"
}
```

The result contains the number of rows in `count` and records keyed by column name in `rows`. An empty ledger returns an empty list. Use `SELECT`, `JOURNAL` or `BALANCES` with distinct column names or aliases.

<a id="inventory"></a>

## Inventory on a date

Call `ledger_inventory`. The `before` date is exclusive. This request includes subaccounts and returns positions at the end of November 30, 2026.

```json
{
  "account": "Assets:Bank",
  "before": "2026-12-01",
  "descendants": true
}
```

<a id="directives"></a>

## Locate a directive

Filter `ledger_directives` by date, account or text. Both `date_from` and `date_to` are inclusive. Pass a result’s `ref` to `ledger_get_directive` to inspect the source location, directive text and editability.

[Tool reference](tools.md) · [Edit a published directive](approval.md#edit)
