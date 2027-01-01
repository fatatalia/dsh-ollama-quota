import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 测试只用自己的临时 DSH_HOME，绝不碰真实 ~/.dsh；fetch 全部 mock，不联网。
const I = await import("../index.js");

const historyPath = (home) => join(home, "ollama-quota-history.json");
const readHistory = (home) => (existsSync(historyPath(home)) ? JSON.parse(readFileSync(historyPath(home), "utf8")).samples : []);

const S_RESET = "2027-01-01T14:00:00Z";
const W_RESET = "2027-01-04T00:00:00Z";
const S_RESET_ISO = "2027-01-01T14:00:00.000Z";
const W_RESET_ISO = "2027-01-04T00:00:00.000Z";

function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "oq-test-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
}

function withClock(clock, fn) {
  const realNow = Date.now;
  Date.now = () => clock.now;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

async function withFetch(mock, fn) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

function reply(status, body, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    json: async () => body,
  };
}

function badJsonReply(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => { throw new SyntaxError("Unexpected token < in JSON"); },
  };
}

const balanceBody = (s = 62.67, w = 64.82, sReset = S_RESET, wReset = W_RESET) => ({
  included: {
    session: { remaining_percent: s, resets_at: sReset },
    weekly: { remaining_percent: w, resets_at: wReset },
  },
  purchased: { balance_usd: 25 },
});
const usageBody = (count = 42) => ({ totals: { request_count: count } });

const timeoutError = () => {
  const e = new Error("The operation was aborted due to timeout");
  e.name = "TimeoutError";
  return e;
};

test("classifyFetchError / errorStatus：TimeoutError/AbortError/超时文案 → timeout，其余 error；quotaStatus 优先", () => {
  const c = I.__internals.classifyFetchError;
  assert.equal(c(timeoutError()), "timeout");
  const abort = new Error("This operation was aborted");
  abort.name = "AbortError";
  assert.equal(c(abort), "timeout");
  assert.equal(c(new Error("请求超时，请重试")), "timeout");
  assert.equal(c(Object.assign(new Error("connect"), { code: "ETIMEDOUT" })), "timeout");
  assert.equal(c(new Error("ollama balance HTTP 502")), "error");
  assert.equal(c(new TypeError("fetch failed")), "error");
  assert.equal(I.__internals.errorStatus(Object.assign(new Error("x"), { quotaStatus: "auth_invalid" })), "auth_invalid");
  assert.equal(I.__internals.errorStatus(new Error("x")), "error");
  assert.equal(I.__internals.resetAtIso(S_RESET), S_RESET_ISO);
  assert.equal(I.__internals.resetAtIso("not-a-date"), null);
});

test("fetchBalance：legacy remaining→已用（1 位小数），resets_at 权威保留；Bearer 认证 + AbortSignal.timeout", async () => {
  const calls = [];
  await withFetch(async (url, opts) => {
    calls.push({ url: String(url), opts });
    return reply(200, balanceBody());
  }, async () => {
    const v = await I.__internals.fetchBalance("test-key");
    assert.equal(v.status, "ok");
    assert.equal(v.sessionPct, 37.3); // 100 - 62.67 = 37.33 → 37.3
    assert.equal(v.weeklyPct, 35.2); // 100 - 64.82 = 35.18 → 35.2
    assert.equal(v.sessionResetAt, S_RESET_ISO);
    assert.equal(v.weeklyResetAt, W_RESET_ISO);
    assert.equal(v.sessionReqs, null);
    assert.equal(v.weeklyReqs, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://ollama.com/api/balance");
    assert.equal(calls[0].opts.headers.Authorization, "Bearer test-key");
    assert.ok(calls[0].opts.signal instanceof AbortSignal);
  });
});

test("fetchQuota：/api/usage 并行补计数，失败/坏 JSON/无字段绝不影响 balance=ok", async () => {
  let seenUrls = [];
  await withFetch(async (url) => {
    seenUrls.push(String(url));
    if (String(url).includes("/api/balance")) return reply(200, balanceBody());
    return reply(200, usageBody(77));
  }, async () => {
    const v = await I.__internals.fetchQuota("test-key");
    assert.equal(v.status, "ok");
    assert.equal(v.sessionPct, 37.3);
    assert.equal(v.weeklyPct, 35.2);
    assert.equal(v.sessionReqs, null);
    assert.equal(v.weeklyReqs, 77);
    assert.equal(seenUrls.length, 2);
    assert.ok(seenUrls.some((u) => u.endsWith("/api/balance")));
    assert.ok(seenUrls.some((u) => u.endsWith("/api/usage")));
  });

  const failures = [
    () => reply(500, { error: "usage down" }),
    () => { throw timeoutError(); },
    () => badJsonReply(200),
    () => reply(200, { totals: {} }),
  ];
  for (const usageFail of failures) {
    await withFetch(async (url) => {
      if (String(url).includes("/api/balance")) return reply(200, balanceBody());
      return usageFail();
    }, async () => {
      const v = await I.__internals.fetchQuota("test-key");
      assert.equal(v.status, "ok");
      assert.equal(v.sessionPct, 37.3);
      assert.equal(v.weeklyPct, 35.2);
      assert.equal(v.weeklyReqs, null);
    });
  }
});

test("fetchQuota / fetchBalance：缺 Key → auth_invalid（明确返回，不发请求）", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return reply(200, balanceBody()); }, async () => {
    const b = await I.__internals.fetchBalance(undefined);
    assert.equal(b.status, "auth_invalid");
    assert.equal(b.sessionPct, null);
    assert.equal(b.weeklyPct, null);
    assert.equal(b.sessionResetAt, null);
    assert.equal(b.weeklyResetAt, null);
    assert.match(b.degraded, /OLLAMA_API_KEY/);
    const q = await I.__internals.fetchQuota("");
    assert.equal(q.status, "auth_invalid");
    assert.equal(q.sessionPct, null);
    assert.equal(q.weeklyPct, null);
    assert.equal(calls, 0);
  });
});

test("fetchBalance：401/403 → auth_invalid；429 带 Retry-After、5xx/其他非 2xx/坏 JSON/网络错误 → error", async () => {
  const cases = [
    [() => reply(401, { error: "invalid" }), "auth_invalid", /HTTP 401/],
    [() => reply(403, { error: "suspended" }), "auth_invalid", /HTTP 403/],
    [() => reply(429, { error: "slow" }, { "Retry-After": "30" }), "error", /429.*Retry-After: 30s/],
    [() => reply(500, {}), "error", /HTTP 500/],
    [() => reply(400, {}), "error", /HTTP 400/],
    [() => badJsonReply(200), "error", /不是合法 JSON/],
    [() => { throw new TypeError("fetch failed"); }, "error", /请求失败/],
  ];
  for (const [make, status, re] of cases) {
    await withFetch(async () => make(), async () => {
      const v = await I.__internals.fetchBalance("test-key");
      assert.equal(v.status, status);
      assert.equal(v.sessionPct, null);
      assert.equal(v.weeklyPct, null);
      assert.equal(v.sessionResetAt, null);
      assert.equal(v.weeklyResetAt, null);
      assert.match(v.degraded, re);
      assert.ok(!v.degraded.includes("test-key"));
    });
  }
});

test("fetchBalance：字段非法/单窗口 → error；新式 included 无 legacy 窗口 → unsupported_plan", async () => {
  const invalidBodies = [
    {},
    { included: {} },
    { included: { session: { remaining_percent: 50, resets_at: S_RESET } } },
    { included: { session: null, weekly: { remaining_percent: 50, resets_at: W_RESET } } },
    { included: { session: { remaining_percent: null, resets_at: S_RESET }, weekly: { remaining_percent: 50, resets_at: W_RESET } } },
    { included: { session: { remaining_percent: 101, resets_at: S_RESET }, weekly: { remaining_percent: 50, resets_at: W_RESET } } },
    { included: { session: { remaining_percent: -1, resets_at: S_RESET }, weekly: { remaining_percent: 50, resets_at: W_RESET } } },
    { included: { session: { remaining_percent: "50", resets_at: S_RESET }, weekly: { remaining_percent: 50, resets_at: W_RESET } } },
    { included: { session: { remaining_percent: 50, resets_at: "bad-reset" }, weekly: { remaining_percent: 50, resets_at: W_RESET } } },
    { included: { session: { remaining_percent: 50, resets_at: S_RESET }, weekly: { remaining_percent: 50 } } },
  ];
  for (const body of invalidBodies) {
    await withFetch(async () => reply(200, body), async () => {
      const v = await I.__internals.fetchBalance("test-key");
      assert.equal(v.status, "error", JSON.stringify(body));
      assert.equal(v.sessionPct, null);
      assert.equal(v.weeklyPct, null);
    });
  }

  const newStyle = {
    included: {
      balance_usd: 72.5,
      allowance_usd: 100,
      period: { from: "2026-09-15T09:30:00Z", until: "2026-10-15T09:30:00Z" },
    },
    purchased: { balance_usd: 25 },
  };
  await withFetch(async () => reply(200, newStyle), async () => {
    const v = await I.__internals.fetchBalance("test-key");
    assert.equal(v.status, "unsupported_plan");
    assert.equal(v.sessionPct, null);
    assert.equal(v.weeklyPct, null);
    assert.equal(v.sessionResetAt, null);
    assert.equal(v.weeklyResetAt, null);
    assert.match(v.degraded, /不支持 legacy/);
  });
});

test("fetchBalance：请求阶段 TimeoutError/AbortError 与响应读取超时 → timeout", async () => {
  for (const err of [timeoutError(), Object.assign(new Error("aborted"), { name: "AbortError" })]) {
    await withFetch(async () => { throw err; }, async () => {
      const v = await I.__internals.fetchBalance("test-key");
      assert.equal(v.status, "timeout");
      assert.equal(v.sessionPct, null);
      assert.equal(v.weeklyPct, null);
      assert.match(v.degraded, /超时/);
    });
  }
  await withFetch(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => { throw timeoutError(); },
  }), async () => {
    const v = await I.__internals.fetchBalance("test-key");
    assert.equal(v.status, "timeout");
    assert.match(v.degraded, /超时/);
  });
});

test("recordSample：ok → timeout 保留两 pct + 两 ResetAt + lastOkAt；重复 timeout 去重；恢复 ok 落盘", () => {
  withTempHome((home) => {
    const clock = { now: 1798761600000 + 13 * 3600 * 1000 };
    withClock(clock, () => {
      const r1 = I.__internals.recordSample({
        status: "ok", sessionPct: 37.3, weeklyPct: 35.2,
        sessionResetAt: S_RESET, weeklyResetAt: W_RESET, weeklyReqs: 100,
      });
      let h = readHistory(home);
      assert.equal(h.length, 1);
      assert.equal(h[0].status, "ok");
      assert.equal(h[0].sessionPct, 37.3);
      assert.equal(h[0].weeklyPct, 35.2);
      assert.equal(h[0].sessionResetAt, S_RESET_ISO);
      assert.equal(h[0].weeklyResetAt, W_RESET_ISO);
      assert.equal(h[0].lastOkAt, h[0].t);
      const okAt = h[0].t;
      assert.equal(r1.status, "ok");
      assert.equal(r1.lastOkAt, okAt);

      // 超时原始数据没有百分比/重置时间（即使夹带假值也用基线覆盖）
      clock.now += 1000;
      const r2 = I.__internals.recordSample({
        status: "timeout", sessionPct: null, weeklyPct: null,
        sessionResetAt: "2099-01-01T00:00:00Z", weeklyResetAt: "2099-01-01T00:00:00Z",
        weeklyReqs: 101,
      });
      h = readHistory(home);
      assert.equal(h.length, 2);
      assert.equal(h[1].status, "timeout");
      assert.equal(h[1].sessionPct, 37.3);
      assert.equal(h[1].weeklyPct, 35.2);
      assert.equal(h[1].sessionResetAt, S_RESET_ISO);
      assert.equal(h[1].weeklyResetAt, W_RESET_ISO);
      assert.equal(h[1].lastOkAt, okAt);
      assert.equal(r2.status, "timeout");
      assert.equal(r2.sessionPct, 37.3);
      assert.equal(r2.weeklyPct, 35.2);
      assert.equal(r2.sessionResetAt, S_RESET_ISO);
      assert.equal(r2.weeklyResetAt, W_RESET_ISO);
      assert.equal(r2.lastOkAt, okAt);

      // 同日同 status / pct / ResetAt 的 timeout 去重
      clock.now += 1000;
      const r2b = I.__internals.recordSample({ status: "timeout", sessionPct: null, weeklyPct: null, weeklyReqs: 102 });
      assert.equal(readHistory(home).length, 2);
      assert.equal(r2b.status, "timeout");
      assert.equal(r2b.sessionResetAt, S_RESET_ISO);

      // 恢复成功：数值/重置时间相同但 status 从 timeout 变 ok，必须写新样本
      clock.now += 1000;
      const r3 = I.__internals.recordSample({
        status: "ok", sessionPct: 37.3, weeklyPct: 35.2,
        sessionResetAt: S_RESET, weeklyResetAt: W_RESET, weeklyReqs: 103,
      });
      h = readHistory(home);
      assert.equal(h.length, 3);
      assert.equal(h[2].status, "ok");
      assert.equal(h[2].lastOkAt, clock.now);
      assert.equal(r3.lastOkAt, clock.now);

      // 同日同值同状态同重置时间 ok 仍去重，lastOkAt 对齐落盘值
      clock.now += 1000;
      const r3b = I.__internals.recordSample({
        status: "ok", sessionPct: 37.3, weeklyPct: 35.2,
        sessionResetAt: S_RESET, weeklyResetAt: W_RESET, weeklyReqs: 104,
      });
      assert.equal(readHistory(home).length, 3);
      assert.equal(r3b.lastOkAt, h[2].lastOkAt);

      // 历史趋势仍按天聚合、字段不变
      const rows = I.__internals.historyByDay(7);
      const today = new Date(clock.now + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const row = rows.find((r) => r.date === today);
      assert.ok(row);
      assert.equal(row.sessionPct, 37.3);
      assert.equal(row.weeklyPct, 35.2);
      assert.equal(typeof row.week, "string");
      assert.equal(typeof row.partial, "boolean");
      assert.ok("reqsOfDay" in row && "weekReset" in row);
    });
  });
});

test("recordSample：auth_invalid/unsupported_plan 终止态清空 pcts+ResetAt+lastOkAt，后续 timeout 不复活更早基线", () => {
  withTempHome((home) => {
    const clock = { now: 1798761600000 + 13 * 3600 * 1000 };
    withClock(clock, () => {
      const okData = {
        status: "ok", sessionPct: 37.3, weeklyPct: 35.2,
        sessionResetAt: S_RESET, weeklyResetAt: W_RESET,
      };
      I.__internals.recordSample(okData);
      clock.now += 1000;

      // auth_invalid：即使传入带数字/重置时间也必须清空
      const inv = I.__internals.recordSample({
        status: "auth_invalid", sessionPct: 99, weeklyPct: 88,
        sessionResetAt: "2099-01-01T00:00:00Z", weeklyResetAt: "2099-01-01T00:00:00Z",
      });
      let h = readHistory(home);
      assert.equal(inv.status, "auth_invalid");
      assert.equal(inv.sessionPct, null);
      assert.equal(inv.weeklyPct, null);
      assert.equal(inv.sessionResetAt, null);
      assert.equal(inv.weeklyResetAt, null);
      assert.equal(inv.lastOkAt, undefined);
      assert.equal(h.length, 2);
      assert.equal(h[1].status, "auth_invalid");
      assert.equal(h[1].sessionPct, null);
      assert.equal(h[1].weeklyPct, null);
      assert.equal(h[1].sessionResetAt, null);
      assert.equal(h[1].weeklyResetAt, null);
      assert.equal("lastOkAt" in h[1], false);

      // 随后 timeout：前一条基线是终止态，不能翻回更早的 37.3/35.2
      clock.now += 1000;
      const to = I.__internals.recordSample({ status: "timeout", sessionPct: null, weeklyPct: null });
      h = readHistory(home);
      assert.equal(to.status, "timeout");
      assert.equal(to.sessionPct, null);
      assert.equal(to.weeklyPct, null);
      assert.equal(to.sessionResetAt, null);
      assert.equal(to.weeklyResetAt, null);
      assert.equal(to.lastOkAt, undefined);
      assert.equal(h.length, 3);
      assert.equal(h[2].status, "timeout");
      assert.equal(h[2].sessionPct, null);
      assert.equal(h[2].weeklyPct, null);
      assert.equal(h[2].sessionResetAt, null);
      assert.equal(h[2].weeklyResetAt, null);
      assert.equal("lastOkAt" in h[2], false);
      clock.now += 1000;
      I.__internals.recordSample({ status: "timeout", sessionPct: null, weeklyPct: null });
      assert.equal(readHistory(home).length, 3);

      // 重新成功后可建立新基线
      clock.now += 1000;
      const ok2 = I.__internals.recordSample(okData);
      assert.equal(ok2.status, "ok");
      assert.equal(ok2.sessionResetAt, S_RESET_ISO);
      assert.equal(ok2.lastOkAt, clock.now);
      clock.now += 1000;

      // unsupported_plan 同样是终止态
      const uns = I.__internals.recordSample({
        status: "unsupported_plan", sessionPct: 37.3, weeklyPct: 35.2,
        sessionResetAt: S_RESET, weeklyResetAt: W_RESET,
      });
      h = readHistory(home);
      assert.equal(uns.status, "unsupported_plan");
      assert.equal(uns.sessionPct, null);
      assert.equal(uns.weeklyPct, null);
      assert.equal(uns.sessionResetAt, null);
      assert.equal(uns.weeklyResetAt, null);
      assert.equal(uns.lastOkAt, undefined);
      assert.equal(h[h.length - 1].status, "unsupported_plan");
      assert.equal(h[h.length - 1].sessionResetAt, null);
      assert.equal("lastOkAt" in h[h.length - 1], false);
      clock.now += 1000;
      const to2 = I.__internals.recordSample({ status: "timeout", sessionPct: null, weeklyPct: null });
      assert.equal(to2.status, "timeout");
      assert.equal(to2.sessionPct, null);
      assert.equal(to2.sessionResetAt, null);
      assert.equal(to2.lastOkAt, undefined);
    });
  });
});

test("recordSample：去重同时纳入两 ResetAt——窗口换了但 status/pct 碰巧相同必须另落一条", () => {
  withTempHome((home) => {
    const clock = { now: 1798761600000 + 13 * 3600 * 1000 };
    const S2 = "2027-01-01T19:00:00Z";
    const W2 = "2027-01-11T00:00:00Z";
    withClock(clock, () => {
      const base = { status: "ok", sessionPct: 37.3, weeklyPct: 35.2, sessionResetAt: S_RESET, weeklyResetAt: W_RESET };
      I.__internals.recordSample(base);
      const firstOkAt = readHistory(home)[0].lastOkAt;
      clock.now += 1000;

      // 仅 session 重置时间变了 → 新样本
      const r2 = I.__internals.recordSample({ ...base, sessionResetAt: S2 });
      let h = readHistory(home);
      assert.equal(h.length, 2);
      assert.equal(h[1].status, "ok");
      assert.equal(h[1].sessionPct, 37.3);
      assert.equal(h[1].weeklyPct, 35.2);
      assert.equal(h[1].sessionResetAt, new Date(S2).toISOString());
      assert.equal(h[1].weeklyResetAt, W_RESET_ISO);
      assert.notEqual(r2.lastOkAt, firstOkAt);
      const secondOkAt = h[1].lastOkAt;
      clock.now += 1000;

      // 完全相同的状态/数值/两 ResetAt → 去重，lastOkAt 对齐到落盘样本
      const r3 = I.__internals.recordSample({ ...base, sessionResetAt: S2 });
      h = readHistory(home);
      assert.equal(h.length, 2);
      assert.equal(r3.lastOkAt, secondOkAt);

      // 仅 weekly 重置时间变了 → 再落一条
      clock.now += 1000;
      I.__internals.recordSample({ ...base, sessionResetAt: S2, weeklyResetAt: W2 });
      h = readHistory(home);
      assert.equal(h.length, 3);
      assert.equal(h[2].sessionResetAt, new Date(S2).toISOString());
      assert.equal(h[2].weeklyResetAt, new Date(W2).toISOString());
    });
  });
});

test("旧样本兼容：无 status 的数字样本视为 ok 可作保留基线（无 ResetAt 保持 null）；旧空样本视为 cookie_invalid", () => {
  const legacyFor = (clock) => {
    const day = new Date(clock.now + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const weekStart = 345600000 + Math.floor((clock.now - 345600000) / 604800000) * 604800000;
    const week = new Date(weekStart).toISOString().slice(0, 10);
    return { t: clock.now - 5000, date: day, week, sessionPct: 20.1, weeklyPct: 30.2, sessionReqs: null, weeklyReqs: 40 };
  };

  withTempHome((home) => {
    const clock = { now: 1798761600000 + 13 * 3600 * 1000 };
    const legacy = legacyFor(clock);
    assert.equal(I.__internals.normalizeSample(legacy).status, "ok");
    assert.equal(I.__internals.normalizeSample(legacy).usable, true);
    const partial = I.__internals.normalizeSample({ sessionPct: 12.3, weeklyPct: null });
    assert.equal(partial.status, "ok");
    assert.equal(partial.usable, false);
    assert.equal(I.__internals.normalizeSample({ sessionPct: null, weeklyPct: null }).status, "cookie_invalid");

    writeFileSync(historyPath(home), JSON.stringify({ version: 1, samples: [legacy] }));
    withClock(clock, () => {
      const to = I.__internals.recordSample({ status: "timeout", sessionPct: null, weeklyPct: null });
      const h = readHistory(home);
      assert.equal(h.length, 2);
      assert.equal(h[1].status, "timeout");
      assert.equal(h[1].sessionPct, 20.1);
      assert.equal(h[1].weeklyPct, 30.2);
      assert.equal(h[1].sessionResetAt, null);
      assert.equal(h[1].weeklyResetAt, null);
      assert.equal(h[1].lastOkAt, legacy.t); // 旧成功样本没有 lastOkAt，退回它的 t
      assert.equal(to.lastOkAt, legacy.t);
      assert.equal(to.sessionResetAt, null);
    });
  });

  withTempHome((home) => {
    const clock = { now: 1798761600000 + 13 * 3600 * 1000 };
    const legacy = legacyFor(clock);
    const legacyEmpty = { ...legacy, sessionPct: null, weeklyPct: null };
    writeFileSync(historyPath(home), JSON.stringify({ version: 1, samples: [legacyEmpty] }));
    withClock(clock, () => {
      const to = I.__internals.recordSample({ status: "timeout", sessionPct: null, weeklyPct: null });
      const h = readHistory(home);
      assert.equal(h.length, 2);
      assert.equal(h[1].status, "timeout");
      assert.equal(h[1].sessionPct, null);
      assert.equal(h[1].weeklyPct, null);
      assert.equal(h[1].sessionResetAt, null);
      assert.equal(to.lastOkAt, undefined);
    });
  });
});

test("apply：缺 OLLAMA_API_KEY 时刷新仍落 auth_invalid，清空旧基线，RPC 不静默返回旧缓存", async () => {
  const home = mkdtempSync(join(tmpdir(), "oq-nokey-"));
  const prevHome = process.env.DSH_HOME;
  const prevKey = process.env.OLLAMA_API_KEY;
  const realFetch = globalThis.fetch;
  const realConsole = { log: console.log, warn: console.warn, error: console.error };
  process.env.DSH_HOME = home;
  delete process.env.OLLAMA_API_KEY;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("should not fetch without key"); };
  console.log = console.warn = console.error = () => {};
  try {
    // 预置一条旧 ok 基线（带重置时间），缺 Key 后必须被终止态清空
    const oldOk = {
      t: Date.now() - 60_000, date: "2026-12-31", week: "2026-12-28",
      sessionPct: 37.3, weeklyPct: 35.2, sessionReqs: null, weeklyReqs: 10,
      status: "ok", sessionResetAt: S_RESET_ISO, weeklyResetAt: W_RESET_ISO, lastOkAt: Date.now() - 60_000,
    };
    writeFileSync(historyPath(home), JSON.stringify({ version: 1, samples: [oldOk] }));

    const handlers = new Map();
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      connection: { rpc: { handle: (ch, fn) => { handlers.set(ch, fn); } } },
      on: () => {},
    };
    I.apply(ctx);
    const rpc = handlers.get("/dsh-ollama-quota");
    assert.equal(typeof rpc, "function");
    await new Promise((r) => setTimeout(r, 20));

    const res = await rpc("quota", {}, null);
    assert.equal(res.ok, true);
    assert.equal(res.value.status, "auth_invalid");
    assert.equal(res.value.sessionPct, null);
    assert.equal(res.value.weeklyPct, null);
    assert.equal(res.value.sessionResetAt, null);
    assert.equal(res.value.weeklyResetAt, null);
    assert.equal(res.value.sessionResetInSec, null);
    assert.equal(res.value.weeklyResetInSec, null);
    assert.equal(res.value.lastOkAt, undefined);
    assert.match(res.value.degraded, /OLLAMA_API_KEY/);
    assert.equal(fetchCalls, 0);
    const h = readHistory(home);
    assert.equal(h.length, 2);
    assert.equal(h[1].status, "auth_invalid");
    assert.equal(h[1].sessionPct, null);
    assert.equal(h[1].weeklyPct, null);
    assert.equal(h[1].sessionResetAt, null);
    assert.equal(h[1].weeklyResetAt, null);
    assert.equal("lastOkAt" in h[1], false);
  } finally {
    globalThis.fetch = realFetch;
    console.log = realConsole.log;
    console.warn = realConsole.warn;
    console.error = realConsole.error;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = prevKey;
    rmSync(home, { recursive: true, force: true });
  }
});

test("apply：缓存/RPC 返回值与落盘样本状态一致（ok → timeout → 恢复 ok → auth_invalid → timeout 不复活）", async () => {
  const home = mkdtempSync(join(tmpdir(), "oq-rpc-"));
  const prevHome = process.env.DSH_HOME;
  const prevKey = process.env.OLLAMA_API_KEY;
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const realConsole = { log: console.log, warn: console.warn, error: console.error };
  process.env.DSH_HOME = home;
  process.env.OLLAMA_API_KEY = "test-key";
  const clock = { now: 1798761600000 + 13 * 3600 * 1000 };
  Date.now = () => clock.now;
  console.log = console.warn = console.error = () => {};

  let mode = "ok1";
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u === "https://ollama.com/api/balance") {
      if (mode === "ok1") return reply(200, balanceBody(62.67, 64.82, S_RESET, W_RESET));
      if (mode === "ok2") return reply(200, balanceBody(65.0, 64.9, "2027-01-01T19:00:00Z", W_RESET));
      if (mode === "timeout") throw timeoutError();
      if (mode === "auth") return reply(401, { error: "invalid credentials" });
      throw new Error(`unexpected balance mode ${mode}`);
    }
    if (u === "https://ollama.com/api/usage") return reply(200, usageBody(42));
    throw new Error(`unexpected fetch ${u}`);
  };

  try {
    const handlers = new Map();
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      connection: { rpc: { handle: (ch, fn) => { handlers.set(ch, fn); } } },
      on: () => {},
    };
    I.apply(ctx);
    const rpc = handlers.get("/dsh-ollama-quota");
    assert.equal(typeof rpc, "function");
    await new Promise((r) => setTimeout(r, 20));

    const ok1 = await rpc("quota", {}, null);
    assert.equal(ok1.ok, true);
    assert.equal(ok1.value.status, "ok");
    assert.equal(ok1.value.sessionPct, 37.3);
    assert.equal(ok1.value.weeklyPct, 35.2);
    assert.equal(ok1.value.sessionResetAt, S_RESET_ISO);
    assert.equal(ok1.value.weeklyResetAt, W_RESET_ISO);
    assert.equal(ok1.value.weeklyReqs, 42);
    assert.equal(ok1.value.sessionResetInSec, Math.round((Date.parse(S_RESET) - clock.now) / 1000));
    let h = readHistory(home);
    assert.equal(h.length, 1);
    assert.equal(h[0].status, "ok");
    assert.equal(h[0].sessionResetAt, S_RESET_ISO);
    assert.equal(h[0].weeklyResetAt, W_RESET_ISO);
    const firstOkAt = h[0].lastOkAt;
    assert.equal(ok1.value.lastOkAt, firstOkAt);
    assert.equal(calls.length, 2); // 启动刷新已打 1 次 balance + 1 次 usage

    // 超时：RPC 返回与落盘样本都保留上次数值、重置时间与 lastOkAt
    mode = "timeout";
    clock.now += 31_000;
    const to = await rpc("quota", { force: true }, null);
    assert.equal(to.ok, true);
    assert.equal(to.value.status, "timeout");
    assert.equal(to.value.sessionPct, 37.3);
    assert.equal(to.value.weeklyPct, 35.2);
    assert.equal(to.value.sessionResetAt, S_RESET_ISO);
    assert.equal(to.value.weeklyResetAt, W_RESET_ISO);
    assert.equal(to.value.lastOkAt, firstOkAt);
    assert.match(to.value.degraded, /超时/);
    h = readHistory(home);
    assert.equal(h.length, 2);
    assert.equal(h[1].status, "timeout");
    assert.equal(h[1].sessionPct, 37.3);
    assert.equal(h[1].weeklyPct, 35.2);
    assert.equal(h[1].sessionResetAt, S_RESET_ISO);
    assert.equal(h[1].weeklyResetAt, W_RESET_ISO);
    assert.equal(h[1].lastOkAt, firstOkAt);

    // 轮询走 5 分钟缓存，返回同一份 timeout 状态（不会退回旧 ok）
    const cached = await rpc("quota", {}, null);
    assert.equal(cached.value.status, "timeout");
    assert.equal(cached.value.sessionPct, 37.3);
    assert.equal(cached.value.sessionResetAt, S_RESET_ISO);
    assert.equal(calls.length, 4);

    // 刷新恢复成功（新的 resets_at 权威值）
    mode = "ok2";
    clock.now += 31_000;
    const ok2 = await rpc("quota", { force: true }, null);
    assert.equal(ok2.value.status, "ok");
    assert.equal(ok2.value.sessionPct, 35.0);
    assert.equal(ok2.value.weeklyPct, 35.1);
    assert.equal(ok2.value.sessionResetAt, "2027-01-01T19:00:00.000Z");
    assert.equal(ok2.value.lastOkAt, clock.now);
    h = readHistory(home);
    assert.equal(h.length, 3);
    assert.equal(h[2].status, "ok");
    assert.equal(h[2].lastOkAt, clock.now);
    assert.equal(h[2].sessionResetAt, "2027-01-01T19:00:00.000Z");

    // 真正 401：清空数字/重置时间并落 auth_invalid，终止态不返回伪造倒计时
    mode = "auth";
    clock.now += 31_000;
    const inv = await rpc("quota", { force: true }, null);
    assert.equal(inv.value.status, "auth_invalid");
    assert.equal(inv.value.sessionPct, null);
    assert.equal(inv.value.weeklyPct, null);
    assert.equal(inv.value.sessionResetAt, null);
    assert.equal(inv.value.weeklyResetAt, null);
    assert.equal(inv.value.sessionResetInSec, null);
    assert.equal(inv.value.weeklyResetInSec, null);
    assert.equal(inv.value.lastOkAt, undefined);
    assert.match(inv.value.degraded, /API Key 不可用/);
    h = readHistory(home);
    assert.equal(h.length, 4);
    assert.equal(h[3].status, "auth_invalid");
    assert.equal(h[3].sessionPct, null);
    assert.equal(h[3].weeklyPct, null);
    assert.equal(h[3].sessionResetAt, null);
    assert.equal(h[3].weeklyResetAt, null);
    assert.equal("lastOkAt" in h[3], false);

    // 终止态后再 timeout：不能拿更早的基线复活
    mode = "timeout";
    clock.now += 31_000;
    const noRevive = await rpc("quota", { force: true }, null);
    assert.equal(noRevive.value.status, "timeout");
    assert.equal(noRevive.value.sessionPct, null);
    assert.equal(noRevive.value.weeklyPct, null);
    assert.equal(noRevive.value.sessionResetAt, null);
    assert.equal(noRevive.value.weeklyResetAt, null);
    assert.equal(noRevive.value.lastOkAt, undefined);
    h = readHistory(home);
    assert.equal(h.length, 5);
    assert.equal(h[4].status, "timeout");
    assert.equal(h[4].sessionPct, null);
    assert.equal(h[4].sessionResetAt, null);
    assert.equal("lastOkAt" in h[4], false);
    assert.equal(calls.length, 10);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
    console.log = realConsole.log;
    console.warn = realConsole.warn;
    console.error = realConsole.error;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = prevKey;
    rmSync(home, { recursive: true, force: true });
  }
});
