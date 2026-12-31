# 账本说明

账本说明保存分类偏好、常用账户和其他记账约定。它随 Git 仓库迁移。更换客户端后，新助手可以读取同一份约定。

<a id="location"></a>

## 保存位置

| 项目 | 值 |
| --- | --- |
| 默认路径 | `data/agent_inc/LEDGER.md` |
| 自定义路径 | 已批准的写入目录下的 `LEDGER.md` |
| 查询入口 | 应用侧栏「账本说明」 |
| 权限 | 读取和变更受当前连接与账本授权限制 |

<a id="read"></a>

## 读取约定

调用 `ledger_status` 时显式请求说明，默认不附带。

```json
{ "include_guide": true }
```

<a id="update"></a>

## 修改约定

`prepare_guide_change` 每次提出一项约定修改，使用 `expected_head_sha` 对应的版本。修改前后的文字单独审批，与账本指令变更分开。

| 操作 | 参数 |
| --- | --- |
| `add` | `after` 为新增段落 |
| `remove` | `before` 为原段落 |
| `replace` | `before` 和 `after` 分别为原段落和替换内容 |
| `clear` | 不传 `before` 或 `after` |

记账约定无法授予写权限、跳过审批或强制执行分类。约定不会迁移聊天记录。
