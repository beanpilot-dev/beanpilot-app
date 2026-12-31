# 故障排查

先确认故障发生在服务启动、读取、提案还是发布阶段。如果已经点击批准，优先核对原审批和 Git 回执。

<a id="startup"></a>

## 无法访问实例

```sh
docker compose ps -a
```

初始化和迁移服务可以成功退出。检查长期运行的服务、实际端口及浏览器所在主机。远程客户端请检查[访问地址和代理](remote.md)。

<a id="ledger"></a>

## 账本检查失败

检查分支是否存在、入口路径和 include 引用是否正确。本地来源必须是已登记的裸仓库，核对 UID 和 GID。SSH 来源需检查套接字、部署密钥授权和主机公钥。

<a id="tools"></a>

## 缺少提案工具

- 检查 `ledger_status` 返回的 `ledger.sidecar_write_dir`。为 `null` 时请先[启用写入](approval.md#enable)。
- 检查同一枚令牌是否同时授予 `ledger:read` 和 `ledger:propose`。
- 更新客户端凭据并刷新 `tools/list`。若客户端仍保留旧列表，重建客户端会话后再检查。

<a id="expired"></a>

## 审批链接失效

预览过期、服务重启或分支更新都可能使原预览失效。先检查原审批和 Git 历史，确认尚未发布，再读取最新版本生成新预览。

<a id="publication"></a>

## 批准后连接中断

打开「审批」查找原提案。也可在原 MCP 连接中用 `proposal_get` 和 `operation_get` 获取状态。将回执与 Git 历史对照。发布结果未知时不要重复提交或重新绑定账本。
