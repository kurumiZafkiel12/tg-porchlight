# 🕰️ tg-porchlight

> 门口为你留一盏灯 —— 跑在 VPS 上的 Telegram 双向私聊机器人（客服）。
> 访客看得到你在，但门由你控制：验证、屏蔽词、封禁，一应俱全。

用户私聊 Bot 发消息 → 消息直达你的 Telegram 账号；你回复那条消息 → 对方收到 Bot 的回信。就像在门口留了一盏 porch light（门廊灯）：别人随时能找到你，而你不用暴露私人身份，还能决定谁进得来。

- **Node.js + SQLite**，单机零外部依赖，内存占用约 40~70 MB
- **长轮询**：不需要域名、不需要 HTTPS 证书、不需要反向代理
- 数据全部存在你自己的 VPS 上，无任何第三方中转
- MIT 协议，代码完整无删减，可自行审查

## 功能

### 核心

| 功能 | 说明 |
| --- | --- |
| 双向转发 | 文字、图片、视频、语音、贴纸、文件、位置、联系人，一律 `copyMessage` 原样转 |
| 一对一会话 | 站长私聊里看到的是访客的消息流，回复哪条就回给谁，多人不串 |
| 访客名片 | 新访客自动发资料卡片（昵称 / @用户名 / ID），带「封禁」「主页」按钮；改资料会推送更新卡片 |
| 编辑同步 | 任何一方编辑已发出的文字/媒体说明，对侧副本同步修改（映射存 SQLite，重启不丢） |
| 免验证直达 | 站长回复无需任何前缀，也可以用 `/r <ID> <内容>` 直接回信 |

### 防骚扰

| 功能 | 说明 |
| --- | --- |
| CAS 黑名单联防 | 首次联系自动查 [CAS](https://cas.chat) 全球广告号库，命中静默拦截（可关） |
| 蜜罐验证 | 首次私聊需点按钮验证；「我是真人」放行，另有「免验证/领奖励」陷阱按钮专抓群控脚本——脚本乱点秒中招，真人手滑一次只是警告，累计 2 次自动拉黑 |
| 屏蔽词过滤 | 命中屏蔽词的消息直接拦截，不进你的账号 |
| 自动封禁 | N 分钟内命中屏蔽词 M 次自动拉黑（如 `/autoban_set 10m 3`） |
| 手动封禁 | `/ban`、名片按钮一键封禁，`/unban` 解封 |

### 统计与落库

- `/stats`：用户总数、今日新增、今日收发消息量、活跃用户、封禁数等
- 全部消息落库 SQLite（可开关）：统计现成，未来想加 Web 面板/历史搜索随时能上
- 内容层按 `RETENTION_DAYS` 自动清理（默认 90 天），元数据永久保留

## 快速开始

### 1. 准备（3 分钟）

1. Telegram 找 **@BotFather** 发 `/newbot`，建 Bot，记下 `BOT_TOKEN`
2. 找 **@userinfobot** 拿你的数字 ID，即 `ADMIN_ID`

### 2. 部署

**方式 A · 裸机（systemd）**

```bash
git clone https://github.com/<你的用户名>/tg-porchlight.git
cd tg-porchlight
npm install          # 部分小内存 VPS 需先 apt install -y build-essential python3
cp .env.example .env
nano .env            # 填 BOT_TOKEN 和 ADMIN_ID
node src/index.js    # 前台试跑，确认输出「porchlight 已点亮」
```

注册 systemd 服务（开机自启 + 崩溃自动拉起）：

```ini
# /etc/systemd/system/porchlight.service
[Unit]
Description=tg-porchlight Telegram relay bot
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/root/tg-porchlight
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now porchlight
journalctl -u porchlight -f   # 看日志
```

> 注意把 `WorkingDirectory` 改成你的实际目录。

**方式 B · Docker**

```bash
git clone https://github.com/<你的用户名>/tg-porchlight.git
cd tg-porchlight
cp .env.example .env && nano .env
docker compose up -d --build
docker logs -f tg-porchlight
```

### 3. 验证

1. 用另一个账号给 Bot 发 `/start`，点击「我是真人」，随便发条消息
2. 你的 Telegram 收到访客卡片和这条消息
3. 回复那条消息，对方应收到你的回信

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `BOT_TOKEN` | ✅ | — | BotFather 给的机器人 token |
| `ADMIN_ID` | ✅ | — | 你的数字 Telegram ID（不是群 ID） |
| `DB_PATH` | | `data/bot.db` | SQLite 文件路径 |
| `MESSAGE_LOG` | | `true` | 是否把聊天内容落库；`false` 只存元数据（谁/何时/类型），统计不受影响 |
| `RETENTION_DAYS` | | `90` | 内容保留天数，超期自动清理；`0` = 永久 |
| `ENABLE_CAS` | | `true` | 首次联系查 CAS 广告号黑名单 |

## 命令

### 访客侧

| 命令 | 说明 |
| --- | --- |
| `/start` | 开始 / 重新验证 |
| `/help` | 使用说明 |

### 站长命令（只有你能用）

| 命令 | 说明 |
| --- | --- |
| `/help` | 站长命令列表 |
| `/stats` | 统计面板 |
| `/ban` `/unban` | 回复用户消息直接封/解；或带 `<ID|@用户名>` |
| `/banned` | 封禁名单 |
| `/addword` `/delword` `/words` | 屏蔽词增删查 |
| `/filter_on` `/filter_off` | 屏蔽词过滤开关 |
| `/autoban` | 自动封禁设置 |
| `/autoban_set 10m 3` | 10 分钟内命中 3 次自动封禁 |
| `/autoban_on` `/autoban_off` `/autoban_reset <ID>` | 自动封禁开关 / 清空命中记录 |
| `/id` | 回复用户消息查看其 ID |
| `/r <ID> <内容>` | 不引用消息直接回信（纯文本） |

## 隐私与安全

- **BOT_TOKEN 即全部权限**：不要提交到 Git、不要发给别人；泄漏后在 BotFather 发 `/revoke` 换新
- **聊天数据在你自己的 VPS 上**：SQLite 单文件，备份 = 复制 `data/bot.db`；介意明文留存可设 `MESSAGE_LOG=false`
- **管理命令只认 `ADMIN_ID`**：别人的私聊里发管理命令无效，也不会被转发
- **CAS 查询**：仅发送访客的数字 ID 给 cas.chat 公开接口，不发消息内容；`ENABLE_CAS=false` 可整体关闭
- 代码完整开源（MIT），无后门、无遥测，欢迎审查

## 已知限制

- **删除消息不能同步**：Telegram 不向 Bot 推送删除事件，这是平台限制
- **编辑同步仅限文字/媒体说明**：替换媒体暂不支持
- **相册**：Telegram 把相册拆成多条消息，各自转发（与 nfd 等同类 Bot 一致）
- **/@用户名封禁**只能封「联系过 Bot 且留下用户名」的用户（Bot 无法凭空解析用户名）
- 编辑对应记录随内容层清理策略保留（默认 90 天，Telegram 本身只允许编辑 48 小时内的消息）

## Roadmap

- [ ] Web 管理面板（数据已落库，加一层 HTTP + 登录即可）
- [ ] CAS 查询失败缓存与频控
- [ ] 媒体替换的编辑同步
- [ ] 关键词命中时的访客侧提示文案可配置

## 致谢

设计参考了 [LloydAsp/nfd](https://github.com/LloydAsp/nfd)、[ziixiix/tg-two-way-bot](https://github.com/ziixiix/tg-two-way-bot) 与 [mango0114/rose-panel-bot](https://github.com/mango0114/rose-panel-bot)，各取所长，为 VPS 场景重新实现。

## License

MIT，详见 [LICENSE](./LICENSE)。
