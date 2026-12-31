# Ledger guide

The guide stores bookkeeping conventions such as expense categories and preferred accounts. It travels with the Git repository, so a new assistant can read the same preferences.

<a id="location"></a>

## Location

| Item | Value |
| --- | --- |
| Default path | `data/agent_inc/LEDGER.md` |
| Custom location | `LEDGER.md` in the approved write directory |
| In the app | Ledger guide in the sidebar |
| Access | Subject to connection and ledger permissions |

<a id="read"></a>

## Read conventions

Request the guide explicitly when calling `ledger_status`. It is omitted by default.

```json
{ "include_guide": true }
```

<a id="update"></a>

## Update conventions

`prepare_guide_change` proposes one change at the revision identified by `expected_head_sha`. Review the text separately from ledger directives.

| Action | Arguments |
| --- | --- |
| `add` | New paragraph in `after` |
| `remove` | Original paragraph in `before` |
| `replace` | Original and revised paragraphs in `before` and `after` |
| `clear` | Omit both `before` and `after` |

Preferences cannot grant write access, bypass approval or enforce a category. The guide does not transfer chat history.
