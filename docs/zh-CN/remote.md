# 远程访问

默认仅监听 `127.0.0.1:5298`。浏览器和 MCP 客户端可能运行在不同的主机上，两者都需要能访问实例。

<a id="forwarding"></a>

## 本机端口转发

在浏览器所在的电脑执行，替换 SSH 目标。适用于临时管理和同一台电脑上的客户端。

```sh
ssh -N -L 5298:127.0.0.1:5298 user@your-server
```

保持连接，打开 [本机应用](http://127.0.0.1:5298/)。远程运行的助手无法借用这条本地转发。

<a id="https"></a>

## HTTPS 反向代理

在部署主机上配置可信的 HTTPS 代理，转发到回环端口。在 `.env` 中填写实际域名。

```dotenv
APP_HOST=books.example.org
PUBLIC_ORIGIN=https://books.example.org
```

保留原始 Host，覆盖 `X-Forwarded-Proto` 为 `https`，避免记录请求内容和认证信息。处理完待审批项后运行 `docker compose up -d --wait`。

<a id="verify"></a>

## 验证端点

从新地址登录，在「MCP 连接」复制新的服务地址。从客户端所在环境验证解析和可达性。用 [ledger_status](mcp.md#verify) 验证授权。
