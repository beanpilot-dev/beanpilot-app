# 查询账本

需要 `ledger:read`。先调用 `ledger_status` 获取当前版本。多次查询同一份数据时，把返回的 `head_sha` 作为后续请求的 `expected_head_sha`。

<a id="totals"></a>

## 汇总账户持仓

调用 `ledger_query`，将单条只读 BQL 放在 `bql` 字段中。

```json
{
  "bql": "SELECT account, sum(position) GROUP BY account"
}
```

结果中的 `count` 是行数，`rows` 是按列名组织的记录。空账本没有分录时返回空列表。查询支持 `SELECT`、`JOURNAL` 和 `BALANCES`，同一条查询中的列名或别名必须唯一。

<a id="inventory"></a>

## 指定日期的持仓

调用 `ledger_inventory`。`before` 为不包含当天的上界。下面的请求读取 2026 年 11 月 30 日结束时的持仓，并计入子账户。

```json
{
  "account": "Assets:Bank",
  "before": "2026-12-01",
  "descendants": true
}
```

<a id="directives"></a>

## 定位原始指令

使用 `ledger_directives` 按日期、账户或文本筛选。`date_from` 和 `date_to` 均包含当天。将选中结果的 `ref` 交给 `ledger_get_directive`，读取源文件位置、指令原文和可编辑状态。

[工具参数](tools.md) · [修改已发布的指令](approval.md#edit)
