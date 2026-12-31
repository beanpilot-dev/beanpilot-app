# BeanPilot 文档

BeanPilot 为 Git 中的 Beancount 账本提供查询、变更预览和发布审批。自部署版支持一位所有者、一个账本来源，可以只开 MCP。

<a id="tasks"></a>

## 常用操作

- [从空目录安装](quickstart.md)　下载 Compose、初始化账本、登录
- [接入已有账本](git.md)　导入本地副本或连接 SSH 远端
- [连接 MCP 客户端](mcp.md)　签发令牌、配置端点、验证读取
- [启用内置对话](models.md)　配置服务商、模型和个人密钥

<a id="reference"></a>

## 参考资料

| 查询内容 | 文档 |
| --- | --- |
| 端口、路径、默认值和功能开关 | [环境变量](config.md) |
| 按权限列出的工具、必填参数和返回值 | [MCP 工具](tools.md) |
| 按账户汇总、按日期查看持仓 | [查询账本](query.md) |
| 写入范围、审批状态和 Git 提交 | [写入与审批](approval.md) |
| 随账本保存和读取分类习惯 | [账本说明](guide.md) |

<a id="editions"></a>

## 部署版本

本文档对应 [v0.1.0 发行版](https://github.com/beanpilot-dev/beanpilot-app/releases/tag/v0.1.0)。使用其他安装方式时，请查阅[源码安装说明](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/examples/standalone/README.md)或[托管版指南](https://beanpilot.wbw1537.dev/guide)。
