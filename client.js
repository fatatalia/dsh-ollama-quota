/**
 * dsh-ollama-quota — client 半部分（浏览器 bundle）
 *
 * 在侧边栏底部（sidebar.footer.action 槽位，设置上方）展示 Ollama 云配额：
 * 会话 / 每周 两个用量百分比进度条。数据经 connection.rpc 走
 * "/dsh-ollama-quota" 通道，页面加载时拉一次 + 每 60 秒轮询
 * （host 端在会话结束时刷新缓存，轮询最多滞后 60 秒）。
 * 侧边栏收起（rail 模式）时只显示一个状态圆点。
 */
window.__ModuleLoader__.load({
  id: "dsh-ollama-quota",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const React = require("react");
    const S = require("react/jsx-runtime");

    const CHANNEL = "/dsh-ollama-quota";
    const POLL_MS = 60 * 1000;

    // 刷新按钮旋转动画（幂等注入）。
    if (typeof document !== "undefined" && !document.querySelector("style[data-plugin-css=dsh-ollama-quota]")) {
      const tag = document.createElement("style");
      tag.dataset.pluginCss = "dsh-ollama-quota";
      tag.textContent = "@keyframes oq-spin{to{transform:rotate(360deg)}}";
      document.head.appendChild(tag);
    }

    // 用量颜色：<60% 蓝，60-80% 橙，>80% 红。
    // 不用 --dsw-alias-brand-primary：它链式引用 --dsh-boot-brand，
    // 暗色主题下解析为 #0f1115（近黑），进度条会变黑。固定色值最稳。
    function pctColor(pct) {
      if (pct == null) return "var(--dsw-alias-border-l2, rgba(128,128,128,.3))";
      if (pct >= 80) return "#e5484d";
      if (pct >= 60) return "#f5a524";
      return "#4f8cff";
    }

    function Bar({ label, pct, reset }) {
      const value = pct == null ? 0 : Math.min(Math.max(pct, 0), 100);
      const color = pctColor(pct);
      return S.jsxs("div", {
        style: { marginBottom: 4 },
        children: [
          S.jsxs("div", {
            style: { display: "flex", alignItems: "center", gap: 6 },
            children: [
              S.jsx("span", { style: { fontSize: 11, color: "var(--dsw-alias-label-secondary)", width: 28, flex: "none" }, children: label }),
              S.jsx("div", {
                style: { flex: 1, height: 4, borderRadius: 2, background: "var(--dsw-alias-border-l2, rgba(128,128,128,.2))", overflow: "hidden" },
                children: S.jsx("div", {
                  style: { width: `${value}%`, height: "100%", borderRadius: 2, background: color, transition: "width .3s ease" },
                }),
              }),
              S.jsx("span", { style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary)", width: 36, textAlign: "right", flex: "none" }, children: pct == null ? "—" : `${pct}%` }),
            ],
          }),
          reset
            ? S.jsx("div", { style: { fontSize: 10, color: "var(--dsw-alias-label-tertiary)", marginTop: 1, paddingLeft: 34 }, children: `重置 ${reset}` })
            : null,
        ],
      });
    }

    // 剩余秒数 → 紧凑时长（3d10h / 1h50m / 45m）。
    function fmtDuration(sec) {
      if (sec == null || !Number.isFinite(sec)) return "—";
      const d = Math.floor(sec / 86400);
      const h = Math.floor((sec % 86400) / 3600);
      const m = Math.floor((sec % 3600) / 60);
      if (d > 0) return `${d}d${h}h`;
      if (h > 0) return `${h}h${m}m`;
      return `${m}m`;
    }

    // 只接受有效 ISO 重置时间；缺失/非法返回 null（不把 null 当成 1970 年算倒计时）。
    function resetLabel(iso) {
      if (typeof iso !== "string" || iso.trim() === "") return null;
      const t = Date.parse(iso);
      if (!Number.isFinite(t)) return null;
      return fmtDuration((t - Date.now()) / 1000);
    }

    // 配额状态徽标：超时/失败时数值可能是上一次成功的；终止态（Key 不可用/套餐不支持/旧 cookie 失效）
    // 没有可用数字，不能让人误当成正常配额。
    function statusBadge(status) {
      if (status === "timeout") return { text: "刷新超时", color: "#f5a524" };
      if (status === "error") return { text: "刷新失败", color: "#f5a524" };
      if (status === "auth_invalid") return { text: "API Key 不可用", color: "#e5484d" };
      if (status === "unsupported_plan") return { text: "套餐不支持", color: "#e5484d" };
      if (status === "cookie_invalid") return { text: "cookie 失效", color: "#e5484d" };
      return null;
    }

    function railTitle(data) {
      const badge = statusBadge(data?.status);
      const pct = (v) => (v == null ? "—" : `${v}%`);
      return `Ollama 会话 ${pct(data?.sessionPct)} / 每周 ${pct(data?.weeklyPct)}${badge ? ` · ${badge.text}` : ""}`;
    }

    function QuotaView({ wide, rpc }) {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      // 历史趋势：展开状态 + 按天聚合数据
      const [histOpen, setHistOpen] = React.useState(false);
      const [histRows, setHistRows] = React.useState(null);
      // 本地倒计时 tick：每 30 秒重算剩余时间（基于 host 返回的 resetAt，不重新调 RPC）。
      const [, setTick] = React.useState(0);

      React.useEffect(() => {
        const timer = window.setInterval(() => setTick((t) => t + 1), 30 * 1000);
        return () => window.clearInterval(timer);
      }, []);

      React.useEffect(() => {
        let current = true;
        const load = async () => {
          try {
            const response = await rpc.call(CHANNEL, "quota", {});
            if (!response || !response.ok) throw new Error(response?.error?.message || "quota failed");
            if (current) {
              setData(response.value);
              setError("");
            }
          } catch (e) {
            if (current) setError(e instanceof Error ? e.message : String(e));
          }
        };
        load();
        const timer = window.setInterval(load, POLL_MS);
        return () => {
          current = false;
          window.clearInterval(timer);
        };
      }, [rpc]);

      // 手工刷新：force 绕过缓存 TTL 直接调 ollama.com API
      //（host 端 30 秒节流内仍返回缓存，防连点打爆接口）。
      const manualRefresh = async () => {
        setBusy(true);
        try {
          const response = await rpc.call(CHANNEL, "quota", { force: true });
          if (!response || !response.ok) throw new Error(response?.error?.message || "quota failed");
          setData(response.value);
          setError("");
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          setBusy(false);
        }
      };

      // 拉历史趋势（近 7 天按天聚合），展开/收起。
      const toggleHistory = async () => {
        if (histOpen) {
          setHistOpen(false);
          return;
        }
        setHistOpen(true);
        if (histRows) return; // 已有数据直接展开
        try {
          const response = await rpc.call(CHANNEL, "history", { days: 7 });
          if (!response || !response.ok) throw new Error(response?.error?.message || "history failed");
          setHistRows(response.value?.rows || []);
          setError("");
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
          setHistOpen(false);
        }
      };

      const badge = statusBadge(data?.status);

      // 收起（rail）模式：只显示状态圆点（按每周用量着色）。
      if (!wide) {
        const dotColor = pctColor(data?.weeklyPct);
        return S.jsx("div", {
          style: { display: "flex", justifyContent: "center", padding: "6px 0" },
          title: data ? railTitle(data) : "Ollama 配额",
          children: S.jsx("span", {
            style: { width: 8, height: 8, borderRadius: "50%", background: dotColor, display: "inline-block" },
          }),
        });
      }

      return S.jsxs("div", {
        style: {
          flex: 1,
          minWidth: 0,
          width: "100%",
          boxSizing: "border-box",
          padding: "8px 4px 6px",
          borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.12))",
        },
        children: [
          S.jsxs("div", {
            style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 },
            children: [
              S.jsxs("div", { style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 }, children: [
                S.jsx("span", { style: { fontSize: 11, fontWeight: 600, color: "var(--dsw-alias-label-tertiary)", letterSpacing: ".02em", whiteSpace: "nowrap" }, children: "Ollama 配额" }),
                badge
                  ? S.jsx("span", {
                      title: data?.degraded || "",
                      style: { fontSize: 10, fontWeight: 600, color: badge.color, whiteSpace: "nowrap" },
                      children: badge.text,
                    })
                  : null,
              ] }),
              S.jsxs("div", { style: { display: "flex", alignItems: "center", gap: 4 }, children: [
                S.jsx("button", {
                  type: "button",
                  onClick: toggleHistory,
                  title: histOpen ? "收起历史趋势" : "近 7 天配额趋势",
                  style: {
                    border: "none",
                    background: "transparent",
                    color: histOpen ? "var(--dsw-alias-label-primary, #fff)" : "var(--dsw-alias-label-tertiary)",
                    cursor: "pointer",
                    fontSize: 11,
                    lineHeight: 1,
                    padding: "1px 3px",
                    opacity: 0.85,
                  },
                  children: "📈",
                }),
                S.jsx("button", {
                  type: "button",
                  onClick: manualRefresh,
                  title: "刷新配额",
                  style: {
                    border: "none",
                    background: "transparent",
                    color: "var(--dsw-alias-label-tertiary)",
                    cursor: "pointer",
                    fontSize: 12,
                    lineHeight: 1,
                    padding: "1px 3px",
                    opacity: busy ? 1 : 0.65,
                    animation: busy ? "oq-spin 1s linear infinite" : undefined,
                  },
                  children: "↻",
                }),
              ]}),
            ],
          }),
          S.jsx(Bar, {
            label: "会话",
            pct: data?.sessionPct ?? null,
            reset: data ? resetLabel(data.sessionResetAt) : null,
          }),
          S.jsx(Bar, {
            label: "每周",
            pct: data?.weeklyPct ?? null,
            reset: data ? resetLabel(data.weeklyResetAt) : null,
          }),
          // 历史趋势表格（近 7 天，每天日终值 + 相对前一日增量 + 周请求数）
          histOpen
            ? S.jsx("div", {
                style: {
                  marginTop: 6,
                  borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.12))",
                  paddingTop: 5,
                  fontSize: 10,
                  color: "var(--dsw-alias-label-tertiary)",
                },
                children: histRows && histRows.length
                  ? S.jsxs("div", {
                      children: [
                        S.jsxs("div", {
                          style: { display: "flex", gap: 4, marginBottom: 2, fontWeight: 600, color: "var(--dsw-alias-label-secondary)" },
                          children: [
                            S.jsx("span", { style: { width: 38, flex: "none", whiteSpace: "nowrap" }, children: "日期" }),
                            S.jsx("span", { style: { width: 36, textAlign: "right" }, children: "每周" }),
                            S.jsx("span", { style: { width: 26, textAlign: "right" }, children: "Δ" }),
                            S.jsx("span", { style: { width: 38, textAlign: "right" }, children: "当日" }),
                            S.jsx("span", { style: { flex: 1, textAlign: "right" }, children: "累计" }),
                          ],
                        }),
                        ...histRows.map((r, i) => {
                          const prev = i > 0 ? histRows[i - 1].weeklyPct : null;
                          const diff = prev != null && r.weeklyPct != null ? r.weeklyPct - prev : null;
                          // 两个一位小数相减会带出 1.9000000000000004 这类浮点尾数，统一舍入到 1 位小数
                          const delta = diff == null ? null : Math.round(diff * 10) / 10;
                          const dot = pctColor(r.weeklyPct);
                          return S.jsxs("div", {
                            key: r.date,
                            style: { display: "flex", gap: 4, alignItems: "center", marginBottom: 1 },
                            children: [
                              S.jsxs("span", { style: { width: 38, flex: "none", whiteSpace: "nowrap" }, children: [
                                S.jsx("span", { style: { display: "inline-block", width: 6, height: 6, borderRadius: "50%", background: dot, marginRight: 4, verticalAlign: 1 } }),
                                r.date.slice(5),
                              ]}),
                              S.jsx("span", { style: { width: 36, textAlign: "right" }, children: r.weeklyPct == null ? "—" : `${r.weeklyPct}%` }),
                              S.jsx("span", {
                                style: {
                                  width: 26,
                                  textAlign: "right",
                                  color: delta == null ? "var(--dsw-alias-label-tertiary)" : delta >= 0 ? "#e5484d" : "#4f8cff",
                                },
                                children: delta == null ? "—" : `${delta > 0 ? "+" : ""}${delta}`,
                              }),
                              // 当天请求数：由累计值差分还原（host 端 reqsOfDay）。
                              // 带 * = 今天还没过完，数字不完整。
                              S.jsx("span", {
                                style: {
                                  width: 38,
                                  textAlign: "right",
                                  color: r.partial ? "var(--dsw-alias-label-tertiary)" : "var(--dsw-alias-label-secondary)",
                                },
                                children: r.reqsOfDay == null ? "—" : `${r.reqsOfDay}${r.partial ? "*" : ""}`,
                              }),
                              S.jsx("span", {
                                style: { flex: 1, textAlign: "right", color: "var(--dsw-alias-label-tertiary)" },
                                children: r.weeklyReqs == null ? "—" : String(r.weeklyReqs),
                              }),
                            ],
                          });
                        }),
                        S.jsx("div", {
                          style: { marginTop: 3, fontSize: 9, lineHeight: 1.3, color: "var(--dsw-alias-label-tertiary)", opacity: 0.75 },
                          children: "* 今天未完 · 当日 = 相邻两天累计之差",
                        }),
                      ],
                    })
                  : S.jsx("div", { children: "暂无历史数据（重启后开始记录）" }),
              })
            : null,
          error
            ? S.jsx("div", { style: { fontSize: 10, color: "var(--dsw-alias-label-tertiary)", marginTop: 2 }, children: "配额数据不可用" })
            : null,
        ],
      });
    }

    const inject = ["slots", "connection"];

    function apply(ctx) {
      // 侧边栏底部、设置上方的配额进度条（sidebar.footer.action 为 list 槽位）。
      ctx.slots.inject("sidebar.footer.action", () =>
        ctx.slots.register(
          {
            name: "sidebar.footer.action",
            id: "ollama-quota",
            order: 10,
            label: () => "Ollama 配额",
            inject: () => ({ rpc: ctx.connection.rpc }),
          },
          QuotaView,
        ),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.__internals = { statusBadge, railTitle, QuotaView };
    return module.exports;
  },
});
