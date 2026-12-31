# 快速安装

在 Linux 主机上创建一套使用本地 Git 空账本的实例。已有账本请改用[接入已有账本](git.md)。

<a id="requirements"></a>

## 运行条件

- Linux amd64 或 arm64，普通用户具备 Docker 权限
- Docker Engine、支持卷子路径和 `up --wait` 的 Compose v2 或 v5
- Git、curl 和空闲的本机端口 `5298`

<a id="download"></a>

## 下载安装文件

在新目录执行。`compose.yaml` 已指定配套的 UI、服务端和 Core 镜像。

```sh
umask 077 &&
mkdir beanpilot-home && cd beanpilot-home &&
curl -fsSLo compose.yaml https://github.com/beanpilot-dev/beanpilot-app/releases/download/v0.1.0/compose.yaml &&
printf 'BEANPILOT_UID=%s\nBEANPILOT_GID=%s\n' "$(id -u)" "$(id -g)" > .env &&
docker compose config --quiet
```

<a id="initialize"></a>

## 初始化账本

```sh
mkdir ledger.git
docker compose run --rm agent init
```

成功时输出 `Ledger registered.`。初始化会创建一个只包含 `data/main.beancount` 的 Git 提交。账本默认只读。

<a id="start"></a>

## 启动服务

```sh
docker compose up -d --wait
docker compose exec srv beanpilot owner init
```

仅首次安装时创建所有者。保存登录邮箱和密码，自部署版无邮件重置入口。

<a id="verify"></a>

## 验证安装

打开 [本机应用](http://127.0.0.1:5298/)，在「概览」核对分支 `main`、入口 `data/main.beancount` 和只读状态。日常启动只需在原目录运行 `docker compose up -d --wait`。

[连接 MCP 客户端](mcp.md) · [配置内置对话](models.md) · [远程访问](remote.md)
