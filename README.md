# dsh-ollama-quota — 侧边栏 Ollama 云配额进度条

在 dsh web 侧边栏底部（**设置上方**）展示 Ollama 云配额：**会话 / 每周**两个已用百分比进度条 + 各自相对重置倒计时 + 手工刷新按钮（看板 QuotaStat 另显示北京时间重置时刻）。会话结束（含心跳/webhook 后台会话）自动刷新。

## 工作原理

```
侧边栏渲染（sidebar.footer.action 槽位）
  → client 60s 轮询 RPC /dsh-ollama-quota（手工刷新传 {force:true}）
  → host 读 OLLAMA_API_KEY（env → ~/.dsh/.credentials.yaml）
  → GET https://ollama.com/api/balance（Authorization: Bearer，无查询参数）
  → host 校验 included.session / included.weekly
  → 已用% = round((100 - remaining_percent) * 10) / 10；resets_at 归一为 UTC ISO 保留
  → 并行 GET https://ollama.com/api/usage（best-effort，只补请求计数）
  → 落盘样本 + 返回 { status, sessionPct, weeklyPct, sessionResetAt, weeklyResetAt, ... }
```

- **凭据只在 host 端**：浏览器只拿到计算后的百分比与 UTC ISO 重置时刻，永不下发 API Key。
- **百分比与重置时间的唯一来源是 `/api/balance`**；不再抓 `/settings` 网页、不再读取 `OLLAMA_COOKIE`、没有 HTML 正则解析。
- **缓存**：用量数据 TTL 5 分钟；手工刷新/会话事件用 `force` 忽略 TTL，但仍受 30 秒节流保护，避免把 10 次/分钟的额度打爆。
- **会话结束刷新**：监听 `agent/turn-stopping`（任何 agent 轮结束，含心跳/webhook 会话）→ **debounce 30 秒**再查——Ollama 服务端用量统计有延迟，立即查容易拿到旧数据；30 秒节流兜底 API 频率。

## 数据源：`GET /api/balance`

官方文档：<https://docs.ollama.com/api/balance.md>。请求：

```http
GET https://ollama.com/api/balance
Authorization: Bearer $OLLAMA_API_KEY
```

- 无查询参数；每用户每分钟最多 **10 次**（跨 API Key、跨设备共享）；超限返回 429，并带 `Retry-After` 秒数。
- legacy 套餐（session/weekly 限额）返回：

```json
{
  "included": {
    "session": { "remaining_percent": 62.67, "resets_at": "2027-01-01T14:00:00Z" },
    "weekly": { "remaining_percent": 64.82, "resets_at": "2027-01-04T00:00:00Z" }
  },
  "purchased": { "balance_usd": 25 }
}
```

- `remaining_percent` 范围 0–100，**越大剩得越多**；`resets_at` 是下次重置的 UTC ISO 时刻（权威值）。
- 已用百分比 = `round((100 - remaining_percent) * 10) / 10`，保留 1 位小数（上面的样本即会话 37.3%、每周 35.2%）。
- 新式套餐的 `included` 是 `balance_usd` / `allowance_usd` / `period` 等字段，没有 `session`/`weekly` → 状态 `unsupported_plan`（终止态，不编百分比）。
- `/api/usage` 仍返回 200，但只剩 `totals.request_count` 等计数；它只作 best-effort 补 `weeklyReqs`（没有会话维度计数），失败/缺字段时计数为 null，**不影响 balance=ok，也不影响百分比输出**。

## 状态口径

| status | 含义 | 数字 / 重置时间 | 能否保留上一条基线 |
| --- | --- | --- | --- |
| `ok` | `/api/balance` 两窗口均校验通过 | 两个已用% + 两个 UTC ISO 重置时刻；写 `lastOkAt` | — |
| `timeout` | 请求超时或响应读取超时（`TimeoutError`/`AbortError`，15s） | 保留基线两% + 两 ResetAt + `lastOkAt`；无基线则留空 | 可以，只从上一条可用样本（ok/timeout/error 且两%均为有限数字） |
| `error` | 429/5xx/其他非 2xx、JSON 损坏、字段非法、只返回单个窗口；429 消息带 `Retry-After` | 同上 | 可以，同上 |
| `auth_invalid` | 缺 `OLLAMA_API_KEY`，或 HTTP 401/403 | 强制清空两%、两 ResetAt、`lastOkAt` | **终止态，不可以** |
| `unsupported_plan` | 200 但 `included` 无 legacy `session`/`weekly`（新式余额套餐） | 强制清空两%、两 ResetAt、`lastOkAt` | **终止态，不可以** |
| `cookie_invalid` | 旧版 cookie 通道遗留样本，只为兼容读取 | 强制清空两%、两 ResetAt、`lastOkAt` | **终止态，不可以** |
| `unavailable` | dsh-monitor 在没有样本时的合成状态 | 无数值 | — |

- **缺 Key 不静默**：host 会落一条 `auth_invalid` 样本并返回/缓存该状态（侧栏显示「API Key 不可用」），不会拿旧数字糊弄。
- 终止态之后即使再遇到 timeout/error，也**不会复活更早的数字**（上一条基线已不可用）。
- `lastOkAt` 表示最近一次真正成功（ok）的时间；timeout/error 保留它，终止态清空。旧样本没有 `lastOkAt` 时按旧的 `t` 兼容。

## 展示内容

- **宽栏徽标 / 收起 rail 标题**：
  - `timeout` → 「刷新超时」；`error` → 「刷新失败」
  - `auth_invalid` → 「API Key 不可用」；`unsupported_plan` → 「套餐不支持」
  - `cookie_invalid`（旧样本）→ 「cookie 失效」；`ok` 或无状态不显示徽标
- **dsh-monitor 看板 QuotaStat 子文案**：刷新超时 / 刷新失败 / API Key 不可用 / 套餐不支持 / 旧 cookie 失效；终止态不显示百分比与重置时间，timeout/error 显示保留的数字并标注状态。
- **会话进度条**：5 小时滚动窗口已用 %；侧栏只显示相对重置倒计时（epoch 差值，不受时区影响），看板 QuotaStat 显示北京时间重置时刻。
- **每周进度条**：7 天滚动窗口已用 %；侧栏同样只显示相对倒计时。
- **颜色**：<60% 蓝 `#4f8cff`，60-80% 橙 `#f5a524`，>80% 红 `#e5484d`（固定色值，不依赖主题变量）。
- **手工刷新**：标题右侧 ↻ 按钮，force 绕过缓存直接调 API（仍遵守 30 秒节流）。
- **历史趋势**：标题右侧 📈 按钮，展开近 7 天每日快照（日期 / 每周 % / 相对前一日 Δ / 周请求数），再点收起。
- **收起模式**：侧边栏 rail 时只显示状态圆点（按每周用量着色）。

## 每日快照落盘（历史趋势数据源）

每次**真实**查询成功或失败（启动刷新 / 会话结束刷新 / 手工刷新，均受 30 秒节流 + 5 分钟缓存保护），host 端调用 `recordSample()` 把合并后的样本追加到 `$DSH_HOME/ollama-quota-history.json`：

```json
{"version":1,"samples":[{"t":1798761600000,"date":"2027-01-01","week":"2026-12-28","sessionPct":37.3,"weeklyPct":35.2,"sessionReqs":null,"weeklyReqs":3101,"status":"ok","sessionResetAt":"2027-01-01T14:00:00.000Z","weeklyResetAt":"2027-01-04T00:00:00.000Z","lastOkAt":1798761600000}]}
```

- `date`：北京时区日期（快照聚合口径）；`week`：所属 Ollama 周窗口的 UTC 周一日期（周一 08:00 北京重置）。
- 新增持久化字段：`status`、`sessionResetAt`、`weeklyResetAt`、`lastOkAt`（有值时）。终止态样本的两 ResetAt 为 `null`、无 `lastOkAt`。
- `sessionResetAt` / `weeklyResetAt` 持久化为 **UTC ISO**（如 `...Z`），是 API `resets_at` 的权威原始值；不存本地无时区字符串，时区换算只发生在展示层。
- **去重**：与最后一条采样同日，且 `status`、`sessionPct`、`weeklyPct`、`sessionResetAt`、`weeklyResetAt` **全部相同** → 跳过（时间窗口换了但数值碰巧相同不能被吞）。ok 去重时 `lastOkAt` 对齐到落盘样本，保证缓存/RPC 与落盘一致。
- **缓存/RPC 一致**：`reconcileQuota()` 的合并结果直接用于写盘、缓存与 RPC 返回；旧样本没有 `sessionResetAt`/`weeklyResetAt` 时按无重置字段兼容，下一次 ok 会补上。
- **原子写**：tmp + rename，进程中断不会写坏文件；上限 20000 条，超出截掉最老一半。
- **history RPC**：`/dsh-ollama-quota` endpoint `history`，参数 `{days}`（1-90，默认 7），返回按北京日期聚合的**每天最后一条采样**（日终值），按日期升序。
- **只落真实值**：心跳 agent 复述的 HEARTBEAT.md 示例值不经过本插件，不会污染历史。

## 重置时间

**优先级：样本里的 API `resets_at`（权威值）> 本地锚点自算（仅旧样本兜底）。**

- host 把 `/api/balance` 的 `resets_at`（API 返回 UTC）归一为 **UTC ISO** 存入 `sessionResetAt` / `weeklyResetAt`；timeout/error 保留基线的这两个字段，终止态清空。
- RPC 返回时优先用样本中的 `sessionResetAt`/`weeklyResetAt`；只有在没有有效字段、且样本仍持有百分比（旧版样本）时才退回 `resetInfo()` 的锚点自算。终止态或无基线的失败不返回伪造的重置时间。
- dsh-monitor 的 `quotaValueFromSamples()` 同样优先解析 `sessionResetAt`/`weeklyResetAt` 为 epoch ms：`session.resetAtMs = Date.parse(sessionResetAt)`；`resetAt` 固定按北京时间（Asia/Shanghai = UTC+8，无夏令时）格式化为会话 `HH:MM`、每周 `M-D HH:MM`，不依赖宿主 TZ；旧样本没有有效重置字段才用 5 小时/每周锚点公式。
- 会话窗口**不保证对齐 UTC 整 5 小时**（旧锚点 `50400 % 18000 ≠ 0` 已被证伪），所以必须以 API 的 `resets_at` 为准，锚点只作兼容兜底。
- client 端只把 ISO 解析成 epoch 后与 `Date.now()` 做差并格式化为相对时长，不裸显绝对时间；每 30 秒本地 tick 重算倒计时，不额外调接口。
- 命令行查询脚本 `check_ollama_quota.sh`：API `resets_at` 按 UTC 解析（支持 `Z` / `+00:00`），输出换算为北京时间并明确带 `+08:00`，例如 `2027-01-01T14:00:00Z` → `2027-01-01 22:00:00 +08:00`、`2027-01-04T00:00:00Z` → `2027-01-04 08:00:00 +08:00`、跨日 `2027-01-01T19:00:00Z` → `2027-01-02 03:00:00 +08:00`。内部样本不受影响，仍存 UTC ISO。

## 限流与重试

- `/api/balance` 限制 **10 requests/minute/user，跨 API Key 与设备共享**；建议每分钟最多轮询一次。
- 429 响应带 `Retry-After`（秒）；插件把它放进 `error` 状态的 `degraded` 消息（如 `balance 被限流（HTTP 429，Retry-After: 30s）`），状态落盘为 `error` 并保留上一条基线数字/重置时间，侧栏显示「刷新失败」。
- 插件侧已有 **5 分钟缓存 + 30 秒冷却**；429 后不要连点手工刷新，等 `Retry-After` 过去再试。`/api/usage` 只补请求计数，不参与 balance 配额判定；失败也只是计数为 null。
- 401/403/缺 Key 是 `auth_invalid` 终止态，重试无意义，先检查凭据；403 在官方文档中表示账号被停用。

## 目录

```
dsh-ollama-quota/
├── index.js              # host 插件：API key 加载 + /api/balance + 状态机 + 落盘 + RPC
├── client.js             # 浏览器 bundle：sidebar.footer.action 进度条
├── tests/
│   ├── quota-status.test.mjs   # host 纯函数/抓取/状态机/RPC（mock fetch）
│   └── quota-client.test.mjs   # 徽标/宽栏与 rail 文案
├── docs/
│   └── daily-allowance-idea.md   # 「每日可用量」想法存档（2026-09-29 暂缓，未实现）
├── cordis.patch.yml
└── package.json
```

## 测试与验证

```bash
cd ~/project/dsh-ollama-quota
node --check index.js && node --check client.js
node --test tests/*.test.mjs
```

- 测试全部 mock `fetch`（`/api/balance`、`/api/usage`），用 `mkdtemp` 临时 `DSH_HOME`，不联网、不读真实凭据。
- `dsh-monitor` 侧对应 `tests/quota-host.test.mjs`、`tests/quota-ui.test.mjs`；改动后跑 `node tools/panel-smoke.mjs --live`。
- 真实调用限制：脚本一次运行只打 1 次 balance + 1 次 usage；手工核对注意 10 次/分钟上限。

## 暂缓的想法（未实现）

| 想法 | 状态 | 存档 |
|---|---|---|
| **「每日可用量」** —— 按每周剩余量算每天能用多少 | **2026-09-29 暂缓** | [docs/daily-allowance-idea.md](docs/daily-allowance-idea.md) |

暂缓原因：均分预算**天然不准** —— 实测一周消费"前松后紧"
（周一 2.1% → 周日 66.6%），所以"每天 N%"在周初毫无约束力、到周中突然报警。
**它是平均参考线，不是硬上限**，做成告警必然误报。

存档里保留了完整的需求、约束（Ollama **没有「天」维度**，按天数字全靠差分）、
三种可选语义、四个待定项，以及最小实现路径 —— 将来想捡起来不必重推。

## 技术要点（踩过的坑）

- **`sidebar.footer.action` 容器是 `display:flex`**——组件必须 `flex:1 + minWidth:0 + width:100%` 才撑满侧边栏，否则进度条轨道被压成 0 宽（表现为"没占满、没进度条"）
- **别用 `--dsw-alias-brand-primary` 做填充色**——它链式引用 `--dsh-boot-brand`，暗色主题下解析为近黑 `#0f1115`，进度条会变黑；且变量"存在"时 fallback 不生效。固定色值最稳
- **client.js 改动刷新页面即生效**（动态 serve `/plugins/<id>/client.js`）；**host 端 index.js 改动需重启**：`launchctl kickstart -k system/com.dsh.web`（由主会话执行，子代理不重启）
- **usage 按 token 算不按次数算**：长会话上下文大，每次调用消耗多；"晚上消耗快"是使用集中 + 滚动窗口 + 长上下文的叠加，非服务端问题
- **inject 需含 `"webServer"`**（dsh 0.1.5 起严格检查）：漏了报 `cannot get property "webServer" without inject`，插件加载失败（2026-09-10 踩过）
- **验证**：`bash ~/.dsh/scripts/verify-plugin.sh dsh-ollama-quota`（最小 profile 起实例验证插件树；改 host 后需重启才生效）
