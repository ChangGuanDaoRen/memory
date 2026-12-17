# memory-engine

本地长期记忆库引擎：解析、完整性检查、事务化写入、检索、上下文装箱、事件采集与 stdio MCP 服务。**零第三方依赖**，纯 Node.js ESM（Node 26+）。

本目录是脱敏后的通用引擎；不包含任何个人记忆数据。数据根默认 `~/memory-data`，可用 `MEMORY_ROOT` 或命令行 `--root` 覆盖。

## 快速开始

```bash
cd engine

# 完整性检查（报告写到 reports/verify-<时间戳>.json）
node src/verify.mjs --root ~/memory-data

# 启动自检 / 崩溃恢复（锁、WAL、verify）
node src/selfcheck.mjs --root ~/memory-data

# 事件采集（默认只读干跑；默认会话目录 ~/.pi/agent，可用 --agent / MEMORY_AGENT_DIR 覆盖）
node src/events.mjs --dry-run
node src/events.mjs --root <副本目录> --agent <会话目录>

# 测试（全部使用临时目录/临时 fixture，不碰真实记忆库）
node --test test/
```

`verify.mjs` 退出码：0 正常出报告；2 根目录读不了。检查项本身的问题不影响退出码，看报告里的 `summary.healthy`。

## 数据目录约定

记忆库根目录下使用如下结构（本仓库不包含这些运行数据）：

```text
<memory-root>/
├─ index.md             条目索引，一行一条：- YYYY-MM-DD <id> | 一句话 | 标签 | 为什么记
├─ entries/**/*.md      记忆条目，文件名/头部 id 形如 YYYYMMDD-NNN
├─ archive/             被取代/归档条目
├─ .engine/             引擎状态（锁、WAL、事务、游标、日志、自检结果）
├─ .drafts/             每日/单轮提炼草稿
└─ reports/             verify 报告
```

`.engine/`、`.drafts/` 等以 `.` 开头的目录是引擎数据，解析时跳过，不属于记忆条目。

## 模型配置

提炼使用哪个模型由 `engine/config.json`（可参考 `config.example.json`，实际文件已被 gitignore）或环境变量决定，不在代码里写死。

```json
{
  "consolidate": {
    "provider": "your-provider",
    "model": "your-model",
    "temperature": 0.2,
    "timeoutMs": 120000
  }
}
```

- **优先级**：环境变量 > `engine/config.json`（`consolidate` 区 > 根部同名字段）> 内置占位默认值。
- **环境变量覆盖**：`MEMORY_MODEL_PROVIDER`、`MEMORY_MODEL`、`MEMORY_MODEL_TEMPERATURE`、`MEMORY_MODEL_TIMEOUT_MS`。
- **配置文件路径覆盖**：`MEMORY_ENGINE_CONFIG`（默认 `engine/config.json`）。
- **容错**：配置文件缺字段、坏 JSON、不存在时退回内置默认（坏 JSON/读错误在 stderr 打警告）；`provider`/`model` 都缺失时抛 `MODEL_CONFIG_MISSING`。
- **错误码**：`UNKNOWN_PROVIDER` / `UNKNOWN_MODEL` / `MODEL_CONFIG_MISSING` / `MISSING_API_KEY` / `CONFIG_INVALID` / `CONFIG_UNREADABLE`。

密钥与 provider 配置来源（都可被环境变量覆盖）：

| 项 | 环境变量 | 默认路径 | 说明 |
|---|---|---|---|
| 密钥库 | `MEMORY_ENGINE_VAULT` | `~/.agent/vault.json` | 读取 `env` 区；provider 名转大写的 `_API_KEY` / 同名键；也支持进程环境变量 |
| provider 配置 | `MEMORY_ENGINE_MODELS` | `~/.agent/models.json` | `{ "providers": { "<name>": { "baseUrl": "...", "api": "openai-completions", "models": [{ "id": "..." }] } } }` |

密钥只进 `Authorization` 头，不进入日志、错误信息或返回值；错误文本会经过 `redact()` 脱敏。只支持 OpenAI 兼容的 `/chat/completions`；单次超时默认 120 秒，网络/超时/429/5xx 自动重试 1 次。

## 目录结构

```text
engine/
├─ config.example.json  配置样例（复制为 config.json 后修改）
├─ prompts/
│  ├─ daily_consolidation.md  每日提炼提示词模板
│  └─ turn_consolidation.md   单轮提炼提示词模板
├─ src/
│  ├─ parse.mjs           loadAll / parseEntry / parseIndex
│  ├─ verify.mjs          八项完整性检查，控制台摘要 + JSON 报告
│  ├─ writer.mjs          目录锁 + 冲突检测 + WAL + 原子替换 + changes 日志
│  ├─ write-entry.mjs     条目 + index.md 成对写入；索引失败转 pending
│  ├─ selfcheck.mjs       锁回收 / pending 事务判定 / 清理 / 索引补记 / verify
│  ├─ events.mjs          会话 JSONL → 互动事件；游标 / 幂等 / 干跑
│  ├─ tokenize.mjs        中文单字+二元组 / 英文整体，带权重与位置
│  ├─ retrieve.mjs        字段加权 BM25 倒排索引 + search（只打分，不硬过滤）
│  ├─ context.mjs         getContext：预算装箱 + 告警，给上层模型看的上下文
│  ├─ lifecycle.mjs       按类型的半衰期与时间衰减（只影响排序，不过滤）
│  ├─ settle-gate.mjs     每轮本地粗筛（skip / fast / batch）
│  ├─ settle-queue.mjs    每会话攒批队列与跨进程锁
│  ├─ consolidate.mjs     每日提炼：组装提示词 + 解析并硬校验模型输出
│  ├─ consolidate-run.mjs 端到端每日提炼：事件 → 提示词 → 模型 → 校验 → 草稿
│  ├─ turn-run.mjs        单轮提炼：门控/队列/草稿
│  ├─ apply-draft.mjs     把草稿应用到记忆库（默认 dry-run，显式 --apply）
│  ├─ audit-content.mjs   内容质量体检（只读）
│  ├─ diag-recall.mjs     检索诊断工具（只读）
│  ├─ vcs.mjs             可选 git 自动提交（成对写入成功后）
│  ├─ stopchars.mjs       中文虚字/停用词表
│  └─ mcp-server.mjs      零依赖 stdio MCP 服务
└─ test/                  node:test 测试（临时 fixture / 临时目录）
```

## 解析约定

- `index.md` 只认以 `- ` 开头的行：`- 日期 id | 一句话 | 标签 | 为什么记`。
- `entries/**/*.md` 递归读取，头部字段用全角或半角冒号都认：`# id`，然后 `日期 / 来源 / 标签 / 为什么记`，可选 `层 / 归属 / 重要度`；允许元数据前有 `>` 引用块。
- 五字段对外统一为 `title / body / type / source / why`；缺失或空值一律 `null`，不补空串。
- 条目文件里的类型取 `类型:` 或 `标签:` 的值。

## 校验项（`src/verify.mjs`）

1. `index.md` 行数 vs `entries` 文件数
2. 索引有、磁盘没有（顺带查 `archive/`，标注「已归档」还是「真的没有」）
3. 磁盘有、索引没有
4. 五字段缺失
5. ID 重复（索引内 / 磁盘内）
6. 文件名与 id 不一致（含 id 日期段 vs `日期` 字段）
7. 逐文件 SHA256
8. 索引逐行 SHA256 + `index.md` 整体 SHA256

## 写入协议（`src/writer.mjs`）

`writeFile({ root, target, content, expectedHash, op, reason })` 顺序固定：

1. 拿锁 `<root>/.engine/writer.lock`（`mkdirSync` 原子；活动锁抛 `LOCK_BUSY`；心跳超 120s 视为遗留，记录后回收）
2. 读目标当前内容，算 sha256
3. `expectedHash` 传了但不等于当前值 → 抛 `CONFLICT`（带 currentHash / expectedHash，文件不动）；省略 = 不检查；`null` = 要求文件不存在
4. 同目录临时文件 `.tmp-<pid>-<rand>`
5. `fsync` 临时文件
6. `renameSync` 原子替换
7. 重读并比对 hash；不符 → 尽力回滚并抛 `VERIFY_FAILED`
8. 追加 `.engine/changes/<YYYYMMDD>.jsonl`
9. 释放锁（只删自己的锁）

写前先落 WAL：`.engine/versions/<txnId>.before`、`.engine/txn/<txnId>.payload`、`.engine/txn/<txnId>.json`（`state: pending`）。成功后 `committed`，失败 `aborted`。错误码：`LOCK_BUSY` / `CONFLICT` / `VERIFY_FAILED` / `OUTSIDE_ROOT` / `RESERVED_PATH` / `BAD_ARGS`。

**保证**：非 crash 的失败路径不改变目标文件，且清理临时文件与锁；成功路径通过写后重读校验。崩溃留下 pending 事务，由 `selfcheck` 按 hash 判定：等于 afterHash → 补记 committed；等于 beforeHash → 标 aborted 可重放；都不等 → 移入 `.engine/quarantine/` 并判 BROKEN，绝不自动覆盖。

**边界**：条目文件与 `index.md` 没有跨文件原子性（`writeMemoryEntry` 把两次写放进同一把锁，仍不是单次原子提交）；Windows 上 `rename` 的目录项持久化只做尽力 fsync；锁是协作式的，绕过 writer 的外部写入不受保护。

## 成对写入（`src/write-entry.mjs`）

`writeMemoryEntry({ rootDir, entry, expectedIndexHash })`：一次拿锁，先写条目、再写索引。

- `entry = { content, oneLine?, type?, why?, date?, id?, target? }`；id 默认从 `# 标题` 取，必须是 `YYYYMMDD-NNN`。
- `expectedIndexHash` 在锁外先比一次，不符 → `CONFLICT` 且条目也不写。
- 条目已存在 → `CONFLICT`（本模块只 create，不提供物理删除/归档）。
- 索引写失败：条目保留，追加 `.engine/pending-index.jsonl`，返回 `indexStatus: "pending"`，不误报失败。
- 两步都成功 → `indexStatus: "committed"`，返回 `entryHash` / `indexHash`。
- 索引行插到 `## 条目索引` 区第一条之前；已有同 id 行则不重复插。

## 启动自检（`src/selfcheck.mjs`）

1. 锁：遗留（心跳 >120s）→ 记录后回收；活动锁 → 不抢，`DEGRADED`。
2. WAL：pending 事务按目标 hash 判 committed / aborted / quarantine（`BROKEN`，不自动覆盖）。
3. 清理：`<root>`、`.engine/**`、`entries/**` 下 >24h 的 `.tmp-*` 删掉；`versions/` 按目标分组每组留最近 10 个且删 >30 天的，删前写 `.engine/quarantine/purged-<时间戳>.json` 账本。
4. 索引补记：`pending-index.jsonl` 逐条核对条目文件与 hash；对得上补索引行并归档到 `pending-index.resolved.jsonl`；缺失/hash 不符标 `orphan`，不动索引。
5. `verify()` 核心检查；已知 pending/orphan 造成的「磁盘有、索引无」不算 `BROKEN`，按 `DEGRADED`。

结论：`OK` / `DEGRADED`（有未解决 pending、orphan、活动锁）/ `BROKEN`（真丢文件、五字段坏、隔离、verify 有未登记错误）。

## 事件采集（`src/events.mjs`）

把 JSONL 会话文件抽成互动事件，支持增量游标与幂等 event id。

- 来源目录默认 `~/.pi/agent/sessions` 与 `~/.pi/agent/sessions-workers`，可用 `--sessions` / `--workers` / `--agent` 或 `MEMORY_AGENT_DIR` 指定；`--dry-run` 只统计不写。
- 一行一个 JSON；`type` 包含 `session` / `message` 等；消息内容按 text / toolCall / toolResult 等块解析。
- 事件映射：`session_meta` / `user_message` / `assistant_final` / `tool_call` / `tool_error`。
- `event_id` 由相对路径、行号、内容 hash 决定：同一行同内容幂等；文件被换掉导致同号不同内容 → 新 id。
- 游标在 `<root>/.engine/cursors.json`；全部落盘成功后才推进；未拿到结果的工具调用按规则丢弃并越过，避免卡死；文件变短/末行 hash 不符记 `RESCAN` 从 0 重扫。
- 事件按天分片写入 `events/interactions/YYYY-MM-DD.jsonl`。
- 默认拒绝写「真实库」：只有 `--dry-run` 或 `--root` 指向副本才允许；确需真写加 `--allow-real`。

## 每日提炼与草稿应用

把「当天事件」提炼成「候选记忆条目」：先出草稿、人工检查、再显式应用。提炼与应用默认不写记忆库。

```bash
cd engine

# 1) 提炼：读当天事件 → 提示词 → 模型 → 硬校验 → 写草稿
node src/consolidate-run.mjs --date 2026-12-01
node src/consolidate-run.mjs --date 2026-12-01 --no-draft   # 一个字节都不写

# 2) 应用：默认 dry-run，只打印「将要写什么」
node src/apply-draft.mjs <草稿文件>
node src/apply-draft.mjs <草稿文件> --only 20261201-001,20261201-002

# 3) 真写：必须显式 --apply（先跑 selfcheck，状态不是 OK 直接拒绝）
node src/apply-draft.mjs <草稿文件> --apply
```

- 草稿：`<memory-root>/.drafts/<日期>-<时间戳>.json`；单轮草稿：`<memory-root>/.drafts/turns-YYYY-MM-DD.jsonl`。
- 硬校验：只认纯 JSON 或整块 JSON 围栏；五字段恰好五个；`action` 枚举；类型必须在现有集合；UPDATE 必须带匹配的 `expected_hash`；CREATE/UPDATE 至少一个真实 `evidence_event_ids`；正文 ≤ 2000 字符。
- `CREATE` → 成对写入；`UPDATE` → expectedHash 链式事务；`NEEDS_REVIEW` / `ARCHIVE_CANDIDATE` / `NO_CHANGE` 只打印，不动库。
- 默认 dry-run；真写前先 selfcheck；不提供物理删除。

## MCP 服务（`src/mcp-server.mjs`）

零依赖 stdio MCP（JSON-RPC 2.0 一行一条消息；stdout 只输出协议响应，日志走 stderr）。`MEMORY_ROOT` 可改库根目录。

工具：

- 读：`memory_context`、`memory_search`、`memory_get`
- 写：`memory_add`、`memory_supersede`（走 writer 锁 + 成对写 + 自动提交；不手改文件）

安全边界：参数严格校验；未知方法/坏参数返回标准 JSON-RPC 错误；任何内部异常都捕获为错误响应，不崩进程；输入内容按不可信文本处理；写操作失败不会伪装成功。

## 检索与上下文

- 分词：中文单字（权重 0.5）+ 二元组（权重 1.0），英文数字串整体小写（权重 1.0）。
- 检索：字段加权 BM25（标题/正文/类型/来源/为什么记），返回 `score`、`coverage`、`idfCoverage`、`matchedTerms`、`snippet`；默认不硬过滤。
- 上下文：`getContext({ rootDir, task, budget, ... })` 按分数装箱，正文原样返回；装不下时正文为 `null` 并给 `budget_too_small`；告警包括 `no_match` / `low_confidence` / `weak_coverage` / `topic_miss` / `topic_absent` / `budget_too_small` / `unconsolidated`。
- 生命周期：按类型半衰期与时间衰减只影响排序，不过滤；`freshness` 落在 0~1。
- 诊断：`node src/diag-recall.mjs "示例主题"` 打印检索明细；`node src/audit-content.mjs --root <目录>` 做内容质量体检。

## 测试说明

```bash
node --test test/
```

- 所有测试使用临时目录或临时 fixture，不访问网络、不调用真实模型、不读写个人记忆库。
- 测试覆盖解析、校验、哈希、事务写入、锁竞争、崩溃恢复、检索、覆盖率、上下文预算、事件采集、提炼提示词与硬校验、草稿应用、MCP 协议等。
- `supersede-git.test.mjs` 与 `supersede-lock.test.mjs` 是可选集成测试：设置 `PI_MEMORY_EXT` 指向外部 memory 扩展时运行，否则自动跳过。

## 许可证

MIT，见仓库根目录 `LICENSE`。

## 记忆层次与生命周期（Memory Lifecycle）

```text
Agent Session → Episodic Events → Candidate Memories → Validation / Consolidation → Long-term Memory → Supersede / Archive
```

- Episodic Events 保存在 `events/interactions/<day>.jsonl`，写入前经 Redactor 脱敏与工具策略过滤，保留来源引用与原始行哈希；事件不等同于长期记忆，不自动 git commit。
- Candidate 是草稿/待审核内容；Long-term Memory 是 `entries/` + `index.md` 中经过判断、可复用的条目；Archive 保留历史不等于仍然有效。
- Supersede 走多文件可恢复事务（writer.lock + WAL/原子写 + 事务日志），崩溃后由 `selfcheck` / `recoverSupersedeTransactions` 恢复。
- 检索继续保留 BM25、Token Budget、Freshness、Warnings；低置信度/旧条目降低排序权重但不自动消失，不引入向量数据库。

## Scope 与访问控制

- Scope：`user_global`、`agent_private`、`project_shared`、`episodic`、`legacy_unclassified`；旧条目未写 `scope` 时按 `legacy_unclassified` 处理，不自动开放给新 Agent。
- 可选元数据：`schemaVersion`、`scope`、`ownerAgentId`、`projectId`、`createdBy`、`sourceAdapter`、`sourceSessionId`、`confidence`、`lastVerifiedAt`、`supersededBy`；保留原有五字段兼容。
- Agent 身份由 `MEMORY_AGENT_ID` 注入，访问策略由 `MEMORY_ACCESS_PROFILE`（内置档位或 JSON）注入；模型工具参数不能改身份。
- MCP 工具在服务端按访问策略过滤；无权条目不会出现在检索中，`memory_get` 对无权 id 与不存在 id 返回同样的 `found:false`。
- `MEMORY_ROOT` 必须指向独立私人数据目录；Git 仓库只保存 `engine/` 代码、模板、测试与文档。

## MCP 协议兼容

- 旧版握手：`initialize`（2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05）+ `notifications/initialized`；旧版结果结构保持原样。
- 现代协议 `2026-07-28`：无握手、`server/discover`、逐请求 `params._meta`、`resultType: "complete"` 与服务信息 `_meta`；现代 `tools/list` 返回 `ttlMs`/`cacheScope`；现代不提供 `ping`（-32601）；缺失/畸形元数据 -32602，不支持版本 -32022，不会静默降级。

## 多 Agent 事件采集

- Adapter 合同：发现来源、增量读取、识别 Session/Agent、稳定事件 ID、来源引用、游标、不完整文件处理；已实现 Pi 与 my-agent 适配器。
- Redactor/Filter：API Key / Token / Password / Cookie / Authorization / 私钥 / 恢复码等写入前脱敏；默认排除凭据管理工具（可用 `MEMORY_EVENT_EXCLUDE_TOOLS` 配置）；参数与结果分别处理；不采集模型内部 Thinking。
- Dry-run：`node src/events-collect.mjs --source all --root <临时副本> --dry-run --json` 展示即将写入的已脱敏事件预览（`preview`）。

## 事件采集门禁与最小化策略（2026-12-17）

- **Access Profile 门禁**：`collectEvents()` 与 `events-collect.mjs` 都会读取 `MEMORY_AGENT_ID` / `MEMORY_ACCESS_PROFILE`；`collectEvents=false`（如 `readonly`、`agent-default`、`deny-all`）时返回 `disabled:true` / `COLLECT_EVENTS_DISABLED`，不扫描、不写事件、不推进游标。
- **默认最小化**：`DEFAULT_POLICY` 默认关闭全部内容类型（`captureSessionMeta`、`captureUserMessages`、`captureAssistantFinal`、`captureToolCalls`、`includeToolArgs`、`includeToolResults` 均为 `false`）；只保留工具名排除规则（凭据类工具、`memory_add`、`memory_supersede`）。内容提示、助手最终回复、工具调用、工具参数、工具结果互不影响，逐类独立开启：
  - `MEMORY_EVENT_CAPTURE_SESSION_META=1`
  - `MEMORY_EVENT_CAPTURE_USER=1`
  - `MEMORY_EVENT_CAPTURE_ASSISTANT=1`
  - `MEMORY_EVENT_CAPTURE_TOOLS=1`
  - `MEMORY_EVENT_TOOL_ARGS=1`
  - `MEMORY_EVENT_TOOL_RESULTS=1`
- **脱敏**：工具参数/结果按结构化字段脱敏（token/password/cookie/vault 等整值替换，字符串走正则脱敏），保留 `redaction.fields` 与 `original_sha256`；来源行哈希始终基于未脱敏原行。
- **保留期与删除**：`MEMORY_EVENT_RETENTION_DAYS` 提供默认保留天数；`node src/events-collect.mjs --prune --retention-days N --dry-run` 预览将删除的过期事件文件，显式去掉 `--dry-run` 并满足真实库保护（或 `--allow-real`）才真正删除；只删 `events/interactions/YYYY-MM-DD.jsonl` 中日期早于截止日的文件，不触碰 Markdown 记忆事实源、索引与游标。
- **Host / Member 身份**：my-agent 运行时为每个委员注入 `MEMORY_AGENT_ID=my-agent:<memberId>` 与 JSON profile（`readAgents` 包含 Host `my-agent` 与自身，不能读其他委员的 `agent_private`）；Host 私有条目用 `agent_private` + `ownerAgentId=my-agent`，委员私有条目用 `agent_private` + `ownerAgentId=my-agent:<memberId>`，用户全局/项目共享/事件记忆仍由各自 Scope 区分。
