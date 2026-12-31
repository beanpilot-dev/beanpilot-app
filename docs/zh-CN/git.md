# 接入已有账本

适用于新实例。先完成[下载安装文件](quickstart.md#download)，然后选择一种来源。已有数据卷的实例更换来源前，请先阅读[备份与恢复](backup.md)。

| 来源 | 发布到哪里 | 初始化方式 |
| --- | --- | --- |
| 本地裸仓库 | 安装目录下的独立副本 | `agent init` 登记一次 |
| SSH 远端 | 远端仓库的指定分支 | 跳过本地登记 |

<a id="paths"></a>

## 账本路径

在首次启动前按实际布局编辑 `.env`。入口和写入目录都相对于仓库根目录。

```dotenv
STANDALONE_BRANCH=main
STANDALONE_ENTRY_PATH=data/main.beancount
STANDALONE_SIDECAR_WRITE_DIR=data/agent_inc
```

<a id="local"></a>

## 本地裸仓库

```sh
git clone --bare --no-local /path/to/your/ledger ledger.git
docker compose run --rm agent init
```

替换第一行的仓库路径。只导入已提交的历史，副本与原仓库不会自动同步。登记会在副本的 Git 配置中记录来源标识，保留原提交。

需要强制只读时，在登记后、启动前设置 `BEANPILOT_GIT_READ_ONLY=true`。

<a id="ssh"></a>

## SSH 远端

按[密钥配置示例](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/examples/standalone/README.md#ssh-git-server)准备专用目录。示例中的 `BEANPILOT_HOME` 对应安装目录。跳过源码安装器的 `bp init ssh`。

| 安装目录下的路径 | 内容 |
| --- | --- |
| `ssh/deploy.pub` | 单个仓库的部署公钥 |
| `ssh/server.pub` | 经独立核对的主机公钥，不含主机名前缀 |
| `ssh/signing.sock` | 仅加载对应密钥的专用 SSH Agent 套接字 |

目录中只放这三项。私钥保存在目录之外。将下面三行加入 `.env`，替换远端地址。

```dotenv
STANDALONE_SSH_URL=ssh://git@git.example.org/group/book.git
BEANPILOT_GIT_DIR=./ssh
BEANPILOT_GIT_READ_ONLY=true
```

此处只读挂载保护 SSH 目录。远端的读写权限由 Git 服务器授权决定。主机重启后需要恢复套接字。

<a id="start"></a>

## 启动和检查

继续[启动服务](quickstart.md#start)，核对分支、入口和账本检查结果。初次接入不会默认启用日常写入。
