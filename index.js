/**
 * dsh-ollama-quota — host 半部分
 *
 * 侧边栏 Ollama 云配额进度条的数据通道：
 *  - 读 OLLAMA_API_KEY（环境变量优先，其次 ~/.dsh/.credentials.yaml）
 *  - GET https://ollama.com/api/usage 取会话/每周用量百分比
 *  - RPC 通道 "/dsh-ollama-quota"（endpoint: quota）供 client 端轮询
 *  - 监听 agent/turn-stopping（每轮结束，含心跳/webhook 后台会话）触发刷新，
 *    30 秒节流 + 5 分钟缓存，避免频繁打 ollama.com
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync, renameSync } from "node:fs";

export const name = "dsh-ollama-quota";

export const inject = ["connection", "webServer"];

const USAGE_URL = "https://ollama.com/api/usage";
const SETTINGS_URL = "https://ollama.com/settings";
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

/**
 * 记录一条配额采样（真实 API 查询成功后调用）。
 * 去重：与最后一条采样同日且百分比完全相同 → 跳过（值没变，不刷历史）。
 * 原子写：tmp + rename，避免进程中断写坏文件。
 */
function recordSample(data) {
  const now = Date.now();
  const bj = new Date(now + 8 * 3600 * 1000);
  const bjDate = bj.toISOString().slice(0, 10); // 北京日期 YYYY-MM-DD
  const sample = {
    t: now,
    date: bjDate,
    week: new Date(weekStartMs(now)).toISOString().slice(0, 10), // 周窗口 UTC 周一日期
    sessionPct: data.sessionPct,
    weeklyPct: data.weeklyPct,
    sessionReqs: data.sessionReqs ?? null,
    weeklyReqs: data.weeklyReqs ?? null,
  };
  try {
    const samples = loadHistory();
    const last = samples[samples.length - 1];
    if (
      last &&
      last.date === bjDate &&
      last.weeklyPct === sample.weeklyPct &&
      last.sessionPct === sample.sessionPct
    ) {
      return; // 同日同值，无新信息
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

/** usage 0-1 比例 → 百分比数字（5.4 表示 5.4%）；非法值返回 null。 */
function toPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 1000) / 10;
}

/**
 * 读登录 cookie：环境变量优先，其次 DSH_HOME/.credentials.yaml。
 * ⚠️ 值里含 "; "（形如 `aid=…; __Secure-session=…`），正则必须吃到行尾，
 *    不能用 `[^\s]+` —— 那会在第一个空格处截断，只剩前半段。
 */
function loadCookie() {
  if (process.env.OLLAMA_COOKIE) return process.env.OLLAMA_COOKIE;
  try {
    const credsPath = join(dataDir(), ".credentials.yaml");
    const text = readFileSync(credsPath, "utf8");
    const m = text.match(/^\s*OLLAMA_COOKIE:\s*["']?(.+?)["']?\s*$/m);
    if (m) {
      const raw = m[1];
      // ⚠️ 凭据里可能只存了**纯值**（缺 `__Secure-session=` 字段名）——
      //    服务端按 Cookie 头解析，缺字段名会 303 跳 /signin，
      //    现象和「cookie 过期」一模一样（2026-11-16 因此误判过一轮）。
      //    另注：`__Secure-session` 的值本身是 age 格式密文串
      //    （`YWdlLWVuY3J5cHRpb24…` ⇒ "age-encryption.org/v1"），
      //    **那是正常形态，不是被额外加密过**，别往解密方向查。
      if (/^(__Secure-session=|aid=)/.test(raw) || raw.includes("; ")) return raw;
      return `__Secure-session=${raw}`;
    }
  } catch {
    /* 文件不存在或不可读：返回 null，由调用方告警 */
  }
  return null;
}

/**
 * 从 ollama.com/settings 页面读配额。
 *
 * 2026-10-07 起 /api/usage 下线了百分比字段，**网页端是唯一还能拿到真实百分比的通道**
 * （需登录 cookie）。页面是纯 SSR HTML，数据直接写在标签里，**无需执行 JS**：
 *
 *   <span class="text-sm "> 2.2% used </span>
 *   <div ... aria-label="Session usage 2.2% used" style="width: 2.2%;">
 *     <button data-usage-segment data-model="deepseek-v4.1-flash" data-requests="93">
 *   <div ... data-time="2026-10-08T14:00:00Z"> Resets in 23 minutes.
 *
 * 返回 null = cookie 已失效：**跳登录页时 HTTP 仍是 200**，所以判据只能是
 * "页面里读不到 % used"，不能只看状态码。
 */
async function fetchFromPage(cookie) {
  const res = await fetch(SETTINGS_URL, {
    headers: {
      Cookie: cookie,
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`ollama settings HTTP ${res.status}`);
  const html = await res.text();

  const pctOf = (label) => {
    const m = html.match(new RegExp(`${label}\\s+usage\\s+([0-9.]+)%\\s+used`, "i"));
    return m ? Number(m[1]) : null;
  };
  const sessionPct = pctOf("Session");
  const weeklyPct = pctOf("Weekly");
  if (sessionPct === null && weeklyPct === null) return null; // cookie 失效或页面改版

  // 两个用量块的切片：页面上「会话」在前、「每周」在后。
  const cut = html.search(/Weekly\s+usage/i);
  const sessionHtml = cut > 0 ? html.slice(0, cut) : html;
  const weeklyHtml = cut > 0 ? html.slice(cut) : "";

  /** 各模型请求数汇总（页面 data-usage-segment 的 data-requests）。 */
  const reqsOf = (chunk) => {
    let total = 0;
    let found = false;
    for (const m of chunk.matchAll(/data-model="[^"]*"\s+data-requests="(\d+)"/g)) {
      total += Number(m[1]);
      found = true;
    }
    return found ? total : null;
  };

  /** 页面给出的下次重置时刻（权威值，比自己算锚点可靠）。 */
  const resetOf = (chunk) => {
    const m = chunk.match(/data-time="([^"]+)"\s*>\s*Resets in/i);
    return m ? m[1] : null;
  };

  return {
    sessionPct,
    weeklyPct,
    sessionReqs: reqsOf(sessionHtml),
    weeklyReqs: reqsOf(weeklyHtml),
    sessionResetAt: resetOf(sessionHtml),
    weeklyResetAt: resetOf(weeklyHtml),
    fetchedAt: new Date().toISOString(),
  };
}

/** 回落通道：/api/usage 只剩请求计数，百分比如实记 null，不假装有值。 */
async function fetchFromApi(apiKey) {
  const res = await fetch(USAGE_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`ollama usage API HTTP ${res.status}`);
  const data = await res.json();
  const totals = data?.totals || {};
  return {
    sessionPct: null, // 官方已下线
    weeklyPct: null,
    sessionReqs: null,
    weeklyReqs: Number.isFinite(totals.request_count) ? totals.request_count : null,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * 取配额：**页面（cookie）优先**，失败回落 API（只有请求计数，属降级态）。
 * 页面通道能拿到真实百分比 + 页面权威的重置时间。
 */
async function fetchQuota(apiKey, cookie) {
  if (cookie) {
    try {
      const page = await fetchFromPage(cookie);
      if (page) return page;
      throw new Error("cookie 可能已失效（页面里读不到用量百分比）");
    } catch (e) {
      if (!apiKey) throw e; // 没有回落通道，如实抛错
      const api = await fetchFromApi(apiKey);
      return {
        ...api,
        degraded: `页面通道失败：${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
  if (apiKey) return await fetchFromApi(apiKey);
  throw new Error("既没有 OLLAMA_COOKIE 也没有 OLLAMA_API_KEY");
}

/**
 * 计算配额重置时间（Ollama 官方确认：重置对所有人同时发生，可精确计算）。
 *  - 会话：每 5 小时（18000s）滚动窗口，锚点对齐 Unix epoch（UTC 整 5 小时边界）
 *  - 每周：每 7 天（604800s）滚动窗口，锚点 1970-01-05 00:00 UTC（周一）→ 每周一 00:00 UTC 重置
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
  const cookie = loadCookie();
  if (!cookie && !apiKey) {
    log.warn("OLLAMA_COOKIE 与 OLLAMA_API_KEY 都没有（环境变量或 ~/.dsh/.credentials.yaml），配额展示将不可用");
  } else if (!cookie) {
    log.warn("OLLAMA_COOKIE 未找到 —— 只能走 /api/usage 计数通道，拿不到百分比");
  }

  let cache = null; // { data, at }
  let lastRefreshAt = 0;
  let refreshing = null;

  /**
   * 刷新配额数据。
   * @param force 会话事件触发时 true：忽略缓存 TTL，但仍遵守 30 秒节流。
   * @returns 最新数据（失败时返回旧缓存或 null）。
   */
  async function refresh(force) {
    if (!cookie && !apiKey) return cache?.data ?? null;
    const now = Date.now();
    if (!force && cache && now - cache.at < CACHE_TTL_MS) return cache.data;
    if (now - lastRefreshAt < REFRESH_COOLDOWN_MS) return cache?.data ?? null;
    if (refreshing) return refreshing;
    lastRefreshAt = now;
    refreshing = (async () => {
      try {
        const data = await fetchQuota(apiKey, cookie);
        cache = { data, at: Date.now() };
        log.info(
          `配额已刷新：会话 ${data.sessionPct ?? "-"}% / 每周 ${data.weeklyPct ?? "-"}%` +
            (data.degraded ? `  ⚠️ ${data.degraded}` : ""),
        );
        recordSample(data); // 真实查询成功 → 落盘快照
        return data;
      } catch (e) {
        log.error(`配额刷新失败：${e instanceof Error ? e.message : String(e)}`);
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
          // 重置时间：**页面给的权威值优先**，拿不到才退回本地锚点自算。
          // （2026-10-08 发现原锚点假设有误：页面给出的会话重置是 14:00 UTC，
          //   而 50400 % 18000 = 14400 ≠ 0 —— 并不对齐「UTC 整 5 小时」。）
          const fb = resetInfo();
          const sessionResetAt = value.sessionResetAt || fb.sessionResetAt;
          const weeklyResetAt = value.weeklyResetAt || fb.weeklyResetAt;
          const secsTo = (iso) => Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
          return {
            ok: true,
            value: {
              ...value,
              ...fb, // 保留其余字段（含 ResetInSec），避免前端取空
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
