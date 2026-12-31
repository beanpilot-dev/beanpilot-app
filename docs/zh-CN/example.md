# 首笔交易

仅适用于[新建的练习账本](quickstart.md)。先[启用写入](approval.md#enable)，再用具备提案权限的 MCP 客户端操作。

<a id="propose"></a>

## 生成提案

把以下请求发送给助手。

> 2026 年 11 月 30 日，从银行卡支出 329 元买了机械键盘。使用 Assets:Bank 和 Expenses:Electronics，币种 CNY。缺少的账户在同一天开立。将开户和交易放进同一份提案，返回审批链接。

<a id="review"></a>

## 核对变动

| 账户 | 变动 |
| --- | ---: |
| `Assets:Bank` | −329.00 CNY |
| `Expenses:Electronics` | +329.00 CNY |

空账本尚未录入银行卡期初余额，账面负数只反映当前记录的支出。核对文件差异中的开户日期、交易金额和分类。bean-check 通过后仍需自行确认这些信息。

<a id="verify"></a>

## 验证审批

在浏览器中拒绝一次提案，确认分支版本未变。重新生成提案并批准发布后，核对回执中的提交号。使用默认本地仓库时可执行以下命令。

```sh
git --git-dir=ledger.git rev-parse main
git --git-dir=ledger.git show --stat main
```

重新执行[账户汇总查询](query.md#totals)，检查两个账户的变动。
