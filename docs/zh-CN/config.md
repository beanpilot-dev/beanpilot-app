# 环境变量

适用于发行版 `compose.yaml`。在同目录的 `.env` 中设置，执行 `docker compose config --quiet` 检查配置。应用前先处理未完成的审批，再运行 `docker compose up -d --wait`。

<a id="network"></a>

## 网络与访问

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PORT` | `5298` | 本机回环端口 |
| `APP_HOST` | `127.0.0.1` | Web 服务主机名 |
| `PUBLIC_ORIGIN` | `http://127.0.0.1:<PORT>` | 对外访问地址，含协议及非默认端口 |
| `MCP_ENABLED` | `true` | 开放外部 MCP 连接 |

<a id="git"></a>

## Git 与账本

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `BEANPILOT_UID` | `1000` | 运行账本服务的用户 ID |
| `BEANPILOT_GID` | `1000` | 运行账本服务的组 ID |
| `BEANPILOT_GIT_DIR` | `./ledger.git` | 本地裸仓库或 SSH 专用目录 |
| `BEANPILOT_GIT_READ_ONLY` | `false` | 只读挂载。SSH 远端必须设置为 `true`，远端权限另行管理 |
| `STANDALONE_BRANCH` | `main` | 目标分支 |
| `STANDALONE_ENTRY_PATH` | `data/main.beancount` | 入口文件 |
| `STANDALONE_SIDECAR_WRITE_DIR` | `data/agent_inc` | 待所有者确认的写入目录 |
| `STANDALONE_SSH_URL` | 空 | 设置后连接 SSH 远端 |
| `STANDALONE_SOURCE_ID` | 首次自动生成 | 来源身份。已有数据卷不要改用其他值 |

<a id="models"></a>

## 对话与模型

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `COMPOSE_PROFILES` | 空 | `models` 启动模型转发服务 |
| `BEANPILOT_PERSONAL_MODELS` | `0` | `1` 启用个人模型 |
| `BEANPILOT_MODEL_COMPAT_DOMAINS` | 空 | 额外允许的兼容服务主机名 |
| `BEANPILOT_MODEL_PROVIDER` | 空 | CLI 导入时的服务商 ID |
| `BEANPILOT_MODEL_ID` | 空 | CLI 导入时的模型 ID |
| `BEANPILOT_MODEL_SET_DEFAULT` | `0` | `1` 将导入的模型设为默认 |
| `BEANPILOT_RETAIN_TOOL_DETAILS` | `1` | `0` 停止保存和读取工具详情，保留已有记录 |

[远程访问](remote.md) · [模型密钥导入](models.md#import) · [下载发行版配置](https://github.com/beanpilot-dev/beanpilot-app/releases/download/v0.1.0/compose.yaml)
