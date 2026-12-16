# memory-engine（脱敏公开版）

本地长期记忆库引擎：Markdown 条目解析、完整性校验、事务化写入、BM25 检索、上下文装箱、事件采集与 stdio MCP 服务。零第三方依赖，纯 Node.js ESM。

> **本仓库不包含任何个人记忆数据。** `entries/`、`index.md`、`current.md`、`triggers.md`、`patterns.md`、`verdicts/`、`archive/`、`.drafts/`、`.engine/`、`reports/` 等运行数据与个人内容均不纳入版本控制。仓库只提供通用引擎代码、提示词模板与使用临时目录的测试。

## 目录

```text
.
├─ engine/
│  ├─ src/             引擎源码（解析 / 校验 / 事务写入 / 检索 / MCP / 事件 / 提炼）
│  ├─ test/            零依赖 node:test 测试（全部使用临时目录或临时 fixture）
│  ├─ prompts/         每日/单轮记忆提炼提示词模板
│  ├─ config.example.json
│  ├─ package.json
│  └─ README.md        引擎详细说明
├─ LICENSE             MIT
└─ README.md
```

## 快速开始

```bash
cd engine
node --test test/                         # 离线测试（不读写任何真实记忆库）

# 数据根默认是 ~/memory-data，可用 MEMORY_ROOT 指向任意目录
export MEMORY_ROOT="$HOME/memory-data"    # Windows PowerShell: $env:MEMORY_ROOT="$HOME\memory-data"
mkdir -p "$MEMORY_ROOT/entries"
node src/verify.mjs --root "$MEMORY_ROOT"
node src/mcp-server.mjs                   # stdio MCP 服务（需 Host 启动）
```

要使用每日提炼：

1. 复制 `engine/config.example.json` 为 `engine/config.json`（该文件已被 gitignore），填入实际模型配置；
2. 通过 `MEMORY_ENGINE_VAULT` / `MEMORY_ENGINE_MODELS` 指向模型密钥与 provider 配置（默认在 `~/.agent/` 下，格式见 `engine/README.md`）；
3. 按 `engine/README.md` 运行 `consolidate-run.mjs` 生成草稿，检查后再用 `apply-draft.mjs --apply` 写入。

## 安全与隐私

- 仓库内没有真实 API Key、Token、Cookie、个人资料或记忆内容；测试只使用临时目录和通用示例文本。
- `engine/src/writer.mjs` 使用目录锁、WAL、原子替换、写后重读校验与失败回滚；不提供物理删除接口，归档走 `archive/`。
- MCP 服务默认只读为主，写入口 `memory_add` / `memory_supersede` 走事务与锁；任何外部文本都按不可信内容处理。
- 配置与密钥不进入版本库；请不要把个人记忆数据、密钥或带个人信息的草稿提交到公开仓库。

## 测试

```bash
cd engine
node --test test/
```

测试不依赖网络、不调用真实模型、不访问任何个人记忆库。`supersede-git.test.mjs` 与 `supersede-lock.test.mjs` 是可选集成测试：仅当设置环境变量 `PI_MEMORY_EXT` 指向外部 memory 扩展时运行，否则自动跳过。

## 许可证

MIT，见 `LICENSE`。
