# Changelog

## 0.2.99（升级引擎至 engine-0.2.46：推理回放裁剪、用量可信度分级与上下文计数校准）

- **升级引擎至 `engine-0.2.46`**：`reasoning_replay=auto` 下推理只回放最后一条用户消息之后的轮次（签名/推理错误时全量回放重试并记住）；`sanitize_usage` 只判定不改写，`usage_trust` 经迁移 `0012` 写入 `llm_calls`，不可信用量不移动进度条、不作压缩锚点；按模型 EMA 校准上下文计数（1.0–3.0，只上调），锚点上限改为校准估算 ×1.4；`request-context` 分段增量追加，避免 MCP 状态抖动整份追加副本；Shell 输出回放前去除 ANSI 并折叠 `` 进度行。
- **控制台缓存汇总**：`readCacheSummary()` 排除 `sanitized_usage = 1` 的不可信调用并报告其数量，不可信占比超过 30% 时提示网关用量上报不可靠；最近调用列表新增 `usageTrust` 字段。
- 版本号升至 0.2.99；`integrity.json` 固定 `engine-0.2.46` 与五平台 SHA-256，四个 `scripts/build-native*.sh`、CI 校验 commit 与 `README.md` 同步更新。

## 0.2.98（升级引擎至 engine-0.2.45：上下文计量与缓存归因修复、控制台最近调用卡片）

- **升级引擎至 `engine-0.2.45`**：`sanitize_usage()` 保留字节门槛并新增逐字段校验（越界缓存读/写单独清空并标记 `sanitized`，经迁移 `0011` 写入 `llm_calls.sanitized_usage`）；`ContextUsageAnchor` 压到本地估算 ×1.5 防止虚高锚点提前压缩；本地估算改用 CJK 感知权重（ASCII 0.273 / 非 ASCII 0.55）；旧副本阈值只计规范消息生成的 `request-context:*`；窗口未知时进度条以 200,000 兜底；OpenAI 兼容路径 `prompt_cache_key` 不再限 `gpt*` 并解析网关转发的 `cache_read_input_tokens` / `cache_creation_input_tokens`。
- **修复（控制台缓存汇总口径）**：`readCacheSummary()` 按引擎同一口径计算 fresh input（Anthropic 直接取 `input_tokens`，OpenAI 系扣除缓存读写），不再重复计入 `cache_read`。
- **新增（控制台「最近调用与缓存归因」卡片）**：可折叠只读卡片读取 `/api/calls?limit=50`，展示近 24 小时缓存汇总、最近调用列表与归因标签（`已清洗` / `Anthropic 未命中缓存` / `网关未返回缓存字段`），旧库缺少 `sanitized_usage` 列时自动回退。
- 版本号升至 0.2.98；`integrity.json` 固定 `engine-0.2.45` 与五平台 SHA-256，四个 `scripts/build-native*.sh`、CI 校验 commit 与 `README.md` 同步更新。

## 0.2.97（升级引擎至 engine-0.2.44：清洗异常用量并限制 append-only 上下文旧副本）

- **修复（上游异常用量导致上下文瞬间占满）**：底层引擎 `cursor-byok-enhanced` 升至 `engine-0.2.44`，`ProviderRouter` 在记录与转发前调用 `sanitize_usage()`：当上游返回的 `context_input_tokens` 超过请求字节长度时改用本地估算值并清空缓存字段，避免 Cursor 上下文进度条与自动压缩锚点被异常值拉满（实测 `claude-fable-5-2` 首轮 77KB 请求上报 164,349 input tokens）。
- **修复（append-only 请求上下文旧副本累积）**：除最新一条外的 `request-context:*` 副本总 token 超过模型窗口 1/5（窗口未知时 40,000）时触发一次自动压缩，只保留最新上下文；阈值以下普通轮次仍保持 append-only 前缀缓存。
- 版本号升至 0.2.97；`integrity.json` 固定 `engine-0.2.44` 与五平台 SHA-256，四个 `scripts/build-native*.sh`、CI 校验 commit 与 `README.md` 同步更新。

## 0.2.96（固定引擎端口避免 Cursor 终端代理失效；升级引擎修复 Windows 启动崩溃）

- **修复（桥接重启后 Cursor 终端里的 `git push` 等报 `Failed to connect to 127.0.0.1 port <旧端口>`）**：Cursor 只在启动时读取一次登录 Shell 解析出的代理环境，而桥接每次「停止」都会从 `status.json` 删除 `proxy` 字段，再次启动时读不到旧端口，引擎改用随机新端口，已运行的 Cursor 及其终端仍拿着旧端口的 `HTTPS_PROXY`。
  - 新增 `lib/proxy-port.js`：桥接拿到代理端口时写入运行目录下的 `proxy-port` 文件；启动时优先读取该文件，没有记录再回退读 `status.json`。
  - `bridge.js` 的 `syncAgentEnv` 同步记录端口，`preferredProxyPort` 改用 `readLastProxyPort(root)`；停止、重启、强制重置后都沿用同一端口。
  - 注入机制（`~/.zshrc` 的 `agents-window` 区块、`agent-env`、Cursor `settings.json` 的 `http.proxy`）不变，不修改系统代理或 `~/.gitconfig`，GitHub Desktop 等全局应用不受影响。
- **修复（Windows 引擎启动即崩溃，0xC0000005）**：底层引擎 `cursor-byok-enhanced` 升至 `engine-0.2.43`（构建工具链固定为 Rust 1.100.1，不再随 stable 浮动；`engine-0.2.42` 的 Windows 产物执行 `--version` 即访问冲突退出）。
- 版本号升至 0.2.96；`integrity.json` 固定 `engine-0.2.43` 与五平台 SHA-256，四个 `scripts/build-native*.sh`、CI 校验 commit 与 `README.md` 同步更新。

## 0.2.95（控制台展示缓存命中率；修复请求上下文投影导致的前缀缓存失效）

- **修复（经 Magpie 转上游时提示缓存命中率偏低）**：底层引擎 `cursor-byok-enhanced` 升至 `engine-0.2.42`：
  - 请求上下文投影改为 append-only（`Keep` / `Clear`）。此前每轮模型调用前只保留最新一条 `request-context:*` 并覆盖其文本，上下文变化时历史里的旧副本被删除、后续消息整体前移，相邻调用在缓存 TTL 内出现 `cache_read≈0` 与整段 `cache_write`；现在普通轮次与自动压缩保留全部已存上下文，变化时只在尾部追加新事件，仅用户 `/summarize` 触发的显式压缩清空生成上下文。
  - `<user_info>` 移除重复的 `Today's date`（每轮 runtime 消息的 `<timestamp>` 已含日期时间）。
  - 新增前缀指纹诊断：每次 provider 调用在引擎日志记录 `instructions`、序列化后的 `tools`、最新 `request-context` 文本的摘要，便于把剩余缓存中断归因到具体变化项。
- **新增（控制台缓存命中率统计）**：`/api/calls` 返回 `cache` 汇总（时间窗口内 `input_tokens`、`cache_read_tokens`、`cache_write_tokens`、命中率与 `cache_read=0 且 cache_write>20k` 的前缀断裂次数），最近调用记录增加 `cacheWriteTokens`。仅默认模式（`data/bridge.db` 落盘）可读，轻量模式内存库无明细。
- **修复（Windows CI）**：`test/install.test.js` 的 `file:///src/pkg` 断言改为 `pathToFileURL(path.resolve('/src/pkg'))`，Windows 上生成带盘符的合法 URL。
- 版本号升至 0.2.95；`integrity.json` 固定 `engine-0.2.42`，四个 `scripts/build-native*.sh` 与 CI 校验 commit 同步更新。

## 0.2.94（适配便携版 Magpie 数据目录；修复非市场手动安装出现重复插件）

- **便携版 Magpie 数据目录发现**：
  - `lib/platform.js` 的 `magpieConfigDirFor()` 扩展目录发现顺序：优先读取 `MAGPIE_DATA_DIR` / `MAGPIE_CONFIG_DIR`，其次沿插件路径与运行目录上溯查找包含 `gateway.json` 或 `plugins.json` 的便携数据目录（例如 Windows 便携版的 `D:\Magpie\data`），最后回退到平台标准目录并按文件存在性优选；不做默认端口兜底，找不到 `gateway.json` 时保持原有「Magpie 网关未运行，请先打开 Magpie」提示。
  - `control/host.js`、`control/server.js`、`install.js`、`bridge.js` 全链路透传目录线索，并将已识别的 `magpieDir` 记录到 `installation.json`，确保后台监视器与控制面板都能定位到便携版数据目录。
- **修复非插件市场手动安装显示两个插件**：
  - `install.js` 直接读取 `path.join(magpieDir, 'plugins.json')` 与 `path.join(magpieDir, 'plugins', 'node_modules', manifest.name)`，不再假设数据目录名以 `/magpie` 结尾。
  - `lib/install.js` 的 `pluginRegistration()` 新增对完整 GitHub URL、`git+https://`、`owner/repo#ref`、`file://`、Windows 大小写/软链路径及同包名本地目录的识别。
  - 由已加载的插件宿主（`control/server.js`）触发的自动初始化/启动不再额外调用 `magpie plugin add` 写入第二份本地副本。
- 版本号升至 0.2.94（底层引擎保持 `engine-0.2.41`）。

## 0.2.93（会话存储改为有界恢复缓存；轻量模式新增内存上限）

- **定位调整**：Cursor 负责保存长期会话，Bridge 只保留运行状态与有界恢复缓存，避免 `bridge.db` 与轻量模式内存库无限增长。
- **轻量模式内存上限（`memoryLimitMB`）**：
  - 默认 `512` MB，可选 `512` / `1024` / `2048` / `4096` MB（闭集校验）；计量对象为恢复缓存内存库活跃字节（非进程 RSS），保存后下一轮回收生效、不重启引擎。
  - **如何开启轻量模式**：打开 Magpie 控制台 → 展开 **可编辑参数** → **运行与引擎** → **运行模式** 选 **轻量模式** → 保存（或直接设置 `bridge-settings.json` 的 `"runMode": "lite"`）。默认模式不受此项限制，受 `sessionsRetentionDays` 与 1 GiB 磁盘容量上限约束。
  - 超限时按最久未使用淘汰空闲会话并执行 blob 引用回收；活跃会话（`active_run_id` 非空或存在 `running` run）永不淘汰，仅活跃会话超限时在控制台提示。
- **默认模式保留与逐步清理**：
  - `sessionsRetentionDays` 默认由 `0` 改为 `30`（对齐 `cleanupPeriodDays`），`tracesRetentionDays` 保持 `7`；已显式保存 `0` 的用户保留其选择并在控制台提示缓存会持续增长。
  - 自动清理跳过活跃会话，默认按最久未使用执行 1 GiB 磁盘容量上限（按活跃页计算，排除空闲页，不执行 `VACUUM`）；读取 Cursor `composerHeaders`（只读）优先回收 Cursor 已删除会话的本地缓存。
  - 清理完成后触发引擎 `--gc-blobs` 分批引用标记清除（旧固定引擎 `0.2.40` 不支持时自动跳过）。
- **引擎改动（`cursor-byok-enhanced` engine-0.2.41，源码在引擎仓库）**：
  - 新增迁移 `0010_cache_lifecycle.sql`（`blobs.last_used_at_ms` 及清理索引，不重写/删除已有数据）；
  - 非详细模式 `record_llm_request` 不再序列化完整请求体，仅流式计算字节数；详细日志默认关闭且开启后 7 天自动过期；
  - `Store::gc_unreferenced_blobs` 分批标记清除（根引用包含 trace 产物、存活消息图片 `image.blob_id` 与宽限期内 blob，先删 `blob_edges` 再删 `blobs`）；
  - 轻量模式 `Store::enforce_lite_memory_limit` 按 `memoryLimitMB` 回收空闲会话、过期诊断与无引用 blob，并在空闲页过多时压缩内存库。
  - 补齐 `server/tests/cache_lifecycle.rs` 与单元回归用例源码（本地未编译/未运行）。
- **引擎**：`integrity.json` 已同步固定 `engine-0.2.41`（`37e821fc25bdf3e509196fa1319524ae7585f84f`）及五平台资产摘要，直连引擎 Release。
- 版本号升至 0.2.93。

## 0.2.92（修复新建 Chat 首轮 MCP 目录重复注入导致上下文瞬间占满）

- **问题**：根会话强制全量渲染 `<mcp_meta_tools>`，同一批 MCP 工具又以完整 schema 重复进入 `tools[]`（报告实测 313 个工具、请求体 1.25 MB、首轮 646,759 input tokens，见 `issue/magpie-cursor-bridge-context-bloat-report.md`）。
- **引擎修复（`cursor-byok-enhanced` engine-0.2.41，源码在引擎仓库）**：
  - 根运行与子代理统一使用 8,000 token 阈值，大目录走 Compact，由模型经 `GetMcpTools → CallMcpTool` 按需取 schema；
  - 已由元工具目录覆盖的 MCP 工具按 (name, provider_identifier, tool_name) 完整身份从 `tools[]` 去重，路由映射不变；Full 渲染且描述符缺 schema 时保留直调定义。
- **引擎**：已同步 `scripts/build-native*.sh`、CI 固定提交与 `integrity.json` 至 `engine-0.2.41`（`37e821fc25bdf3e509196fa1319524ae7585f84f`）及五平台资产摘要。
- 版本号升至 0.2.92。

## 0.2.91（修复停止桥接后残留代理注入导致官方模型反复重连；issue #37）

- **修复（issue #37）**：macOS 上点击「停止」后控制台提示「后台已停止，Grok Build 代理已还原」、代理端口也无监听，但 `~/.zshrc` 的 `cursor-bridge agents-window` 段仍从残留的 `agent-env` 注入旧 `HTTPS_PROXY`；Grok Build 使用官方模型时持续 `connect ECONNREFUSED` 并反复重连。
  - **根因**：`agent-env` 只在 supervisor 优雅退出的 `finally` 中删除（`update('stopped') → syncAgentEnv → removeAgentEnv`）。`stopBridge` 确认进程停止后没有显式清理；supervisor 的 `stop()` 等待引擎退出最长 12 秒，超过原 10 秒宽限（或停止发生在引擎启动等待中）时会被 `SIGKILL` 跳过 `finally`，而控制台仍报告已停止。同源的 `~/.grok/config.toml` 桥接模型块、以及控制台写 `stopped` 时残留的旧 `proxy`/`pid`/`backend` 字段也未处理。
  - **修复**：
    - `bridge.js`：`SIGTERM`/`SIGINT` 到达即同步删除 `agent-env` 并还原 Grok CLI 模型块，`stopping` 标志阻止后续状态发布重新写回；
    - `control/server.js` `stopBridge`：确认全部进程停止后显式 `removeAgentEnv` + `removeGrokConfig`；监管进程宽限 10s→20s、macOS `launchctl bootout` 超时 15s→25s；
    - 控制台「停止」：写 `stopped` 时清除 `proxy`/`pid`/`backend` 旧字段，成功提示追加「已打开的 Grok Build 窗口需完全退出后重新打开，才能解除已注入的代理环境」；
    - `RESET_STATE_ENTRIES` 补 `agent-env.cmd`（Windows 强制重置）。
  - 说明：`~/.zshrc` 的 `agents-window` 标记块保留（无 `agent-env` 时是空操作，下次启动自动恢复注入），用户原有 `HTTPS_PROXY` 不再被覆盖；临时处理可手动删除 `agent-env` 文件解除注入。
  - **测试**：新增 3 项控制台用例（全停后清理 env 与 grok 块、存活进程保留 env、stop 动作清字段与提示）；全量 416 项（391 通过、25 项按平台跳过、0 失败）。隔离环境实测：`SIGTERM` 后 50ms 即被 `SIGKILL` 时 `agent-env` 已删除、grok 块已还原、`VSCODE_RESOLVING_ENVIRONMENT=1 zsh -lic "printenv HTTPS_PROXY"` 无输出。
- **引擎**：保持 0.2.40 不变（`engineAssets` 继续指向 `v0.2.90` 的 `.gz` 资产）。
- 版本号升至 0.2.91。

## 0.2.90（修复 checkpoint system 消息编码导致切回官方模型报错；issue #36）

- **修复（issue #36）**：在 Magpie 会话中继续发送消息、切回官方模型或混用模型时，Cursor 报 `Invalid conversation message: System message content must be a string, got array`（`ERROR_CUSTOM_MESSAGE`）。
  - **根因**：引擎 `server/src/cursor/checkpoint/messages/encode.rs` 的 `stable_messages()` 将系统提示词构造成 `ProjectedContent::Parts([Text])`，`wire_message()` 对所有角色统一调用 `wire_content()`，把 `Parts` 序列化为数组。Magpie 会话写入 Cursor checkpoint 的 system root 因此为 `{"role":"system","content":[{"type":"text",...}],"id":"system"}`；续聊走官方模型时，Cursor 官方后端通过 KV `GetBlob` 读取该 blob 并校验，要求 system `content` 必须是字符串，直接返回 `InvalidArgument`。
  - **修复**：引擎 0.2.40 的 `wire_message()` 对 `Role::System` 走专用 `wire_system_content()`，要求单个文本 part 并输出 `Value::String`；`user` / `assistant` / `tool` 编码保持不变；`decode_text()` 本就兼容旧数组，已有 checkpoint 可正常读取。**受影响旧会话**：升级后先在会话中切换到任一 Magpie 模型发送一轮（如「继续」），引擎会重写字符串 system root，之后再切回官方模型即可正常继续；新建会话直接可用。
  - **测试**：引擎新增 system root 字符串编码与解码往返、旧数组 system root 解码、system 非文本内容报错用例；`cargo test -p cursor-server`（跳过本机 CRLF 既有模板断言）与严格 clippy 通过。真机验证（Grok Build 3.35.4 Windows x64，隔离 profile）：旧 Magpie 会话（system blob 为数组）切官方 Auto 发送复现 `Invalid conversation message`；升级 0.2.40 后先用 Magpie 发送「继续」将 system blob 更新为字符串，再切官方 Auto 发送成功；新会话 Magpie → 官方 Auto 同样成功。
- **引擎**：升级至 0.2.40（`engine-0.2.40`，commit `f59c285`），五平台引擎从该标签构建，`engineAssets` 指向 `v0.2.90` 的 `.gz` 资产。
- **文档**：README 功能表与构建说明、`docs/plugin-usage.md` 版本号同步更新。
- 版本号升至 0.2.90。

## 0.2.89（独立 Agents Window 的 Remote-SSH 经本机 Magpie 推理；issue #35）

- **新增（独立 Agents Window Remote-SSH，issue #35）**：独立 Agents Window 连接 Remote-SSH 时，远端智能体主机在服务器上直接访问 Cursor API，且不读取 IDE 的 `cursorAgentHost.remoteInferenceRoute`，本地菜单选择 Magpie 模型会得到 `AI Model Not Found / Unknown model ID`。
  - 新增 `lib/remote-ssh.js`：从 `~/.ssh/config`（含 `Include`/通配 include）和 Agents Window 的 `molten/ssh-hosts.json` 发现 SSH 主机；为每台显式启用的主机维护独立的 `ssh -N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -R 127.0.0.1:<远端端口>:127.0.0.1:<本机代理端口> -- <host>` 进程；本机代理端口变化时自动重建隧道，断开/停用时回收子进程。
  - 通过本机 `ssh` 把桥接 CA 原子写入远端 `~/.magpie-cursor-bridge/ca.crt`，并在远端当前生效的 bash 登录 profile（`.bash_profile`/`.bash_login`/`.profile`，均不存在时创建 `.bash_profile`）维护 `# >>> magpie-cursor-bridge remote >>>` 标记块；块内先用 `/dev/tcp` 探测远端隧道端口，再导出 `HTTPS_PROXY`/`HTTP_PROXY`/`NODE_USE_ENV_PROXY`/`NODE_EXTRA_CA_CERTS`/`NO_PROXY`，桥接关闭时不影响官方模型直连（guard 使用 fd 9，不干扰 Molten 连接脚本依赖的 fd 3）；损坏的标记块会拒绝改写。
  - `lib/bridge-settings.js` 新增 `remoteSsh: {hosts: [], port: 18672}`（默认关闭、端口 1024–65535 可配置）；supervisor 每轮以当前引擎代理 reconcile 隧道与远端同步；停用主机/卸载桥接时移除远端标记块与 CA（失败会在控制台/卸载输出提示，并清理本地状态）。
  - 控制台新增「Remote-SSH（独立 Agents Window）」卡片：列出可配置主机、逐主机启用/停用/重新同步、显示隧道 PID/失败原因、远端同步状态与端口设置，并提示首次配置后完全退出重开 Agents Window。
- **测试**：全量 413 项（359 通过、54 项按平台跳过、0 失败）；新增 `test/remote-ssh.test.js` 7 项（设置与主机发现、profile 安装/幂等/清理/损坏保护、隧道参数与状态机、失败重试、端口切换、resync、清理失败与重新启用），并补充控制台 `/api/remote-ssh` 接口与卡片断言。
- **真机验证（Windows 10 + Grok Build 3.35.4 + Debian 12 SSH 测试容器）**：基线远端选 Magpie 模型发送消息报 `Unknown model ID: 668d440798377978`；使用 `lib/remote-ssh.js` 实际管理器建立隧道并同步远端 `.profile`/CA 后重连 Agents Window，发送 `hi` 经本机桥接完成（`engine.log`: `routing Cursor Run to BYOK provider`、`Run ended outcome=Completed`，界面收到回复）；停用后远端标记块、CA 目录与隧道均已清理；另以 headless Chrome 验证控制台卡片渲染与状态显示。
- **文档**：README 新增「3.13 独立 Agents Window 的 Remote-SSH 本机路由」（含限制与手动/密码认证主机方案）、故障排查表；`docs/plugin-usage.md` 新增 5.3 节与常见问题条目。
- **引擎**：保持 0.2.38 不变（`engineAssets` 继续指向 `v0.2.88` 的 `.gz` 资产，无需重新下载）。
- 版本号升至 0.2.89。

## 0.2.88（Auto-Review 分类器接管，升级引擎 0.2.38；issue #34）

- **新增（Auto-Review Run Mode，issue #34）**：此前桥接模型的目录项没有声明分类器支持，Grok Build（Cursor）的 Run Mode 无法启用「Auto-Review」，引擎也不处理 `aiserver.v1.AiService/ClassifyAgentAutoReview`。
  - **引擎 0.2.38**：本地与插件模型在 `AvailableModels` 中写入 `supports_smart_mode_classifier = true`；对 Shell、MCP、`fetch_mcp_resource`、WebFetch 构造分类请求（目标、工作区、project/user/admin auto-run instructions、最近 2 条 user/assistant 对话）；官方模式用当前 Run 捕获的 Cursor 凭证调用官方 `ClassifyAgentAutoReview`（10 秒超时），Magpie 模式用指定模型本地分类（15 秒超时）。任何错误、空结果或非 ALLOW 结果按 fail-closed 写入手动审批原因；ALLOW 写 `skip_approval=true` + `smart_mode_classifier_allowed=true`，BLOCK 写 `smart_mode_approval{request_id, reason}`。
  - **本地端点**：Magpie 模式下由引擎本地响应 `POST /aiserver.v1.AiService/ClassifyAgentAutoReview`（覆盖 managed-local / 私有推理客户端直连请求），官方模式原样转发上游。
  - **控制台「Auto-Review」卡片**：可选「Cursor 官方分类器（官方服务，默认）」或「Magpie 模型（本地分类）」并全局指定一个 Magpie 模型；保存写入 `bridge-settings.json` 的 `autoReview`，supervisor 自动重启引擎生效。官方模式失败不回退自动放行（fail-closed 转手动审批），无订阅或需要本地分类时切换为 Magpie 模型。
  - **请求上下文补齐**：无内联 `RequestContext` 且无 `request_context_parts` 的 `UserMessageAction` / `ExecutePlanAction` 会通过 exec 协议 `RequestContextArgs` 向客户端请求上下文（10 秒超时回退），修复 headless `cursor-agent -p` 不带上下文导致 Auto-Review 不启用；同时补齐 blob 上下文刷新时的 `env` 与 auto-run 权限字段。
  - **修复**：同一 `tool_call_id` 重复分类导致 `llm_calls.call_id` 唯一约束冲突；分类调用 ID 改用 UUID。
- **测试**：插件全量 404 项（350 通过、54 项按平台跳过、0 失败）；引擎新增 `server/tests/auto_review.rs` 4 项及工具编码/派发单测，`cargo test -p cursor-server`（本机 CRLF 检出下 1 个既有模板断言跳过）与严格 clippy 通过。
- **真机验证（Grok Build 3.35.4 Windows x64，隔离配置）**：设置 → 智能体 → 自动运行 → 模式切换为「自动审核」，模型选择 DeepSeek-Flash High MAGPIE：
  - 官方分类器：`echo auto-review-ok` 自动运行并输出结果；`git push --force https://example.invalid/magpie-test.git main` 被拦截，界面显示「智能体需要你批准才能运行」及官方分类原因；
  - Magpie 分类器：`echo magpie-review-ok` 自动运行；同一强制推送命令被本地 Magpie 分类器拦截为手动审批（`classifier source="magpie" model="qoder-cn/dfmodel"`）；
  - 修改 `autoReview` 设置后 supervisor 自动重启引擎并应用；工作区无本地 Orca hook 干扰时命令真实执行并回显。
- **引擎**：升级至 0.2.38（`engine-0.2.38`，commit `6dcd56f`），五平台引擎从该标签重建，`engineAssets` 指向 `v0.2.88` 的 `.gz` 资产。
- 版本号升至 0.2.88。

## 0.2.87（修复内嵌控制台「端口设置」白屏/返回失败，补充访问诊断）

- **问题（issue #33 追加反馈）**：在 Magpie 内嵌控制台点击「端口设置」后页面空白/连接失败；在独立浏览器里打开控制台点它只会退回上一页。
- **根因**：Magpie 用 `sandbox="allow-scripts"` 的 iframe 承载插件页，`ui/console-page.js` 让 iframe 从 `wails.localhost/_magpie/plugin/<token>/console.html` 跳到 `127.0.0.1:3580`。在 Windows 上该 iframe 变成跨源 OOPIF 后，控制台里的 `history.back()` 返回 `wails.localhost` 插件页的请求不再经过 Wails 资源处理器，而是走网络并报 `ERR_CONNECTION_REFUSED`；独立浏览器中则只是回到之前页面/新标签页，并不是端口设置页。
- **修复**：控制台「端口设置」按钮移除 `history.back()`，改为页内 `<dialog>` 弹窗：显示当前控制端口（`127.0.0.1:<port>`），并说明在 Magpie → 插件选项或插件页的端口设置卡片中修改 `controlPort`；内嵌页与独立浏览器分别给出对应说明。弹窗支持关闭按钮、确认按钮与点击遮罩关闭。
- **Magpie web 代理访问**：`package.json` 的 `magpie.page` 新增 `service: {port: 3580, option: "controlPort"}`；`ui/console-page.js` 优先使用 Magpie 注入的 `magpie.service`（`magpie web` 通过 Magpie 自身的服务代理访问控制台，跨机器浏览器可用），桌面窗口仍回退 `127.0.0.1`。`control/ui.js` 的 API 请求支持 `/_magpie/plugin/<token>/_magpie/service/` 前缀；控制台 HTML 的 CSP 补充 `'self'`，由 Magpie 的 `servePageService` 重写到代理地址（沙箱内的显式回环来源保留）。
- **诊断**：
  - 控制台 `GET /` 记录一行 `console page requested (<User-Agent>)`（WebView2 为 `Edg/...`，浏览器为 `Chrome/...`），写入 Magpie `app.log`（带 `plugin: [cursor-bridge-control]` 前缀），用于判断内嵌 iframe 是否真正请求到控制服务；
  - 新增无需口令的 `GET /healthz`，返回 `{ok: true, port}`，便于确认控制服务可达。
- **测试**：补充端口设置弹窗/无 `history.back()` 断言、`magpie.service` 与代理路径断言、`/healthz` 与访问日志/CSP 断言、manifest `magpie.page.service` 断言；全量 402 项（348 通过、54 项 Windows 用例跳过、0 失败）。另本机以 Chrome 模拟 Magpie 沙箱页与 `/_magpie/service/` 反向代理验证：独立浏览器弹窗显示 `embeddedHidden: true`、内嵌代理页完整渲染并经代理调用 `/api/status` 等接口。
- **引擎**：保持 0.2.37 不变（`engineAssets` 继续指向 `v0.2.86` 的 `.gz` 资产，无需重新下载）。
- 版本号升至 0.2.87。

## 0.2.86（修复 Grok Build 3.34.23/3.35.4 卡在「正在重新连接…」，升级引擎 0.2.37）

- **修复（issue #32 / #33）**：Grok Build 3.34.23 / 3.35.4 在 HTTP/2 被禁用（控制台「请求协议」显示「HTTP/1.1 · 客户端设置」）时，会为 `AgentService/Run` 启用 `wss://api2.cursor.sh/agent/v1/run`（Agent WebSocket 传输）。桥接只实现 HTTP 传输，代理会把升级请求原样转发到 Cursor 官方，客户端拿不到本地 Magpie 模型响应，于是一直停在「正在重新连接…」。
- **引擎 0.2.37**：本地与上游 `BootstrapStatsig` 都会把 `nal_websocket_client`（原名与 djb2 哈希键）置为 `false`，客户端回到 HTTP/1.1 `BidiAppend/RunSSE` 或 HTTP/2 `AgentService/Run`；同时代理对 cursor 主机的 `/agent/v1/run` WebSocket 升级返回 `426 Upgrade Required`，客户端识别后记住改走 HTTP，覆盖客户端缓存旧 gate 的情况。
- **兼容范围**：Grok Build（Cursor）已实测范围扩展到 3.28.x–3.35.4（3.34.23 / 3.35.4 已适配）。
- **临时规避（已在 0.2.85 可操作）**：控制台「可编辑参数 → 运行与引擎 → 请求协议选择」选「HTTP/2」，重启引擎后完全退出并重开 Grok Build。

## 0.2.85（引擎体积优化与压缩分发、控制台概览整理，引擎 0.2.36）

- **引擎发布体积优化（引擎 0.2.36）**：引擎仓库根 `Cargo.toml` 新增 `[profile.release]`：`strip = "symbols"`、`lto = "thin"`、`codegen-units = 1`；保留 `panic = "unwind"` 与全部 8 种 tree-sitter 语法。五平台引擎体积（原始 → 新，括号内为 gzip 后下载大小）：
  - macOS arm64：51.1 → 33.7 MB（gzip 11.6 MB）
  - macOS x64：53.1 → 35.5 MB（gzip 12.5 MB）
  - Windows x64：86.3 → 36.0 MB（gzip 12.5 MB）
  - Linux x64：53.5 → 44.0 MB（gzip 14.6 MB）
  - Linux arm64：49.0 → 40.9 MB（gzip 14.4 MB）
- **统一加密后端为 ring**：`rcgen` 去掉 `aws_lc_rs` feature（使用默认 `ring`），本地代理 `RcgenAuthority` 与 rustls connector 改用 `rustls::crypto::ring::default_provider()`；vendored `hudsucker` 的 `tokio-rustls` 关闭默认 feature 并显式启用 `ring`，不再经默认值引入 `aws-lc-rs`；`aws-lc-rs` / `aws-lc-sys`（CMake 构建的 4.3 MB 静态库）与 `cmake`、`fs_extra` 等依赖从 `Cargo.lock` 移除。
- **本地 CA 兼容（无感知升级）**：ring 不提供 RSA 密钥生成，新建 CA 改为 ECDSA P-256；既有 RSA CA 私钥仍由 `KeyPair::from_pem` 正常加载并继续签发叶子证书，**已信任 CA 的用户升级后无需重新信任**。本机以 0.2.84 的旧 RSA 3072 CA 实测：新引擎 `--init-ca` 返回 `{"ca":"ready"}`、CA 文件与 SHA-256 不变，经代理 HTTPS 叶证书由旧 CA 正常签发；空目录新建 CA 为 ECDSA P-256。
- **引擎资产 gzip 压缩分发**：`integrity.json` 的资产名带 `.gz` 后缀（如 `cursor-magpie-bridge-0.2.36-darwin-arm64.gz`）；`ensureEngine` 下载后流式 gunzip 再按 `integrity.json` 的二进制 SHA-256 校验，缓存与 stage 布局保持未压缩二进制名，校验成功后清理临时压缩包；`upload-engine-assets.sh` 上传前以 gzip -9 压缩并显示「原始 → 压缩」大小；`CURSOR_BRIDGE_ENGINE_ASSET_DIR` 离线目录可放未压缩二进制（资产名去掉 `.gz` 或 `cursor-magpie-bridge` 均可识别）；旧 Release 的未压缩资产与旧版本插件不受影响。
- **无感知升级**：沿用 0.2.84 起的插件宿主自动初始化；升级只下载更小的 `.gz` 资产并 stage 新 release，旧 release 与引擎缓存由既有清理逻辑移除，`connection.json`、模型目录、CA 与设置保持不变。
- **控制台概览整理与引擎版本**：仍为原来的一整块卡片，块内用行首小标题分「运行状态 / 连接与模型 / 版本与环境」三组：组标题占每行第一列，字段区用 subgrid 继承同一套列轨道（8 列及更宽时每组一行、列宽等距；更窄时字段换行仍从字段列对齐，≤520px 改为单列）；新增「引擎版本」显示底层原生引擎版本（`overview.engine.version` 读取安装 release / 仓库 `integrity.json` 的 `engineVersion`）；「控制服务」精简为 `PID · N 分钟`（超过 1 小时显示小时/天，完整表述在悬停提示），「自动清理」与「安装时间」同为完整时间格式（失败原因与调用/会话数在悬停提示），所有字段保持单列等宽；代理/后端端口显示为 `127.0.0.1:端口`（完整 URL 在悬停提示），`release` 显示目录名（完整路径在悬停提示）。
- **测试**：桥接全量 400 项（375 通过、25 项 Windows 用例跳过、0 失败）；新增 gzip 资产下载解压/离线未压缩文件/损坏压缩包/解压后摘要不匹配（含成功路径无临时压缩包残留）5 项，以及概览 `engine.version` 接口断言、分组与引擎版本/端口展示断言。引擎 `cargo fmt --all -- --check`、严格 clippy 与 `cargo test -p cursor-server` 全部通过。
- **实测**：本机 macOS arm64 真机回归：0.2.84 / 引擎 0.2.35 直接 `bash setup.command` 升级至 0.2.85 / 引擎 0.2.36，新 release `0.2.85-TvWzm4`（旧 release 自动清理）；CA、connection、模型（8 个）不变；经代理 HTTPS 200 且叶证书签发者 `CN=Cursor BYOK Local CA`；`cursor-agent` 真实模型请求返回 `OK`（引擎日志 `Run ended outcome=Completed`）；控制台概览在宽屏 / 8 列（1400px）/ 窄屏下截图验证等宽列对齐、无截断。
- **引擎**：升级至 0.2.36（`engine-0.2.36`，commit `dda2cd8`），五平台引擎从该标签重建，`engineAssets` 指向 `v0.2.85` 的 `.gz` 资产。
- 版本号升至 0.2.85。

## 0.2.84（首次安装自动启动与无模型待机启动，引擎 0.2.35）

- **首次安装 / 升级自动启动**：插件宿主（`control/host.js`）启动控制服务时调用 `maybeAutoSetup`：缺少 `installation.json`、安装版本与当前插件不一致（覆盖 Magpie 市场更新只替换插件文件、不执行 `setup.command` 的情况）或 release 缺失时，自动执行 `setup.command` / `install.js setup` 完成初始化并启动后台，不再要求用户先点「启动」；已安装且版本一致时不打扰，用户手动「停止」后也不会被宿主重载自动拉起。进度写入 `auto-setup.json`，控制台显示「正在自动初始化…」或失败原因（附安装器最后一行输出）并可点「启动」重试；同版本运行中或已失败不会在宿主重载时重复触发，遗留的死亡 pid 记录会被新尝试接管。
- **无供应商模型待机启动（引擎 0.2.35）**：允许空模型目录与空选中模型。引擎 `catalogue()` 接受 `models: []`、`model: ""`；`replace_bridge_models` 允许空目录清空模型表；`set_bridge_default_model_hash` 接受 `Option<&str>`，空选择清除默认模型哈希；热更新时目录从空变为有模型或再次清空均自动生效，无需重启。插件 `lib/config.js` 的 `validate()` 相应放宽；`bridge.js` 在 Magpie 尚无可用供应商模型（`/v1/models` 为空）且 `connection.json` 缺失或仅为部分文件时合成 standby 连接（网关取 Magpie `gateway.json`，回退 `127.0.0.1:3425/v1`，Key 为固定 agent key `magpie-cursor-bridge`）；`supervisor` 在空目录下仍启动原生引擎并挂好代理，发布 `standby`（等待模型）状态，模型连接后热切换到 `connected` 同一引擎 PID，显式断开（`enabled: false` 或仍有模型时移除连接）仍停止引擎并还原代理；服务端 / CLI 对无模型场景的校验同步放宽。
- **控制台与自检**：新增「等待模型」状态与琥珀色状态点；「连接模型」卡片文案改为说明引擎已就绪、连接后模型自动同步；自动初始化进行中/失败通过提示条显示，成功或安装完成后自动清除；分层自检接受 `standby` 并在无连接待机时用固定 agent key 检查网关、跳过模型请求。
- **测试**：新增自动初始化（首次、版本升级、失败不重试、输出行提取、并发保护、死亡 pid 接管）6 项、连接解析与配置 3 项、监督器 standby→connected 热切换 2 项、自检待机 1 项；全量 395 项（370 通过、25 项 Windows 用例跳过、0 失败）。引擎新增空目录待机、空选择保留目录、非空选择越界拒绝、默认哈希设置/清除与空目录替换用例，`cargo test -p cursor-server` 与严格 clippy 通过。
- **实测**：引擎空目录启动 `ready models=0` → 写入模型 `catalogue models=2` → 清空 `catalogue models=0`；隔离环境监督器端到端验证 standby→connected（同一引擎 PID、effective 自动更新）→ 显式断开（引擎退出）→ 重连；真机由插件宿主自动触发初始化并成功安装 0.2.84、后台服务与引擎正常运行。
- **引擎**：升级至 0.2.35，五平台引擎从 `engine-0.2.35` 重建，`engineAssets` 指向 `v0.2.84`。
- 版本号升至 0.2.84。

## 0.2.83（Windows 非默认安装目录 Grok Build 版本检测修复）

- **现象**（issue #31，Windows）：Grok Build 安装在非 C 盘或其他自定义目录时，控制台概览的「Grok Build」显示「未检测到」；同一安装的模型与代理功能不受影响。
- **根因**：`lib/platform.js` 的 `cursorVersionFor()` 在 win32 只探测 `ProgramFiles` / `ProgramFiles(x86)` / `%LOCALAPPDATA%\Programs` 下的 `cursor`、`Cursor`、`Grok Build` 固定目录（macOS 为 `/Applications/Cursor.app`，Linux 为 `/usr/share/cursor`、`/opt/cursor`，均为固定路径），非默认目录读不到 `resources/app/package.json`，版本为 `null`，`cursorCompatibility(null)` 返回 unknown，控制台因此显示「未检测到」并提示确认安装在默认位置。
- **修复**：概览版本改走 `lib/windows-launch.js` 的 `grokBuildVersionFor()`：先按原固定路径快速探测；Windows 未找到时复用启动入口的安装发现（卸载注册表 `DisplayIcon` / `InstallLocation`、开始菜单快捷方式、桥接启动入口清单 `windows-launch.json` 记录的 `target`），从发现的 `Cursor.exe` / `Grok Build.exe` / `grok-build.exe` 所在目录读取版本。发现扫描会启动 PowerShell，结果（含未找到）缓存 60 秒，控制台轮询不会重复扫描；注册表与已知路径探测补齐 `grok-build.exe` 命名，Windows 启动入口安装发现也可回退到清单记录的安装位置；未检测到版本的兼容提示文案同步更新。
- **测试**：新增 6 项用例：非默认盘符注册表路径解析、开始菜单快捷方式指向非默认目录、默认路径优先且非 Windows 不扫描、回退发现与缓存 TTL/异常降级、启动入口清单回退读取版本、Windows 真实开始菜单枚举读取非默认版本；全量 383 项（Windows 328 通过、55 项按平台跳过、0 失败）。
- 版本号升至 0.2.83（未改引擎，`engineAssets` 继续指向 `v0.2.82` 的引擎 0.2.34 资产）。

## 0.2.82（子代理跨模型继承推理强度，引擎 0.2.34）

- **引擎 0.2.34（修复子代理指定不同模型时没有推理强度）**：父代理 Opus（1M Max Fast）并将 Explore/Task 子代理模型设为 Sonnet（1M Max Fast）时，子代理请求 `group/sonnet` 的 `reasoning_effort` 为空、`fast=0`，Magpie 请求日志没有「推理强度」行。原因是 0.2.33 只在子代理与父代理同模型时继承父参数，跨模型时没有参数来源。
- **修复（引擎）**：父请求的 `subagent_model_overrides`（Cursor Task Models 设置，例如 `explore → Sonnet × 1M × max × fast`）随请求模型快照一起保存；子代理请求编译时按自身模型 id 匹配当前请求 / 父请求的 override，应用其 effort、fast 与上下文档位（`inherited="subagent_model"` / `"parent_subagent_model"`），无匹配时再回退到同模型父继承（`"parent"`）。`resolved run model` 日志新增 `overrides` 字段，便于核对 Task Models 设置是否随请求下发。
- **真机回归**（Grok Build 3.34 Multitask 会话，父 Opus 1M Max Fast，Explore Subagent Model = Sonnet 1M Max Fast）：两个并行子代理请求均为 `group/sonnet`、`reasoning_effort=max`、`fast=1`、`context=1m`；各自执行 Shell（`sonnet-a-ok` / `sonnet-b-ok`）→ 完成 → Task 结果回父会话 → 父代理汇总成功；Magpie routing 日志全部 `effort=max`。
- **验证**：引擎单元/集成测试与严格 clippy 全部通过（新增跨模型 override、override 无 effort 忽略、同模型父继承回退用例）；五平台引擎（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64 / linux-arm64）从 `engine-0.2.34` 构建；插件测试 377 项（354 通过，23 项 Windows 用例跳过）。
- **引擎**：升级至 0.2.34，`engineAssets` 指向 `v0.2.82`。
- 版本号升至 0.2.82。

## 0.2.81（控制台请求协议读取防老化）

- **修复（控制台请求协议偶发误报 HTTP/1.1）**：`daemon.log` 长时间运行后增长到超过尾部读取窗口，`daemonNetworkFor` 因尾部 256KB 内找不到 `started with [` 而回退到 64KB 头部，命中了历史切换时留下的 `http1.1` 启动记录；`cursorNetworkFor` 在 daemon 与结构化日志冲突时优先 daemon，控制台因此显示「HTTP/1.1 · 客户端设置」，而 Grok Build 设置仍为 HTTP/2、请求也正常（引擎日志持续 `routing HTTP/2 Cursor Run`）。本机实测：`daemon.log` 头部两条旧启动记录均为 `http1.1`，最新 HTTP/2 启动记录随日志增长滑出 256KB 窗口后即可复现。
- **修复（读取逻辑统一）**：`lib/cursor-network.js` 新增 `findLastLine()`，从文件末尾按 256KB 分块反向扫描、跨块拼接残行，命中第一条（最新）记录即停；扫描上限 4MB，窗口内找不到返回 `null`，不再回退到文件头部旧记录。`structuredNetworkFor`（结构化日志 `Transports rebuilt`）、`daemonNetworkFor`（daemon 启动行）、legacy 网络日志三处读取统一使用该函数；`observed transportMode` 仅取最新尾部窗口作辅助提示。`lib/cursor-agent.js` 的 `daemonLogCompatibility()` 改用导出的 `latestDaemonCompatibility()`，控制台显示与 `reconcileDaemonProtocol()` 协议重载判定同源，避免日志增长后两边读到不同旧记录。
- **验证**：新增 3 个协议检测回归用例（结构化日志最新记录滑出 tail、daemon 最新启动行滑出 tail、启动行跨 256KB 块边界）与 1 个 reconcile 用例；插件测试 377 项（354 通过，23 项 Windows 用例跳过）。用本机真实日志副本追加 600KB 模拟增长：修复前输出「HTTP/1.1 · 客户端设置」（与截图一致），修复后输出「HTTP/2」。
- 版本号升至 0.2.81（未改引擎，`engineAssets` 继续指向 `v0.2.80` 的引擎 0.2.33 资产）。

## 0.2.80（Task 子代理继承父代理推理强度与 Fast，引擎 0.2.33）

- **引擎 0.2.33（修复子代理没有推理强度）**：Grok Build 的 Task / Multitask 子代理请求此前 `reasoning_effort` 为空、`fast=0`，父代理则是 `max` / `fast=1`。原因是 Cursor 客户端解析 Task `model` 参数后只把裸父模型 id 传给子代理 run，`requested_model` 不带父代理选中的 `context` / `reasoning` / `fast`；桥接 Anthropic 模型配置显式 `anthropic_thinking_effort: none`，不补默认思考档位，发往上游的 `/v1/messages` 没有 `output_config.effort`，Magpie 请求日志也就没有「推理强度」行。
- **修复（引擎）**：会话注册表按请求 ID 保留解析后的模型选择（最近 256 条快照）；子代理请求带 `x-parent-request-id` 父请求头且自身未携带 reasoning 参数时，若与父请求是同一模型，继承父请求的 reasoning effort、fast 标志与上下文档位（不同模型不继承）。曾尝试把 Task `model` 注入为目录变体字符串 `hash[context=…,reasoning=…,fast=…]`，真机实测会被 Cursor 原样发往官方上游并报 `ERROR_BAD_MODEL_NAME`，因此保持注入裸模型 id。
- **可观测性**：新增 INFO 日志 `resolved run model`（model_id / effort / fast / context / subagent / inherited）。
- **真机回归**（本机 Grok Build 3.34，Opus 1M Max Fast）：
  - 同步子代理（`run_in_background=false`）：父请求 max/fast → 子代理请求 `subagent=true inherited=true`、effort=max、fast=1 → 执行 Shell `echo subagent-work-ok` → 子代理 `Run ended Completed` → Task 结果（含 Subagent ID 与输出）提交进父会话 → 父代理第二轮请求（max/fast）汇总回复成功。
  - 异步后台子代理（`run_in_background=true`）：父请求启动 Task 后结束本轮 → 子代理同样继承 max/fast 并执行 Shell 命令 → 完成后桥接 `background completion delivered to parent` / `waking parent for background completion` → 父代理被唤醒并汇报子代理结果；客户端随后重发的完成通知被去重并在自身 stream 正常结束，无重试循环。
  - 验证后已把本机子代理模式恢复为用户原设置 `sync`。
- **验证**：引擎单元与集成测试全部通过、严格 clippy 无警告；五平台引擎（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64 / linux-arm64）从 `engine-0.2.33` 构建；插件测试 373 项（350 通过，23 项 Windows 用例跳过）。
- **引擎**：升级至 0.2.33，`engineAssets` 指向 `v0.2.80`。
- 版本号升至 0.2.80。

## 0.2.79（控制台模型顺序与未连接标注，引擎 0.2.32）

- **引擎 0.2.32（控制台模型顺序完全生效）**：此前引擎解析 `effective.json` 时按 `m.id != c.model` 把当前选中模型强制排到目录第 0 位，控制台 `modelOrder` 调整的顺序在 Grok Build 列表里总被选中模型抢占第一。现在 `catalogue()` 保留控制台应用 `modelOrder` 后的顺序；选中模型改由 `service_settings.bridge_default_model_hash` 单独记录，`GetDefaultModel` / `GetDefaultModelForCli` 优先返回该模型（哈希缺失或失效时回退第一行），保持新会话默认模型行为不变；引擎每 2 秒热更新连接文件时同时更新默认模型哈希与目录。
- **控制台（模型顺序与未连接标注）**：「模型显示名」表格按 `modelOrder` 排序渲染（未列出的按 Magpie 目录顺序跟随，规则与引擎一致），修复刷新页面后行顺序回到目录原序、以及「保存全部」可能把自定义顺序覆盖回目录序的问题。`/api/agent/models` 新增 `connected` 列表（用连接 key 请求网关，与 supervisor 同源；无连接时为 `null`），不在连接目录中的模型在名称旁标注琥珀色「未连接」徽标（悬停提示不会出现在 Grok Build 菜单），顶部统计显示未连接数量，说明文案同步更新。
- **控制台说明**：模型显示名卡片的长说明收敛为一行简短提示（拖动排序、勾选菜单、请求格式与未连接标注），完整规则（排序即时保存、未连接模型来源、请求格式重算模型 ID、Cursor 自带 Settings → Models 开关独立、选中模型作为默认模型）收进标题旁的 `?` 悬浮/点击提示，保持控制台干净整洁。
- **说明**：Grok Build 自带 Settings → Models 的开关是 Cursor 本地状态（`modelOverrideDisabled`），独立于控制台「菜单」勾选（`modelHidden`）；关闭的模型会被 Cursor 排到列表末尾且不进模型选择器，与桥接顺序无关。
- **验证**：引擎 210 项单测与集成测试通过（新增顺序保留、默认模型哈希优先与回退用例），严格 clippy 无警告；插件 373 项测试（350 通过，23 项 Windows 用例跳过）；本机升级 0.2.79 + 引擎 0.2.32 实测 `AvailableModels` 返回顺序为 Sonnet→Opus→Fable→Haiku→MiniMax-M4→DeepSeek-V4.1-Flash→GPT-6.2 Sol→GPT-6.3 Astra，`GetDefaultModel` / `GetDefaultModelForCli` 仍返回当前选中的 Opus 哈希。
- **引擎**：升级至 0.2.32，`engineAssets` 指向 `v0.2.79`。
- 版本号升至 0.2.79。

## 0.2.78（请求协议切换动态自适应，无需手动重启）

- **控制台切换动态生效**：在「请求协议选择」切换档位后，桥接写入 Cursor `disableHttp2` / `disableHttp1SSE` 两键；Grok Build 扩展宿主会热切换传输（结构化日志 `trigger: protocol_settings`）。3.34+ 的 `grok-agents` daemon 只在启动时读取协议，桥接会根据设置文件与 daemon 启动日志自动重载它（`SIGTERM` 后 Grok Build 约 2 秒内以新协议重新拉起），全程无需重启 Grok Build。加入约 2.5 秒冷静期等待扩展宿主感知设置变化，并避免对同一 PID 重复发送信号。
- **Grok Build 内切换自动采纳**：在 Cursor 设置页（HTTP Compatibility Mode）切换协议时，桥接不再因协议键外部改动而暂停，而是采纳用户选择、更新 journal 恢复基线并同步 `bridge-settings.json` 与控制台下拉；控制台轮询会动态更新协议选择，不覆盖用户未保存的选择。断开连接时保留用户在 Grok Build 内做过的新选择。
- **引擎不再因协议切换重启**：引擎固定以跟随客户端模式启动（`CURSOR_BRIDGE_HTTP_PROTOCOL=auto`），显式档位由 Cursor 设置键与重载后的 daemon 执行；切换协议只更新代理设置，引擎 PID 保持不变，进行中的对话不受引擎重启影响。
- **控制台文案**：请求协议说明、提示与不一致告警改为自动切换说明，移除「完全退出并重启 Grok Build」的手动步骤。
- **验证**：插件测试 349 项通过（新增外部协议采纳、协议推断、daemon 延迟重载/冷却/信号去重、Windows 命令行回退与不重启引擎用例）；本机真机实测控制台 auto↔http2↔http1.1↔http1.0 与 Grok Build 设置页 HTTP/1.1→HTTP/2 切换，均在 Cursor 不重启、引擎 PID 不变的情况下完成 daemon 自动重载，且三种协议真实对话分别返回成功（HTTP/2 走 `local_app::agent_stream`、HTTP/1.1 走 BidiAppend/SSE、HTTP/1.0 走 RunPoll）。
- **引擎**：不变（0.2.31），`engineAssets` 继续指向 `v0.2.77` 的资产。
- 版本号升至 0.2.78。

## 0.2.77（请求协议选择与 HTTP/1.0 / HTTP/1.1 / HTTP/2 全兼容）

- **修复（控制台「请求协议」显示未检测到）**：旧检测只查找 `Cursor Agent Host Network*.log`，Cursor 3.34.19 已改为写入 `Cursor Structured Logs.log` 的结构化 JSON（`Transports rebuilt` 的 `mode` / `http1Reason`）与 `grok-agents` daemon 日志。现在优先解析结构化日志，其次 daemon 日志的 `--http-compatibility`，最后回退旧网络日志；控制台显示实际协议、原因、数据来源与「控制台请求协议选择」。
- **新增（请求协议选择）**：控制台「可编辑参数 → 运行与引擎」新增「请求协议选择」下拉，默认「自动（跟随 Grok Build 默认，不改写设置）」，可选 HTTP/1.1（SSE，兜底）/ HTTP/1.0（轮询）/ HTTP/2。显式档位按同一对 Cursor 设置写入 `cursor.general.disableHttp2` / `disableHttp1SSE`（新旧客户端共用）；「自动」不改写两键、释放旧桥接写入的键，并让引擎 `GetServerConfig` 跟随客户端默认（3.34.19 实测为 HTTP/2），协商失败时客户端仍回退 HTTP/1.1 SSE。切换会重启引擎，并提示完全退出重启 Grok Build。
- **引擎 0.2.31（三协议与新旧版本）**：
  - HTTP/1.0：实现 `AgentService/RunPoll` 本地长轮询（`BidiPollResponse` 十六进制数据、跨 poll 连续 `seqno`、`eof`），上游 run 保持转发；
  - HTTP/2：实现 `AgentService/Run` Connect 双向流本地接管（增量拆帧、gzip 压缩帧解压、首帧模型判定本地/上游，官方模型保留原始前缀透传）；内置 `hudsucker` 补丁保留上游 HTTP/2，不再强行降级 HTTP/1.1；
  - Agent Review：新增 `StreamBugBotAgentic`（h2 bidi）与 `StreamBugBotAgenticPoll` 本地入口；
  - `GetServerConfig` 随 `CURSOR_BRIDGE_HTTP_PROTOCOL` 决定是否解除 `FORCE_ALL_DISABLED`：`auto` / `http2` 解除，`http1.1` / `http1.0` 及未设置时保持强制 HTTP/1.1 兜底。
- **兼容性**：旧版客户端（≤3.33）沿用 `disableHttp2`，HTTP/1.0 档位会自动回退 HTTP/1.1 SSE；3.34+ 由扩展换算 `--http-compatibility`。原有 HTTP/1.1 SSE 路径与 issue #26/#28 修复保持不变。
- **验证**：引擎全量测试通过（新增 Connect 拆帧/解压、h2 Run 本地与上游、RunPoll 本地/上游端到端、Agent Review 轮询与 GetServerConfig 档位用例）；插件全量测试通过（新增协议检测、设置映射、控制台校验与 supervisor 重启用例）；本机真机实测覆盖自动、HTTP/1.1、HTTP/1.0（轮询）、HTTP/2（双向流）与协议检测显示。
- **引擎**：升级至 0.2.31，`engineAssets` 指向 `v0.2.77`。
- 版本号升至 0.2.77。

## 0.2.76（Agent Review 上下文修复、预算档位与自定义提示词）

- **修复（上下文去重过激）**：0.2.75 实机 review 中，247 个上下文文件因「diff 已完整包含」被全部跳过，输入只剩 8.7K 的 hunk，模型随即请求 `read`。diff 实际只含 hunk 行，未改动的上下文仍然重要。引擎 0.2.29 取消整份去重，上下文统一按 hunk 行号 ±20 行切片，并限制在输入预算的 40% 内；实测输入约 30–50K，仍远低于旧版 169K。
- **新增（上下文预算档位）**：「可编辑参数 → 接管与集成」新增「Agent Review 上下文预算」：省（约 50K）/ 标准（约 100K）/ 深入（约 200K），引擎仍按模型窗口自动收敛；保存后引擎自动重启生效。
- **新增（自定义提示词，引擎 0.2.30）**：控制台新增「Agent Review 提示词」编辑框，默认显示引擎内置提示词；保存自定义文本后生效，点「恢复默认提示词」还原内置文本。官方模式忽略该设置；引擎侧限制 32K 字符、控制台限制 16K。
- **排序**：上下文文件按「被 diff 引用优先、改动量降序」填充，避免少量大改被大量小文件淹没。
- **验证**：引擎 203 项单测与严格 clippy 通过；插件 331 项测试通过；本机实测输入 47.9K token、diff 全量纳入、review 发现 1 个问题。
- **引擎**：升级至 0.2.30，`engineAssets` 指向 `v0.2.76`。
- 版本号升至 0.2.76。

## 0.2.75（Agent Review 上下文降占与裁剪）

- **问题**：启用 Magpie 模式后，单次 Agent Review 的上下文占用达到 169K/200K token、缓存命中 0%（issue #26 用户反馈）。根因是引擎输入预算写死 `600K` 字符且不感知模型窗口，每次必然吃满；同时 diff 从文件头硬切、context 文件全量附带，多轮之间也没有利用前缀缓存。
- **预算（引擎 0.2.28）**：输入改为模型窗口感知的 token 预算，默认 100K；按「窗口 − 输出预留 − 工具预留」收敛，小窗口同步缩小预留，不再生成空 review；下发 provider 的 `max_tokens` 与预算使用同一个输出预留，避免 input + output 超窗。
- **裁剪**：diff 按改动行数降序，并为 context 预留 25% 预算；跳过 lock 文件、生成代码、vendored 与构建目录（含仓库根目录）；context 只保留 diff 引用的源码，diff 已完整包含的不再重复；被引用文件按 diff hunk 行号 ±40 行切片（纯删除 hunk 用旧行号锚点），替代头部字节硬切。
- **缓存**：Anthropic 请求同时标记首条 user（稳定的 review 前缀）与最新 user，多轮 review 的第二轮可复用首轮前缀；此前只标记最新消息，大前缀无法命中。
- **工具降级**：客户端拒绝执行 read/grep/ls 后记忆 1 小时，后续 review 首轮直接要求最终结论；仍保留一次纠正机会，避免模型不配合时返回空报告。工具结果单条上限 24K 字符、整轮累计 48K 字符。
- **可观测性**：新增 `bugbot review input rendered` 日志，记录估算 token 与 diff/context 的保留、过滤、截断、去重数量，便于按真实仓库校准预算。
- **验证**：引擎 200 项单测与 3 项 Agent Review 集成测试通过，严格 clippy 无警告。
- **引擎**：升级至 0.2.28，五平台重建，`engineAssets` 指向 `v0.2.75`。
- 版本号升至 0.2.75。

## 0.2.74（修复 Read 图片工具卡片裂图）

- **问题**：Agent 通过 `Read` 读取本地图片/截图后，模型能看到图并作答，但 Grok Build 聊天窗口里的工具卡片显示裂图（issue #28）。根因是引擎只把图片写入本地 `bridge.db`，随后把工具结果改写成引用式 `DataBlobId`，却从未通过 `SetBlobArgs` 同步给客户端；渲染时 `getSessionBlobs` 查不到 Blob，重试后回退 `mg-media://` fetch 触发 CSP/CORS 拦截。
- **修复（引擎 0.2.27）**：Read 图片 Blob 先经 `BlobSynchronizer::persist` 同步给客户端，成功后才改写为 `DataBlobId`；同步失败保留内联图片字节并记录 warn，不再让裂图升级为整轮 Run 失败。checkpoint Step 同步补充 `BlobEdge`，防止 `clear_statistics` 误回收仍被 Turn 引用的图片。
- **可观测性**：同步成功记录 `synchronized Read-tool image Blob to Cursor`（路径、字节数、BlobID）。
- **验证**：引擎新增 `read_image_blob_sync` 集成测试 3 条（同步 + 父边、客户端拒绝同步时降级、同一图片重复读取只同步一次）；Grok Build 3.34.19 实机对照，修复前客户端只有 BlobID 引用，修复后同步成功且卡片可渲染。
- **引擎**：升级至 0.2.27，五平台重建，`engineAssets` 指向 `v0.2.74`。
- 版本号升至 0.2.74。

## 0.2.73（Remote-SSH 窗口的 Agent 经本机 Magpie 推理）

- **Remote-SSH 本机路由（PR #27，感谢 @blacker521）**：桥接连接后把缺省或为 `auto` 的 `cursorAgentHost.remoteInferenceRoute` 临时设为 `always`，远端 Agent Host 通过编辑器已有连接把 AgentService 请求交回本机，再由本机代理转给 Magpie；文件操作与终端命令仍在远程工作区执行，无需在服务器安装 Magpie 或做反向端口转发。
- **覆盖范围**：默认档案与已关联 SSH 工作区的命名档案分别处理；`workbench.settings.applyToAllProfiles` 共享设置时沿用默认档案；显式 `never` / `always` 不覆盖；连接期间改成其他值或删除会保留。该键仅在 Agent Host 启动时读取，远程窗口需执行一次 `Developer: Reload Window`。
- **评审修复**：命名档案的 `settings.json` 不可写时改为跳过并在日志提示，不再抛错暂停整个桥接（重连后重试）；拒绝 `__proto__` 作为档案 id，journal 查询改用 `Object.hasOwn`，避免原型键导致恢复记录丢失。
- **兼容范围**：Grok Build（Cursor）已实测范围扩展到 3.28.x–3.34.19（3.34.19 已验证）。
- **边界**：Private Inference 环境忽略 `always`；独立 Agents Window 与远程 CLI 不适用；Cursor 说明该键同时作用于 WSL 与容器，本次仅实机验证 Remote-SSH。
- **引擎**：不变（0.2.26），`engineAssets` 继续指向 `v0.2.72` 的资产。
- **测试**：新增 Remote-SSH 路由 9 个用例（逐字恢复、共享设置、新关联档案、端口变化、升级接管、手动覆盖、不可写降级、保留键）；全量 `node --test` 通过。
- 版本号升至 0.2.73。

## 0.2.72（Agent Review 支持 Magpie 模型）

- **控制台新增「Agent Review 模型」**：可在「官方模型（官方计费）」与「Magpie 模型（本地 review）」之间切换，并为后者全局指定一个 Magpie 模型；保存后引擎自动重启生效。
- **本地 review（引擎 0.2.26）**：桥接引擎本地服务 `StreamBugBotAgenticSSE`，读取 diff 与上下文文件，调用所选 Magpie 模型并返回问题列表；输入按 600K 字符预算裁剪，避免超出模型上下文。
- **多轮工具协议**：支持 read/grep/ls 的 exec 往返与多轮迭代；当前 Cursor 客户端只回心跳、不执行本地工具时，15 秒后降级为直接输出结论（约 30 秒完成），不再多轮空等。
- **边界**：官方模式保持原有行为（官方模型与计费）；Magpie 模式在无工具执行时结论基于 diff 与上下文，深度可能弱于官方 bugbot。
- **引擎**：升级至 0.2.26，五平台重建，`engineAssets` 指向 `v0.2.72`。
- 版本号升至 0.2.72。

## 0.2.71（修复 Agent Review 一直 Reviewing）

- **问题**：使用桥接时点「Agent Review」，界面一直停在 `Reviewing your changes...`（issue #26）。根因是 Cursor 的 bugbot 通过 `BidiAppend` 上传 `StreamBugBotAgenticClientMessage`，引擎按 Run 会话的 `AgentClientMessage` 解码失败后返回 400，配对的下行 SSE 永远等不到 start。
- **修复（引擎 0.2.25）**：无法解码为 `AgentClientMessage` 的 `BidiAppend` 原样转发 Cursor 上游，并把该 `request_id` 标记为 upstream 路由，同一会话后续消息（KV / exec 结果）不再被误判为本地 Run；空载荷或非法编码的请求仍按本地 400 处理。
- **边界**：Agent Review 使用 Cursor 官方模型（默认 `claude-sonnet-5-thinking-high`）与官方计费，Magpie 不参与；没有官方权益的账号会收到上游的明确错误，不再无限等待。
- **引擎**：升级至 0.2.25，五平台重建，`engineAssets` 指向 `v0.2.71`。
- **测试**：引擎新增 `tests/agent_review.rs`（bugbot 载荷转发上游、可解码消息不泄漏上游、bugbot 载荷不能解码为 `AgentClientMessage`）；`cargo clippy -D warnings` 与全量测试通过。
- 版本号升至 0.2.71。

## 0.2.70（一键升级改为后台安装，修复 Release 说明链接）

- **一键升级不再被宿主切换打断**：控制台的升级请求只负责 `git fetch/merge`，随后启动 detached 安装 worker（`control/update-worker.js`）；`setup` 在独立进程里继续执行，不再随 Magpie 插件宿主一起被结束。控制台通过 `GET /api/update/state` 轮询 `update.json` 与 `update.exit`，连接中断时显示「升级进行中」而不是 `Load failed`。
- **跨页面恢复**：升级进行中刷新或重开控制台，会读取状态文件并继续显示进度；完成后自动重载。失败会回显退出码与日志尾行。
- **并发保护**：升级运行期间再次点升级，或执行启动/停止/重启，会收到 409「正在升级，请稍候」；状态文件是跨宿主/跨页面的权威锁。
- **查看 Release 说明**：Magpie WebView 阻止 `target="_blank"`，链接改为调用 `/api/open` 由宿主 OS 打开；服务端只允许打开本仓库的 Release 地址。
- **过渡说明**：从 0.2.69 升到 0.2.70 仍由旧版控制台发起，旧路径仍可能中断；本次建议在终端执行 `bash setup.command`，之后的升级使用新的后台路径。
- **引擎**：不变（0.2.24），`engineAssets` 继续指向 `v0.2.69` 的资产，无需重复上传。
- **测试**：新增更新状态解析（running/done/failed/worker 死亡）与 worker 退出码用例；全量 `node --test` 通过。
- 版本号升至 0.2.70。

## 0.2.69（原生引擎改为按平台下载，仓库不再提交二进制）

- **背景**：五平台引擎二进制此前随仓库提交，每个重建引擎的版本会给仓库增加约 265.8 MiB；历史 bin blob 已占全部历史对象的 99%，插件通过 GitHub 安装时也会检出全部平台二进制。
- **分发改造**：`bin/` 不再入库（`.gitignore` 忽略，本地构建仍输出到该目录）。`integrity.json` 新增 `engineAssets`，按平台记录引擎所在的 Release 与资产名；安装时从 GitHub Release 下载当前平台引擎，用 `platforms[key]` 的 SHA-256 与 `engineVersion` 的 `--version` 双重校验。
- **安装器**：新增 `lib/engine-assets.js`；`verifyPackageFiles()` 先校验源码载荷，`ensureEngine()` 依次尝试 `CURSOR_BRIDGE_ENGINE_ASSET_DIR`、源码 `bin/`、`engine-cache/`、Release 资产；下载优先 curl（代理/重定向/重试），失败回退 fetch；校验通过后原子写入缓存，激活成功后清理旧缓存。下载发生在停止旧服务之前，失败不会中断现有桥接。
- **构建/发布**：四个 `build-native*.sh` 在重建引擎时写入对应平台的 `engineAssets`；新增 `scripts/upload-engine-assets.sh`，创建 Release 后按计划上传资产（支持 `DRY_RUN=1` 干跑），同名资产先删后传。
- **兼容**：引擎版本仍为 0.2.24，协议、数据库、CA 与设置不变；旧版本升级会复用现有 CA 与数据，只需一次约 50–80 MB 的引擎下载。`magpie plugin update` 不执行 setup，升级后仍需点控制台「启动」或重跑 `setup.command`。
- **测试**：安装器测试改为自造小引擎 fixture，不依赖仓库内二进制；新增资产命名/URL、离线目录、下载缓存、哈希不匹配、缓存清理用例；全量 `node --test` 通过。
- 版本号升至 0.2.69。

## 0.2.68（控制台新增「强制重置」兜底启动）

- **背景**：用户反馈从 0.2.37 升级到 0.2.67 后桥接无法启动：控制台显示「后台服务未加载 / 后台监视器未运行 / 原生引擎启动失败」，顶部提示 `invalid settings JSONC`，版本仍停留在 0.2.37。该错误来自 `lib/settings.js` 的 `document()`——Cursor 的 `settings.json` 在升级瞬间不是合法 JSONC（BOM、空文件或语法错误）时抛出；而安装脚本 `activate()` 在 `launchctl bootout` 之后裸调用 `restoreProxy()`，一旦抛错，安装会停在「旧服务已卸载、新 plist 尚未写入」的半途，后台服务自然无法启动。
- **根因修复（安装器容错）**：`activate()` 在停止旧服务后调用 `restoreProxy()` 不再是裸调用——还原失败只输出警告，继续写入新的 plist / unit 并启动；supervisor 启动后会重试还原。控制台「停止」动作同样容错：`settings.json` 损坏时仍记录 stopped 状态，并在输出中提示修复语法。这样普通「启动 / 重启 / 升级」不会再停在「旧服务已停、新服务未装」的半途。
- **新增「强制重置」按钮**：控制台动作栏新增「强制重置」（弹窗二次确认），用于常规「重启」无法恢复的场景：停止后台服务 → 扫描并结束所有来自本桥接 release 目录的残留 supervisor / 原生引擎进程（pid 文件丢失也能清理，且不会误杀 Magpie 宿主或控制服务）→ 将 `status.json`、`effective.json`、`agent-env`、`settings-journal.json`、`supervisor.lock` 备份到 `backups/reset-<时间戳>/` → 尽力还原 Cursor 代理设置（`settings.json` 损坏时只提示、不阻塞启动）→ 删除运行态文件 → 重新执行安装并启动。模型连接（`connection.json`）、可编辑参数（`bridge-settings.json`）、数据库与日志均保留。
- **服务端**：`POST /api/action` 新增 `reset` 动作，复用 `stopBridge`、`restoreProxy` 与 `runSetup`；残留进程扫描在 Windows 上通过 `powershell.exe` / `powershell` / `pwsh` 依次查找（旧版只认 `powershell`），源码目录只匹配本仓库的 `bridge.js supervise`，避免误杀同机其他副本。
- **测试**：新增残留进程匹配、重置备份与代理还原、坏 settings 仍能启动、按钮与确认弹窗绑定四组用例；全量通过。
- 引擎不变（`engineVersion` 0.2.24）。
- 版本号升至 0.2.68。

## 0.2.67（修复 Anthropic 请求格式默认开启最高档思考）

- **现象**：用户在控制台把某个模型的请求格式设为 Anthropic 后，Grok Build（Cursor）的 Agent 会读取大量文件、探索范围明显变大，与「AI Agent 会读好多没用的东西」的反馈一致。
- **根因**：引擎 `catalogue()` 对 Anthropic 类型没有写思考配置，`normalize_model_input` 按桌面应用的历史默认补成 `xhigh`，随后 `configure()` 置 `reasoning.enabled = true`。于是仅切换请求格式，每个请求都会带上 `thinking: {type: "adaptive", display: "summarized"}` 与 `output_config.effort: "xhigh"`；高 effort 会增加探索性工具调用（更多 read / grep）。OpenAI Chat / Responses 没有该默认，因此只在 Anthropic 格式出现。
- **修复（引擎 0.2.24）**：`catalogue()` 对 `endpoint: "anthropic"` 显式写入 `anthropic_thinking_effort: "none"`；`normalize_model_input` 识别 `none` 并归一为未设置；Cursor 请求显式携带的 effort / thinking 仍然优先透传。桌面应用的 `xhigh` 默认保持不变。
- **升级提示**：升级后必须重启桥接（控制台「重启」）以加载新引擎；随后到 Grok Build（Cursor）模型菜单刷新列表，并在新会话中重新选择模型，否则可能出现 `Unknown model ID`。
- **引擎**：五平台重建至 0.2.24（macOS arm64/x64、Windows x64、Linux x64/arm64），`integrity.json` 摘要更新。
- **测试**：引擎新增四组回归用例；插件全量 `node --test` 通过。
- 版本号升至 0.2.67。

## 0.2.66（修复系统代理劫走本机 Magpie 请求导致的 502）

- **现象**：开启系统代理（Clash/mihomo 等）且 `NO_PROXY` 不含 loopback 时，选择任何 Magpie 模型提问必然失败：`llm_calls` 记录 49–63 ms 的 `error / 502`（空响应体），Magpie 的 `usage.jsonl` 没有任何对应记录；`RUST_LOG=debug` 可见 `proxy(...) intercepts 'http://127.0.0.1:3425/'`。
- **根因**：桥接引擎是 Rust 进程，`reqwest` 默认读取系统代理，且没有浏览器的隐式 loopback 例外。supervisor 把 `process.env` 透传给引擎时没有像 Cursor/Grok 启动器那样注入 `NO_PROXY`，发往本机 Magpie 网关（`http://127.0.0.1:3425`）的请求被交给代理，代理转给远端节点后因无法回连用户本机而返回空 body 502。引擎内的 `LOCAL_NO_PROXY` 此前只在自定义代理模式生效，system 模式遗漏。
- **修复**：`spawnEngine` 为引擎子进程显式注入 `NO_PROXY`（`127.0.0.1,localhost,::1`），与 `cursor-agent` 环境钩子、Windows 启动入口的既有做法保持一致；合并而非覆盖用户已有的 `NO_PROXY`，公司内网直连例外不受影响；非 Windows 同时写入小写 `no_proxy`。
- **修复（附带缺陷）**：`http.proxyKerberosServicePrincipal` 不再被写成代理 URL。该键语义是 Kerberos 服务主体名（形如 `HTTP/proxy.example.com`），且本地代理从不返回 `407 + Negotiate`；旧版本 journal 中记录的 URL 会在升级后的第一轮立即恢复为用户原值并从 journal 移除，用户手动改过的值保持不动。
- **修复（附带缺陷）**：`http.noProxy` 不再无条件清空。连接期间保留用户已有例外，只剔除会破坏桥接接管的条目（`*` 与 `*.cursor.sh` / `api2.cursor.sh` / `api3.cursor.sh`）；断开连接后完整恢复。
- **升级提示**：升级插件后必须重启桥接（控制台「重启」，或结束并重新启动后台服务），引擎子进程才会重新读取 `NO_PROXY`；仅重载控制台页面不够。
- **验证**：用 reqwest 0.12（与引擎相同的 `system-proxy` 配置）对本地目标与假代理做对照：未设置 `NO_PROXY` 时请求命中假代理、目标零连接，返回 502；设置 `NO_PROXY=127.0.0.1,localhost,::1` 后直连目标并返回 200。与 Issue 中的 `intercepts` 日志及毫秒级 502 完全对应。
- **测试**：新增 `NO_PROXY` 合并（保留用户条目、大小写去重、不修改输入、Windows 单键）、`http.noProxy` 合并过滤与旧 journal 迁移用例；全量 328 项，305 通过、23 项按平台跳过、0 失败。
- 原生引擎不变（`engineVersion` 0.2.23）。
- 版本号升至 0.2.66。

## 0.2.65（底层引擎改为直接构建 cursor-byok-enhanced）

- **引擎来源**：底层引擎改为直接使用 [kingchen95272025/cursor-byok-enhanced](https://github.com/kingchen95272025/cursor-byok-enhanced)：四个构建脚本固定克隆 `engine-0.2.23`（commit `a6f56a3`）并构建 `cursor-magpie-bridge`，删除 `source.patch` / `source-linux.patch` 与补丁应用步骤。
- **仓库关系**：引擎仓库是独立可用的网关与桌面应用，本插件只是其下游消费者；引擎源码、构建、版本与发布均以该仓库为准。
- **五平台重建**：macOS arm64/x64、Windows x64、Linux x64/arm64 均从 `engine-0.2.23` 标签重建；`integrity.json` 的 `engineVersion` 保持 `0.2.23`，各平台摘要按新二进制更新。
- **CI**：补丁校验改为“固定引擎标签/commit”校验；npm 包不再包含补丁文件。
- 版本号升至 0.2.65。

## 0.2.64（清理改为独立后台进程，忙碌状态跨页面可见）

- **现象一**：数据库清理进行中（大库备份 + 分批删除 + VACUUM 可持续数分钟），在另一个控制台标签页或刷新后的页面点击「重启」，会显示「重启失败：正在执行「数据库清理」，请稍候」，并被当作红色失败处理。互斥本身正确——清理正在停写、删除并压缩同一个数据库，此时放行重启会二次打断流程；问题在于界面无从得知服务端的锁。
- **现象二（更关键）**：清理请求是一个持续数分钟的 HTTP 长请求。控制台宿主一被重载（编辑插件源码、重启 Magpie），长请求即断：页面显示「清理失败：Load failed」，后台清理随宿主退出而中止，数据库保持原大小、桥接停在 stopped。2 GB 级数据库几乎每次清理都会遇到。
- **根因**：清理任务与 Magpie 插件宿主同生命周期，且界面只能从这次请求的响应里拿到结果；宿主退出后既无进度也无结果。
- **修复（独立后台进程）**：清理改为脱离宿主运行——`POST /api/database/cleanup` 立即返回 202 受理，`control/cleanup-worker.js` 在独立进程中依次执行「停止桥接 → 备份 → 分批删除 → VACUUM → 重启桥接」，进度与最终结果原子写入 `data/cleanup-status.json`。刷新页面、切换标签、重启 Magpie 甚至退出 Magpie 都不会中断清理，重新打开控制台即可看到进度或结果。
- **修复（进度与结果）**：控制台轮询 `/api/status` 的 `cleanup` 状态，清理弹窗显示当前阶段（备份 / 删除 / 压缩 / 重启）与已耗时，顶部忙碌条同步；完成后展示释放空间、备份路径与重启结果；进程被强杀时标记中断并解锁，不会永远卡在「正在清理」。
- **修复（请求断连不再误报）**：「清理失败：Load failed」不再作为清理失败的结论；请求受理后连接断开只影响这次 HTTP 连接，后台任务继续，页面恢复后自动接续展示。
- **修复（状态接口）**：服务端锁改为结构化记录（`label` / `startedAt` / `elapsedMs` / `phase`），`/api/status` 返回 `busy` 与 `cleanup`，所有忙碌拒绝统一返回 `{ok:false, code:"busy", busy:{…}}`；清理期间启停、重启、模型保存等入口在任意页面都按服务端状态禁用，误触重启改为「等待」提示并说明完成后会自动重启。
- **修复（提示重复）**：清理完成提示原先只靠 `sessionStorage` 去重，而 Magpie 面板是 `sandbox="allow-scripts"` 的 iframe，存储访问会抛异常，去重键永远存不下，导致状态轮询每 5 秒重复弹出「清理完成」。改为页面内存去重（存储仅作跨刷新兜底），并且只对 10 分钟内的新结果提示；后台自动保留任务（retention）不受影响，无数据时仅空跑一次即退出。
- **修复（清理缓存）**：后台清理结束后控制台自动丢弃 overview 与数据库统计缓存，刷新后看到的是清理后的真实大小。
- **测试**：新增「忙碌状态在 /api/status 可见、并发操作返回结构化 409、结束后锁复位」「清理 worker 受理→进度→结果、停止守卫拒绝清理」与「worker 未留结果即退出时标记中断并解锁」用例；全量 318 项，295 通过、23 项按平台跳过、0 失败。
- **实测**：本机 2.0 GiB 库执行「清空全部 + 备份 + VACUUM」耗时约 3 分 16 秒，库缩至 256 KB、释放约 1.96 GiB，`quick_check` 通过、桥接自动重启；清理期间控制台宿主重载过一次，任务未中断。
- 原生引擎不变（`engineVersion` 0.2.23）。
- 版本号升至 0.2.64。

## 0.2.63（行内保存请求格式修复）

- **修复**：模型卡片的行内「保存」此前只提交显示名，切换「请求格式」后点行内保存不会生效、刷新后回退；现在行内保存同时提交该行的请求格式。
- **提示**：请求格式保存成功后弹出确认框，按步骤说明「到 Grok Build（Cursor）模型菜单刷新列表 → 在新会话中重新选择模型 → 否则会出现 Unknown model ID」；卡片说明明确行内保存的范围。
- 原生引擎不变（`engineVersion` 0.2.23）。
- 版本号升至 0.2.63。

## 0.2.62（按模型指定请求格式）

- **新增（按模型请求格式）**：控制台「模型显示名」卡片每行新增「请求格式」下拉：未设置（保持桥接默认）、OpenAI（chat-completions）、Responses、Anthropic；配置写入 `bridge-settings.json` 的 `modelEndpoints`。只有显式选择才改变该模型的协议，未设置时仍走历史默认的 OpenAI Responses，既有安装行为完全不变。注意：引擎的模型 ID 由请求 URL 参与计算，切换请求格式会重新生成该模型的 ID，保存后需到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型，否则会出现 Unknown model ID。
- **修复（chat-only 供应商 400）**：当 Magpie 侧供应商只支持 chat-completions（如 newapi 的 deepseek / doubao / qwen 系）时，桥接此前把所有 `type: openai` 模型编译成 `/v1/responses`，请求因缺少 `messages` 被后端拒绝；现在为这些模型选择 chat-completions 后，引擎映射到 `/v1/chat/completions`，选择 Anthropic 则映射为 `anthropic` 类型与 `/v1/messages`。
- **一致性**：请求格式与隐藏项纳入模型偏好签名，保存后立即重写 `effective.json`（约 2 秒，不再等目录同步周期）；控制台搜索只匹配模型 ID 与显示名，不再被下拉选项文本干扰；请求格式改动会提示「未保存」。
- **引擎**：`User-Agent` 与 `--version` 统一为二进制实际版本，消除 0.2.21/0.2.22 的版本漂移。
- **测试**：新增请求格式的严格校验、trim/空值删除、仅显式设置才注入 `endpoint` 的用例；全套 316 项通过（293 通过、23 项平台跳过、0 失败）。
- 原生引擎升至 `0.2.23`，五平台重建。
- 版本号升至 0.2.62。

## 0.2.61（适配 Grok Build 3.33.30）

- **实测**：Grok Build（Cursor）3.33.30 实机验证通过。
- **兼容性**：`lib/compatibility.js` 的已验证上限从 3.33.10 提升到 3.33.30（范围标签 `3.28.x–3.33.30`），3.33.11 起的补丁版本不再标记「未验证」；控制台版本比较随门禁自动更新。README、使用教程与推广文同步；顺带修正 README 与使用教程中仍停留在 3.33.4 的旧引用。
- **测试**：兼容性测试的已实测用例加入 3.33.30，范围外用例改为 3.33.31，确保新的上限边界被断言锁定。
- 原生引擎不变（`engineVersion` 0.2.22）。
- 版本号升至 0.2.61。

## 0.2.60（子任务大 MCP 目录降级渲染与完成通知去重顺序修复）

- **修复（issue #21-1 子任务上下文超限）**：子任务请求（`subagent_type_name` 存在）且完整 MCP 目录估算超过 8,000 tokens 时，request-context 改为精简渲染：只输出服务器标识、工具名与 120 字符内的短用途，不输出 `input_schema` / `definition_path`；引导语改为先用 `GetMcpTools(server, toolName)` 取参数再 `CallMcpTool`。根会话与小目录保持原行为；`mcp_meta_tool_options.enabled` 不作为开关，因为客户端并不总设置该字段。
- **修复（旧目录不再进入模型）**：新增 `project_request_context_once`，模型输入投影只保留最新一条 request-context，并按本次渲染模式在内存中替换文本；旧检查点中的完整目录既不进入模型，也不进入压缩摘要与预算，`store` 中的持久化聊天保持原样。
- **修复（issue #21-2 完成通知占名额）**：完成通知的 5 分钟去重改为「受理成功后才记录」，且只对 `TaskFinished` 通知记录（进度通知与真正的完成共用 tool call id，不得占用名额）。结构校验在 handlers 层先行完成，失败不占名额；子编号缺失时从父检查点的 `subagent_runs_by_parent_tool_call_id` 绑定恢复，无法恢复才拒绝；已受理的重复通知在新 transport 上投递 `FinishDuplicate` 正常结束自己的流，handlers 与 runtime 双层拦截，并发重送只处理一次且不截断原请求。
- **测试**：新增精简渲染条件分支、367 工具规模预算、request-context 投影替换、子编号恢复/拒绝、进度通知不占名额、重复通知不产生第二次模型轮等用例；引擎 174 项库测试与全部集成测试通过。
- **验证边界**：以上为单元与协议级测试结论；真实 Grok Build 子任务（367 工具目录）与「先缺子编号失败、再补齐重发」场景仍需实机复测，`mcp_meta_tool_options` 的真实取值也待日志确认。
- 原生引擎升至 `0.2.22`，五平台重建。
- 版本号升至 0.2.60。

## 0.2.59（控制台视觉重做与「最近调用」下线）

- **视觉体系重做（控制台）**：`control/ui.css` 声明层全量重写，原有 295 个选择器零删除（现 332 个）。基础色、派生色、圆角、阴影与间距全部变量化；派生色一律由宿主优先的 `--magpie-*` 推出，Magpie 面板换肤时层次自动跟随。页头卡片化、指标网格、折叠卡、表格、说明气泡（新增尖角）、弹窗（毛玻璃背景）统一到同一套令牌。暗色下主按钮底色压深 38%，宿主注入浅色强调色时白字对比度由 2.98:1 提升到 4.70:1。
- **布局**：控制台不再限制最大宽度，只保留两侧 24px 内边距，在 Magpie 面板里吃满可用宽度（1600px 宽下概览指标由 6 列变为 9 列）。
- **提示形态**：去掉整行色条与左侧粗色条。成功提示改为底部浮起的胶囊，3.6 秒后自动消失（`notice()` 把动画拨回起点，连续两条提示各自完整显示）；警告与错误改为内容宽度的胶囊常驻，语义只用小圆点与描边颜色表达。
- **下线「最近调用」卡片**：控制台不再展示 `llm_calls` 列表，移除 `ui.html` 的卡片、`ui.js` 的 `loadCalls()` 与三个监听。`GET /api/calls` 接口与既有测试保持不变，需要时直接调接口。
- **修复（样式缺口）**：补上脚本在用但样式表缺失的 `.store-row-check`、`.store-size-cell`、`.store-confirm-type`；会话表 8 个固定列在窄面板会顶破卡片，改为容器内横向滚动；`.update-close` 图标按钮不再被通用按钮内边距吃光宽度；`.db-toolbar` 右侧多个按钮不再被均分。
- **端口设置页**：`ui/console.html` 内联样式对齐同一套令牌，id 与脚本不变。
- **测试**：新增 `test/ui-css.test.js` 与 `test/fixtures/ui-css-selectors.json`——基线选择器零删除、脚本与页面用到的类名必须有规则；全量 314 项，291 通过、0 失败、23 项按平台跳过。
- 文档同步：`README.md`、`docs/plugin-usage.md`（删除「最近调用」章节并重新编号）、`docs/promo-article.md`。
- 原生引擎不变（`engineVersion` 0.2.21）。
- 版本号升至 0.2.59。

## 0.2.58（Windows 真机复核后的三项修复）

- **复核**：在 Windows 10（936 代码页）真机复核 review 文档中全部 Windows 相关结论；第三批 P1-13/14/15 与 supervisor 锁双开均通过，P2 项按实测结果处理，详见 `docs/review-2026-12-03.md` 第九节。
- **修复（P2-47 安装锁）**：`installer.lock` 改为单文件 `openSync('wx')` 原子认领，pid 写入已持有的文件；陈旧锁用 rename 原子认领并复核 pid；释放前校验归属。修复前 Windows 30 轮 × 6 并发复测有 27 轮双持有，修复后 30/30 仅一个持有者。
- **修复（P2-22 Windows 快捷方式）**：应用更新重写官方快捷方式后再次接管时，刷新备份与 `originalArgs`/`original` 记录；卸载恢复更新后的官方命令行，不再丢失更新新增参数。
- **修复（P2-45 Windows 卸载）**：卸载时检测删除失败的登录自启文件并明确告警，提示下次登录可能再次启动桥接；不再静默报告已卸载。
- **测试**：新增 installer 锁单文件/归属、Windows 卸载残留检测、快捷方式应用更新后接管回归；Windows 真机全量 312 项，260 通过、0 失败、52 跳过；需 sqlite3 的用例另用 Bun 垫片跑通（312 项 / 297 通过 / 15 跳过 / 0 失败），Bun 专属 2 项在真实 Bun 下通过。
- 原生引擎不变（`engineVersion` 0.2.21）。
- 版本号升至 0.2.58。

## 0.2.57（修复后台子代理完成后主会话无法结束）

- **现象**（issue #20，0.2.54，macOS）：后台子代理（Multitask / backgroundTerminal）结束后，主会话仍停在运行态（Stop 按钮不消失），回合无法正常结束；客户端对同一条完成通知反复上报。
- **根因一（机制冲突，0.2.8 引入）**：桥接登记后台子代理后不再发送 `turn_ended`，并把父 transport 的续接窗口延长到 15 分钟，等待自己推送唤醒；Grok Build 的完成通知实际由客户端自行派发（一条不带 parent header 的全新 Run），且不接受服务端推送的 run（推送后约 0.6 秒被 cancel）。两套唤醒机制互斥，父回合永远等不到结束。
- **根因二（路由缺陷，0.2.45 引入）**：客户端派发的完成通知四个 `x-parent-*` 头全无、tool call id 只在请求体里；`parent_headers()` 把「无 parent request id、有 tool call id」判为残缺，返回 200 空响应静默丢弃。客户端等不到 run 流，按同一 tool call id 重复上报（实测 5 次 / 5 分钟）。
- **修复（回合结束正常化）**：有后台子代理时也发送 `turn_ended`，父 transport 恢复 2 秒空闲释放，不再挂 15 分钟；服务端主动唤醒保留为兜底，父 transport 已关闭时自然跳过。
- **修复（完成通知路由）**：没有父 request header 的 completion 不再丢弃，作为客户端派发的普通 Run 在当前 transport 上执行（上游 `prepare` 原生支持该 action，按 `conversation_id` 续接原会话）。
- **修复（幂等去重）**：同一 `conversation_id` + `tool_call_id` 的完成通知 5 分钟内只受理一次，重试不再触发第二次模型调用。
- 原生引擎升至 `0.2.21`，五平台全部重建（darwin-arm64 / darwin-x64 / win32-x64 / linux-x64 / linux-arm64），`integrity.json` 的分平台版本 pin 已全部清除。
- 全量 JS 测试 309 项，288 通过、21 项按平台跳过（与 0.2.56 基线一致；完成通知路由在引擎侧，需实机子代理场景验证）。
- 版本号升至 0.2.57。

## 0.2.56（第三批：平台兼容、数据层性能与安全加固）

- **修复（macOS）**：Agents Window 健康检查不再把 `pgrep -fl` 的 argv 当作环境变量，改以 lsof 连接证据判断；`lsof` 补上 `-a`，避免把全系统 ESTABLISHED 连接当成 daemon 的桥接证据。macOS 上不再误报「代理未注入」，无证据时显示「连接未验证」；Linux 仍以 /proc 环境为准，可读且无代理时保留「daemon 未走代理」提示。
- **修复（Orca/Linux）**：Orca 进程探测按平台区分，Linux 匹配上游真实的 `orca-ide` 可执行名（避开 GNOME 屏幕阅读器 orca），并给所有进程探测加 2 秒超时。
- **修复（grok）**：剥离托管块时只处理块区间与边界换行，块外内容逐字节保留（含多行字符串内的行尾空格与连续空行）；CRLF 文件不再残留裸 `\r`；BEGIN 无 END 时不再谎报「已还原」。
- **修复（数据层）**：无 sqlite3 的 Bun 环境把 SQL 移到一次性子进程执行，统计/清理不再阻塞 Magpie 事件循环；手动清理改为 LIMIT 分批 + 独立事务，自引用表按 id 倒序删除（12k 检查点从约 47s 降至约 5s）；清理结束后补清历史孤儿子行；worker/CLI 返回非法 JSON 时明确失败，不再当作「0 行删除」成功。
- **修复（安装）**：Windows ARM64 按实际运行的 win32-x64 引擎校验摘要；VBS 启动器改为 UTF-16LE + BOM，中文用户名路径不再乱码；Windows 升级失败恢复旧 release 自启并尝试拉起旧 supervisor；Linux 升级在分离进程成功后按升级前 is-enabled 状态恢复自启，失败才禁用单元。
- **修复（控制面板）**：Grok CLI / Cursor CLI 状态探测结果加短 TTL 缓存，面板轮询不再每次同步执行 pgrep/ps/lsof；日志脱敏覆盖 `x-api-key`、`gateway_key`、`x-auth-token`、`accesstoken`、`Authorization: Basic`，并修复新规则吞掉 URL 查询串后续敏感参数的问题；`api: v2`、`apiBaseUrl`、`token_count` 等普通标识不再误伤。
- **行为变更（数据库清理）**：手动清理从单事务改为分批事务。大库清理耗时更长但可中断、不再整单回滚；删除计数按批汇总；历史遗留的孤儿子行会在收尾时清理。API 响应结构不变。
- **测试**：新增 42 项（平台探测、TOML 往返、分批清理与 12k 检查点、Bun worker、VBS 编码、升级回滚、脱敏），全量 309 项，288 通过、21 项按平台跳过。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.56。

## 0.2.55（第二批：稳定性与原子写入）

- **修复**：settings.json 或 journal 持久损坏时，`applyProxy` 与 `stop()` 双双抛错不再让 supervisor 每 2 秒启动/终止引擎：先进入 paused 再尝试恢复；引擎启动阶段的同类失败一并覆盖。
- **修复**：自动清理回调记录失败时若 `retention.json` 不可写，不再产生未处理的 Promise rejection；失败只记录日志，清理调度继续，`pruning` 必定复位。
- **修复**：`supervisor.lock` 的陈旧锁回收改为 rename 原子认领 + 目录身份校验，消除两个 supervisor 并发双持有；锁所有者无法验证（ps/PowerShell 瞬时失败）时拒绝回收，而不是误杀活实例。
- **修复**：`installEntry` 改为「先写临时包装器 → 再换名」的原子序列，任一步失败回滚；entry 缺失而官方备份存在时自愈恢复；备份缺失时移除包装器，避免 `exec cursor-agent` 自循环。
- **修复**：rc 文件改为原子写并保留原权限与符号链接；目录只读而文件可写时回退原地写；内容未变不重写（setup 不再每次触碰 `.zshrc`）。
- **修复**：`atomic()` 默认保持 0600 且不跟随符号链接——含 Magpie 密钥的 `~/.grok/config.toml` 不会被放宽权限，也不会因符号链接把密钥写进 dotfiles 仓库；rc 写入显式启用跟链与保留权限。
- **修复**：数据库清理在后台未能完全停止时不再触碰数据库，返回 409 与失败详情，并尝试恢复后台；`/api/action` 的停止/重启按真实结果更新状态，不再谎报成功。
- **修复**：请求体超限与非法 JSON 现在返回 413/400（此前统一 500）；`/api/settings` 上限放宽到 256KB，支持完整模型列表保存。
- **行为变更（API）**：`/api/database/cleanup` 现在要求 `confirm: true`，缺失时返回 400；后台停止不完整时返回 409 且不执行清理。
- **性能**：网关故障告警不再包含滚动秒数，故障期间 status.json / agent-env / grok 配置只在故障开始时写一次；agent-env 内容相同跳过写入。
- **测试**：新增 30 项（锁并发、暂停语义、原子写/权限/符号链接、清理 409、413/400、confirm），全量 267 项，248 通过、19 项按平台跳过。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.55。

## 0.2.54（修复 P0：连接期间的用户设置不再丢失、rc 标记块损坏不再误删内容）

- **修复（P0）**：连接期间在 Grok Build（Cursor）中修改的无关设置（如 `editor.fontSize`）不再于停止/断开/升级时被整体回滚。根因是设置 journal 的全文快照在外部编辑后仍指向首次接管前的文本，恢复快路径会把它整份写回；现在只要磁盘文本偏离上次桥接写入，就先按 journal 记录反做托管键、重建撤销快照，再进入本轮写入。引擎重启换端口时的同类窗口与旧版本遗留 journal 的升级窗口一并覆盖；恢复快路径新增一致性守卫，快照与当前文件不符时退回逐键恢复。
- **修复（P0）**：rc 文件（`.zshrc`/`.bashrc`）中的桥接标记块损坏（BEGIN/END 缺失、重复或顺序颠倒）时，安装/移除不再追加第二个块或删除夹在中间的用户内容，而是零写入并返回 `corrupt`。标记识别改为按行精确匹配，支持 CRLF/BOM，块外内容逐字节保留；控制台三条接管路由返回 400 与可操作提示，setup 与 supervisor 启动路径也会明确记录，不再谎报成功。
- **测试**：新增 14 项回归用例（settings 4 项：同端口编辑、端口变化、托管值重排、旧 journal 升级；cursor-agent 9 项：孤立/重复/倒序标记、状态语义、块外空行、引用标记注释、注释掉的旧块、CRLF/BOM、env hook；控制服务 1 项：corrupt 返回 400）。全量 237 项，218 通过、19 项按平台跳过。
- **文档**：全量复核报告 `docs/review-2026-12-03.md` 入库，记录 P0×2、P1×15、P2 清单、运行时实测数据与三批修复计划。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.54。

## 0.2.53（控制台卡片标题加深）

- **界面**：控制台所有卡片与折叠面板标题（可编辑参数、Grok CLI 接管、Cursor CLI 接管、模型显示名、数据库管理、Grok Build（Cursor）存储、最近调用、日志与诊断、快捷入口等）由灰色 `muted` 改为正文前景色 `fg`：浅色主题下为深黑 `#1c1c1e`，深色主题下自动取近白 `#f4f4f5`，两个主题都保持对比。仅调整标题本身，副标题（`.hint`）与折叠箭头仍为灰色，信息层级不变。
- 原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.53。

## 0.2.52（新增 Grok CLI 接管、Cursor CLI 改名与操作区整理）

- **新增「Grok CLI 接管」卡片**：接管 `grok` 命令，让 Grok Build TUI 的模型菜单直接使用 Magpie 模型。实现方式与 Cursor CLI 不同：实测 Grok 2.0.9 会过滤桥接注入的 BYOK 模型（直连与经代理的 `grok models` 输出完全一致，只有 `grok-4.7`），因此改为在 `~/.grok/config.toml` 写入带标记的 `[model."magpie-*"]` 自定义模型块，`base_url` 指向 Magpie 网关、`api_backend = "chat_completions"`。7 个 Magpie 模型全部出现在菜单，`grok -p -m magpie-group-opus` 对话、工具调用与 stream-json 均已实测通过。
- **可逆与自愈**：标记块之外的用户配置（`[cli]`、自定义模型等）不被改动；块内使用稳定 slug（`group/opus` → `magpie-group-opus`）并检测同名表冲突，拒绝写入而不是制造重复表。桥接连上时由 supervisor 自动写入并随模型目录更新，断开时自动移除、恢复官方菜单；setup 首次安装即注入，卸载会移除该块。
- **意图持久化**：`bridge-settings.json` 新增 `grokTakeover`（默认 `on`）。在控制台关闭接管后，即使后台重启、Magpie 重连或状态抖动，supervisor 也不会把模型块重新写回；重新开启后自动恢复。控制台开关与卡片状态均以保存的意图为准，与 Orca 接管的处理方式一致。
- **菜单与 IDE 一致**：「模型显示名」保存的显示名、排序与隐藏列表会同步写入 grok 的模型块（隐藏模型从块内移除，当前选中模型始终保留），与 Cursor 侧共用同一份偏好。
- **官方模型共存边界**：Grok 2.0.9 在存在自定义模型时不再请求官方模型目录，菜单无法同时显示 `grok-4.7` 与 Magpie 模型（实测：带 `[models] default = "grok-4.7"` 时只显示官方模型，指向 Magpie 模型时只显示自定义模型）。接管期间 `grok-4.7` 仍可用 `grok -m grok-4.7` 或 `/model grok-4.7` 选择，面板与卡片均明确标注。Cursor CLI 侧不受影响：设置区「显示 Grok Build 官方模型」开启后，`cursor-agent` 与 IDE 共用同一份「官方 + Magpie」合并目录。
- **改名与布局**：原「Grok Build CLI 接管」卡片更名为「Cursor CLI 接管」（`cursor-agent` 命令），副标题改为「环境变量代理接管」；设置区「接管与集成」保持单行四项，顺序为「显示 Grok Build 官方模型 → 接管 Cursor CLI → 接管 Grok CLI → 接管 Orca 聊天」。「接管 Cursor CLI」升级为三态：关闭 / 仅 Magpie 模型 / 官方 + Magpie 共存，选第三项时自动同时开启官方模型目录合并（引擎重启一次），一处选择覆盖 Cursor CLI 的共存配置；Grok 下拉保持两态，并在提示与卡片中标注 2.0.9 不支持菜单共存。Orca 的 Grok 聊天读取同一份 `config.toml`，随配置自动生效，无需额外接管。
- **按钮样式修复**：两侧卡片操作按「CLI / Agents Window / Orca」分组，组内按钮 `white-space: nowrap`、整组允许换行，长中文按钮不再折成两行；工具栏按钮同样禁止折行。
- **卡片风格统一**：两张接管卡片改为与「可编辑参数」一致的分组布局——「运行状态」只读值 +「操作」按钮分组，全部说明文字移入 `?` 悬浮/点击提示，删除卡片内长段落、命令预览与重复提示。Grok 卡片保留 4 项关键状态（版本、接管状态、默认模型、配置文件），Cursor 卡片保留 8 项（版本、代理端口、包装器、直接接管、官方模型、官方入口、Agents Window、Orca）。状态值按正常/警告着色，重点回到操作按钮。
- **修复状态误报**：Grok 接管状态此前按连接目录总数判断是否过期，用户在「模型显示名」中隐藏模型后会一直显示「模型目录待同步」。现在按显示偏好过滤后的目录计算期望数量，块内容与期望一致时即视为已同步；setup 首次注入与后台同步使用同一份偏好。
- **界面细节**：控制台展示的所有绝对路径统一折叠为 `~`（配置、包装器、rc 文件、数据库、日志与诊断包），不再暴露账户目录；Cursor 操作区的主操作保留实心按钮，次要操作使用白底淡边框按钮并加大行距，置灰时仍保留按钮轮廓（不再像灰色文字）；底部平台说明移入标题旁的 `?` 提示，页面不再以长段落收尾。
- **版本门禁**：Grok Build（Cursor）3.33.10 已实测，控制台不再标记「未验证」。
- **测试**：新增 11 项 `lib/grok-cli.js` 测试（GROK_HOME 路径、slug 去重、TOML 转义、块解析/剥离、幂等安装、用户内容保留、冲突拒绝、状态与过期检测、断开还原、未安装跳过）；全量 219 项，200 通过、19 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.52。

## 0.2.51（Windows 支持 Agents Window 代理注入与诊断）

- **现象**（issue #19，Windows）：Grok Build 的 Agents Window 选择 Magpie 模型后报 `Model Not Available / Unknown model ID: <hash>`，同一安装的 IDE 窗口正常；控制台「Agents Window」在 Windows 上一直显示「当前平台不支持」。
- **根因**：VS Code / Grok Build 在 Windows 不解析登录 shell 环境（日志中的 `resolveShellEnv(): skipped (Windows)`），POSIX rc 钩子永远不会执行；Agents Window 的 `grok-agents` daemon 只继承父进程环境，Windows 上 `--environment-file` 又明确不受支持；主进程的 `http.proxy` 仅覆盖主进程。三者叠加后 daemon 始终直连上游，模型哈希不被识别。
- **修复（进程级启动入口）**：Windows 上把当前用户「开始」菜单中的 Grok Build 快捷方式接管为 `wscript.exe` + 隐藏启动器（原快捷方式先备份为 `.cursor-bridge.bak`）。启动器每次启动时以 UTF-8 读取桥接维护的 `agent-env.cmd`，只把 `HTTPS_PROXY` / `HTTP_PROXY` / `NODE_EXTRA_CA_CERTS` / `NODE_USE_ENV_PROXY` / `NO_PROXY` 写入自身进程环境后启动 Cursor.exe；存在代理时强制 `NODE_USE_ENV_PROXY=1`，并把 `127.0.0.1,localhost,::1` 补进 `NO_PROXY`。原快捷方式的命令行参数会原样转发。没有可接管的每用户快捷方式时，创建一个明确命名的「Grok Build (Magpie Bridge)」兜底入口。不改系统代理、不改全局用户环境、不需要管理员权限、不改官方二进制。
- **修复（Windows 诊断）**：控制台改为读取真实 `grok-agents` daemon（pid 文件 + WMI 命令行）、按 PID 统计 TCP 连接（代理端口与 443 分类）、读取 Windows 版 Statsig 缓存（workbench 的 `~/.cursor/statsig-cache.json`，兼容 `~/.grok/build-desktop/cloud-blobs`、`~/.molten-glass/cloud-blobs` 与托管模式 `MOLTEN_GLASS_DAEMON_DIR/build-desktop`）。健康状态分为 `未安装启动入口` / `等待 Agents Window` / `local-loop 未关闭` / `local-loop 缓存待重启` / 连接未验证 / 已生效；「修复 local-loop」在 Windows 上同样可用。实机（Grok Build 3.32.25）确认存在两种形态：Beta 模式会单独启动 `node.exe ... daemon.cjs --process-title grok-agents`，Default 模式由应用自身的 Node 服务托管 agent host；诊断优先读取独立 daemon，没有 daemon 进程时回退为统计 Grok Build 自身进程到桥接端口的 TCP 连接，观测到连接同样判定「已生效」。
- **修复（自愈与卸载）**：supervisor 每次启动幂等检查并修复启动入口（应用升级覆盖快捷方式后自动重建）；控制台提供「安装/修复 Windows 启动入口」与「恢复 Windows 官方入口」。卸载按清单恢复备份、删除桥接创建的入口和启动器；若 PowerShell 枚举失败则保留现状并在 setup 输出中说明，绝不盲删。
- **边界**：只接管每用户「开始」菜单入口；任务栏固定项、桌面快捷方式与所有用户（ProgramData）入口不会被改写（检测到会提示）。安全软件拦截 VBS/PowerShell 时入口不可用，setup 会报告原因。首次使用需从「开始」菜单启动 Grok Build；从任务栏固定项或旧快捷方式启动仍不会注入。
- 新增 14 项测试（Windows 启动器文本/编码/参数透传、快捷方式接管与恢复、等价路径/8.3 短路径下的快捷方式恢复、兜底入口与修复状态、真实 cscript 环境注入、Program Files 安装目录发现）；全量 208 项，Windows 上 172 通过、36 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.51。

## 0.2.50（修复 Windows 切换系统代理导致后台桥接停止）

- **现象**（issue #18，Windows）：切换 Clash 的「系统代理」开关后桥接自动停止；控制台显示「后台监视器未运行」「后台服务 stopped」，需要手动再点「启动」。0.2.49 修复了启动链路后「启动失败」不再出现，但切换代理仍会结束桥接。
- **根因**：Magpie 会监测系统代理，代理变化时更换自己的插件宿主进程（`%LOCALAPPDATA%\magpie\logs\app.log` 中的 `the proxy moved … a new host takes over`）。Windows 控制台的「启动」由插件宿主执行 setup，supervisor 作为插件宿主的子进程被派生；Magpie 更换宿主时 Windows 会结束旧宿主的整棵进程树，supervisor 与原生引擎随之退出。macOS 的 supervisor 归 launchd 管理，不在插件宿主进程树内，因此不受影响（这正是 macOS 已修复而 Windows 仍复现的平台差异）。
- **修复**：Windows 的启动/重启改为先注册按需计划任务（`local.magpie.cursor-bridge.supervise.<用户名>`），再用 `schtasks /Run` 拉起 supervisor。计划任务由 Task Scheduler 服务托管，不属于 Magpie 插件宿主的进程树，代理切换导致宿主更换时桥接继续运行。任务动作经隐藏窗口的 WScript 启动器执行（无控制台窗口），启动器等待 supervisor 退出，任务生命周期与后台保持一致；`MultipleInstancesPolicy=IgnoreNew` 防止重复实例，`ExecutionTimeLimit=PT0S` 避开默认 72 小时限制。
- **回退**：计划任务不可用（安全软件、组策略、任务名冲突）时仍按原方式直接启动，并在 setup 输出中说明原因；登录自启动不变，仍是启动文件夹 VBS（被拦截时回退 `HKCU` Run）。卸载会删除计划任务与启动脚本。
- **升级提示**：已有安装需要重新运行一次 setup，或在控制台点一次「启动」，新启动链路才会生效。
- 新增 3 项测试（计划任务优先启动、计划任务不可用时回退、任务 XML 与隐藏启动器、注册/卸载清理），全量 191 项，178 通过、13 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.50。

## 0.2.49（修复代理切换后后台桥接无法启动）

- **现象**（issue #18）：切换 Clash 代理开关后后台桥接停止；控制台显示「后台监视器未运行」「后台服务 stopped」，手动「启动」报「命令退出码 1」，需要反复操作才能恢复。
- **根因一（安装锁残留）**：`install.js` 的 `installer.lock` 只记录目录存在与否，不记录持有者。setup 在控制台重载或进程被强杀时无法清理，之后每次启动都直接报「另一个安装程序正在运行」，只有手动删除目录才能恢复。现在锁内记录 pid，持有者已退出时自动接管；`finally` 清理也不再因锁已被移除而抛错。
- **根因二（launchd 半加载状态）**：`launchctl bootstrap` 对「仍注册但没有进程」的 job 一律返回 5（Input/output error）。此前重试 5 次后抛「macOS 未能启动后台桥接」，正好对应退出码 1。现在 bootstrap 失败后检测 job 是否仍注册，注册则用 `launchctl kickstart -k` 拉起；`stopJob` 也不再死等 job 注销（此前会等满 20 秒并报「旧桥接尚未停止」），只要 launchd 与本地都没有存活进程就继续。
- **根因三（启动结果不可见）**：macOS 的 bootstrap 只检查 launchctl 返回码，supervisor 启动后立即退出也会被当作成功。现在与 Windows/Linux 一致，等待 `supervisor.lock` 中的进程存活，超时错误附带 `supervisor-error.log` 最后一条记录。
- **韧性**：supervisor 启动时读到半写或损坏的 Cursor `settings.json` 不再直接退出（此前 launchd 会反复拉起同一失败，控制台表现为「后台监视器未运行」且状态卡在 connected）；退出路径的 `stop()` 失败也不再阻止写入 `stopped` 状态。
- **诊断**：`applyProxy` 的外部改动错误现在带上具体键名、期望值与实际值，Clash 等程序改写了哪一项设置可以直接从控制台输出确认。
- 新增 6 项测试（残留安装锁接管、已注册 job 的 kickstart 兜底、无 pid 注册快速返回、损坏 settings 启动不崩溃、退出路径容错、错误信息含键名）；全量 188 项，178 通过、10 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.49。

## 0.2.48（检查更新强制刷新、结果弹窗化与一键升级）

- **背景**：发版后 Magpie 插件中心仍显示旧版本，用户需要确认控制台自身的更新状态，但旧版「检查更新」会命中服务端 10 分钟内存缓存，且新版本提示走顶部信息条，升级还需复制命令到终端执行。
- **强制刷新**：点击「检查更新」调用 `/api/update?force=1`，绕过 10 分钟缓存实时查询 GitHub；10 秒内重复点击复用上一次强制结果，避免未鉴权 GitHub API（60 次/小时/IP）被连点耗尽。
- **限流回退**：GitHub API 返回 403/429 或不可用时，自动改用 `github.com/.../releases/latest` 的网页重定向提取版本号，不消耗 API 配额；失败时在弹窗中直接显示原因。
- **结果弹窗化**：已是最新、发现新版本、检查失败三种结果统一用弹窗展示，移除顶部信息条与按钮旁的「上次检查时间」。弹窗采用版本对比块（当前版本 → 最新版本）、发布日期、右上角关闭；发现新版本时主按钮为「立即升级并重启」，升级后自动运行 setup 重启桥接后台；「已是最新」只显示当前版本与关闭按钮。
- **一键升级**：移除「复制升级命令」；源码安装且 origin 匹配即可一键升级，不再要求工作区干净。`git merge --ff-only` 在本地改动与更新冲突时拒绝合并并回报原因，不会覆盖未提交改动。
- **版本口径**：更新比对只看当前运行实例的 `installation.version` 与 GitHub Release `latest`，不读取、不展示 Magpie 插件市场索引版本；插件中心索引滞后由上游 `tagged.yml` 定期重建自愈。
- 新增 2 项测试（强制刷新绕过缓存与 10 秒防连点、API 限流回退到 Release 重定向）并扩充弹窗静态断言；全量 181 项，171 通过、10 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.48。

## 0.2.47（修复升级后 Agents Window 注入未生效与运行态不可见）

- **现象**：0.2.46 发布后仍有用户报告 Beta Agents Window 选择 Magpie 模型时报 `Model Not Available / Unknown model ID: <hash>`（issue #15）。`<hash>` 与桥接目录中的 16 位模型哈希同构，说明模型目录下发成功，但请求没有经过桥接，直达上游后不被识别。
- **根因（升级路径）**：`magpie plugin update` 只替换插件文件，不会执行 `setup.command`；0.2.46 新增的 Agents Window shell 钩子只在 setup 或控制台「接管 Grok Build CLI」时安装。只升级插件的用户因此拿不到钩子，后台也可能仍是旧引擎/旧进程，`grok-agents` 继续直连上游。真机只有 3.33.4 验证过；3.32.24 Beta 的旧 Statsig 缓存为 `true` 时是否会自行收敛，也依赖重启时序。
- **修复（升级自愈）**：supervisor 每次启动都幂等确保 Agents Window 钩子存在；钩子内容相同则不重写 rc 文件，失败只记日志，不影响桥接启动。控制台新增独立的「重新注入 Agents Window 环境」按钮，与 CLI 接管开关彻底解耦，不再需要为了补钩子去开关 CLI 接管。
- **修复（运行态可见）**：控制台「Agents Window」不再只显示「已启用/未启用」，而是读取真实 `grok-agents` 进程：是否运行、启动参数是否含 `--local-loop`、环境是否含桥接 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` / `NODE_USE_ENV_PROXY`、已建立的连接是否经过代理，以及 Statsig 缓存中 `agent_host_local_loop`（字面名或十进制哈希键，兼容布尔与 `{value:false}` 两种存法）的值。状态分为 `未注入` / `等待 Agents Window` / `daemon 未走代理` / `local-loop 未关闭` / `已生效`；若长期只有直连、没有桥接连接，显示提示而不判为故障（只有 Cursor API 域名经 MITM，其他 443 直连属正常）。
- **修复（旧缓存兜底）**：当诊断确认 `local-loop` 仍为 `true` 时，可点「修复 local-loop」显式写入 `<daemon-dir>/cloud-blobs/feature-flag-overrides.json`；只合并 `agent_host_local_loop=false`，保留用户已有的其他覆盖，原文件备份为 `.cursor-bridge.bak`，卸载时自动恢复或移除桥接创建的文件。不会静默修改 Grok Build 数据目录。
- **边界**：运行态诊断支持 macOS / Linux（macOS 通过 `pgrep -l` 读取进程参数区，Linux 读取 `/proc/<pid>/environ`）；Windows 与 fish 仍不支持 Agents Window 注入，控制台明确显示「当前平台不支持」。修复后仍需**完全退出（Cmd+Q）并重开 Grok Build**，仅重载窗口不会重建 daemon 环境。
- 新增 7 项测试（钩子幂等不重写、Statsig 双键解析、daemon 参数/环境解析、健康状态分级、覆盖文件合并/备份/恢复）；全量 177 项，167 通过、10 项按平台跳过。原生引擎不变（`engineVersion` 0.2.20）。
- 版本号升至 0.2.47。

## 0.2.46（修复 Agents Window 无法使用桥接模型）

- **现象**：Grok Build 3.33 的 Agents Window（Molten）选择 Magpie 模型后报 `Model Not Available / Unknown model ID: <hash>`；同一账号的 IDE Window 正常（issue #13）。
- **根因一（代理环境）**：Agents Window 的模型回合由独立 `grok-agents` 守护进程执行，它不读 IDE 的 `settings.json`，也不认 `MOLTEN_GLASS_PROXY_ROUTES`。桥接此前只把 `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` 写进 `agent-env` 供 CLI 包装器使用，Grok Build 主进程、引擎与 daemon 都拿不到，请求直连上游。
- **根因二（Statsig 哈希）**：Cursor 客户端（workbench `Hashing.js` 与 Molten `soo`）把 gate 名哈希成 `hash*31+charCode` 的**十进制**字符串；桥接自 0.2.8 起使用 `5381*33^c` + base36，`set_gate` 写入的键永远查不到。workbench 先查字面名、再查哈希键，所以 IDE 一直正常；Molten 只查哈希键，`agent_host_local_loop` 保持上游的 `true`，daemon 带 `--local-loop` 走桥接未实现的 `RunInference`，上游因此不认 Magpie 模型哈希。
- **修复**：
  - 引擎 `djb2` 改为 `h*31+c` 十进制并删除 base36；单测改用客户端真实值；`log_gates` 记录 `hash_used`，便于后续版本对比。
  - `agent-env` 增加 `NODE_USE_ENV_PROXY=1`；setup 新增独立受管块 `# >>> cursor-bridge agents-window >>>`，仅在 `VSCODE_RESOLVING_ENVIRONMENT=1` 时 source `agent-env` 并补 `NO_PROXY` 回环；与「Grok Build CLI 接管」开关解耦，卸载时一并移除。仅支持 POSIX shell，fish 与 Windows 暂不支持。
- **验证**：
  - **修复前**（0.2.45 + 手工绕过）：daemon 启动参数无 `--local-loop`，日志 `https through the proxy HTTPS_PROXY names`，`lsof` 连到 `127.0.0.1:58160`，桥接收到 `BidiAppend` 并把模型路由到 BYOK，界面回复 `OK`；但 Statsig 保存值仍为 `agent_host_local_loop=true`，证明旧哈希未覆盖成功，真正生效的是 gate 覆盖文件。
  - **修复后**（0.2.46，移除覆盖文件）：桥接日志显示 `hash_used="djb2"` 且 gate 键为十进制（`119294905`、`1967931573` 等）；Statsig 保存值变为 `false`；daemon 启动参数无 `--local-loop`；再次发送消息，daemon 选择 `runtime:"connect"`，`BidiAppend` → BYOK → `Run ended outcome=Completed`，界面回复 `OK`。
  - 升级后的第一次重启可能先拉起一次 local-loop daemon（旧缓存为 `true`），引擎在首次 Statsig 同步后自动重启 daemon 收敛；后续启动直接使用 `false`。
- **平台**：darwin-arm64、darwin-x64、win32-x64 引擎升至 `0.2.20`；Linux 本次跳过，按 `platformEngineVersions` 保持 `0.2.16`，后续单独构建。
- 版本号升至 0.2.46；全量 170 项测试，160 通过、10 项按平台跳过。

## 0.2.45（修复 Grok Build 3.33 子代理完成通知被拒导致 Stopped with error）

- **现象**：Grok Build 3.33.4 的 Multitask 子代理完成后，界面偶发显示「Stopped with error」，并约每 90 秒重试一次完成上报；桥接日志同时出现 `400 Cursor subagent request must include both parent headers`。子代理本身正常完成（`Run ended outcome=Completed`），父代理也收到了工具结果，出错的是完成通知回传。
- **根因一**：3.33 的 `background_task_completion` 请求只带 `x-parent-request-id` / `x-root-parent-request-id`，不带 `x-parent-agent-tool-call-id`；父工具调用 id 实际在请求体 `BackgroundTaskCompletion.tool_call_id` 里。上游要求两个 header 同时存在，只带一个就 400。
- **根因二**：完成通知被受理后，客户端在同一 `request_id` 上继续发送的 append（心跳、exec 结果等）不再重复携带任何 parent header；这些请求同样被 400，导致整个唤醒 run 失败并触发客户端重试。
- 修复：recognized completion 从请求体补全父 tool call id；已绑定 parent 的 transport 对后续 append 跳过 header 校验并复用原 parent；无法确定父 transport 的 completion 返回 200 确认（父代理早已通过工具结果拿到输出），不再让客户端把 composer 收敛为 aborted/error。
- 诊断：parent header 不完整时记录四个 header 的存在性与 completion body 的 tool call id，便于后续版本差异排查。
- 验证：合成探针在同一 `request_id` 上先后发送「缺 tool_call_id 的 completion」与「无 parent header 的后续 append」，两次均返回 200；日志确认补全与复用路径生效。
- 平台：darwin-arm64、darwin-x64、win32-x64 引擎升至 `0.2.19`。Linux 引擎本次未重建，保持 `0.2.16`；`integrity.json` 新增 `platformEngineVersions` 分平台版本 pin，重建任一平台时构建脚本会自动清除对应旧 pin。
- 兼容性：实测上限从 3.32.24 提升到 3.33.4（本次在 Grok Build 3.33.4 上完成子代理、对话与工具调用实测），控制台、README、使用教程与推广文同步更新。
- 版本号升至 0.2.45；全量 168 项测试，158 通过、10 项按平台跳过。

## 0.2.44（Agent 显示名同步为 Grok Build（Cursor）· Magpie Bridge）

- Magpie → Agents 的插件行显示名从「Cursor · Magpie Bridge」改为「Grok Build（Cursor）· Magpie Bridge」，与 0.2.43 的品牌文案保持一致；插件 id `cursor-bridge`、配置目录与 `connection.json` 不变，已有连接无需重新配置。
- 控制台页面归属判断同时匹配新旧名称：升级瞬间若 Magpie 仍缓存旧清单，从本插件行打开入口也不会被误判为「其他 Agent 行」。
- README、使用教程、推广文与安装输出中的 Agent 行名称同步更新。
- 版本号升至 0.2.44；原生引擎不变（`engineVersion` 仍为 0.2.16）。
- 全量 168 项测试，158 通过、10 项按平台跳过。

## 0.2.43（Grok Build 品牌更名与实测范围更新）

- **品牌更名**：Cursor 已更名为 Grok Build。所有用户可见文案统一改称 Grok Build，关键位置保留「Grok Build（Cursor）」双说明：README 标题与首段、控制台页面标题、兼容性提示、安装与卸载输出、supervisor 暂停原因、诊断提示、插件 notice、npm 描述与 Magpie 插件页标题；`docs/plugin-usage.md`、`docs/promo-article.md`、`docs/cursor-agent-takeover.md` 同步更新。
- **技术标识保持不变**：包名与仓库名 `magpie-agent-cursor-bridge`、插件 id `cursor-bridge`、配置目录 `~/.config/magpie-cursor-bridge`、`Cursor.app` 安装路径与 `Cursor/User` 用户目录、`cursor-agent` / `cursor-agent-bridge`、`state.vscdb` 表名、CA 名称 `Cursor BYOK Local CA`、Agent Host 日志前缀、私有协议与 API 全部沿用旧拼写，升级不会破坏已安装实例、证书信任与既有配置。写入用户 shell 的标记块（`# >>> cursor-bridge >>>`）、包装器脚本（`Managed by Cursor Bridge`）与上游补丁 `source.patch` / `source-linux.patch` 也保持原样，确保旧安装可幂等移除、补丁不与上游冲突。
- **Agent 显示名保持「Cursor · Magpie Bridge」**：Magpie → Agents 中的入口名称不变，避免升级后用户找不到插件；控制台与文档中的操作指引继续使用该名称，产品叙述使用 Grok Build。
- **实测范围**：`lib/compatibility.js` 的已验证上限从 3.32.10 提升到 3.32.24（Grok Build 3.32.24 已验证），范围标签、控制台提示、README、使用教程与兼容性测试同步更新；`3.32.25` 及以上仍标记「未验证」。
- **测试**：兼容性测试覆盖 3.32.24 与新的上限边界，控制台网络诊断断言同步改名；全量 168 项，158 通过、10 项按平台跳过。
- 版本号升至 0.2.43；原生引擎不变（`engineVersion` 仍为 0.2.16）。

## 0.2.42（控制台显示请求协议与官方模型提示）

- 控制台概览新增「请求协议」：读取 Cursor Agent Host 的网络日志（`Cursor Agent Host Network (debug).log`），展示最后一条 `transports rebuilt` 的协议与 `http1 reason`。实测从 Cursor 设置中删除 `cursor.general.disableHttp2` 后，Cursor 3.32.14 仍会因服务端下发 `http2Config=FORCE_ALL_DISABLED`（`server_force_all`）使用 HTTP/1.1——这是 Cursor 的策略，不是桥接限制。日志缺失、格式变化或 Cursor 未启动时该项显示「未检测到」，不影响概览。
- 「显示 Cursor 官方模型」的说明补充：关闭时 Cursor 订阅的 Claude 等官方模型不会出现在菜单中；开启后若菜单未变化，需完全退出并重启 Cursor（仅重载窗口不够）。
- 新增 `lib/cursor-network.js` 与 6 项测试（服务端强制、客户端设置、会话回退、HTTP/2、未知格式、跨平台路径与最新日志发现）；全量 168 项测试通过。
- 版本号升至 0.2.42；原生引擎不变（`engineVersion` 仍为 0.2.16）。

## 0.2.41（修复控制台在 Magpie 沙箱内无法保存设置）

- **根因**：Magpie 用 `sandbox="allow-scripts"`（不含 `allow-forms`）承载插件页面，浏览器在该沙箱内会完全跳过表单提交——`submit` 事件根本不触发。控制台的「保存」按钮原本是 `type="submit"`、事件监听在表单 `submit` 上，因此在 Magpie 内嵌控制台里点击毫无反应；直接调 `/api/settings` 或在普通浏览器标签页打开却完全正常，所以此前难以复现。受影响的不仅是「显示 Cursor 官方模型」，而是整张「可编辑参数」表单。
- 修复：保存按钮改为 `type="button"` 并直接绑定 `click`，表单仍保留 `submit` 兜底；输入框内回车由 `keydown` 拦截后调用同一保存函数。在 `sandbox="allow-scripts"` 的不透明源 iframe 中实测开 → 关 → 开均可保存并触发引擎切换。升级后需要**刷新控制台页面**（已打开的旧页面仍是旧按钮）才能拿到新脚本。
- Windows 写盘加固（次要原因，一并保留）：`lib/bridge-settings.js` 改用与 `lib/settings.js` 相同的原子写，并针对 `EPERM` / `EBUSY` / `EACCES` 短暂重试；读取遇到瞬时占用时沿用上一次成功读取的值，不再回退默认值导致后台用错误模式重启引擎。
- 控制台保存只提交已加载完成的字段：首轮状态尚未返回时数字输入框为空，此前会把空值提交成 `NaN` 并触发严格校验失败；保存后回读校验，若控制台服务仍是升级前驻留内存的旧版本（不认识新字段），会明确提示「完全退出并重启 Magpie」。
- 概览版本行显示「插件版本 · 后台 <后台版本>」，不一致时标黄；开关已保存但引擎尚未切换时，「模型目录」显示「切换中」。
- 新增回归测试：控制台保存按钮不得依赖表单提交（静态断言按钮类型与 click 绑定）；Windows 瞬时 rename 失败重试且不残留临时文件、瞬时读失败复用上次成功值。安装测试的临时目录清理改为带重试的 `rmSync`，消除 Windows 上刚执行过的引擎副本被杀毒软件暂锁导致的偶发 `EPERM` 清理失败。
- 实测两种模式切换：开 → 关 → 开每次约 3–4 秒生效，引擎 PID 变化，代理端口（`http://127.0.0.1:18671`）与控制台服务保持不变，开关可逆。模式是引擎的启动参数（`CURSOR_BRIDGE_OFFICIAL_MODELS`），切换由后台就地重启引擎完成，进行中的对话可能中断一次；零重启热切换需要修改原生引擎（改为按请求读取模式）并重新构建各平台二进制，不在本版范围内。
- 版本号升至 0.2.41；原生引擎不变（`engineVersion` 仍为 0.2.16）。全量测试 129 通过、0 失败、33 项按平台跳过。

## 0.2.40（Cursor 官方模型与 Magpie 模型共存）

- 新增控制台开关「显示 Cursor 官方模型」（`bridge-settings.json` 的 `showOfficialModels`，默认关闭）。开启后 `AvailableModels` / `GetUsableModels` 先透传 Cursor 官方目录，再追加 Magpie 目录：官方模型无角标、按 Cursor 订阅计费；Magpie 模型保留 `MAGPIE` 角标、继续走本地引擎；Cursor 自带的 Auto 随官方目录恢复。关闭时保持原行为——只发布桥接目录、写入 `display_configuration` 隐藏 Auto，并且不请求官方目录。
- 合并失败时安全降级：Cursor 未登录（401）、离线、非 2xx 或无法解析的压缩帧，都会回退到本地目录并记录 `engine.log`，模型菜单不会变成空白，也不会向 Cursor 返回 500。
- 路由不需要新增逻辑：官方模型的 `model_hash` 不在本地模型表中，桥接按既有规则 `mark_upstream` 后原样转发 Cursor 官方；Magpie 模型仍由本地 Agent 引擎处理。
- 控制台状态卡片新增「模型目录」（仅 Magpie / 官方 + Magpie），保存开关后会重启引擎并提示当前对话可能中断一次；顺带修复 `runtime.mode` / `runtime.engineMode` 未透传到控制台、导致「切换中」状态不显示的问题。
- 原生引擎 `engineVersion` 升至 0.2.16（启动开关 `CURSOR_BRIDGE_OFFICIAL_MODELS`、合并回退保护）；插件版本升至 0.2.40。`build-native.sh` 与 `build-native-windows.sh` 的版本校验改为读取 `engineVersion`，与「插件版本与引擎版本可不同」的既有约定一致。
- 验证范围：Rust `model_catalog` 9 项单测通过（含合并与回退），JS 全量 151 项通过；真机验证了开关可逆、关闭时零上游请求、未登录 401 时正确回退本地目录。官方目录返回 200 时的混排、选择官方模型对话与 Auto 可见性依赖已登录的 Cursor 账号，未纳入本次自动化验证；从关闭切到开启后若 Auto 未恢复，重启一次 Cursor 可清除客户端缓存的隐藏状态。

## 0.2.39（修复 Cursor 关闭后无法读取存储）

- 修复「Cursor 完全退出后，Cursor 存储面板读取失败」：报错为 `in prepare, unable to open database file (14)`（`SQLITE_CANTOPEN`）。根因是 Cursor 干净退出时会删除 `state.vscdb-wal` / `state.vscdb-shm`，而 SQLite 的只读连接（`-readonly` / `bun:sqlite` 的 `readonly`）无权创建共享内存文件，第一条语句即失败。此前这形成一个死循环——Cursor 关闭时读不到会话列表、无法选择要删除的内容；Cursor 运行时能读，但删除被进程检测拒绝。
- `control/database.js` 的 `sqlite()` 现在只在真正的 `CANTOPEN` 上回退：以读写连接打开并立即设置 `PRAGMA query_only = ON`，由语句层拒绝任何写入，读取语义不变（实测 `INSERT` 返回 `attempt to write a readonly database`）。回退按数据库路径记忆，`-shm` 重新出现（Cursor 启动）或数据库被移除时自动失效。
- 只读连接默认设置 5 秒 `busy_timeout`：冷启动重建 sidecar 时，面板同一批并发查询（如 `readDatabase` 的一读加三路并发）会短暂争用 WAL 锁，此前约 4/30 的轮次直接报 `database is locked (5)`；等待即可通过，现在由 SQLite 内部重试。
- 回退设置三道安全边界：目标必须是已存在的普通文件，避免读写连接凭空创建空数据库；超时被终止的子进程不重试，避免等待时间翻倍；回退失败时不记录记忆。CLI 与 Bun 两条路径语义一致。
- 未放开删除约束：Cursor 运行中仍拒绝删除与压缩（它会把内存中的会话写回数据库）；关闭 Cursor 后即可在同一面板完成「浏览 → 选择 → 预览 → 删除」。错误提示改为区分「被 Cursor 写入占用」与「文件或目录权限不足」，不再一律建议关闭 Cursor。
- 修复 Linux 上 `cursorRunning()` 的误判：原先 `pgrep -f 'cursor'` 会匹配命令行里含该词的所有进程（包括 Magpie 自身的 `magpie-agent-cursor-bridge` 路径与 `cursor-agent`），导致 Cursor 已退出时仍被判定为运行中、删除永久被拒；现在按可执行名锚定 `(^|/)cursor( |$)`。macOS 与 Windows 的判断未变。
- 新增 4 项回归测试：WAL 库在 sidecar 被删除后仍可读取且拒绝写入、缺失路径不会被创建、冷启动并发读取等待瞬态锁、Cursor 存储面板「关闭态浏览 → 预览 → 删除」端到端用例。全量 157 项，149 通过、8 项按平台跳过。
- 本机实测（48.5 GB / 1271 万页 / 11902 个会话）：概览 479 ms、会话列表首页 16 ms、会话详情 204 ms、统计端点正常返回。
- Cursor 已实测范围升至 3.28.x–3.32.10（3.32.10 已验证）；控制台版本比较、README、使用文档与兼容测试同步更新。
- 版本号升至 0.2.39；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.38（Cursor 存储浏览、诊断与清理）

- 控制台新增「Cursor 存储」折叠卡片，浏览 Cursor 自己的 `globalStorage/state.vscdb`（与桥接的 `bridge.db` 相互独立）。概览显示文件 / WAL / SHM 体积、页数 × 页大小、空闲页、会话总数、主 / 子代理数量、有会话的工作区数与最近写入时间。
- 会话列表读取 `composerHeaders`（约 1.2 万行、13 MB，`recency` 与 `workspaceId` 均有索引），按 `recency` 倒序分页，可按主会话 / 子代理 / 归档筛选；`workspaceStorage/<hash>/workspace.json` 把 `workspaceId` 映射为真实项目路径，列表与筛选项显示项目名。
- 会话列表列序为 ID / 会话 / 项目 / 体积 / 更新时间 / 类型：ID 显示 8 位短值、悬停查看完整 UUID；体积在列表渲染后异步计算——一次请求把当前页 50 个会话的主键区间合并为单条 `UNION ALL` 语句（每个会话的 `bubbleId:` 区间 + `composerData` 行），结果按会话缓存 5 分钟，浏览与会话打开不被体积统计阻塞。
- 会话列表新增时间筛选：最近 7 天 / 1 个月 / 3 个月 / 半年 / 一年，反向的早于 7 天 / 1 个月 / 3 个月 / 半年，或自定义起止日期（按最近活动时间 `lastUpdatedAt`，为 0 的迁移行回退 `createdAt`）；时间参数按毫秒校验后才进入 SQL，非法值视为不限。
- 会话列表新增命名与模式筛选：已命名 / 未命名，以及 agent / chat / multitask；两项都读 `composerHeaders.value` 的 JSON 字段，约 1.2 万行全表判断，无额外扫描成本。
- 筛选区改为带标签的下拉组（项目 / 类型 / 时间 / 命名 / 模式），下拉统一 32 px 高度、圆角与自绘箭头（去掉各平台原生外观差异），「重置」按钮与下拉同高对齐；会话总数显示在重置按钮旁。
- 会话列表默认每页 10 条，可选 10 / 20 / 50 / 100，分页区显示「第 X / Y 页」；切换条数或重置筛选都会回到第一页。
- 会话详情由 `composerData:<composerId>` 单行读取加 `bubbleId:<composerId>:` 主键区间读取组成；消息按 value 内的 `createdAt` 排序（bubble key 是随机 UUID，key 顺序不等于时间顺序）。同一前缀下混有三类行：对话消息（UUID id）、Agent 工具调用（`call_*` id，正文在 `toolFormerData`）、流式快照（`/s:<n>` 后缀）。现在流式快照只计数不列出，工具调用默认显示（显示工具名 / 状态 / 参数摘要），可取消「显示工具调用」只看对话；详情头部同时给出消息、工具、分片三类数量。
- 会话详情改为弹窗：点击列表「打开」后在居中的模态框中查看消息，列表保持原位，不再把详情堆在页面底部；支持 Esc、遮罩与关闭按钮退出；原文弹窗叠在其上，Esc 逐层关闭。
- 会话详情改为 Cursor Chat 式布局：用户消息显示为浅灰气泡，助手回复为无边框正文；移除「上一页 / 下一页」，改为一次载入（上限 1500 条）后在弹窗内滚动到底自动追加 30 条，首屏不足一屏时自动补足。
- 工具调用按 Cursor 自身的 `toolStatusText` / `agent-conversation-phrase-copy` 语义渲染：单行「完成态动词 + 精简目标」，读取显示文件名（带行号区间）、搜索文件显示 glob、搜索内容显示 `pattern in 文件`、执行命令显示命令行、子代理显示任务描述、MCP 显示工具名；状态非 completed 时动词改为进行态或「尝试…」。行高约 26 px，点击展开参数与结果（ANSI 转义已清理），失败行标注「尝试…」。
- 修复 Magpie WebView 中会话弹窗消息区高度塌陷（只有标题栏、正文空白）：弹窗不再依赖 flex 自适应高度（WebView 内 flex 列布局把正文压成 0），改为内容自然撑开、正文区独立限高滚动（720 px，支持 `min(72vh, 780px)` 时取 72vh）。
- 修复会话列表「打开」按钮在窄列中被压成竖排文字：列宽增至 84 px 并给按钮最小宽度。
- 原文改为弹窗查看：点击消息上的「查看原文」打开模态框，显示格式化后的 JSON（超过 64 KB 不格式化）、原始大小与所在表；弹窗支持 Esc、遮罩点击与关闭按钮退出。
- 修复展开原文时报「key 含有非法字符」：`safeKey` 原先只允许字母数字和 `._:-`，而流式分片的 key 带 `/s:<n>` 后缀（本机样本中约 20% 的 bubble 行受影响），现在放行可打印 ASCII，仅拒绝引号、反斜杠与 GLOB 通配符。
- 体积诊断按 Cursor 官方 `storageSizeScanMain` 的 8 个前缀类别统计（Agent 内容块 / Agent 检查点 / Agent 产物 / 会话数据 / 消息正文 / 文件检查点 / 代码差异 / 云端代理缓存）外加 ItemTable；**打开面板不会扫盘**，每类需手动点击：小类直接精确统计（秒级），`Agent 内容块 / 会话数据 / 消息正文 / 文件检查点` 默认用 1/16 十六进制分桶采样外推（本机实测 1–25 秒），也可选择精确统计（内容块类可能数分钟）。结果按类别缓存 2 分钟，文件体积变化超过 1 GB 时提前失效；并发点击合并为同一个子进程。
- 「Cursor CLI 接管」卡片移到「可编辑参数」下方，与接管开关相邻；其余卡片顺序不变。
- Cursor 已实测范围升至 3.28.x–3.32.5，控制台对 3.32.5 显示「已实测」；兼容测试同步加入 3.32.0 / 3.32.5，范围外用例改为 3.33.0 与 3.32.6。
- 新增会话管理与删除（二期）：列表支持逐行勾选与「全选当前页」，选中后出现批量操作栏；「删除选中…」与「删除筛选结果…」共用同一确认弹窗，删除前先统计会话数、数据行数、数据体积、数据库大小、磁盘可用，以及 `exact / bubbleId / checkpointId / codeBlockPartialInlineDiffFates / composerHeaders` 各类行数。
- 删除范围严格限定在会话自身：`composerData` / `composerConversationState` / `composerConvHeaders` 精确键，`bubbleId:` / `checkpointId:` / `messageRequestContext:` / `codeBlockDiff:` / `codeBlockPartialInlineDiffFates:` 前缀，以及 `composerHeaders` 行和对应的 `composerChatViewPane` 残留键；**不触碰 `agentKv:blob`**（引用关系由 Cursor 官方 GC 负责），`inlineDiff:*` 按工作区归属、不随会话删除。
- 删除安全：服务端每次执行前检测 Cursor 进程（macOS/Linux 用 `pgrep`，Windows 用 `tasklist`），运行中直接拒绝并返回原因；前端要求勾选「我已完全退出 Cursor」并输入「删除」才可提交，弹窗内实时显示 Cursor 运行状态；一次最多 100 个会话，超出提示缩小筛选范围。
- 新增「清理与压缩」小节：「删除筛选结果」复用当前筛选条件（项目 / 类型 / 时间 / 命名 / 模式），超过 100 个会提示；「压缩…」显示数据库大小、空闲页、WAL、预计临时空间与磁盘可用，空间不足 1.1 倍时拒绝执行，完成后显示前后大小与释放量。
- 卡片下方「官方清理入口」列出 Cursor 命令面板中的 `Developer: Delete Old Chats`、`Developer: GC Agent KV Blobs`、`Developer: Reclaim Free Space`，并注明它们会保护仍在工作区会话列表中的聊天；本模块不代为执行这些命令，删除与压缩走自己的确认与进程检测流程。
- 所有查询通过 `-readonly` 打开数据库（Windows 回退 Bun 内置 SQLite），WAL 模式下可与 Cursor 的写入并存，Cursor 运行中即可浏览；查询带 `busy_timeout`、分级超时与结果上限，长统计不占用控制台的其他请求。
- 实现分层：`lib/platform.js` 抽出 `cursorUserDirFor` 并新增 `cursorGlobalStorageFor` / `cursorWorkspaceStorageFor`（三平台一致）；`control/cursor-store.js` 提供查询、分类扫描与受保护的写操作（会话删除、VACUUM）；`control/server.js` 新增 `/api/cursor-store/*` 路由；`control/database.js` 导出 `sqlite` / `quoteText` 供复用，并允许调用方调整输出缓冲上限。
- 新增 `test/cursor-store.test.js`（19 项：三平台路径、workspace 映射、概览、缺库降级、列表筛选与分页、消息时间排序与截断、单条读取与注入拒绝、分类精确统计、采样外推、类别定义、会话体积与缓存、时间窗口筛选、分片与工具分离、命名/模式筛选、删除预览与执行、压缩、Cursor 运行检测）；全量 153 项，145 通过、8 项按平台跳过。
- 版本号升至 0.2.38；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.37（修复 Windows「对话一次后断开」与自启动被拦截）

- 修复 Windows 上「对话一次后就断开」（issue #1）：自动保留策略原先在 supervisor 进程内执行，Windows 随包运行时（Bun）的 `bun:sqlite` 全同步，`quick_check` 与分批删除会让事件循环停顿数秒到数分钟；期间 supervisor 停止读取引擎 stderr，引擎写日志被 64 KiB 管道背压阻塞，Cursor 的回合随即卡死。默认保留策略恰好在启动 60 秒后首次执行，因此表现为「第一次对话后断开」。现在保留任务改由独立子进程 `bridge.js retain` 执行，supervisor 只等待并解析一行 JSON 结果，数据库再大也不阻塞引擎与对话。
- 引擎崩溃重启或模式切换不再先还原再写回 Cursor 的 `http.proxy`：Cursor 每次看到代理变化都会重建传输层，正在进行的对话会立即断开。替换引擎沿用已记录的代理端口，代理设置全程不动；只有真正断开（连接文件失效、外部改动代理、停止后台）才还原。
- Magpie 网关目录连续失败时不再停止正在运行的引擎：运行中的引擎仍持有上一份完整目录，supervisor 改为发布带 `warning` 的 `connected` 状态并持续重试，网关恢复后自动回到正常状态；只有没有引擎在跑且超过「网关断线容错」时才回退到 Cursor 自带后端。
- `connection.json` 写到一半或处在 unlink/rename 间隙时不再误判为断开：引擎存活期间容忍 5 秒的解析失败，持续无效才按断开处理，避免 Magpie 更新目录时打断对话。
- Windows 后台的 `console.log` / `console.error` 现在镜像写入 `supervisor.log` / `supervisor-error.log`（4 MiB 轮转一份 `.1`），无控制台运行时也能从控制台「日志与诊断」看到启动、重启、网关告警与错误。
- 修复 Windows 自启动 VBS 被安全软件拦截时 setup 直接报错退出（issue #2）：启动文件夹写入失败时自动改用 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 注册表项，命令指向安装目录下隐藏窗口的 `supervisor-launch.vbs`；两种方式都不可用时只打印警告并继续启动后台服务，setup 不再中止。卸载会同时清理启动文件夹 VBS、兜底 VBS 与注册表值，控制台「后台服务」也能识别两种自启动形式。
- 新增 `test/retention.test.js`（子进程参数、结果解析、失败与超时），supervisor 与 install 用例覆盖保留任务不阻塞主循环、引擎崩溃不触碰代理、目录持续故障保留引擎、连接文件半写入、Windows 注册表兜底/全被拦截/双形式卸载。
- 测试：全量 134 项；本机 Windows 119 通过、15 项按平台跳过，macOS/Linux 跳过项相应减少。
- 版本号升至 0.2.37；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.36（参数卡片默认收起与 Cursor 3.31.17 兼容）

- 「可编辑参数」改为折叠卡片，默认收起，点击标题或右侧箭头展开；收起时标题右侧显示当前运行模式（如「默认模式 · 展开编辑」），展开后的编辑、保存与提示行为不变。
- 折叠卡片的卡片外壳（去内边距、标题布局、展开箭头、状态文字）抽成共享规则，「模型显示名」「数据库管理」「可编辑参数」三张卡片复用同一套样式；键盘聚焦 `summary` 时显示焦点环。
- 修复保存后状态滞后：`POST /api/settings` 写盘后清空 2 秒概览缓存，控制台保存成功后同步更新本地快照并立即刷新摘要，运行模式不再在「已保存」提示后短暂显示旧值。
- 参数表单的 9 个控件补充 `aria-label`，屏幕阅读器可读出参数名与单位，不再只读到「秒 / MB / 天」。
- 修复窄屏展开参数卡片时出现横向滚动：`?` 提示气泡隐藏时不再保留布局盒；提示改为悬浮/聚焦即时显示。
- Cursor 已实测范围更新为 3.28.x–3.31.17；控制台对 3.31.17 显示「已实测」，超出范围仍标记「未验证」。
- 同步 README、`docs/plugin-usage.md`（含适用版本与安装示例）与 `docs/promo-article.md` 中的适配范围与参数卡片描述。
- 兼容测试更新：实测用例加入 3.31.17；全量 123 项，118 通过、5 项按平台跳过。
- 版本号升至 0.2.36；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.35（Orca 接管改为持久配置）

- 修复 Windows 包装器标记识别：Windows 版包装器以 `rem Managed by Cursor Bridge` 写入，此前标记检查只认 POSIX 的 `# Managed by Cursor Bridge`，导致安装后显示「未安装」且无法移除；现两种注释形式都按桥接管理处理。
- 修复包装器身份依赖进程 PATH 的问题：后台服务（launchd/systemd）与控制台/setup 的 PATH 不同，会把桥接自己写入的 override 误判为用户自定义命令（关闭失效），或补写一个从未安装的 `<root>/bin/cursor-agent-bridge`。现改为按磁盘上带标记的包装器文件识别与实际安装位置，身份不再随进程环境漂移；包装器未安装时跳过注入，不写死路径。
- 修复 Orca 配置写入的跨进程临时文件冲突：临时文件名加入进程号，setup、控制台与 supervisor 并发写入不再互相截断或改名。
- 测试脚本 `manual-lifecycle.mjs` 使用 `CURSOR_BRIDGE_HOME` 隔离 Orca 配置，避免 live 测试改写真实用户目录。
- 「可编辑参数」改为四组多行布局（运行与引擎 / 接管与集成 / 模型与日志 / 数据保留）；9 项说明从常驻文字改为 `?` 悬浮提示，点击可固定、点击外部或 Esc 关闭，触屏同样可读。
- 「可编辑参数」新增「接管 Orca 聊天」下拉（开启=自动维持 / 关闭，默认开启），写入 `bridge-settings.json` 的 `orcaTakeover`；下方「Cursor CLI 接管」卡片的两个按钮同步回写同一意图，两处状态不再分叉。
- Orca 运行中切换不再报错：意图立即保存，`lib/orca.js` 新增 `reconcileOrca`，由 supervisor 在 Orca 退出后自动补写或移除 `agentCmdOverrides.cursor`（设置变更立即执行，其余每 30 秒重试一次）；实际写入或移除只记录一次日志。
- setup 读取同一设置：关闭后重跑 setup 不再无条件写回兜底配置；Orca 已配置自定义 cursor 命令时始终跳过。
- 关闭只停用 Orca 配置兜底，「官方入口」接管保持独立；控制台「Orca 聊天」状态会如实区分「已接管 / 等待 Orca 退出 / 已关闭 · 官方入口仍接管」。
- 测试：新增设置校验、`reconcileOrca` 分支与 supervisor 调度用例；全量 122 项，117 通过、5 项按平台跳过。
- 版本号升至 0.2.35；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.34（Orca 聊天接管与官方入口接管）

- 新增官方入口接管：setup 将 `~/.local/bin/cursor-agent` 替换为桥接包装器，官方入口保留为 `cursor-agent-official`；Orca 聊天、终端、脚本等所有直接调用 `cursor-agent` 的入口统一走桥接。控制台新增「官方入口」状态与「接管官方入口 / 恢复官方入口」按钮，`/api/cursor-agent` 新增 `entry` 状态与 `entry-install` / `entry-remove` 动作。
- 根因：Orca 的「启动聊天」直接 spawn `cursor-agent --list-models` / `cursor-agent acp`，不经过登录 shell，且忽略 Orca 自己的 `agentDefaultEnv` / `agentCmdOverrides`（实测其 ACP 进程只带 `CURSOR_CONFIG_DIR`，无 `HTTPS_PROXY`）。
- 新增 `lib/orca.js`：检测 `orca-data.json` 并写入 Orca 配置作为兜底（不会覆盖用户已有的自定义命令；Orca 运行中则跳过）。uninstall 同时恢复官方入口并清理 Orca 配置。
- 官方 CLI 自更新会重建 `cursor-agent` 入口；重跑 setup 或点控制台「接管官方入口」即可修复。Orca 的模型目录会持久缓存旧列表，接管后若仍显示官方模型，重启一次 Orca 即可。
- 测试：新增入口替换与 Orca 用例；全量 113 项，108 通过、5 项按平台跳过。
- 版本号升至 0.2.34；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.33（Cursor CLI 接管）

- 新增 Cursor CLI（`cursor-agent`）接管：CLI 与 IDE 使用同一套 `agent.v1` / `BidiAppend` 协议，共用原生桥接与 Magpie 模型目录，无需改动引擎。
- 新增 `lib/cursor-agent.js`：CLI 探测、`--version` 解析、`agent-env` 环境文件与 `cursor-agent-bridge` 包装器的生成/安装/移除；同名但非桥接生成的文件不会被覆盖或删除。
- supervisor 随 `status.json` 同步维护 `agent-env`：代理端口变化时原子重写，断开/停止时删除，包装器自动退回直连。
- 控制台新增「Cursor CLI 接管」卡片：CLI 版本与已实测标记、代理端口、环境文件、包装器状态，支持安装/移除包装器与复制启动命令；新增 `GET/POST /api/cursor-agent`。
- 「可编辑参数」新增「接管 Cursor CLI」开关（即时生效，**默认开启**）：在 `~/.zshrc` / `~/.bashrc` 写入带标记的同名 shell 函数，交互式 shell 直接输入 `cursor-agent` 即注入代理；仅替换标记块，可随时停用，Windows 不支持。setup 默认写入，uninstall 移除；折叠卡片保留详细状态与包装器操作。
- 新增 cursor-agent 独立版本门禁：已实测 `2026.11.19`，低于/高于范围分别提示升级或先验证。
- setup 自动安装包装器（优先 `~/.local/bin`），uninstall 仅移除带标记的包装器。
- 端到端实测：`--list-models` 返回 Magpie 模型、`-p` 对话、文件写入与 shell 工具回环均走本地引擎；调研与复现命令见 `docs/cursor-agent-takeover.md`。
- 测试：新增 13 项 cursor-agent 用例；全量 101 项，96 通过、5 项按平台跳过。
- 版本号升至 0.2.33；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.32（Cursor 3.31.3 兼容）

- Cursor 已实测范围更新为 3.28.x–3.31.3；控制台对 3.31.3 显示「已实测」，超出范围仍标记「未验证」。
- 同步 README、`docs/plugin-usage.md` 与 `docs/promo-article.md` 中的适配范围表述。
- 兼容测试更新：实测用例加入 3.31.3，超出范围用例改用 3.32.0（原 3.31.0-insider 已落入新范围内）。
- 推广文标题改用 cursor-bridge 简称，便于阅读。
- macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.32；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.31（停止按钮、3.30.20 兼容与 Magpie 图文教程）

- 控制台新增「停止」按钮：停止 supervisor 与原生引擎、还原 Cursor 代理设置，不卸载服务、不删除数据；再次点「启动」恢复。`POST /api/action` 新增 `stop`，并在停止后写入 `state: stopped` 状态。
- Cursor 已实测范围更新为 3.28.x–3.30.20；控制台对 3.30.20 显示「已实测」，超出范围仍标记「未验证」。
- 新增 `docs/plugin-usage.md` 图文教程：Magpie 基础概念、供应商维护、模型与路由组、两层可见性、Agent 连接、控制台入口（侧栏 / Agent 菜单 / 已安装插件）、数据库、最近调用、日志自检、更新与卸载。
- 教程包含 9 张真实截图：Magpie 添加供应商、Agents 页面、已安装插件行、侧栏「Cursor 桥接控制台」入口，以及控制台总览/模型/数据库/最近调用/日志诊断；本地路径、PID、模型名与敏感数据已脱敏或替换为示例。
- 新增 `docs/promo-article.md` 推广短文（292 字）：面向普通用户说明 Magpie + 桥接插件的作用与四步用法，含供应商、Agents 与控制台截图；图片与详细教程均使用 GitHub 绝对地址，开头/结尾附项目地址。
- 测试更新版本范围与示例版本；macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.31；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.30（折叠卡片状态文字对齐与 GitHub 入口修复）

- 控制台「模型显示名」「数据库管理」「最近调用」「日志与诊断」四张折叠卡片的状态文字（展开后编辑 / 展开时统计 / 展开时读取）改为与右侧展开箭头同组右对齐，不再停留在卡片中部。
- 修复 GitHub 入口在 Magpie WebView 中点击不跳转：`target="_blank"` 被 WebView 阻止；点击改由 `/api/open` 的 `github` 目标调用本机默认浏览器（macOS `open` / Windows `explorer` / Linux `xdg-open`），地址仍来自 `package.json`。
- macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.30；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.29（控制台 GitHub 入口）

- 控制台顶部「刷新页面」右侧新增 GitHub 仓库入口；地址从 `package.json` 的 `homepage` / `repository` 解析，未配置或非 GitHub 地址时自动隐藏。
- 链接地址由服务端以 JSON 注入页面，避免字符串拼接注入；使用 `target="_blank"` 与 `rel="noreferrer"` 在新标签页打开。
- 测试新增页面包含仓库地址、无 `__REPO_URL__` 残留的断言；macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.29；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.28（最近调用视图与更新检查）

- 新增「最近调用」卡片与 `GET /api/calls`：从 `llm_calls` 按 `created_at_ms` 索引读取最近 25/50/100 条，显示时间、模型、状态、耗时、输入/输出/总 token、HTTP 状态与错误摘要；支持「只看错误」，错误内容复用日志脱敏规则；旧版引擎缺少新遥测列时自动回退到基础字段。
- 新增更新检查 `GET /api/update`：读取 GitHub latest Release，与当前 `installation.json` 版本比较，返回当前/最新版本、Release 地址、安装方式（source/unknown）、是否可一键升级与手动命令；成功结果缓存 10 分钟。
- 新增一键升级 `POST /api/update`：仅在「干净源码 checkout + origin 指向本仓库 + 存在更新」时执行 `git fetch --tags`、`git merge --ff-only <tag>` 与 `setup.command`，要求 `confirm:true`；Magpie 托管或源码有未提交改动时返回明确的手动升级命令，不擅自改写。
- 控制台顶部新增「检查更新」，发现新版本时显示版本对比、Release 链接、升级/复制命令按钮；升级完成后提示刷新页面或重启 Magpie 加载新控制台。
- 测试新增最近调用字段/排序/错误脱敏/缺失数据库、版本比较；macOS 本机 88 项测试 83 通过、5 项按平台跳过。
- 版本号升至 0.2.28；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.27（Cursor 版本探测、分层自检与模型管理）

- 新增 Cursor 版本探测：从 macOS `Contents/Resources/app/package.json` 与 Windows/Linux `resources/app/package.json` 读取版本，与已实测范围 3.28.x–3.30.8 比较；控制台概览显示「已实测 / 未验证」，诊断包同步包含版本与兼容提示。
- 新增分层自检（`control/selftest.js`、`POST /api/selftest`）：依次检查插件版本、Magpie 连接、引擎 PID、代理端口 TCP、经本地代理到 `api2.cursor.sh` 的 TLS 握手与本机 CA、网关模型目录，以及可选的极短模型请求（默认勾选，可能计费）。结果以检查表显示失败层与耗时；它覆盖到模型层，Cursor Bidi/RunSSE 的原生往返仍由构建侧的 `magpie_smoke` 示例覆盖。
- 模型管理增强：`bridge-settings.json` 新增 `modelHidden`，控制台模型表格新增「菜单」勾选、搜索框与行内「测试」；「保存全部」一次保存名称、顺序与隐藏项。当前选中的模型即使被隐藏也始终保留，避免目录校验失败导致引擎停止。
- 新增 `POST /api/agent/test`：校验模型仍在 Magpie 目录后，发送一条 `max_tokens=8` 的极短请求并返回延迟与文本；受控制口令与 Host/Origin 校验保护。
- 测试新增 Cursor 兼容矩阵、版本文件读取、自检分层（含 CONNECT 拒绝、TCP 可达性）、模型隐藏/保留当前模型、模型测试接口；macOS 本机 86 项测试 81 通过、5 项按平台跳过。
- 版本号升至 0.2.27；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.26（数据库保留策略与日志诊断）

- 新增自动保留策略：`bridge-settings.json` 增加 `tracesRetentionDays`（默认 7 天）与 `sessionsRetentionDays`（默认 0=关闭）；supervisor 每 6 小时在后台分批删除过期调用日志/历史会话，不中断对话、不执行 VACUUM，轻量模式下跳过。删除按批提交并启用 busy timeout，失败时 1 小时后重试，结果写入 `retention.json`。
- 控制台「可编辑参数」新增两项保留天数；概览新增「自动清理」一栏，显示上次执行时间、删除的调用/会话数量或失败原因。
- 新增日志与诊断：控制台折叠卡片可读取 `engine.log` / `supervisor.log` / `supervisor-error.log` 尾部（100–1000 行），按证书、端口、网关、协议、连接停滞、启动超时、代理改动归类并给出操作建议；「导出诊断包」把状态、设置、版本、平台、保留结果与脱敏日志写入 `data/diagnostics/diagnostics-<时间>.json` 并返回路径，避免 WebView 下载限制。
- 日志脱敏统一覆盖 `Authorization: Bearer`、`sk-`、JSON/键值形式的 `key`/`token`/`secret`/`password`；诊断包不包含 Magpie 网关密钥。
- 新增 `control/diagnostics.js`（尾部读取/脱敏/归类）、`GET /api/logs`、`GET /api/diagnostics`；控制台数据库管理仍保持手动清理、备份与 `quick_check` 不变。
- 测试新增自动保留（在线分批、关闭范围、lite 跳过）、日志尾部与截断、脱敏、错误归类、日志 API 与诊断包凭据隔离；macOS 本机 76 项测试 71 通过、5 项按平台跳过。
- 版本号升至 0.2.26；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.25（CI 修复：Linux 单元文件测试按平台跳过）

- 修复 GitHub Actions Windows 作业失败：`linux service unit` 用例在 Windows 上仍会执行，`path.join` 生成反斜杠路径导致断言失败。该单元文件只在 Linux 安装路径生成，测试现与 `linux activation` 等用例一致，按 `IS_LINUX` 跳过；Linux CI 仍完整覆盖。
- 版本号升至 0.2.25；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.24（核心可靠性：supervisor 测试、三平台 CI、清理备份）

- 新增 `lib/supervisor.js`：把连接判定、引擎启停/重启、网关断线宽限、模式切换、模型目录热更新与代理恢复从 `bridge.js` 抽成依赖注入的状态机；`bridge.js` 保留锁、状态文件、日志轮转与信号处理。行为保持不变，所有副作用可测试。
- 新增 9 项 supervisor 测试：未连接、首次启动、网关短暂失败与恢复、运行模式重启、显示名热更新、外部代理改动暂停、引擎崩溃重启、先还原代理再终止引擎、启动即退出报错。
- 新增 `.github/workflows/test.yml`：macOS / Ubuntu / Windows 三平台运行语法检查与全部测试；Linux 额外安装 `sqlite3` 并校验 `source.patch` 与 `source-linux.patch` 可依次应用。
- 数据库清理新增备份与完整性检查：`VACUUM INTO` 在删除前生成一致快照（包含 WAL 已提交内容），默认目录 `data/backups`，保留最近 3 份；服务端默认仅对 `sessions` / `all` 备份；控制台按范围设置默认值（`sessions` / `all` 勾选，`traces` 不勾选），可手动调整。清理后执行 `PRAGMA quick_check`，结果随响应返回并在控制台提示。
- 控制台数据库清理卡片新增「清理前备份数据库」开关；确认文案与结果提示包含备份路径、大小与检查结果。
- 测试新增 supervisor 状态机与数据库备份/保留策略用例；macOS 本机 67 项测试 63 通过、4 项按平台跳过。
- 版本号升至 0.2.24；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.23（P0 止血：版本单一来源与安装复用）

- 修复控制台数据库清理前的等待竞态：`databasePending` 是 `{deep, promise}` 包装对象，之前 `await databasePending` 会立即返回，正在进行的统计读事务并未结束，VACUUM 仍可能与其抢锁；改为 `await databasePending.promise`，清理前真正等待统计读结束。
- 修复连接文件候选读取：`safeConnection` 之前遇到第一个“存在”的 `connection.json` 就停止，若该文件损坏（半写、旧路径），不会再尝试后续候选，控制台误报“未连接”。新增 `readConnection()` 逐个解析，损坏则继续；Windows/Linux 的双路径兜底真正生效。
- 新增 `version.js` 作为运行时版本单一来源：`agent.js`、`bridge.js` 与控制台 User-Agent 统一从它读取；`verifyPackage` 校验 `version.js`、`package.json`、`integrity.json` 与原生引擎版本一致，测试断言改为动态读取，避免发版漏改。
- 移除 `package.json` 中不存在的 `npm-shrinkwrap.json` 发布条目（项目无运行时 npm 依赖），README 的发版同步说明改为 `version.js` / `package.json` / `integrity.json` / 原生引擎四处。
- 安装器 release 复用：stage 前计算载荷、引擎摘要与运行时身份（size/mtime）指纹；同版本同内容直接复用已有 release，内容或运行时变化才新建。`release.json` 最后写入，作为完整落盘的标记；各平台 `pruneReleases` 只保留当前激活的 release。macOS 之前每次启动/重启/清理都会新增一份 100MB+ release 且从不清理，现已与 Windows/Linux 一致。
- Magpie 模型目录同步改为实时名称优先：网关返回的 `name` / `context_window` 覆盖 `connection.json` 里记录的旧副本，Magpie 中改名后无需重新连接即可在 Cursor 菜单看到；仅在网关缺字段时回退。
- `package.json` 增加 `engines.node >= 20`，明确 Node 与 Bun 的运行基线。
- 测试新增：release 复用与内容变化失效、release 剪枝、连接候选跳过损坏文件、网关名称实时优先与 User-Agent 版本；版本配对测试改为读取 `version.js`。macOS 本机 57 项测试 53 通过、4 项按平台跳过。
- 版本号升至 0.2.23；原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.22（模型显示名与排序增强）

- 「模型显示名」改为独立折叠卡片：默认收起，与「数据库管理」交互一致；展开时才读取模型目录并渲染表格。
- 新增操作列与单行保存：每个模型一行，行内「保存」只更新该模型的显示名，不影响其他模型、顺序或其他设置。
- 支持拖动行调整 Cursor 菜单顺序：拖动后自动保存到 `modelOrder`；拖到表格外自动恢复原顺序；底部「保存全部」一次保存名称与顺序。
- `bridge-settings.json` 新增 `modelOrder`（模型 ID 顺序数组）；未列出的模型按 Magpie 目录顺序追加。supervisor 在写入 `effective.json` 前先排序再应用显示名，引擎热更新目录，约 2–4 秒生效，无需重启。
- 模型列文字改为正常前景色；保存按钮位于卡片右侧；显示名与顺序只影响 Cursor 菜单，不改变模型 ID、路由与计费。
- 测试新增 `modelOrder` 校验、排序映射与 API 保存用例；版本号升至 0.2.22，原生引擎不变（`engineVersion` 仍为 0.2.15）。

## 0.2.21（模型显示名自定义）

- 控制台「可编辑参数」新增「模型显示名」：模型列表中的每个模型都有一个显示名输入框，留空使用 Magpie 原名；只覆盖写入 `effective.json` 的 `name`，模型 ID 不变，因此路由、计费与连接语义完全不受影响。
- 配置写入 `bridge-settings.json` 的 `modelNames`（模型 ID → 显示名），由 supervisor 在同步模型目录时应用。显示名变化会更新 `effective.json`，引擎热更新模型目录，**不需要重启引擎或中断当前对话**。
- 保存采用增量合并：只修改当前列出的模型，未展示模型（网关离线或目录未加载）的配置会保留；清空输入表示清除该模型的覆盖。
- 校验：显示名 trim 后最多 80 字符，最多 200 条；非法项在保存时返回 400 并指出具体模型；非严格读取时丢弃非法项并回退。
- 控制台保存后提示「Cursor 菜单将在数秒内刷新」，README 与 Agent notice 同步说明；测试新增显示名校验、映射与 API 保存用例。
- 版本号升至 0.2.21；原生引擎源码未改动，各平台引擎仍固定为 `engineVersion` 0.2.15。

## 0.2.20（macOS Intel x64 适配）

- 新增 macOS Intel x64 原生引擎 `bin/darwin-x64/cursor-magpie-bridge`，并在 `integrity.json` 增加 `platforms.darwin-x64` 摘要；arm64 保持历史布局 `bin/cursor-magpie-bridge`，`enginePathFor()` 在 darwin 上按架构分流，旧包仍可读取。
- 安装器解除 Intel Mac 限制：`darwin` 的 `arm64` 与 `x64` 均受支持，LaunchAgent、证书信任、控制台与卸载流程完全一致；不再要求 Intel Mac 自行构建。
- 新增 `scripts/build-native-macos-x64.sh`：在 Apple Silicon 上安装 `x86_64-apple-darwin` target 并交叉编译（`CMAKE_OSX_ARCHITECTURES=x86_64`），产出 Intel 引擎并更新分平台摘要；Rosetta 可用时直接执行 `--version` 自检，否则用 `strings` 校验版本常量。
- README 更新平台支持、前置条件、目录结构、构建流程与故障排查；测试新增 darwin x64 引擎路径断言。
- 版本号升至 0.2.20；原生引擎源码未改动，macOS / Windows / Linux 引擎仍固定为 `engineVersion` 0.2.15。

## 0.2.19（Linux 适配）

- 新增 Linux x64 / arm64 完整支持：随包原生引擎 `bin/linux-<arch>/cursor-magpie-bridge`、按架构分目录、纳入 `integrity.json` 的 `platforms.linux-x64|arm64` 摘要；`lib/platform.js` 的 `enginePathFor()` 与 `serviceSupported` 同步扩展。Linux 产物以 glibc 2.34（Debian 12 / Ubuntu 22.04）为基线，并以 vendored 方式静态链接 OpenSSL，不依赖目标系统的 `libssl` 版本；arm64 产物在 amd64 容器内交叉编译，无需拉取额外的 Docker 镜像。
- 新增 systemd 用户单元守护：安装器写入 `~/.config/systemd/user/local.magpie.cursor-bridge.service`（`Restart=on-failure`、`UMask=0077`、日志追加到 `supervisor.log` / `supervisor-error.log`），执行 `daemon-reload` 与 `enable --now`；停止、重启、卸载均走 `systemctl --user`，并等待 supervisor/引擎退出。
- 无 systemd 用户实例（容器、部分 WSL、精简发行版）时回退为**分离进程**立即启动，单元文件保留供下次登录接管；systemd 明确拒绝单元时自动 `disable`，避免每次登录重复失败。
- Linux 证书信任全程无需 root：把 CA 路径写入 Cursor 的 `~/.config/Cursor/argv.json`（`certificate-authority`，保留原文件注释），并在存在 `certutil` 时导入用户 NSS 库 `~/.pki/nssdb`；两条路径都会写入 `data/ca/trusted.json` 指纹标记，系统级 CA 仅打印可选命令提示。
- 新增 Linux 专属引擎补丁 `source-linux.patch`：`is_installed()` 在系统 anchor 之外同时接受 Cursor `argv.json` 与 NSS 导入标记，使其与零 root 安装方式一致；macOS / Windows 的引擎判定与二进制不受影响。
- 新增构建入口：`scripts/build-native-linux.sh`（Linux 主机原生构建）与 `scripts/build-native-linux-docker.sh`（在 macOS/Linux 上用 Docker 构建 x64 与 arm64，带 Cargo 缓存卷）；构建前依次应用 `source.patch` 与 `source-linux.patch`，并以 `integrity.json` 的 `engineVersion` 校验 `--version`。
- 控制台在 Linux 启用「启动 / 状态 / 重启」：安装入口统一为 `bash setup.command`，服务状态读取单元文件与 `supervisor.lock`，停止时调用 `systemctl --user stop` 并兜底终止残留进程；页脚、命令提示与 Agent notice 同步更新。
- Linux 每次 setup 后清理旧 release，只保留当前版本；卸载时删除 systemd 单元并 `daemon-reload`。
- 测试新增 Linux 路径、引擎布局、systemd 单元、`argv.json`（保留注释）、NSS 导入与信任标记用例；macOS 专属用例改为按平台跳过。验证结果：macOS 本机 46 项通过；Debian 12 容器内 45 项通过（5 项 Windows 专属跳过）；完成 `setup → argv.json/NSS → 无 systemd 回退 → 卸载` 端到端冒烟；arm64 产物经 QEMU 执行 `--version` 返回 0.2.15。
- 版本号升至 0.2.19；macOS / Windows 引擎构建不变（`engineVersion` 仍为 0.2.15），Linux 引擎由同一上游提交 + Linux 信任补丁构建。

## 0.2.18（易用性：控制台一键连接模型）

- 控制台新增「连接模型」卡片：未连接时直接列出 Magpie 模型目录（读取 `~/.config/magpie/gateway.json` 中的本机网关地址并请求 `/v1/models`，只访问 `127.0.0.1`），选择一个模型点「连接并启动」即可。后台未运行时自动先执行一次 setup，因此首次安装也能一键完成「安装 → 选择模型 → 引擎运行」。
- 连接通过 Magpie 自己的 CLI（`magpie cursor-bridge <model>`）完成，`magpie ls`、Magpie Agents 页面与 `connection.json` 保持一致；连接后控制台最多等待 20 秒，直接显示引擎是否已启动。
- 原生引擎状态区分「等待连接 / 启动中… / 启动失败 / 未运行」：未选择模型时显示「等待连接」而不是令人误解的「未运行」，并在提示中说明这是正常待机状态。
- 新增 `GET /api/agent/models` 与 `POST /api/agent/connect`，均受控制口令与 Host/Origin 校验保护；`createControlServer` 支持注入连接实现以便测试。
- README 补充「未连接 = 待机」说明与一键连接方式；版本号升至 0.2.18，原生引擎不变（仍固定为 0.2.15）。

## 0.2.17（Windows 连接修复）

- 修复 Windows 下「启动」后原生引擎始终未运行：Magpie 的 Agent 沙箱不暴露 `process`，`agent-platform.js` 因拿不到平台信息回退到 macOS 布局，`connection.json` 实际写入 `%USERPROFILE%\.config\magpie-cursor-bridge\`；而 supervisor 只轮询 `%APPDATA%\magpie-cursor-bridge\`，永远处于 `disconnected`，因此不会拉起引擎。现在 `lib/platform.js` 新增 `connectionFilesFor()`，supervisor 与控制台按顺序读取两个候选位置（`%APPDATA%` 优先，`~\.config` 兜底），macOS/Linux 仍只有原路径。
- 控制台概览的 `connection` 与 supervisor 使用同一组候选路径，连接状态不再误报「未连接」。
- 版本号升至 0.2.17；原生引擎未改动，仍由 `integrity.json` 的 `engineVersion` 固定为 0.2.15 并按 SHA-256 校验。

## 0.2.16（Windows 适配修复）

- 修复 Windows「启动」失败（控制台提示「命令退出码 1」）：`schtasks /SC ONLOGON` 需要管理员权限，普通账户只会得到「拒绝访问」。Windows 改为在用户启动文件夹写入隐藏窗口的 `.vbs` 启动器，并立即以分离进程启动 supervisor，安装与登录自启均无需提权；0.2.15 预览版留下的计划任务会在安装/卸载时自动删除。
- 修复证书信任：随包引擎只把 LocalMachine Root 中的证书视为受信任，之前的 `certutil -addstore -user Root` 永远无法通过引擎的 `requires an already trusted CA` 检查（引擎以退出码 1 结束）。现在先读取本机 Root，必要时通过一次 UAC 提权安装并回读验证；之后启动不再询问。取消授权时会给出明确提示。
- Windows 停止后台时同时终止 supervisor 与其派生的原生引擎：TerminateProcess 不会触发 Node/Bun 的退出清理，只杀 supervisor 会把引擎留成孤儿；终止前校验命令行，避免进程号被无关程序复用时误杀。
- Windows 下探测进程命令行、运行安装器与数据库 CLI 时统一隐藏窗口（`windowsHide`），避免状态轮询与「启动」操作闪出控制台窗口；该参数在 macOS/Linux 上无效果。
- `magpieConfigDirFor()` 在 Windows 改用 Magpie 实际使用的 `%USERPROFILE%\.config\magpie`（`magpie data` 报告的位置）。之前指向 `%APPDATA%\magpie`，安装器读不到 `plugins.json`，会重复登记插件，导致两个控制服务争用 3580 端口并反复输出 `EADDRINUSE`。检测到重复登记时会提示但不擅自删除。
- Windows 每次 setup 后清理旧 release（每份约 100–190 MB），只保留当前版本。
- 控制台在 Windows 改为读取启动文件夹与 `supervisor.lock` 判断后台状态，不再查询计划任务；「重启」提示与页脚同步更新。
- 数据库面板在缺少 `sqlite3` 可执行文件时自动改用 Magpie 内置 Bun 的 `bun:sqlite`（Windows 默认没有 sqlite3）；macOS 仍优先使用系统 sqlite3，行为不变。
- 测试适配 Windows：路径断言进入临时沙箱、跳过 Unix 文件权限断言、证书与激活用例按平台分支，数据库用例在无 sqlite3 时跳过。
- 版本号升至 0.2.16。原生桥接源码未改动，沿用已发布的 0.2.15 引擎构建；`integrity.json` 新增 `engineVersion` 单独固定随包引擎版本，插件版本与引擎版本分别校验（旧包缺少该字段时仍要求两者完全一致，macOS 行为不变）。

## 0.2.15（本地增强版）

- 新增 Windows x64 原生引擎：`bin/win32-x64/cursor-magpie-bridge.exe`，交叉编译产物为自包含 PE（仅依赖 Windows 系统 DLL），并纳入 `integrity.json` 的分平台摘要。
- `bridge.js` 按平台选择引擎（Windows 为 exe），Windows 下跳过 Unix `umask`。
- 安装器支持 Windows：证书信任改用 `certutil -addstore -user Root`，后台通过计划任务 `local.magpie.cursor-bridge`（登录自启 + 立即运行）守护，卸载时删除任务；`stage` 只携带当前平台的引擎与运行时。
- 控制台在 Windows 上启用「启动 / 重启」：通过宿主运行时执行 `install.js`，停止时结束计划任务并终止 supervisor/engine；状态查询走 `schtasks` + `supervisor.lock`。
- 修复 `source.patch` 中 `tokio::signal::unix` 缺少 `#[cfg(unix)]` 保护导致 Windows 编译失败的问题，改用跨平台的 termination future。
- 新增 `scripts/build-native-windows.sh`，在 macOS 上用 mingw-w64 交叉编译 Windows 产物并更新分平台摘要。
- 版本号升至 0.2.15，macOS 与 Windows 原生桥接按新版本号重建。

## 0.2.14（本地增强版）

- 修复 0.2.12 引入的插件加载回归：Magpie 的 agent 沙箱只解析 `agent.js` 同目录模块并拒绝 `node:` 内置模块，之前 `agent.js` 直接导入 `node:os` / `node:path` / `lib/platform.js`，导致插件清单加载失败、侧栏与 Agent 行异常。
- 平台路径计算移入无导入的 `agent-platform.js`（仅使用 `globalThis.process`，缺失时回退 macOS 默认值），`agent.js` 改为导入同目录模块。
- 修复 0.2.12 引入的稳定副本缺依赖问题：`setup.command` 注册的 `~/.local/share/magpie-cursor-bridge` 只复制了 `control`/`ui`，而 `control/host.js` 已依赖 `../lib/platform.js`；现在同时复制 `lib`、`vendor` 与 `agent-platform.js`。
- `lib/install.js` 的 payload 与 `package.json` 的 `files` 加入 `agent-platform.js`，确保发布包与 release 目录包含该文件。
- 版本号升至 0.2.14，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.13（本地增强版）

- 数据库统计从三次全表扫描降为一次：`messages` 的行数、按天增长与会话分布共用一次 `GROUP BY`；实测 2.6GB 库从 3.0 秒降至 2.3 秒。
- 内容块（`blobs` / `blob_edges`）的体积改为按需统计：默认快速统计跳过逐行读取 blob 正文，控制台新增「精确统计」按钮补齐；实测精确统计 3.4 秒。
- 修复 `engine.log` 运行期不轮转的问题：改为按累计写入量轮转，不再依赖 supervisor 重启；超过上限时滚动到 `engine.log.1`。
- Cursor `settings.json` 按 mtime/size/inode 缓存解析结果，supervisor 每 2 秒的代理检查不再重复解析同一份 10–50KB JSONC。
- Magpie `plugins.json` 同样按文件标识缓存，2 秒端口轮询不再重复解析。
- 控制台状态接口增加 2 秒快照缓存，多面板并发轮询只执行一组 `ps`/`launchctl`。
- `/api/settings` 写操作串行化，避免两个面板同时保存时互相覆盖。
- 前端轮询在页面隐藏时退避到 30 秒。
- 原生 SQLite：WAL 下 `synchronous` 调整为 `NORMAL`（崩溃最多丢失最近事务，不损坏数据库），每连接缓存 8MB、mmap 64MB，改善多会话并发写入与读延迟。
- 版本号升至 0.2.13，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.12（本地增强版）

- 新增 `lib/platform.js` 跨平台抽象层：配置/数据目录、Cursor 配置与安装目录、Magpie 配置目录、进程命令行探测、打开路径、`sqlite3` 与 `bash` 探测全部按平台解析；macOS 的路径与行为保持不变。
- Windows：配置与数据目录改用 `%APPDATA%` / `%LOCALAPPDATA%`，存在旧 `~/.config` 数据时自动沿用；进程探测改用 PowerShell；打开路径改用 `explorer`；`renameSync` 在目标文件被占用时短暂重试。
- Linux：配置与数据目录遵循 XDG，打开路径改用 `xdg-open`。
- 非 macOS 平台：安装器、证书信任与服务守护明确提示「仅 macOS」；控制台禁用「启动/重启」并显示原因，「状态」仍可读取 `status.json`。
- `package.json` 移除 `os: darwin` 与 `cpu: arm64` 的硬限制（原生引擎仍需对应平台构建产物）；`agent.js` 的 Cursor 目录与连接文件路径改为按平台计算。
- 新增 `test/platform.test.js` 覆盖 macOS / Linux / Windows 三套路径布局。
- 版本号升至 0.2.12，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.11（本地增强版）

- 修复控制台在插件重载、端口切换或升级后提示「控制口令无效」的问题：收到 403 且错误为「控制口令无效」时自动重新加载页面以获取当前令牌；15 秒冷却避免异常环境下的重载循环，冷却期内改为明确提示手动刷新，不再误报「控制服务不可达」。
- 控制台头部新增「刷新页面」按钮（重新加载页面并获取当前口令）；原「刷新」按钮更名为「刷新状态」（仅重新读取运行状态，不更新口令），避免两者语义混淆。
- 版本号升至 0.2.11，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.10（本地增强版）

- 控制台新增「数据库管理」卡片：按会话与消息、检查点、运行与工具调用、请求调用日志、内容存储（blob）、配置与系统六类展示 `bridge.db` 的表行数与内容体积，并给出数据库文件、WAL、索引与空闲页、页大小及最近写入时间。
- 新增最近会话与近 7 天消息增长视图，便于判断历史数据分布。
- 新增分级清理：调用日志（`llm_calls` / `cursor_run_traces`）、按天清理历史会话（blob 内容保留）、仅 VACUUM 压缩、清空全部运行数据（保留模型配置与服务设置）。清理前暂停桥接，完成后自动重启；全量清空需输入「清空全部」二次确认。
- 统计与清理通过系统自带 `/usr/bin/sqlite3` 执行，只读统计不持有长期连接；内容体积按 UTF-8 字节计算，避免中文文本被低估。
- 快捷入口新增「数据目录」。
- 版本号升至 0.2.10，原生桥接按新版本号重建并重算 `integrity.json` 摘要。

## 0.2.9（本地增强版）

- 修复通过 Magpie 插件页从 GitHub 安装后启动报 `Cannot find package 'jsonc-parser'` 的问题：`jsonc-parser` 以 ESM 运行时形式 vendored 到 `vendor/jsonc-parser`，不再依赖 `npm install`。
- staging 与安装校验改为读取 vendored 目录；移除 `package.json` 的 npm 依赖与 `npm-shrinkwrap.json`。
- 版本号升至 0.2.9，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.8（本地增强版）

- 控制台新增「子代理模式」：
  - `异步后台`（默认）：保持现状，子代理在后台运行，完成后由桥接唤醒父代理继续。
  - `同步阻塞`：原生层强制 Task 以 `run_in_background=false` 下发，客户端内联执行子代理，父代理等待其结果；同时 `is_background` 恒为 false，不进入后台唤醒逻辑。
  - 切换后 supervisor 在数秒内重启引擎，下一次 Task 调用生效。
- 原生层新增 `CURSOR_BRIDGE_SUBAGENT_MODE`（`async` / `sync`），仅在 `sync` 时改写 `SubagentArgs.run_in_background`。
- 版本号升至 0.2.8，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.7（本地增强版）

- 修复 Multitask 后台子代理完成后父代理不继续的问题：
  - 本地 Statsig bootstrap 显式启用 `long_running_jobs`。Cursor 未登录时上游 bootstrap 返回 401，客户端只有在 gate 开启时才会派发后台任务完成通知；缺失它时子代理即使跑完也不会唤醒父代理，这是本次的主因。
  - `is_background` 保留两条异步信号：模型显式 `run_in_background` 与客户端回报的 `SubagentBackgroundReason`，任一为真即按后台处理；只有两者都没有时才视为同步。异步模式语义不变。
  - 活跃流上收到 `BackgroundTaskCompletionAction` 不再被当作 unsupported action 丢弃：父 run 仍在输出时注入通知并打断当前 round；已结束时用完成通知重放父请求，开启新一轮模型调用。
  - 收到完成通知时把 `subagent_runs_by_parent_tool_call_id` 的状态从 `Backgrounded` 更新为 `Success / Error / Aborted` 并写入完成时间；界面不再停在 “Stopped”。
- 原生桥接启动时初始化 tracing，诊断日志走 stderr 进入 `engine.log`（默认 `cursor_server=info`，可用 `RUST_LOG` 覆盖）；stdout 仍只承载 supervisor 解析的 ready 事件。
- 同步阻塞模式（`run_in_background=false` 或客户端同步完成）路径不变。
- 版本号升至 0.2.7，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.6（本地增强版）

- 控制台新增「运行模式」：默认模式（现状）与轻量模式。轻量模式把整个 SQLite 放入引擎进程内存（sqlx shared-cache 内存库）：请求转发、会话、工具调用照常工作，但不再写入 `data/bridge.db`；引擎重启后会话历史清空。
- supervisor 每轮读取 `bridge-settings.json`；运行模式变化后自动重启原生引擎，当前对话可能中断一次。
- 接入此前声明但未生效的三个参数：模型目录同步间隔、网关断线容错、引擎日志上限现在由 `bridge.js` 实际读取（前两者下一轮生效，日志上限下次后台启动生效）。
- 控制台概览新增「运行模式」「数据库」：轻量模式显示「内存 · 不落盘」；`status.json` 增加 `mode` / `engineMode`，可区分已保存与已应用。
- 原生桥接读取 `CURSOR_BRIDGE_RUN_MODE=lite` 时改用 `Store::connect_lite()`；内存库保持共享缓存与常驻连接，避免空闲回收后丢失表结构。
- 版本号升至 0.2.6，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.5（本地增强版）

- Magpie Agent 行菜单新增「桥接控制台」入口（侧栏插件组同名页面）：打开本机控制台执行启动（`bash setup.command`）、状态（`bash setup.command status`）与重启（`launchctl bootout` + 终止进程 + `setup.command`），并展示运行概览、日志与目录快捷入口。代理卡片内部由 Magpie 内置 UI 渲染，插件无法直接插入控件。
- 新增可编辑参数 `~/.config/magpie-cursor-bridge/bridge-settings.json`：模型目录同步间隔（默认 15 秒）、网关断线容错（默认 60 秒）、引擎日志上限（默认 4 MiB）；控制台保存后下一轮生效（日志上限下次后台启动生效）。
- 控制服务由 Magpie 插件宿主拉起，仅监听 `127.0.0.1`（默认 3580），带每次启动随机口令并校验 `Host`/`Origin`；后台桥接停止时仍可启动。
- 修复控制台在 Magpie 沙箱页中 CSS/JS 被 CSP `'self'` 拦截的问题（沙箱为 opaque origin）：改为显式 `http://127.0.0.1:<port>` / `http://localhost:<port>` 源，样式与按钮恢复。
- Agent 行与侧栏插件页改用 Cursor 官方图标（`ui/cursor.svg`，`agent.icon` 内联 data URI）。
- 修复 `setup.command` 在插件按本地路径注册时误判未注册、重复注册本地描述符的问题。
- 版本号升至 0.2.5，原生桥接重建并重算 `integrity.json` 摘要。

## 0.2.4（本地增强版）

- 模型选择器显示名只保留第一段（如 `Opus`、`Sonnet`、`Fable`、`Qwen4-Max-Preview`），不再拼接 ` · routing group` 与模型 ID，避免三段长名挤占 Cursor 的模型列表。
- 短名规则：取 Magpie 模型名中第一个 `·` 之前的部分；名称为空时回退到模型 ID。

## 0.2.3（本地增强版）

- 修复 Cursor 3.29+ 无法发起对话：客户端新增 `bidi_append_binary_encoding_disabled` 开关（默认关闭），首个 `BidiAppend` 改用 `data_binary`（tag 4，原始 protobuf 字节）而不是 `data`（hex 字符串）。旧桥接直接拒绝 `data_binary`，返回 `InvalidArgument`，客户端标记为不可重试并空等 30 秒，最终提示 "Connection stalled"。现在 `decode` 同时接受两种编码。
- 解码失败时将原始二进制写入 `$TMPDIR/bidi-dump-<seqno>.bin`（原为 `.hex` 文本），便于继续对齐协议。
- 版本号升至 0.2.3，避免与上游 0.2.2 的 release 目录和校验摘要混淆。

## 0.2.2

- 修复 Cursor 3.27 起 Composer 完全不可用：Cursor 服务端会灰度下发 `agent_host_local_loop`（本地循环运行时），此后 `BidiAppend` 里装的是新的 `RunInferenceRunRequest` 报文，与桥接的 `AgentRunRequest` 不兼容，表现为 `protobuf decode error` → HTTP 502 → Composer 提示 "The server failed 4 times"。现在在 Statsig bootstrap 中显式关闭该开关，回退到桥接支持的经典 agent 循环。
- 兼容 `ConversationStateStructure.plan` 的 wire type 变化：该字段改为未知字段跳过，不再中断整包解析。
- 本机监听端口持久化到 `network_ports`：桥接重启不再换端口，Cursor 不需要跟着重启。
- Magpie 网关短暂不可用时不再立即断开（保留 60 秒宽限，状态里给出 `warning`），连续超时才回退到 Cursor 官方服务。
- 模型目录未变化时不再每 15 秒重写 `effective.json`。
- 原生桥接的诊断输出写入 `~/.config/magpie-cursor-bridge/engine.log`（0600，超过 4 MiB 轮转），便于排查协议变更。
- 监视器 lock 增加命令行校验，避免进程号复用导致启动被误判为"已有实例"。
- 服务 plist 增加 `LimitLoadToSessionType=Aqua`。
- 协议解码失败时把原始报文写到 `$TMPDIR/bidi-dump-<seqno>.hex`，供后续协议对齐。

## 0.2.1

- Hide Cursor Auto in the bridge model picker using Cursor's display configuration, including clearing cached Auto controls. Magpie models and route groups remain selectable.

## 0.2.0

- Standard Magpie Agent package with an explicit file allowlist and bundled JavaScript dependency.
- Independent, per-machine certificate initialization; no original Cursor BYOK installation needed.
- Explicit macOS certificate trust step with SSL trust verification; existing certificates preserved.
- Setup reuses Magpie's Bun and keeps a local runtime copy, removing the dependency on user-installed Node.
- Plugin/native version pairing and native SHA-256 verification.
- Complete version directories and rollback of launch configuration after failed service registration.
- Status reports the actual running version. Updating the plugin requires rerunning setup to activate the matching service.
- Apple Silicon macOS only; no installation lifecycle scripts and no credentials in the package.

## 0.1.1

- Return only Magpie's model catalogue, without appending Cursor subscription models.

## 0.1.0

- Cursor protocol bridge through Magpie, background lifecycle, and recoverable proxy settings.
