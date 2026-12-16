# Pi Telegram Agent

在 Linux 服务器上运行一键安装命令。

```bash
curl -fsSL https://github.com/mizorewww/pi-extension-telegram-agent/releases/latest/download/install.sh -o /tmp/pi-telegram-agent-install.sh && sudo bash /tmp/pi-telegram-agent-install.sh
```

脚本会下载正式发布包、校验 SHA256、安装独立的 Node.js 24、建立服务用户，并引导完成 Telegram、模型、人设与工具配置。每一步都会展示当前阶段、耗时和 ETA，交互阶段随输入推进。

```text
[1/7] 下载并校验程序与 Node 24 · 已用 8s · ETA 约 52s
[2/7] 配置独立账户与目录 · 用时 3s · 完成
[3/7] 安装版本文件 · 用时 1s · 完成
[4/7] 正在配置应用 · ETA 由输入进度决定
```

## 准备好这些信息

服务器环境需要 **Linux x86_64、systemd 与 sudo 权限**。安装器依赖 `curl`、`tar` 和 `xz`。启用 `hybrid` 媒体模式处理视频与动态贴纸时，主机需安装 `ffmpeg` 和 `ffprobe` 用于抽帧。启用工作区沙箱时，主机还需安装 Docker CLI、`dockerd-rootless.sh`、`rootlesskit`、`slirp4netns`、`newuidmap` 与 `newgidmap`。

配置向导会依次收集以下设置。

- **Telegram** 包括 supergroup ID、管理员数字 user ID 与 BotFather 创建的 bot token。把 bot 加入群组后，为其开启群消息读取与发言权限。
- **模型** 包括 Pi provider、模型、reasoning 档位，以及对应的 API key 或 OAuth 登录。已有 Pi 认证可直接复用。
- **Bot 与工具** 包括名称、人设、可选的 Pi classifier 接话判断模型（如 `google/gemini-decision-2` 或 `openrouter/~perplexity/pplx-decider-latest`）、冷却时间，以及发送、TinyFish 搜索、Code Mode、语义检索（`semantic`）、沙箱与后台任务工具开关。
- **媒体与沙箱** 包括媒体模式（`off` 或 `hybrid`）、每轮媒体上限 `media.max_per_turn` 与描述并发 `media.concurrency`，以及容器名称、镜像、资源配额和后台任务工作流（含 `AGENTS.md` 的目录、并发上限与超时）。
- **运行参数** 包括时区、上下文预算、可选独立压缩模型（`compaction_model`）、请求超时、重试，以及原始更新与消息事件保留天数（`raw_update_retention_days`、`message_event_retention_days`）。

每个配置步骤都会提供当前值与默认值。最终审阅会展示即将保存的设置，凭据采用隐藏输入与脱敏显示。

## 它在群里做什么

Pi Telegram Agent 把带有人设的 AI 成员接入单个 Telegram 群，一次部署对应一个 bot。群友通过 @、回复或名称直接点名时，bot 在同群直接回应。配置 Pi classifier 判断模型后，其余未点名消息由分类器结合近期上下文与媒体决定是否接话；bot 忙碌或冷却期间到达的未点名消息先写入上下文并合并最新批次，待冷却结束后经 Pi 原生 `continue` 机制统一复判。未配置判断模型时，人类发来的新消息即使在忙碌期也会触发回应，其他 bot 的消息在此模式下不会触发，避免互聊循环。

判断模型可使用任意已认证的 Pi classifier，例如 `google/gemini-decision-2`（直连 Gemini Decisions API，复用 Pi 的 `google` 认证）或 `openrouter/~perplexity/pplx-decider-latest`；模型支持图片输入时会自动附带近期媒体。标注好的判断示例属于部署数据，不进代码库。把 markdown 文件放进配置目录并用 `decider.examples_path` 指向它，仓库已在 `.gitignore` 中忽略 `decider-examples*.md`。[示例 gist](https://gist.github.com/mizorewww/1dc8c6d7f2e5e563e79ed910c009bae9) 提供了一套针对 pplx-decider 调校的示例，实测中 Gemini 不带示例表现更好。

| 能力 | 使用方式 |
|---|---|
| 群聊表达 | 普通格式文本（`send.message`）、Telegram 富文本长文与公式排版（`send.rich`，不支持时自动回退分段发送）、贴纸、reaction，以及沙箱生成的图片和文件 |
| 图片与视频 | `hybrid` 模式将当前消息及被回复消息中的媒体直接传给支持图片输入的聊天模型，同时缓存各媒体的视觉文字描述供历史与复用场景使用；视频和动态贴纸依赖主机 `ffmpeg`/`ffprobe` 抽帧。核对原图或其他文件可用 `tg_download` 下载到沙箱后由 `read` 查看 |
| 搜索与归档 | TinyFish 检索公开网页；`tg_messages` 按发送者、时间、回复关系、媒体类型与关键词检索本群归档，配置 `semantic`（需开启 Code Mode）后复用已认证 Pi provider 的 OpenAI 兼容 `/embeddings` 接口与归档库内已有对话窗口索引做语义召回 |
| 定时提醒 | `cron` 管理相对时长、ISO 时间单次提醒或 5 段 cron 周期提醒，跨重启与 `/new` 保留 |
| 沙箱与后台任务 | rootless Docker 沙箱提供 Pi 原生 `read`、`write`、`edit`、`bash`（及可选 `codemode`），空闲时每周一 05:00（按服务时区）自动重置，也可由模型调用 `sh_reset` 清空。耗时调研交给基于 `AGENTS.md` 的 `task` 子会话（通过 `report` 汇报进展、追问或结果），耗时脚本交给不消耗模型 token 的 `job` 在后台可恢复执行 |

普通群消息和编辑按 Telegram 的 `update_id` 在单一 Pi Durable 运行时中去重，不再重放 `message_events` 事件流；控制命令和按钮回调不进入模型上下文。生成期间到达的需回复消息通过 `whenBusy: "steer"` 介入当前轮次。Pi Durable 负责会话、持久化、去重、介入、压缩、工具与后台任务恢复；Telegram 适配层负责归档、编辑记录、媒体下载与缓存、轮询交接、路由、公开发送与管理命令。上下文压缩默认使用当前聊天模型，也可通过 `compaction_model` 指定其他已认证模型。

## 使用与维护

安装完成后，在群里 @ bot 即可开始使用。管理员可通过群内命令控制运行状态。

| 命令 | 作用 |
|---|---|
| `/help`、`/status` | 查看命令用法、当前状态与 Pi 累计用量 |
| `/model` | 管理员打开模型菜单，后台异步同步 Pi 目录与认证，选择后写回配置 |
| `/new`、`/compact` | 开启新会话并重置工作区，或手动压缩当前上下文 |
| `/task` | 查看后台 `task`（`tN`）、`job`（`jN`）与 `cron`（`cN`）状态；管理员可用 `/task cancel tN`、`jN`、`cN` 取消 |
| `/box reset` | 管理员手动清空工作区容器与卷 |

发送 `/model` 后会先展示缓存中的模型菜单，并在后台异步同步 Pi 目录与认证。并发打开的菜单共用同一轮同步，超时上限为 20 秒。同步失败或超时时继续沿用原目录，可稍后重发命令。设置 `PI_OFFLINE` 时仅刷新本地目录。刷新本身不会切换模型。选择当前模型会持久化该配置，选择其他模型会开启新上下文。选择 OAuth 模型前会先由 Pi 校验凭据，凭据不可用、配置写回失败或切换异常时会回滚配置并保留原模型与原上下文。切换前请等待当前回复、上下文压缩与后台任务结束。

服务器上的常用运维命令如下。

```bash
sudo telegram-agent status
sudo telegram-agent configure
sudo telegram-agent restart
sudo telegram-agent logs
sudo telegram-agent debug --since 30m
```

服务器需要代理访问 Telegram 或模型 provider 时，可使用 Node 原生环境变量代理，覆盖 daemon 的全部出站请求。执行 `sudo systemctl edit telegram-agent` 并写入以下配置。

```ini
[Service]
Environment=NODE_USE_ENV_PROXY=1
Environment=HTTPS_PROXY=http://127.0.0.1:7890
Environment=NO_PROXY=localhost,127.0.0.1
```

保存后执行 `sudo telegram-agent restart`。这份 drop-in 在升级重装后仍然保留。

再次执行安装命令即可升级。已有配置会进入向导供审阅，自动化部署可使用 `sudo bash /tmp/pi-telegram-agent-install.sh v1.4.1 --non-interactive` 跳过交互并由预检验证配置。

| 内容 | 位置与所有者 |
|---|---|
| 发布程序与独立 Node | `/opt/pi-telegram-agent`，由 root 管理 |
| 配置、人设与 `.env` | `/etc/pi-telegram-agent`（或 `TG_CONFIG_DIR`），由服务用户管理 |
| 数据库、媒体、日志与 Pi 认证 | `/var/lib/pi-telegram-agent`（或 `TG_STATE_DIR`），由服务用户管理 |
| daemon | `pi-telegram-agent` 用户、系统级 `telegram-agent.service` |
| 工作区容器 | 独立 `tgbox` 用户的 rootless Docker（默认禁用宿主机回环映射） |

每个新发布版本首次启动会开启一次新上下文，同版重启由 Pi Durable 恢复。升级与重启保留原有归档数据库 schema（含 `message_events` 及其保留清理策略，不触发历史事件重放）、群消息归档、编辑记录、媒体缓存、语义窗口索引、定时计划、轮询交接与工作区。

升级前请先排空进行中的对话与后台任务，再执行备份：先运行 `sudo telegram-agent stop`，备份 `/etc/pi-telegram-agent` 与 `/var/lib/pi-telegram-agent`（含归档库 `agent.db` 与 Pi 会话库），完成后再执行安装或 `sudo telegram-agent start`。回滚须同时恢复升级前的程序与数据库备份。完整发布变更见 [CHANGELOG](CHANGELOG.md)。

## 开发与支持

开发环境需要 Node.js 24 与 npm。

```bash
git clone https://github.com/mizorewww/pi-extension-telegram-agent.git
cd pi-extension-telegram-agent
npm ci
npm test
npm run check
npm run lint
```

测试守卫覆盖贴纸投影、零外网边界、沙箱、搜索、Code Mode 与管理员权限。欢迎提交 [Issue](https://github.com/mizorewww/pi-extension-telegram-agent/issues) 和 Pull Request，反馈问题时可附版本、复现步骤与脱敏后的 `telegram-agent debug` 输出。项目采用 [BSD 2-Clause License](LICENSE)。
