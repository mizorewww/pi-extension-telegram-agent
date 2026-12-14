# Pi Telegram Agent

在 Linux 服务器上运行一键安装：

```bash
curl -fsSL https://github.com/mizorewww/pi-extension-telegram-agent/releases/latest/download/install.sh -o /tmp/pi-telegram-agent-install.sh && sudo bash /tmp/pi-telegram-agent-install.sh
```

脚本会下载正式发布包、校验 SHA256、安装独立的 Node.js 24、建立服务用户，并带你完成 Telegram、模型、人设与工具配置。每一步都会展示当前阶段、耗时和 ETA；交互阶段随你的输入推进。

```text
[1/7] 下载并校验程序与 Node 24 · 已用 8s · ETA 约 52s
[2/7] 配置独立账户与目录 · 用时 3s · 完成
[3/7] 安装版本文件 · 用时 1s · 完成
[4/7] 正在配置应用 · ETA 由输入进度决定
```

## 准备好这些信息

服务器环境为 **Linux x86_64、systemd 和 sudo 权限**。安装器使用 `curl`、`tar` 和 `xz`；工作区启用时，主机会使用 Docker CLI、`dockerd-rootless.sh`、`rootlesskit`、`slirp4netns`、`newuidmap` 与 `newgidmap`。视频识别使用主机上的 FFmpeg。

配置向导会依次收集：

- **Telegram**：supergroup ID、管理员的数字 user ID、BotFather 创建的 bot token。把 bot 加入群组，为它开启群消息读取与发言权限。
- **模型**：Pi provider、模型、reasoning 档位，以及对应的 API key 或 OAuth 登录。已有 Pi 认证可直接用于配置。
- **Bot**：名称、人设、Pi classifier 接话判断模型（可选，如 `openrouter/google/gemini-decision-1` 或 `openrouter/~perplexity/pplx-decider-latest`）、冷却时间，以及发送、搜索、脚本和工作区工具。
- **媒体、语义检索与任务**：hybrid 媒体描述、TinyFish key、OpenAI 兼容 `/embeddings` 模型（复用 Pi provider 认证）、研究工作流和任务并发。
- **运行参数**：时区、上下文预算、可选独立压缩模型（`compaction_model`）、请求超时、重试，以及容器名称与资源配额。

每个配置步骤提供当前值与默认值。最终审阅会展示将要保存的设置，凭据采用隐藏输入与脱敏显示。

## 它在群里做什么

Pi Telegram Agent 把一个带有人设的 AI 成员放进 Telegram 群，一次部署对应一个 bot。群友通过 @、回复或名称邀请 bot 回应。配置了 Pi classifier 判断模型时，其余普通消息由分类器根据最近几行消息（支持图片输入时含近期媒体）决定是否接话。未选中接话的消息，以及 bot 忙碌或冷却期间到达的非点名普通消息，都只进入上下文，不触发回复，也不会排队留待之后再单独分类。未配置判断模型时，人类发来的新消息即使在 bot 忙碌时也会触发回复，其他 bot 的消息在此模式下不会触发，避免互聊循环。

判断模型可配置任意已认证的 Pi classifier，例如 `openrouter/google/gemini-decision-1` 或 `openrouter/~perplexity/pplx-decider-latest`（使用 Pi 目录里已有的 classifier id）。标注好的判断示例属于部署数据，不进代码库：把 markdown 文件放进配置目录，用 `decider.examples_path` 指向它，仓库已在 `.gitignore` 忽略 `decider-examples*.md`。[示例 gist](https://gist.github.com/mizorewww/1dc8c6d7f2e5e563e79ed910c009bae9) 里有一套为 pplx-decider 调过的示例；在真实群聊上实测，Gemini 不带示例效果最好。

| 能力 | 使用方式 |
|---|---|
| 群聊表达 | 文字、富文本长文（`send.rich`）、贴纸、reaction，以及生成的图片和文件 |
| 看图与视频 | hybrid 由聊天模型为每个媒体缓存一次描述；需要细节时 bot 用 `tg_download` 取到工作区，再用 Pi 原生 `read` 看图 |
| 搜索与历史 | TinyFish 检索公开资料，`tg_messages` 查询群内归档；配置 `semantic` 后可复用任意兼容 Pi provider 的 `/embeddings` 接口按意思找回历史对话 |
| 定时提醒 | `cron` 管理单次或 5 段 cron 周期提醒，跨重启与 `/new` 保留 |
| 编程工作区 | Pi 原生 `read`、`write`、`edit`、`bash` 在隔离容器中处理文件与数据 |
| 后台研究 | `task` 运行工作流，`job` 执行脚本，结果回到发起对话 |

普通群消息和编辑按 Telegram 的 `update_id` 在 Pi Durable 中去重。管理命令和按钮回调不进入模型上下文。需要回复的消息在生成期间使用 `whenBusy: "steer"` 介入当前回复。Pi Durable 负责会话、持久化、队列、压缩、工具执行和任务恢复。Telegram 适配层负责群消息归档、编辑记录、媒体、轮询交接、群聊路由、公开发送与管理员操作。上下文压缩默认使用聊天模型（可通过 `compaction_model` 指定其他已认证模型），hybrid 媒体描述使用当前聊天模型。

## 使用与维护

安装成功后，在群里 @ 你的 bot 即可开始。管理员可通过群内菜单调整配置：

| 命令 | 作用 |
|---|---|
| `/help`、`/status` | 查看用法、当前状态与 Pi 累计用量 |
| `/model` | 管理员打开模型菜单，后台同步 Pi 目录和认证，选择后保存 |
| `/new`、`/compact` | 开启新会话、压缩当前上下文 |
| `/task` | 查看和取消后台任务、脚本与定时任务（`/task cancel tN\|jN\|cN`） |
| `/box reset` | 清空工作区 |

`/model` 先显示当前目录。并发打开的菜单共用一次刷新，最长等待 15 秒。同步失败时继续使用原目录，可以重发命令。设置 `PI_OFFLINE` 时只更新本地数据。刷新本身不会切换模型。选择当前模型会固定这个选择，选择其他模型会开启新上下文。选择 OAuth 模型时会先让 Pi 解析凭据，刷新失败时保留原选择。请等当前回复、压缩、后台任务和等待补充的任务结束后再切换。

服务器上的操作入口

```bash
sudo telegram-agent status
sudo telegram-agent configure
sudo telegram-agent restart
sudo telegram-agent logs
sudo telegram-agent debug --since 30m
```

服务器需要代理才能访问 Telegram 或模型 provider 时，用 Node 原生的环境变量代理，它覆盖 daemon 的全部出站请求（Telegram、Pi provider、搜索）。`sudo systemctl edit telegram-agent` 写入：

```ini
[Service]
Environment=NODE_USE_ENV_PROXY=1
Environment=HTTPS_PROXY=http://127.0.0.1:7890
Environment=NO_PROXY=localhost,127.0.0.1
```

保存后 `sudo telegram-agent restart`。这份 drop-in 在升级重装后仍然保留。

再次执行安装命令即可升级。已有配置会进入向导供你审阅；自动化部署可使用 `sudo bash /tmp/pi-telegram-agent-install.sh v1.4.0 --non-interactive`，由预检验证现有配置。

| 内容 | 位置与所有者 |
|---|---|
| 发布程序与独立 Node | `/opt/pi-telegram-agent`，由 root 管理 |
| 配置、人设、工作流与 `.env` | `/etc/pi-telegram-agent`（或 `TG_CONFIG_DIR`），由服务用户管理 |
| 数据库、媒体、日志与 Pi 认证 | `/var/lib/pi-telegram-agent`（或 `TG_STATE_DIR`），由服务用户管理 |
| daemon | `pi-telegram-agent` 用户、系统级 `telegram-agent.service` |
| 工作区容器 | 独立 `tgbox` 用户的 rootless Docker（默认禁用宿主机回环映射） |

每个新发布版本首次启动时开启新上下文，同版重启由 Pi 恢复。升级与重启保留工作区、群消息归档、编辑记录、媒体与轮询交接。旧的 `message_events` 表及其三个触发器会在启动时自动删除，已废弃的 `message_event_retention_days` 配置项会被忽略。升级前建议先排空进行中的对话与后台任务，再备份配置与数据库。升级过程不保证零丢失，回滚需同时恢复升级前的程序与数据库备份。

备份时先运行 `sudo telegram-agent stop`，保存 `/etc/pi-telegram-agent` 与 `/var/lib/pi-telegram-agent`，再运行 `sudo telegram-agent start`。完整发布记录见 [CHANGELOG](CHANGELOG.md)。

## 开发与支持

开发环境使用 Node.js 24 和 npm：

```bash
git clone https://github.com/mizorewww/pi-extension-telegram-agent.git
cd pi-extension-telegram-agent
npm ci
npm test
npm run check
npm run lint
```

测试覆盖贴纸投影、网络边界、沙箱、搜索和管理员权限。发布流程在 Linux x64 上校验 worker、Wasm、SQLite 与 Pi 执行环境，然后生成安装包和校验文件。

欢迎提交 [Issue](https://github.com/mizorewww/pi-extension-telegram-agent/issues) 和 Pull Request。问题报告可附版本、复现步骤与脱敏后的 `telegram-agent debug` 输出。项目采用 [BSD 2-Clause License](LICENSE)。
