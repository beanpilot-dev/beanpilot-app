# 连接 MCP 客户端

自部署版使用 Bearer 令牌。客户端需要支持远程 MCP 和自定义认证。仅使用 MCP 时无需配置模型密钥。

<a id="settings"></a>

## 连接参数

| 参数 | 默认值 |
| --- | --- |
| 管理页面 | [打开 MCP 连接](http://127.0.0.1:5298/mcp) |
| 服务端点 | `http://127.0.0.1:5298/api/mcp/c/<connection-id>` |
| 认证方式 | `Authorization: Bearer <令牌>` |
| 查询权限 | `ledger:read` |
| 提案权限 | `ledger:read` 和 `ledger:propose` |

每个连接都有独立的地址。请从页面复制包含连接 ID 的完整端点。[远程访问](remote.md)时，先从对外地址登录。

<a id="token"></a>

## 签发令牌

1. 在「MCP 连接」选择「添加连接」，为客户端命名。
2. 选择「签发开发令牌」，按需授予权限。
3. 将页面给出的服务端点和一次性显示的令牌保存到客户端的连接配置和凭据存储中。

令牌持有者可读取已授权的账本数据。不要把令牌粘贴进助手对话。

<a id="verify"></a>

## 验证连接

调用 `ledger_status`，参数为空对象。

```json
{}
```

| 返回字段 | 含义 |
| --- | --- |
| `head_sha` | 当前账本的 Git 版本 |
| `preflight.status` | 账本检查状态 |
| `ledger.entry_path` | 当前入口文件 |
| `ledger.sidecar_write_dir` | 允许写入的目录，`null` 表示只读 |

<a id="revoke"></a>

## 撤销访问

在「MCP 连接」中删除对应连接。关联令牌同时失效，已有审批记录保留。建议每个客户端使用独立连接。

[工具列表](tools.md) · [查询账本](query.md) · [缺少提案工具](troubleshooting.md#tools)
