const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");

// 部署安全说明：Render/Railway 等平台在服务前有 1 层平台反代，
// 可信 hop 数设为 1 时 req.ip 取真实访客 IP。
// 若服务直连公网（无反代）必须设为 0，否则客户端可伪造 X-Forwarded-For。
// 不要写裸 true（信任所有代理头 = 可伪造）。
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? 1);
app.set("trust proxy", TRUST_PROXY_HOPS);

// ==================== 推送渠道环境变量一览 ====================
// 配了哪个渠道的环境变量就启用哪个；多个都配则并发推送、互不影响；都没配则降级 console.log。
//
// 【WxPusher · 微信，主推，免费约 500 条/天】
//   WXPUSHER_APP_TOKEN  应用 appToken（wxpusher.zjiecode.com 创建应用获得）
//   WXPUSHER_UID        接收人 UID（微信扫码关注公众号后获得）
// 【Server酱 · 微信，备选，免费 5 条/天】
//   SENDKEY             SendKey（sct.ftqq.com 微信扫码登录获得）
// 【PushPlus · 微信，免费 200 条/天】
//   PUSHPLUS_TOKEN      token（pushplus.plus 扫码绑定获得）
// 【企业微信群机器人 webhook，免费 20 条/分钟，需装企业微信】
//   QYWX_WEBHOOK        完整 webhook URL（群机器人设置里复制）
// ============================================================
const WXPUSHER_APP_TOKEN = process.env.WXPUSHER_APP_TOKEN || "";
const WXPUSHER_UID = process.env.WXPUSHER_UID || "";
const SENDKEY = process.env.SENDKEY || "";
const PUSHPLUS_TOKEN = process.env.PUSHPLUS_TOKEN || "";
const QYWX_WEBHOOK = process.env.QYWX_WEBHOOK || "";
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const GEO_LOOKUP = process.env.GEO_LOOKUP === "1"; // 可选：查大概地区

// ---- 内存环形缓冲：仅作补充查看。免费层休眠/重启即清空，不保证留存 ----
const MAX_VISITS = 200;
const visits = [];
function recordVisit(entry) {
  visits.push(entry);
  if (visits.length > MAX_VISITS) visits.shift();
}

// ---- 通用：带超时的 fetch ----
// NOTIFY_DEBUG=1 时只打印构造好的请求、不真发，便于校验渠道配置（不强求真发）。
const NOTIFY_DEBUG = process.env.NOTIFY_DEBUG === "1";

async function postWithTimeout(url, options, timeoutMs = 5000) {
  if (NOTIFY_DEBUG) {
    console.log(`[debug] ${options.method} ${url}\n[debug] body: ${options.body}`);
    return { ok: true, status: 200, json: async () => ({}) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

// ---- 各渠道发送函数：各自独立 try/catch + 5s 超时，互不拖累 ----
const NOTIFY_TITLE = "宝宝点开了链接 ❤️";

async function sendWxPusher(text) {
  try {
    await postWithTimeout("https://wxpusher.zjiecode.com/api/send/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appToken: WXPUSHER_APP_TOKEN,
        content: text,
        summary: NOTIFY_TITLE,
        contentType: 1, // 纯文本
        uids: [WXPUSHER_UID],
      }),
    });
    console.log("[notify] WxPusher 推送成功");
  } catch (err) {
    console.error(`[notify] WxPusher 推送失败：${err.message}`);
  }
}

async function sendServerChan(text) {
  try {
    await postWithTimeout(`https://sctapi.ftqq.com/${SENDKEY}.send`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ title: NOTIFY_TITLE, desp: text }),
    });
    console.log("[notify] Server酱 推送成功");
  } catch (err) {
    console.error(`[notify] Server酱 推送失败：${err.message}`);
  }
}

async function sendPushPlus(text) {
  try {
    await postWithTimeout("https://www.pushplus.plus/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: PUSHPLUS_TOKEN,
        title: NOTIFY_TITLE,
        content: text,
      }),
    });
    console.log("[notify] PushPlus 推送成功");
  } catch (err) {
    console.error(`[notify] PushPlus 推送失败：${err.message}`);
  }
}

async function sendQywxWebhook(text) {
  try {
    await postWithTimeout(QYWX_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msgtype: "text",
        text: { content: `${NOTIFY_TITLE}\n${text}` },
      }),
    });
    console.log("[notify] 企业微信 推送成功");
  } catch (err) {
    console.error(`[notify] 企业微信 推送失败：${err.message}`);
  }
}

// ---- 渠道注册：环境变量配了哪个就启用哪个 ----
const channels = [];
if (WXPUSHER_APP_TOKEN && WXPUSHER_UID) channels.push(["WxPusher", sendWxPusher]);
if (SENDKEY) channels.push(["Server酱", sendServerChan]);
if (PUSHPLUS_TOKEN) channels.push(["PushPlus", sendPushPlus]);
if (QYWX_WEBHOOK) channels.push(["企业微信", sendQywxWebhook]);

// 可选 GeoIP：ip-api.com 免费档（无需 key，仅 http、非商用、限 45 次/分钟）。
// 会把访客 IP 发给第三方查询，介意隐私可不开启（默认关闭）。
async function lookupRegion(ip) {
  try {
    const { signal, done } = (() => {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 3000);
      return { signal: c.signal, done: () => clearTimeout(t) };
    })();
    const resp = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?lang=zh-CN&fields=status,country,regionName,city,isp`,
      { signal }
    );
    done();
    const data = await resp.json();
    if (data.status === "success") {
      return `${data.country} ${data.regionName} ${data.city}（${data.isp}）`;
    }
  } catch {
    /* 失败忽略，不影响主流程 */
  }
  return "未知";
}

// ---- 多渠道并发推送；都没配时降级 console.log ----
async function notify(entry) {
  const lines = [
    `IP：${entry.ip}`,
    entry.region ? `地区：${entry.region}` : null,
    `时间：${entry.time}`,
    `UA：${entry.ua}`,
    `路径：${entry.path}`,
  ].filter(Boolean);
  const text = lines.join("\n");

  if (channels.length === 0) {
    console.log(`[visit] ${lines.join(" | ")}`);
    return;
  }
  // 并发发送：任一渠道失败不影响其他渠道
  await Promise.allSettled(channels.map(([, send]) => send(text)));
}

// ---- 在静态中间件之前捕获，/ 与 /visit 都覆盖，避免绕过 ----
const PAGE_PATHS = new Set(["/", "/visit", "/index.html"]);
app.use((req, res, next) => {
  if (req.method === "GET" && PAGE_PATHS.has(req.path)) {
    const entry = {
      ip: req.ip,
      time: new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
      ua: req.get("user-agent") || "未知",
      path: req.path,
    };
    // 记录与推送异步执行，不阻塞页面响应
    (async () => {
      if (GEO_LOOKUP) entry.region = await lookupRegion(entry.ip);
      recordVisit(entry);
      await notify(entry);
    })();
  }
  next();
});

app.get("/visit", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use(express.static(path.join(__dirname, "public"), { index: "index.html" }));

// 可选：页面用它显示访客自己的 IP（配合 index.html 页脚小脚本）
app.get("/api/me", (req, res) => {
  res.json({ ip: req.ip });
});

// 补充查看端点：读内存缓冲。免费层休眠/重启后数据即丢，仅作辅助
app.get("/admin/visits", (req, res) => {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) {
    return res.status(403).json({ error: "forbidden" });
  }
  res.json({ count: visits.length, visits });
});

app.listen(PORT, () => {
  const enabled = channels.map(([name]) => name).join("、") || "无（console.log 兜底）";
  console.log(`Server listening on port ${PORT}`);
  console.log(`已启用推送渠道：${enabled}`);
});
