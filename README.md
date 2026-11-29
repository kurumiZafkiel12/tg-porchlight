<div align="center">

# 🕰️ tg-porchlight

**门口为你留一盏灯 —— 跑在 VPS 上的 Telegram 双向私聊机器人**

访客随时能找到你，门由你控制：验证、屏蔽词、封禁，一应俱全。

`Node.js + SQLite` · `长轮询免域名` · `数据全在自己 VPS` · `MIT 开源`

**[🚀 十分钟部署教程（往下翻）](#-十分钟部署教程)** · [环境变量](#-环境变量) · [命令表](#-命令) · [常见问题](#-常见问题-faq)

</div>

---

## 这是什么

用户私聊 Bot 发消息 → 消息直达你的 Telegram 账号；你回复那条消息 → 对方收到 Bot 的回信。

就像在门口留了一盏 porch light（门廊灯）：别人随时能找到你，而你不用暴露私人账号，还能决定谁进得来。

### 功能一览

**核心**

| 功能 | 说明 |
| --- | --- |
| 双向转发 | 文字、图片、视频、语音、贴纸、文件、位置、联系人，一律原样转；超长媒体说明自动安全截断至 1024 字符 |
| 一对一会话 | 回复任意访客消息**或访客名片**即回给对应访客，多访客互不干扰；也支持 `/r <ID> <内容>` 免引用回信 |
| **分页按钮管理面板** | 站长私聊常驻底栏：📊 统计 / 📋 封禁 / 🗒️ 屏蔽词 / ⚙️ 设置——封禁与屏蔽词均支持**分页翻页**、按数据库 ID 精确删词、一键解封、开关即切、验证方式轮换，加词/改规则/改离开文案/改欢迎语进入输入模式一句话完成（旧命令全部保留互通） |
| **消息级按钮 + 署名 + 信任** | 每条转发到站长私聊的访客消息自带 `[👤 发送者] [☆ 信任] [🚫 封禁] [🏠 主页]` 按钮：点 👤 弹出完整身份；点 ☆ 一键加入**信任白名单**（豁免屏蔽词与防刷屏限流）；点 🚫 原地确认封禁并可一键解封 |
| 访客名片 | 新访客自动推送资料卡（昵称 / @用户名 / ID），带「封禁」「主页」按钮；改资料自动推送更新卡；直接回复名片即可给对方发信 |
| 编辑与撤回同步 | 任何一方编辑文字/媒体说明，对侧副本按 `(user_id, message_id)` 精确同步修改；站长回复自己发出的回信发 `/del` 可同步撤回访客侧消息 |
| **离开自动回复 & 关键词自动回复** | ⚙️ 设置面板一键开启「🌙 离开自动回复」（每访客每小时最多触发一次，消息照常转发站长），支持自定义欢迎语；支持 **💬 关键词自动回复（FAQ）**，命中关键词自动回访客且不漏转站长 |
| **CRM 档案 & 运维工具** | `/note` 给访客加内部备注（名片/身份弹窗/搜索均可见）、`/find` 跨 ID/用户名/昵称/备注检索访客、`/history` 查最近 10 条对话、`/backup`（及统计面板按钮）一键 SQLite 在线热备份发到私聊、`/broadcast` 二次确认 + 限速安全群发 |

**防骚扰（8 层）**

| 层 | 说明 |
| --- | --- |
| ① CAS 全球联防 | 首次联系查 [CAS](https://cas.chat) 广告号黑名单并持久化拦截（含 `/start` 与后续所有消息），命中静默拦截（可关） |
| ② 三题型验证 + 蜜罐 | 新访客需解题通过（⚙️ 设置面板一键切换，默认混合随机）：**按钮陷阱**、**算术题**（四选一）、**表情找图**（6 选 1），严格校验当前题型防脚本绕过；答错自动换题不扣分；蜜罐陷阱点击累计 2 次自动拉黑 |
| ③ 观察期审核 | 参考 `rose-panel-bot`：过验证后前 N 条（默认 3 条，`PROBATION_COUNT` 可配，⚙️ 设置可开关）若含外链 / `@提及` / 手机号，暂存交由站长一键 **[✅ 放行 / ⭐ 放行并信任 / 🚫 封禁]** |
| ④ 访客防刷屏限流 | 滑动窗口限流（默认 10 秒 8 条，`.env` 可配，⚙️ 设置面板可一键开关，信任白名单豁免），防验证后恶意刷屏 |
| ⑤ 屏蔽词过滤 + 去混淆 | **内置 80+ 条 TG 常见广告预设词**（币圈 / 博彩 / 刷单兼职 / 引流代理 / 色情 / 诈骗话术 / 英文广告）；NFKC + 隐形控制符剔除 + 拉丁拆词还原（如 `u.s.d.t` / `u s d t`）；面板支持分页逐词删除与一键补全，`DEFAULT_WORDS=false` 关闭预置 |
| ⑥ 自动封禁 | N 分钟内命中 M 次自动拉黑（如 `/autoban_set 10m 3`，内置合法范围校验） |
| ⑦ 手动封禁 / 信任白名单 | `/ban` / `/unban` 或按钮一键封禁；`/trust` / `/untrust` 或按钮管理熟人白名单（豁免过滤/限流/观察期） |
| ⑧ 防编辑偷改 | 先发正常话再编辑成广告词会被重跑屏蔽词检查拦下，不同步且照常计入自动封禁；仅处理私聊，误拉入群组自动静默忽略 |

**统计与落库**

- `/stats`：用户总数、今日新增、今日收发量、活跃用户、封禁数
- 消息全量落库 SQLite（可开关），未来想加 Web 面板随时能上
- 内容层按 `RETENTION_DAYS` 自动清理（默认 90 天），元数据永久保留

**为什么选它**

- 单机零外部依赖，内存占用约 40~70 MB，小鸡 VPS 也带得动
- 长轮询模式：**不需要域名、不需要 HTTPS 证书、不需要反向代理、不需要 Cloudflare**
- 数据全部存在你自己的 VPS 上，无任何第三方中转
- 代码完整开源（MIT），无后门、无遥测，欢迎审查

---

<a id="教程"></a>
## 🚀 十分钟部署教程

> 零基础照着做即可。你只需要：一台任意 VPS（512MB 内存以上）、一个 Telegram 账号、10 分钟。

### 第 1 步 · 创建机器人（3 分钟）

1. Telegram 里搜索并打开 **@BotFather**
2. 发送 `/newbot`
3. 按提示：
   - 输入 Bot 的**显示名称**（随便起，比如 `My Porchlight`）
   - 输入 Bot 的**用户名**（必须以 `bot` 结尾，比如 `my_porchlight_bot`）
4. BotFather 会回复一段信息，里面的 **token 长这样**（`数字:字母数字混排` 的一长串）：

   ```
   1234567890:这里粘贴BotFather发给你的完整token
   ```

5. 📋 把这串 token 复制保存好（后面叫 `BOT_TOKEN`），**不要发给任何人**

> 💡 顺带解释一个常见疑问：token 冒号前面那串数字是 **Bot 自己的 ID**，不是你的；而 `ADMIN_ID`（你本人的数字 ID）**不需要手动查**，第 4 步对话式配置会自动识别。

### 第 2 步 · VPS 上安装 Node.js（2 分钟）

SSH 登录你的 VPS 后执行。**Node 必须 ≥ 18**（v20 也满足）。

> ⚠️ **下面两个代码块按系统二选一，只跑你自己系统的那块！** Ubuntu/Debian 用户跑了 CentOS 块会报 `intended for RPM-based systems` 错误（无害但吓人）；反之亦然。不确定自己是什么系统：`cat /etc/os-release`。

**Ubuntu / Debian**（绝大多数 VPS 是这个）：

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

**CentOS / Alma / Rocky**（仅 RPM 系）：

```bash
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo yum install -y nodejs
```

验证（重开一个终端或先执行 `hash -r`）：

```bash
node -v   # v20.x 或 v22.x 都可以，满足 ≥18 即可
```

### 第 3 步 · 下载项目 + 安装依赖（2 分钟）

```bash
git clone https://github.com/kurumiZafkiel12/tg-porchlight.git
cd tg-porchlight
npm install
```

> 💡 如果 `npm install` 报编译错误（多为 128/256MB 小鸡），先装编译工具再重试：
> `sudo apt-get install -y build-essential python3`

### 第 4 步 · 对话式配置（2 分钟，推荐）

不用手改任何文件，跟着提示走就行：

```bash
npm run setup
```

向导会做三件事：

1. **粘贴 BOT_TOKEN** → 自动调 Telegram 验证有效性，直接显示机器人用户名（填错当场知道）
2. **提示你给 Bot 发一条消息** → 自动从消息里读出你的数字 ID，不用找 @userinfobot
3. **写入 `.env`** → 完成，顺带告诉你下一步命令

> 💡 这个向导零依赖，`npm install` 之前也能跑。你的 ID 全程自动识别——token 里那段数字只是 Bot 自己的 ID，代替不了它。

**方式 B · 手动编辑**（不习惯向导时）：

```bash
cp .env.example .env
nano .env    # 填 BOT_TOKEN 和 ADMIN_ID 两项，保存退出（Ctrl+O 回车，Ctrl+X）
```

手动方式下 ADMIN_ID 可以找 **@userinfobot** 查询。其余配置项都有默认值，[见下表](#-环境变量)。

### 第 5 步 · 试跑（1 分钟）

```bash
node src/index.js
```

看到这两行就是成功了：

```
✅ porchlight 已点亮：@my_porchlight_bot
   管理端：私聊 Bot（ADMIN_ID=123456789），回复用户消息即可回信
```

按 `Ctrl+C` 先停掉，接下来注册成系统服务让它常驻。

### 第 6 步 · 注册系统服务（2 分钟，二选一）

**方式 A · systemd（推荐，裸机最轻）**

```bash
sudo tee /etc/systemd/system/porchlight.service > /dev/null <<'EOF'
[Unit]
Description=tg-porchlight Telegram relay bot
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/root/tg-porchlight
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=96
# ⚠️ node 路径以 which node 的输出为准（可能是 /usr/bin/node 或 /usr/local/bin/node）
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

# ⚠️ 把 WorkingDirectory 改成你的实际项目路径（pwd 命令查看）

sudo systemctl daemon-reload
sudo systemctl enable --now porchlight     # 启动 + 开机自启
journalctl -u porchlight -f                # 查看实时日志（Ctrl+C 退出查看）
```

**方式 B · Docker**

```bash
cp .env.example .env && nano .env          # 同样先填好配置
docker compose up -d --build
docker logs -f tg-porchlight
```

### 第 7 步 · 验收（1 分钟）

1. 用**另一个 Telegram 账号**（或让朋友）给你的 Bot 发 `/start`
2. 点击「✅ 我是真人」按钮，再随便发一条消息
3. 你的账号应收到：🆕 访客名片 + 这条消息
4. **回复**那条消息 → 对方应收到你的回信 🎉

---

## ⚙️ 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `BOT_TOKEN` | ✅ | — | BotFather 给的机器人 token |
| `ADMIN_ID` | ✅ | — | 你的数字 Telegram ID（不是群 ID） |
| `DB_PATH` | | `data/bot.db` | SQLite 文件路径 |
| `MESSAGE_LOG` | | `true` | 是否把聊天内容落库；`false` 只存元数据（谁/何时/类型），统计不受影响 |
| `RETENTION_DAYS` | | `90` | 内容保留天数，超期自动清理；`0` = 永久 |
| `ENABLE_CAS` | | `true` | 首次联系查 CAS 广告号黑名单 |
| `VERIFY_MODE` | | `mix` | 验证方式初始值：`buttons` / `math` / `emoji` / `mix`（可在设置面板切换） |
| `DEFAULT_WORDS` | | `true` | 首次启动预置内置广告屏蔽词（面板可逐个删/一键补全）；`false` 关闭 |

## ⌨️ 命令

### 访客侧（别人看到的）

| 命令 | 说明 |
| --- | --- |
| `/start` | 开始 / 重新验证 |
| `/help` | 使用说明 |

### 站长命令（只有你能用）

| 命令 | 说明 |
| --- | --- |
| `/menu` | **打开管理面板**（推荐：底栏 📊📋🗒️⚙️ 四键全功能按钮化） |
| `/cancel` | 退出面板输入模式 |
| `/help` | 站长命令列表 |
| `/stats` | 统计面板 |
| `/ban` `/unban` | 回复用户消息直接封/解；或带 `<ID|@用户名>` |
| `/banned` | 封禁名单 |
| `/addword` `/delword` `/words` | 屏蔽词增删查（`/addword` 可一次加多个，空格分隔） |
| `/filter_on` `/filter_off` | 屏蔽词过滤开关 |
| `/autoban` | 自动封禁设置 |
| `/autoban_set 10m 3` | 10 分钟内命中 3 次自动封禁（时间窗支持 `m`/`h`） |
| `/autoban_on` `/autoban_off` `/autoban_reset <ID>` | 自动封禁开关 / 清空命中记录 |
| `/id` | 回复用户消息查看其 ID |
| `/r <ID> <内容>` | 不引用消息直接回信（纯文本） |

## 🔧 日常运维

> ⚠️ **多服务共存注意**：重启/停止本 Bot **只用** `systemctl restart porchlight` / `systemctl stop porchlight`（systemd 只管理它自己的进程，绝不影响同机其它程序）。**不要用 `pkill -f`、`killall node` 之类按名字泛匹配的命令**——同一台 VPS 上若还跑着其它程序（比如别的机器人），会把它们一起误杀。确需手动清理残留进程，用路径限定的精确匹配：`pgrep -f "tg-porchlight" | xargs kill`。

```bash
# 看实时日志
journalctl -u porchlight -f

# 更新到最新版
cd /root/tg-porchlight && git pull && npm install && sudo systemctl restart porchlight

# 备份数据库（聊天记录、封禁名单全在里面）
cp data/bot.db ~/backup/bot-$(date +%F).db

# 换 Bot Token：BotFather 发 /revoke 拿新 token → 改 .env → 重启服务
sudo systemctl restart porchlight
```

## ❓ 常见问题 FAQ

<details>
<summary><b>npm install 报错 / better-sqlite3 编译失败</b></summary>

小内存 VPS 常见。装编译工具后重试：

```bash
sudo apt-get install -y build-essential python3
rm -rf node_modules && npm install
```
</details>

<details>
<summary><b>内存占用到底多少？怎么压？</b></summary>

Node.js 版基线约 40~70 MB，属于 V8 引擎的固定开销。部署配置里已内置 `NODE_OPTIONS=--max-old-space-size=96`（systemd 与 docker-compose 都加了），作用是把堆上限锁住、防止长期运行时内存增长，实际空载稳定在 40MB 出头。若你是 128/256MB 小鸡、想要 ~10MB 的占用，可关注后续 Go 版（单二进制 + 纯 Go SQLite，连 npm 都不需要）。
</details>

<details>
<summary><b>启动报 401 Unauthorized</b></summary>

`BOT_TOKEN` 填错或已被撤销。去 BotFather 发 `/mybots` → 选你的 Bot → API Token 确认，或 `/revoke` 换新的，改 `.env` 后重启。
</details>

<details>
<summary><b>访客发消息我收不到</b></summary>

依次检查：① 你有没有先给 Bot 发过一次消息（Telegram 要求用户先主动 start 过 Bot，Bot 才能发消息给你——用你自己的账号给 Bot 发一句 `/start` 即可）；② 该访客是否被你封禁过（`/banned` 查看）；③ `journalctl -u porchlight` 看有无报错。
</details>

<details>
<summary><b>回复发不出去，提示发送失败</b></summary>

对方可能拉黑了你的 Bot 或注销了账号，无法避免，属 Telegram 平台限制。
</details>

<details>
<summary><b>统计里的「今日」按什么时区算</b></summary>

按 VPS 系统时区。想让统计按北京时间，可在 systemd 服务里加 `Environment=TZ=Asia/Shanghai`（[Service] 段），然后 `daemon-reload` + `restart`。
</details>

<details>
<summary><b>想清空全部数据重来</b></summary>

停服务 → 删 `data/bot.db` → 起服务。所有用户、封禁、统计都会归零。
</details>

## 🔒 隐私与安全

- **BOT_TOKEN 即 Bot 的全部权限**：不要提交到 Git、不要发给别人；泄漏后在 BotFather 发 `/revoke` 换新并更新 `.env`
- **聊天数据在你自己的 VPS 上**：SQLite 单文件，备份 = 复制 `data/bot.db`；介意明文留存可设 `MESSAGE_LOG=false`
- **管理命令只认 `ADMIN_ID`**：别人的私聊里发管理命令无效，也不会被转发
- **CAS 查询**：仅发送访客的数字 ID 给 cas.chat 公开接口，不发消息内容；`ENABLE_CAS=false` 可整体关闭

## ⚠️ 已知限制

- **删除消息不能同步**：Telegram 不向 Bot 推送删除事件，平台限制，所有同类 Bot 一样
- **编辑同步仅限文字/媒体说明**：替换媒体暂不支持
- **相册**：Telegram 把相册拆成多条消息，各自转发（与 nfd 等同类 Bot 一致）
- **`/@用户名` 封禁**只能封「联系过 Bot 且留下用户名」的用户（Bot 无法凭空解析用户名）
- **同形字混淆**（如「加薇」冒充「加微」）不在去混淆范围内——需要字形字典，属后续 Roadmap；普通混淆（全角/零宽/大小写）已覆盖

## 🗺️ Roadmap

- [ ] Web 管理面板（数据已落库，加一层 HTTP + 登录即可）
- [ ] CAS 查询失败缓存与频控
- [ ] 媒体替换的编辑同步
- [ ] 关键词命中时的访客侧提示文案可配置

## 🙏 致谢

设计参考了 [LloydAsp/nfd](https://github.com/LloydAsp/nfd)、[ziixiix/tg-two-way-bot](https://github.com/ziixiix/tg-two-way-bot) 与 [mango0114/rose-panel-bot](https://github.com/mango0114/rose-panel-bot)，各取所长，为 VPS 场景重新实现。

## 📄 License

MIT，详见 [LICENSE](./LICENSE)。
