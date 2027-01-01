/**
 * dsh-ollama-quota — host 半部分
 *
 * 侧边栏 Ollama 云配额进度条的数据通道：
 *  - 读 OLLAMA_API_KEY（环境变量优先，其次 ~/.dsh/.credentials.yaml）
 *  - GET https://ollama.com/api/balance 取会话/每周剩余百分比与权威 resets_at
 *  - GET https://ollama.com/api/usage 仅作 best-effort 请求计数（失败不影响配额）
 *  - RPC 通道 "/dsh-ollama-quota"（endpoint: quota）供 client 端轮询
 *  - 监听 agent/turn-stopping（每轮结束，含心跳/webhook 后台会话）触发刷新，
 *    30 秒节流 + 5 分钟缓存，避免频繁打 ollama.com
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

export const name = "dsh-ollama-quota";

export const inject = ["connection", "webServer"];

const BALANCE_URL = "https://ollama.com/api/balance";
const USAGE_URL = "https://ollama.com/api/usage";
const FETCH_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 5 * 60 * 1000; // 缓存 5 分钟
const REFRESH_COOLDOWN_MS = 30 * 1000; // 会话事件节流 30 秒
const HISTORY_MAX_SAMPLES = 20000; // 历史采样上限（约 2MB JSON），超出截掉最老一半

/** 插件运行时数据目录：与凭据同源（DSH_HOME，缺省 ~/.dsh）。 */
function dataDir() {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}
const historyFile = () => join(dataDir(), "ollama-quota-history.json");

/** Ollama 每周窗口锚点：1970-01-05（周一）00:00 UTC → 每周一 00:00 UTC 重置（北京周一 08:00）。 */
const WEEK_ANCHOR_MS = 345600000;

/** 采样所属周窗口的 UTC 周一起始时刻（ms）。 */
function weekStartMs(t) {
  return WEEK_ANCHOR_MS + Math.floor((t - WEEK_ANCHOR_MS) / 604800000) * 604800000;
}

/** 读历史快照文件；不存在/损坏返回空列表。 */
function loadHistory() {
  try {
    const text = readFileSync(historyFile(), "utf8");
    const o = JSON.parse(text);
    if (o && Array.isArray(o.samples)) return o.samples;
  } catch {
    /* 文件不存在或解析失败：按空历史处理 */
  }
  return [];
}

const QUOTA_STATUSES = new Set([
  "ok",
  "timeout",
  "error",
  "auth_invalid",
  "unsupported_plan",
  "cookie_invalid", // 旧版 cookie 通道遗留样本，仅用于兼容读取/清空
]);
const TERMINAL_STATUSES = new Set(["auth_invalid", "unsupported_plan", "cookie_invalid"]);

const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);

/** 把可解析的时间值归一为 ISO（UTC，权威值）；非法返回 null。 */
function resetAtIso(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** 底层 fetch 异常归类：TimeoutError/AbortError → timeout，其余 error。 */
function classifyFetchError(e) {
  const name = e && typeof e === "object" && typeof e.name === "string" ? e.name : "";
  const code = e && typeof e === "object" && typeof e.code === "string" ? e.code : "";
  const msg = e instanceof Error ? e.message : String(e ?? "");
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /TIME[DS]?OUT|ABORT_ERR/i.test(code) ||
    /\btime[ds]?\s*out\b|超时/i.test(msg)
  ) {
    return "timeout";
  }
  return "error";
}

/** 异常上带分类（quotaStatus）就沿用，否则按底层异常判。 */
function errorStatus(e) {
  if (e && typeof e === "object" && QUOTA_STATUSES.has(e.quotaStatus)) return e.quotaStatus;
  return classifyFetchError(e);
}

/**
 * 样本状态归一（旧样本没有 status 的向后兼容）：
 * 有数字百分比 → ok；空百分比 → cookie_invalid。
 * usable = 两个百分比都是数字且状态允许持有数值（ok/timeout/error），可作超时保留基线。
 */
function normalizeSample(s) {
  if (!s || typeof s !== "object") return null;
  const hasSession = isFiniteNumber(s.sessionPct);
  const hasWeekly = isFiniteNumber(s.weeklyPct);
  const status = QUOTA_STATUSES.has(s.status)
    ? s.status
    : (hasSession || hasWeekly ? "ok" : "cookie_invalid");
  return {
    ...s,
    status,
    usable: (status === "ok" || status === "timeout" || status === "error") && hasSession && hasWeekly,
  };
}

/** 最近一次真正成功（status ok）的时间戳：优先样本携带的 lastOkAt，旧样本退回 t。 */
function lastOkAtOf(prev) {
  const p = normalizeSample(prev);
  if (!p) return null;
  if (p.status === "ok") {
    if (isFiniteNumber(p.lastOkAt)) return p.lastOkAt;
    return isFiniteNumber(p.t) ? p.t : null;
  }
  if ((p.status === "timeout" || p.status === "error") && isFiniteNumber(p.lastOkAt)) return p.lastOkAt;
  return null;
}

/**
 * 把一次刷新结果与上一条样本基线合并，统一决定 status / 百分比 / 重置时间 / lastOkAt：
 *  - ok：两个百分比都是有限数字且两个 resets_at 可解析才算真正成功，lastOkAt = now
 *  - auth_invalid / unsupported_plan / 旧 cookie_invalid：终止态，清空百分比、重置时间与 lastOkAt
 *  - timeout / error：上一条基线可用（ok/timeout/error 且两个百分比都是数字）→ 保留两个百分比、
 *    sessionResetAt / weeklyResetAt 与 lastOkAt；否则全部留空（终止态之后的失败不会复活更早的数字）
 */
function reconcileQuota(data, prev, now = Date.now()) {
  const src = data && typeof data === "object" ? data : {};
  let status = QUOTA_STATUSES.has(src.status)
    ? src.status
    : (isFiniteNumber(src.sessionPct) && isFiniteNumber(src.weeklyPct) ? "ok" : "error");
  const out = { ...src, status };
  if (status === "ok") {
    const sessionResetAt = resetAtIso(out.sessionResetAt);
    const weeklyResetAt = resetAtIso(out.weeklyResetAt);
    if (isFiniteNumber(out.sessionPct) && isFiniteNumber(out.weeklyPct) && sessionResetAt && weeklyResetAt) {
      out.sessionResetAt = sessionResetAt;
      out.weeklyResetAt = weeklyResetAt;
      out.lastOkAt = now;
      return out;
    }
    status = "error";
    out.status = status;
  }
  if (TERMINAL_STATUSES.has(status)) {
    out.sessionPct = null;
    out.weeklyPct = null;
    out.sessionResetAt = null;
    out.weeklyResetAt = null;
    delete out.lastOkAt;
    return out;
  }
  const p = normalizeSample(prev);
  if (p && p.usable) {
    out.sessionPct = p.sessionPct;
    out.weeklyPct = p.weeklyPct;
    out.sessionResetAt = resetAtIso(p.sessionResetAt);
    out.weeklyResetAt = resetAtIso(p.weeklyResetAt);
  } else {
    out.sessionPct = null;
    out.weeklyPct = null;
    out.sessionResetAt = null;
    out.weeklyResetAt = null;
  }
  const lastOkAt = lastOkAtOf(prev);
  if (lastOkAt !== null) out.lastOkAt = lastOkAt;
  else delete out.lastOkAt;
  return out;
}

/**
 * 记录一条配额采样（刷新流程调用，含降级/失败态）。
 * 先用上一条样本作基线合并状态（超时/失败保留上次数值与重置时间，终止态清空），再落盘。
 * 去重：与最后一条采样同日、status / 两百分比 / 两重置时间全部相同 → 跳过
 * （重置窗口换了但数值碰巧相同也不能吞）。
 * 原子写：tmp + rename，避免进程中断写坏文件。
 * @returns 合并后的结果（给缓存/RPC 用，与落盘样本的 status、百分比一致）。
 */
function recordSample(data) {
  const now = Date.now();
  const bj = new Date(now + 8 * 3600 * 1000);
  const bjDate = bj.toISOString().slice(0, 10); // 北京日期 YYYY-MM-DD
  const samples = loadHistory();
  const lastNorm = normalizeSample(samples[samples.length - 1]);
  const resolved = reconcileQuota(data, lastNorm, now);
  const sample = {
    t: now,
    date: bjDate,
    week: new Date(weekStartMs(now)).toISOString().slice(0, 10), // 周窗口 UTC 周一日期
    sessionPct: resolved.sessionPct,
    weeklyPct: resolved.weeklyPct,
    sessionReqs: resolved.sessionReqs ?? null,
    weeklyReqs: resolved.weeklyReqs ?? null,
    status: resolved.status,
    sessionResetAt: resolved.sessionResetAt ?? null,
    weeklyResetAt: resolved.weeklyResetAt ?? null,
  };
  if (isFiniteNumber(resolved.lastOkAt)) sample.lastOkAt = resolved.lastOkAt;
  try {
    const lastSessionResetAt = lastNorm ? resetAtIso(lastNorm.sessionResetAt) : null;
    const lastWeeklyResetAt = lastNorm ? resetAtIso(lastNorm.weeklyResetAt) : null;
    if (
      lastNorm &&
      lastNorm.date === bjDate &&
      lastNorm.weeklyPct === sample.weeklyPct &&
      lastNorm.sessionPct === sample.sessionPct &&
      lastNorm.status === sample.status &&
      lastSessionResetAt === sample.sessionResetAt &&
      lastWeeklyResetAt === sample.weeklyResetAt
    ) {
      // 同日同值同状态不写新样本；ok 的 lastOkAt 对齐到落盘样本，缓存/历史保持一致
      if (sample.status === "ok") {
        const persistedOkAt = isFiniteNumber(lastNorm.lastOkAt) ? lastNorm.lastOkAt : lastNorm.t;
        if (isFiniteNumber(persistedOkAt)) resolved.lastOkAt = persistedOkAt;
      }
      return resolved; // 同日同值同状态，无新信息
    }
    samples.push(sample);
    if (samples.length > HISTORY_MAX_SAMPLES) {
      samples.splice(0, samples.length - HISTORY_MAX_SAMPLES); // 保最新，截掉最老
    }
    const tmp = historyFile() + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, samples }, null, 0) + "\n");
    renameSync(tmp, historyFile());
  } catch (e) {
    // 落盘失败不影响主流程（侧边栏配额照常展示），只记日志
    console.error(`[oq:warn] 历史快照落盘失败: ${e instanceof Error ? e.message : String(e)}`);
  }
  return resolved;
}

/**
 * 历史按天聚合：每天取当天最后一条采样（日终值），按日期升序。
 * @param days 返回最近 N 天（北京日期），默认 7
 */
function historyByDay(days = 7) {
  const samples = loadHistory();
  const byDay = new Map();
  for (const s of samples) {
    byDay.set(s.date, s); // 文件按时间追加，后面的覆盖 = 当天最后一条
  }
  const now = Date.now();
  const bjNow = new Date(now + 8 * 3600 * 1000);
  const today = bjNow.toISOString().slice(0, 10);
  const cutoff = new Date(bjNow.getTime() - (days - 1) * 86400000).toISOString().slice(0, 10);

  // 先按日期升序排"全量"（不先过滤窗口）：算日请求数要用到窗口外的前一天做差分，
  // 否则窗口首日会因为拿不到前一天而算不出来。
  const all = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  return all
    .map(([date, s], i) => ({ date, s, prev: i > 0 ? all[i - 1][1] : null }))
    .filter(({ date }) => date >= cutoff && date <= today)
    .map(({ date, s, prev }) => {
      // 「当天请求数」= 本周累计请求数的日差分。
      // Ollama API 只有窗口累计，没有"天"这个维度，所以只能靠相邻两天日终值相减还原。
      // ⚠️ 周窗口重置日（每周一 08:00 北京时间）计数归零，差分会是负数 ——
      //    此时日终值本身就是当天全部请求数，直接取用，不做差分。
      let reqsOfDay = null;
      if (s.weeklyReqs != null) {
        const weekReset =
          !prev ||
          prev.week !== s.week ||
          prev.weeklyReqs == null ||
          s.weeklyReqs < prev.weeklyReqs; // 兜底：累计值倒退 = 一定重置过
        reqsOfDay = weekReset ? s.weeklyReqs : s.weeklyReqs - prev.weeklyReqs;
      }
      return {
        date,
        week: s.week,
        sessionPct: s.sessionPct,
        weeklyPct: s.weeklyPct,
        sessionReqs: s.sessionReqs,
        weeklyReqs: s.weeklyReqs,
        reqsOfDay, // 当天请求数（差分还原）
        weekReset: s.weeklyReqs != null && prev != null && s.weeklyReqs < prev.weeklyReqs,
        partial: date === today, // 今天还没过完，请求数是不完整的
      };
    });
}

/** 读取 API key：环境变量优先，其次 DSH_HOME/.credentials.yaml。 */
function loadApiKey() {
  if (process.env.OLLAMA_API_KEY) return process.env.OLLAMA_API_KEY;
  try {
    const credsPath = join(process.env.DSH_HOME || join(homedir(), ".dsh"), ".credentials.yaml");
    const text = readFileSync(credsPath, "utf8");
    const m = text.match(/^\s*OLLAMA_API_KEY:\s*["']?([^"'\s]+)/m);
    if (m) return m[1];
  } catch {
    /* 文件不存在或不可读：返回 null，由调用方告警 */
  }
  return null;
}

/** 构造失败结果（不包含任何凭据）。 */
function failureResult(status, degraded) {
  return {
    status,
    degraded,
    sessionPct: null,
    weeklyPct: null,
    sessionResetAt: null,
    weeklyResetAt: null,
    sessionReqs: null,
    weeklyReqs: null,
    fetchedAt: new Date().toISOString(),
  };
}

const errorMessage = (e) => (e instanceof Error ? e.message : String(e ?? ""));

/**
 * GET /api/balance：百分比与重置时间的唯一来源。
 * 官方契约：Authorization: Bearer OLLAMA_API_KEY，无查询参数；
 * legacy included.session / included.weekly 各含 remaining_percent(0..100) 与 resets_at(UTC ISO)。
 * 已用 = round((100 - remaining) * 10) / 10（保留一位小数）。
 */
async function fetchBalance(apiKey) {
  if (!apiKey) return failureResult("auth_invalid", "缺少 OLLAMA_API_KEY（环境变量或凭据文件）");
  let res;
  try {
    res = await fetch(BALANCE_URL, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    const status = classifyFetchError(e);
    return failureResult(
      status,
      status === "timeout" ? "balance 请求超时（15s）" : `balance 请求失败：${errorMessage(e)}`,
    );
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      return failureResult("auth_invalid", `API Key 不可用（HTTP ${res.status}）`);
    }
    if (res.status === 429) {
      let retry = "";
      try {
        const ra = res.headers?.get?.("retry-after");
        if (ra) retry = `，Retry-After: ${String(ra).trim()}s`;
      } catch {
        /* headers 不可读就不带 */
      }
      return failureResult("error", `balance 被限流（HTTP 429${retry}）`);
    }
    return failureResult("error", `balance HTTP ${res.status}`);
  }

  let data;
  try {
    data = await res.json();
  } catch (e) {
    if (classifyFetchError(e) === "timeout") return failureResult("timeout", "balance 响应读取超时");
    return failureResult("error", "balance 响应不是合法 JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return failureResult("error", "balance 响应字段非法（不是对象）");
  }
  const included = data.included;
  if (!included || typeof included !== "object" || Array.isArray(included)) {
    return failureResult("error", "balance 响应字段非法（缺少 included）");
  }

  const hasSession = Object.prototype.hasOwnProperty.call(included, "session");
  const hasWeekly = Object.prototype.hasOwnProperty.call(included, "weekly");
  if (!hasSession && !hasWeekly) {
    if (Object.keys(included).length > 0) {
      return failureResult("unsupported_plan", "当前套餐不支持 legacy session/weekly 配额（included 无这两个窗口）");
    }
    return failureResult("error", "balance 响应字段非法（included 为空）");
  }
  if (!hasSession || !hasWeekly) {
    return failureResult("error", "balance 响应字段非法（只返回了单个窗口）");
  }

  const parseWindow = (win) => {
    if (!win || typeof win !== "object" || Array.isArray(win)) return null;
    const remaining = win.remaining_percent;
    if (!isFiniteNumber(remaining) || remaining < 0 || remaining > 100) return null;
    const resetAt = resetAtIso(win.resets_at);
    if (!resetAt) return null;
    return { used: Math.round((100 - remaining) * 10) / 10, resetAt };
  };
  const session = parseWindow(included.session);
  const weekly = parseWindow(included.weekly);
  if (!session || !weekly) {
    return failureResult("error", "balance 响应字段非法（remaining_percent 或 resets_at 无效）");
  }
  return {
    status: "ok",
    sessionPct: session.used,
    weeklyPct: weekly.used,
    sessionResetAt: session.resetAt,
    weeklyResetAt: weekly.resetAt,
    sessionReqs: null,
    weeklyReqs: null,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * best-effort 请求计数：/api/usage 只剩 totals.request_count 等计数。
 * 永远不抛错——拿到计数就补 weeklyReqs（session 维度没有），拿不到/失败返回 null，
 * 绝不能让 balance=ok 因此降级。
 */
async function fetchUsageReqs(apiKey) {
  if (!apiKey) return { sessionReqs: null, weeklyReqs: null };
  try {
    const res = await fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { sessionReqs: null, weeklyReqs: null };
    const data = await res.json();
    const count = data?.totals?.request_count;
    return { sessionReqs: null, weeklyReqs: isFiniteNumber(count) ? count : null };
  } catch {
    return { sessionReqs: null, weeklyReqs: null };
  }
}

/**
 * 取配额：/api/balance 给百分比与权威 resets_at，/api/usage 并行补请求计数。
 * 缺 Key → auth_invalid 明确返回（不再静默回旧缓存）；各类失败带 status/degraded 返回，
 * 由 reconcileQuota 决定保留基线还是清空。
 */
async function fetchQuota(apiKey) {
  if (!apiKey) return failureResult("auth_invalid", "缺少 OLLAMA_API_KEY（环境变量或凭据文件）");
  const [balanceRes, usageRes] = await Promise.allSettled([fetchBalance(apiKey), fetchUsageReqs(apiKey)]);
  const balance =
    balanceRes.status === "fulfilled"
      ? balanceRes.value
      : failureResult(
          errorStatus(balanceRes.reason),
          balanceRes.reason instanceof Error ? balanceRes.reason.message : String(balanceRes.reason ?? ""),
        );
  const usage = usageRes.status === "fulfilled" ? usageRes.value : { sessionReqs: null, weeklyReqs: null };
  return { ...balance, sessionReqs: usage.sessionReqs ?? null, weeklyReqs: usage.weeklyReqs ?? null };
}

/**
 * 旧样本兜底：仅当样本没有有效 sessionResetAt/weeklyResetAt 时，RPC 才用这里自算重置时间。
 * 权威值来自 /api/balance 的 resets_at；不要拿这里的会话锚点当真实窗口边界
 * （会话窗口并不保证对齐 UTC 整 5 小时）。
 *  - 兜底会话：每 5 小时（18000s），锚点 Unix epoch
 *  - 兜底每周：每 7 天（604800s），锚点 1970-01-05 00:00 UTC（周一）
 * @returns 下次重置的剩余秒数与绝对时间（ISO）。
 */
function resetInfo(now = Date.now()) {
  const nowSec = Math.floor(now / 1000);
  const sessionRemainSec = 18000 - (nowSec % 18000);
  const WEEK_ANCHOR = 345600; // 1970-01-05 00:00:00 UTC（周一）
  const weeklyRemainSec = 604800 - ((nowSec - WEEK_ANCHOR) % 604800);
  return {
    sessionResetInSec: sessionRemainSec,
    weeklyResetInSec: weeklyRemainSec,
    sessionResetAt: new Date((nowSec + sessionRemainSec) * 1000).toISOString(),
    weeklyResetAt: new Date((nowSec + weeklyRemainSec) * 1000).toISOString(),
  };
}

export function apply(ctx) {
  const Logger = ctx.logger;
  // 本地时间戳（时区跟随系统，Asia/Shanghai +08）。dsh 无自动加时间的 logger，
  // 惯例是插件自己格式化（同 dsh-imessage 的 ts() 模式）。
  const ts = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const log = {
    info: (m) => { console.log(`[${ts()}] [oq] ${m}`); try { Logger?.info?.(m); } catch {} },
    warn: (m) => { console.warn(`[${ts()}] [oq:warn] ${m}`); try { Logger?.warn?.(m); } catch {} },
    error: (m) => { console.error(`[${ts()}] [oq:err] ${m}`); try { Logger?.error?.(m); } catch {} },
  };

  const apiKey = loadApiKey();
  if (!apiKey) {
    log.warn("未找到 OLLAMA_API_KEY（环境变量或 ~/.dsh/.credentials.yaml），配额将标记为 API Key 不可用");
  }

  let cache = null; // { data, at }
  let lastRefreshAt = 0;
  let refreshing = null;

  /**
   * 刷新配额数据。
   * @param force 会话事件触发时 true：忽略缓存 TTL，但仍遵守 30 秒节流。
   * @returns 最新数据（含明确的失败/终止状态；极端异常时才退回旧缓存或 null）。
   */
  async function refresh(force) {
    if (refreshing) return refreshing;
    const now = Date.now();
    if (!force && cache && now - cache.at < CACHE_TTL_MS) return cache.data;
    if (now - lastRefreshAt < REFRESH_COOLDOWN_MS) return cache?.data ?? null;
    lastRefreshAt = now;
    refreshing = (async () => {
      let raw;
      try {
        raw = await fetchQuota(apiKey);
      } catch (e) {
        const msg = errorMessage(e);
        // 抛错也要落一份带状态的样本（保留上一次可用数值），缓存/实时 RPC 用同一份
        raw = { status: errorStatus(e), degraded: msg };
      }
      try {
        const data = recordSample(raw);
        cache = { data, at: Date.now() };
        const line =
          `配额已刷新${data.status === "ok" ? "" : ` [${data.status}]`}：会话 ${data.sessionPct ?? "-"}% / 每周 ${data.weeklyPct ?? "-"}%` +
          ` · 重置 ${data.sessionResetAt ?? "-"} / ${data.weeklyResetAt ?? "-"}` +
          (data.degraded ? ` · 原因：${data.degraded}` : "");
        if (data.status === "ok") log.info(line);
        else log.warn(line);
        return data;
      } catch (e) {
        log.error(`配额刷新结果处理失败：${errorMessage(e)}`);
        return cache?.data ?? null;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  // web 端数据通道：client 轮询取配额（返回缓存，最多 5 分钟旧）；
  // 手工刷新传 { force: true } 忽略缓存 TTL 直接调 API（仍受 30 秒节流保护）。
  ctx.connection.rpc.handle("/dsh-ollama-quota", async (endpoint, payload, signal) => {
    try {
      if (signal?.aborted) throw new Error("The request was cancelled.");
      switch (endpoint) {
        case "quota": {
          const value = await refresh(payload?.force === true);
          if (!value) return { ok: true, value: null };
          // 重置时间：样本里的 resets_at（权威值）优先；只有无有效重置字段的旧样本
          // 才退回本地锚点自算。终止态不给重置时间，避免给空配额编出倒计时。
          const terminal = TERMINAL_STATUSES.has(value.status);
          const hasNumbers = isFiniteNumber(value.sessionPct) || isFiniteNumber(value.weeklyPct);
          const fb = resetInfo();
          const sessionResetAt = terminal
            ? null
            : (resetAtIso(value.sessionResetAt) ?? (hasNumbers ? fb.sessionResetAt : null));
          const weeklyResetAt = terminal
            ? null
            : (resetAtIso(value.weeklyResetAt) ?? (hasNumbers ? fb.weeklyResetAt : null));
          const secsTo = (iso) =>
            iso == null ? null : Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
          return {
            ok: true,
            value: {
              ...value,
              sessionResetAt,
              weeklyResetAt,
              sessionResetInSec: secsTo(sessionResetAt),
              weeklyResetInSec: secsTo(weeklyResetAt),
            },
          };
        }
        case "history": {
          // 历史趋势：按天聚合（每天最后一条采样），默认近 7 天
          const days = Number.isFinite(payload?.days) ? Math.min(Math.max(1, Math.trunc(payload.days)), 90) : 7;
          return { ok: true, value: { days, rows: historyByDay(days) } };
        }
        default:
          throw new Error(`unknown endpoint: ${endpoint}`);
      }
    } catch (e) {
      return { ok: false, error: { code: "ERR", message: e instanceof Error ? e.message : String(e) } };
    }
  }, { authority: "trusted" });
  log.info("配额 RPC 已注册（/dsh-ollama-quota）");

  // 会话结束刷新：任何 agent 轮结束（含心跳/webhook 后台会话）都触发。
  // debounce 30 秒再查——ollama 服务端用量统计有延迟，立即查会拿到旧数据；
  // 连续轮次（间隔 <30s）自动合并为一次；30 秒节流兜底 API 频率。
  let refreshTimer = null;
  ctx.on("agent/turn-stopping", () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh(true).catch(() => {});
    }, 30000);
  });

  // 启动时先刷一次，让侧边栏首次打开就有数据。
  refresh(true).catch(() => {});

  ctx.on("dispose", () => {
    if (refreshTimer) clearTimeout(refreshTimer);
  });
  log.info("Ollama 配额插件已启动");
}

/** 测试/诊断出口（不改变插件对外行为）。 */
export const __internals = {
  classifyFetchError,
  errorStatus,
  resetAtIso,
  normalizeSample,
  reconcileQuota,
  recordSample,
  historyByDay,
  loadHistory,
  fetchBalance,
  fetchUsageReqs,
  fetchQuota,
  resetInfo,
  dataDir,
  historyFile,
};
