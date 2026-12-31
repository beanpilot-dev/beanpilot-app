# MCP 工具

客户端通过 `tools/list` 获取当前可用工具。工具列表取决于令牌权限、账本写入设置和实例能力。以下列出 v0.1.0 的工具及必填参数。

<a id="read"></a>

## 查询

需要 `ledger:read`。先用 `ledger_status` 获取 `head_sha`，再按需传入 `expected_head_sha` 固定查询版本。

| 工具 | 必填参数 | 返回内容 |
| --- | --- | --- |
| `ledger_status` | 无 | 分支、版本、检查状态、可写目录和可选的账本说明 |
| `ledger_accounts` | 无 | 账户、开户日期和状态 |
| `ledger_directives` | 无 | 按日期倒序排列的指令及其引用 |
| `ledger_get_directive` | `ref` | 原文、来源位置、修订标识和可编辑性 |
| `ledger_inventory` | `account` | 分币种数量和持仓明细 |
| `ledger_query` | `bql` | 行数 `count` 和记录 `rows` |

<a id="propose"></a>

## 模拟与提案

`ledger_simulate` 需要读取权限和已启用的写入目录，仅在临时副本上执行。创建提案还需 `ledger:propose`。

| 工具 | 必填参数 | 返回内容 |
| --- | --- | --- |
| `ledger_simulate` | `operations` | 校验结果、影响和可选查询结果 |
| `prepare_change_set` | `expected_head_sha`、`operations` | 账本变更审批链接和提案标识 |
| `prepare_guide_change` | `expected_head_sha`、`action`，以及[操作对应的段落](guide.md#update) | 独立的说明提案或无变更结果 |

<a id="receipts"></a>

## 提案与回执

使用原连接及 `ledger:read`、`ledger:propose`。浏览器中批准后才会启动发布。

| 工具 | 必填参数 | 返回内容 |
| --- | --- | --- |
| `proposal_get` | `proposal_id` | 提案状态和审批信息 |
| `operation_get` | `operation_id` | 发布进度和回执 |

<a id="limits"></a>

## 参数限制

`ledger_query.bql` 接受 1 到 16,384 个字符。分页查询使用 `offset` 和 `limit`，用 `total` 判断总数。变更操作数量及大小以 `ledger_status` 中的 `ledger.max_operations` 和 `ledger.max_argument_bytes` 为准。

[工具定义](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/srv/src/services/ledger-tools.json) · [MCP 注册逻辑](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/srv/src/services/mcp-gateway.ts)
