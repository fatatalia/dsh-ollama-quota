import { test } from "node:test";
import assert from "node:assert/strict";

// 浏览器 bundle 用 window.__ModuleLoader__ 装载：这里用假 loader + 假 React 只测渲染树。
let factory;
globalThis.window = { __ModuleLoader__: { load: (def) => { factory = def.factory; } } };
await import("../client.js");

const make = (type, props) => (typeof type === "function" ? type(props || {}) : { type, props: props || {} });
const S = { jsx: make, jsxs: make };

function build(states) {
  let i = 0;
  const React = {
    useState: (init) => {
      const idx = i++;
      return [idx < states.length ? states[idx] : init, () => {}];
    },
    useEffect: () => {},
  };
  return factory((id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return S;
    throw new Error(`unexpected require: ${id}`);
  });
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  return textOf(node.props?.children);
}

function widthsOf(node, out = []) {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) widthsOf(n, out);
    return out;
  }
  if (node.props?.style?.width) out.push(node.props.style.width);
  widthsOf(node.props?.children, out);
  return out;
}

const resetAt = new Date(Date.now() + 3600 * 1000).toISOString();
const weeklyResetAt = new Date(Date.now() + 3 * 86400 * 1000).toISOString();

test("状态徽标与 rail 标题反映 timeout / error / auth_invalid / unsupported_plan / cookie_invalid", () => {
  const mod = build([]);
  const { statusBadge, railTitle } = mod.__internals;
  assert.equal(statusBadge("timeout").text, "刷新超时");
  assert.equal(statusBadge("error").text, "刷新失败");
  assert.equal(statusBadge("auth_invalid").text, "API Key 不可用");
  assert.equal(statusBadge("unsupported_plan").text, "套餐不支持");
  assert.equal(statusBadge("cookie_invalid").text, "cookie 失效");
  assert.equal(statusBadge("ok"), null);
  assert.equal(statusBadge(undefined), null);
  assert.equal(railTitle({ status: "ok", sessionPct: 34.4, weeklyPct: 34.7 }), "Ollama 会话 34.4% / 每周 34.7%");
  assert.equal(railTitle({ status: "timeout", sessionPct: 34.4, weeklyPct: 34.7 }), "Ollama 会话 34.4% / 每周 34.7% · 刷新超时");
  assert.equal(railTitle({ status: "error", sessionPct: 34.4, weeklyPct: 34.7 }), "Ollama 会话 34.4% / 每周 34.7% · 刷新失败");
  assert.equal(railTitle({ status: "auth_invalid", sessionPct: null, weeklyPct: null }), "Ollama 会话 — / 每周 — · API Key 不可用");
  assert.equal(railTitle({ status: "unsupported_plan", sessionPct: null, weeklyPct: null }), "Ollama 会话 — / 每周 — · 套餐不支持");
  assert.equal(railTitle({ status: "cookie_invalid", sessionPct: null, weeklyPct: null }), "Ollama 会话 — / 每周 — · cookie 失效");
});

test("侧栏展开：timeout 保留百分比与进度条，同时显眼标“刷新超时”", () => {
  const data = { status: "timeout", sessionPct: 34.4, weeklyPct: 34.7, sessionResetAt: resetAt, weeklyResetAt, degraded: "balance 请求超时（15s）" };
  const mod = build([data, "", false, false, null]);
  const tree = mod.__internals.QuotaView({ wide: true, rpc: { call: async () => ({ ok: true, value: null }) } });
  const text = textOf(tree);
  assert.ok(text.includes("刷新超时"));
  assert.ok(!text.includes("cookie 失效"));
  assert.ok(text.includes("34.4%"));
  assert.ok(text.includes("34.7%"));
  const widths = widthsOf(tree);
  assert.ok(widths.includes("34.4%"));
  assert.ok(widths.includes("34.7%"));
});

test("侧栏展开：error 标“刷新失败”，cookie_invalid 标“cookie 失效”，ok 不标状态", () => {
  const err = build([{ status: "error", sessionPct: 34.4, weeklyPct: 34.7, sessionResetAt: resetAt, weeklyResetAt }, "", false, false, null])
    .__internals.QuotaView({ wide: true, rpc: { call: async () => ({ ok: true, value: null }) } });
  const errText = textOf(err);
  assert.ok(errText.includes("刷新失败"));
  assert.ok(errText.includes("34.4%"));
  assert.ok(!errText.includes("刷新超时"));

  const inv = build([{ status: "cookie_invalid", sessionPct: null, weeklyPct: null, sessionResetAt: resetAt, weeklyResetAt }, "", false, false, null])
    .__internals.QuotaView({ wide: true, rpc: { call: async () => ({ ok: true, value: null }) } });
  const invText = textOf(inv);
  assert.ok(invText.includes("cookie 失效"));
  assert.ok(!invText.includes("34.4%"));
  assert.ok(!invText.includes("刷新超时"));

  const ok = build([{ status: "ok", sessionPct: 12.5, weeklyPct: 43.2, sessionResetAt: resetAt, weeklyResetAt }, "", false, false, null])
    .__internals.QuotaView({ wide: true, rpc: { call: async () => ({ ok: true, value: null }) } });
  const okText = textOf(ok);
  assert.ok(okText.includes("12.5%"));
  assert.ok(!okText.includes("刷新超时"));
  assert.ok(!okText.includes("刷新失败"));
  assert.ok(!okText.includes("cookie 失效"));
});

test("侧栏收起：title 反映状态（timeout 保留数值）", () => {
  const to = build([{ status: "timeout", sessionPct: 34.4, weeklyPct: 34.7 }, "", false, false, null])
    .__internals.QuotaView({ wide: false, rpc: { call: async () => ({ ok: true, value: null }) } });
  assert.equal(to.props.title, "Ollama 会话 34.4% / 每周 34.7% · 刷新超时");

  const inv = build([{ status: "cookie_invalid", sessionPct: null, weeklyPct: null }, "", false, false, null])
    .__internals.QuotaView({ wide: false, rpc: { call: async () => ({ ok: true, value: null }) } });
  assert.equal(inv.props.title, "Ollama 会话 — / 每周 — · cookie 失效");

  const none = build([null, "", false, false, null])
    .__internals.QuotaView({ wide: false, rpc: { call: async () => ({ ok: true, value: null }) } });
  assert.equal(none.props.title, "Ollama 配额");
});

test("侧栏展开：auth_invalid / unsupported_plan 标出终止态且不渲染百分比、重置倒计时或负时长", () => {
  for (const [status, label] of [["auth_invalid", "API Key 不可用"], ["unsupported_plan", "套餐不支持"]]) {
    const data = { status, sessionPct: null, weeklyPct: null, sessionResetAt: null, weeklyResetAt: null, degraded: "reason" };
    const tree = build([data, "", false, false, null])
      .__internals.QuotaView({ wide: true, rpc: { call: async () => ({ ok: true, value: null }) } });
    const text = textOf(tree);
    assert.ok(text.includes(label));
    assert.ok(text.includes("会话"));
    assert.ok(text.includes("每周"));
    assert.ok(text.includes("—"));
    assert.ok(!text.includes("34.4%"));
    assert.ok(!text.includes("刷新超时"));
    assert.ok(!text.includes("刷新失败"));
    assert.ok(!text.includes("cookie 失效"));
    assert.ok(!text.includes("重置"), "无有效 ResetAt 不应渲染「重置 —」或负倒计时");
    assert.ok(!/\d+d\d+h/.test(text));
  }
});

test("侧栏收起：auth_invalid / unsupported_plan 的 title 也反映终止态", () => {
  const auth = build([{ status: "auth_invalid", sessionPct: null, weeklyPct: null }, "", false, false, null])
    .__internals.QuotaView({ wide: false, rpc: { call: async () => ({ ok: true, value: null }) } });
  assert.equal(auth.props.title, "Ollama 会话 — / 每周 — · API Key 不可用");
  const uns = build([{ status: "unsupported_plan", sessionPct: null, weeklyPct: null }, "", false, false, null])
    .__internals.QuotaView({ wide: false, rpc: { call: async () => ({ ok: true, value: null }) } });
  assert.equal(uns.props.title, "Ollama 会话 — / 每周 — · 套餐不支持");
});
