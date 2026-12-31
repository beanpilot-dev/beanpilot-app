# 内置对话

内置对话需要模型服务。通过外部 MCP 客户端使用账本时可以跳过此配置。

<a id="enable"></a>

## 启用个人模型

在安装目录的 `.env` 中添加以下两行。

```dotenv
COMPOSE_PROFILES=models
BEANPILOT_PERSONAL_MODELS=1
```

处理完待审批项后执行 `docker compose up -d --wait`。在「模型与密钥」选择服务商和模型，输入密钥，验证连接。验证会发送不含账本数据的测试消息，服务商可能计费。

<a id="import"></a>

## 首次登录前导入

先创建所有者账号。将以下变量加入 `.env`，使用账号可用的服务商和模型 ID。

```dotenv
BEANPILOT_MODEL_PROVIDER=openai
BEANPILOT_MODEL_ID=gpt-4o-mini
BEANPILOT_MODEL_SET_DEFAULT=1
```

密钥独立保存为权限 `0400` 的 `provider.key`，只在临时导入过程中挂载。不要将密钥写入 Git、环境变量文件或命令参数。

```sh
docker compose run --rm --no-deps --cap-add DAC_OVERRIDE \
  -v "$PWD/provider.key:/run/provider.key:ro" srv owner model-import
```

按提示验证身份，成功后移除临时文件。轮换时显式使用 `model-import --replace`。

<a id="custom"></a>

## 自定义服务商

`BEANPILOT_MODEL_COMPAT_DOMAINS` 允许添加最多 16 个以逗号分隔的主机名。服务端需在 `https://<host>/v1/chat/completions` 提供兼容的流式对话、工具调用和非流式补全。移除主机后，相应的模型选择暂停使用。

<a id="data"></a>

## 数据范围

对话可能向所选服务商发送消息、历史、附件、账本数据和工具结果。自部署实例默认保存经过筛选的工具详情。参见[数据与备份](backup.md)。
