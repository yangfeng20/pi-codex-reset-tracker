/**
 * pi-codex-reset-tracker
 *
 * 追踪 Tibo(OpenAI Codex 负责人)在 X 上宣布的 Codex 全局额度重置计划,
 * 在 Pi 底部状态栏展示下一次重置时间(北京时间)与倒计时.
 *
 * 特性:
 *   - 启动即取数据, 之后每 5 分钟自动刷新, 全程不调用 LLM
 *   - 仅在当前模型为 GPT 订阅(官方 Codex)模型时显示, 口径与 @narumitw/pi-usage 一致
 *   - 状态区分: 已宣布重置 / 重置中(到点未确认) / 重置完成 / 暂无计划 / 数据过期 / 获取失败
 *   - 公告含推测时间(如 "by EOD")时以 "前" 标注截止语义, 不显示为确定时间
 *   - /codex-reset-tracker 命令查看详情公告, 原始 X 链接, 并可主动刷新
 *   - 检测到新公告时通过 ctx.ui.notify 提醒, 按公告 id 去重, 首次运行静默建立基线
 *   - 多 Pi 实例共享本地缓存文件, 网络异常时保留最近一次有效数据并标记时效性
 *   - 状态栏 key 为 "usage-tibo-reset", 紧随 @narumitw/pi-usage 的 "usage" 状态之后展示, 不互相覆盖
 *
 * 数据来源: https://nextreset.net/api/status (公开免费 JSON API, 无需密钥)
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * 状态栏 key.
 * Pi footer 按 key 字母序(localeCompare)拼接各扩展状态, pi-usage 的 key 为 "usage",
 * 因此这里用 "usage-tibo-reset" 以保证紧随 pi-usage 额度显示之后展示.
 */
export const STATUS_KEY = "usage-tibo-reset";

/** 数据源地址(公开 API) */
export const API_URL = "https://nextreset.net/api/status";

/** 数据刷新间隔(5 分钟), API 端缓存 1 分钟, 满足其轮询下限 */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** 倒计时重绘间隔(60 秒), 仅本地计算不发请求 */
const TICK_INTERVAL_MS = 60 * 1000;

/** 单次拉取超时 */
const FETCH_TIMEOUT_MS = 15 * 1000;

/** 数据超过该时长未成功采集则标记为过期(官方 meta.fresh 在 45 分钟后置 false, 这里放宽到 90 分钟兜底) */
const STALE_AFTER_MS = 90 * 60 * 1000;

/** scheduled 为空时, 最近一次确认重置在该时长内才展示 "已重置" 状态 */
const CONFIRMED_WINDOW_MS = 48 * 60 * 60 * 1000;

/** 北京时间固定偏移(UTC+8), 不随系统时区变化 */
const BJT_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 单条公告(字段均可能缺失, 解析需防御) */
export interface Announcement {
  id?: string;
  announcedAt?: string;
  kind?: string;
  scope?: string;
  sourceKind?: string;
  sourceUrl?: string;
  title?: { en?: string; zh?: string };
  summary?: { en?: string; zh?: string };
  sourceExcerpt?: { en?: string; zh?: string };
}

/** /api/status 响应中本扩展用到的字段 */
export interface StatusPayload {
  latest_update?: Announcement;
  latest_broad_reset?: Announcement;
  latest_confirmed_reset?: Announcement;
  scheduled?: { event?: Announcement; scheduledFor?: string } | null;
  meta?: { checked_at?: string; fresh?: boolean; upstream_generated_at?: string };
}

/** 共享缓存文件结构 */
export interface CacheFile {
  fetchedAt: number;
  payload: StatusPayload | null;
  lastNotifiedId: string | null;
}

/** 状态栏展示状态 */
export interface DisplayState {
  kind: "scheduled" | "in_progress" | "completed" | "no_plan" | "fetch_failed";
  text: string;
}

/** Pi 模型对象的最小结构(只关心 provider/api/baseUrl) */
export type PiModelLike = {
  provider?: string;
  api?: string | string[];
  baseUrl?: string;
} | null | undefined;

/** 完成类措辞(保守匹配, 仅用于认定 "重置完成") */
const COMPLETION_RE = /\b(all done|all propagated|propagated|rollout confirmed|complete[ds]?\b|已重置|已完成|已推送)/i;

/** 精确时间措辞, 如 "at 4pm" / "at 16:00"; 未命中一律按截止语义("前")展示 */
const PRECISE_TIME_RE = /\bat\s+\d{1,2}(:\d{2})?\s*(a\.?m\.?|p\.?m\.?|utc|pt|et|est|pst)?\b/i;

/** 非确定时间措辞, 命中则强制按截止语义展示 */
const VAGUE_TIME_RE = /not a specific time|no specific time|eod/i;

/**
 * 解析 ISO 时间字符串为毫秒时间戳, 非法值返回 undefined.
 *
 * @param value ISO 8601 字符串
 * @returns 毫秒时间戳或 undefined
 */
export function parseTs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ts = Date.parse(value);
  return Number.isNaN(ts) ? undefined : ts;
}

/**
 * 将毫秒时间戳格式化为北京时间 "MM/DD HH:mm".
 *
 * @param ts 毫秒时间戳
 * @returns 北京时间字符串
 */
export function formatBeijing(ts: number): string {
  const d = new Date(ts + BJT_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * 将时间差格式化为紧凑倒计时, 如 "3h32m" / "1d3h" / "32m" / "<1m".
 *
 * @param ms 时间差毫秒(负值按 0 处理)
 * @returns 紧凑倒计时字符串
 */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, ms);
  const d = Math.floor(total / 86_400_000);
  const h = Math.floor(total / 3_600_000) % 24;
  const m = Math.floor(total / 60_000) % 60;
  if (d > 0) return h > 0 ? `${d}d${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return "<1m";
}

/**
 * 判断当前模型是否为 GPT 订阅(官方 Codex)模型.
 * 判定口径与 @narumitw/pi-usage 的 isOfficialCodexModel 一致:
 * provider 为 openai-codex, api 含 openai-codex-responses, 且 baseUrl 指向 chatgpt.com.
 *
 * @param model 当前模型对象
 * @returns 是否为 GPT 订阅模型
 */
export function isOfficialCodexModel(model: PiModelLike): boolean {
  if (!model || model.provider !== "openai-codex") return false;
  const api = model.api;
  const hasCodexApi = api === "openai-codex-responses" || (Array.isArray(api) && api.includes("openai-codex-responses"));
  if (!hasCodexApi) return false;
  try {
    return new URL(model.baseUrl ?? "").origin === "https://chatgpt.com";
  } catch {
    return false;
  }
}

/**
 * 判定公告给出的时间是截止语义("X 前")还是确定时间.
 * 含 "at 精确时间" 且无模糊措辞时为确定时间, 其余一律按截止语义处理, 避免把推测时间当确定时间.
 *
 * @param text 公告文本(title + summary + sourceExcerpt 拼接)
 * @returns true 表示截止语义(展示时加 "前")
 */
export function isDeadlineWording(text: string): boolean {
  if (VAGUE_TIME_RE.test(text)) return true;
  return !PRECISE_TIME_RE.test(text);
}

/**
 * 提取公告的可读文本用于措辞判定.
 *
 * @param a 公告
 * @returns 拼接后的文本
 */
function announcementText(a: Announcement | undefined): string {
  if (!a) return "";
  return [a.title?.en, a.title?.zh, a.summary?.en, a.summary?.zh, a.sourceExcerpt?.en, a.sourceExcerpt?.zh]
    .filter(Boolean)
    .join(" ");
}

/**
 * 认定 "重置完成" 的保守信号: 必须存在一条严格晚于计划公告发布、且含完成类措辞的公告,
 * 防止把计划公告自身里的历史描述(如 "all done... Tomorrow, we reset again")误判为本次完成.
 *
 * @param payload 状态数据
 * @param scheduledEvent 计划公告(可为空)
 * @returns 用于展示完成时间的毫秒时间戳, 无信号返回 undefined
 */
export function findCompletionTs(payload: StatusPayload, scheduledEvent: Announcement | undefined): number | undefined {
  const candidates = [payload.latest_update, payload.latest_confirmed_reset, payload.latest_broad_reset];
  for (const cand of candidates) {
    const ts = parseTs(cand?.announcedAt);
    if (ts === undefined) continue;
    if (scheduledEvent) {
      const baseTs = parseTs(scheduledEvent.announcedAt);
      if (cand?.id !== undefined && scheduledEvent.id !== undefined && cand.id === scheduledEvent.id) continue;
      if (baseTs !== undefined && ts <= baseTs) continue;
    }
    if (COMPLETION_RE.test(announcementText(cand))) return ts;
  }
  return undefined;
}

/**
 * 由状态数据推导状态栏展示文本(纯函数, 便于测试).
 *
 * @param payload 状态数据, 拉取失败且无缓存时为 null
 * @param now 当前毫秒时间戳
 * @param opts 附加标记, offline 表示拉取失败正在沿用旧数据
 * @returns 展示状态
 */
export function buildDisplay(payload: StatusPayload | null, now: number, opts: { offline?: boolean } = {}): DisplayState {
  if (!payload) {
    return { kind: "fetch_failed", text: "Tibo: 获取失败" };
  }
  const flags = (() => {
    let out = "";
    if (isStale(payload, now)) out += " !过期";
    if (opts.offline) out += " !离线";
    return out;
  })();
  const scheduledFor = parseTs(payload.scheduled?.scheduledFor);
  const event = payload.scheduled?.event;
  if (scheduledFor !== undefined && event) {
    const timeText = formatBeijing(scheduledFor);
    const deadline = isDeadlineWording(announcementText(event));
    if (scheduledFor > now) {
      const countdown = formatCountdown(scheduledFor - now);
      return { kind: "scheduled", text: `Tibo ↻ ${timeText}${deadline ? " 前" : ""} (${countdown})${flags}` };
    }
    const completionTs = findCompletionTs(payload, event);
    if (completionTs !== undefined) {
      return { kind: "completed", text: `Tibo ✓ ${timeText} 已重置${flags}` };
    }
    return { kind: "in_progress", text: `Tibo ↻ ${timeText} 重置中${flags}` };
  }
  const confirmedTs = findCompletionTs(payload, undefined);
  if (confirmedTs !== undefined && now - confirmedTs <= CONFIRMED_WINDOW_MS) {
    return { kind: "completed", text: `Tibo ✓ ${formatBeijing(confirmedTs)} 已重置${flags}` };
  }
  return { kind: "no_plan", text: `Tibo: 暂无重置计划${flags}` };
}

/**
 * 判断数据是否过期: meta.fresh 为 false 或采集时间超过兜底阈值.
 *
 * @param payload 状态数据
 * @param now 当前毫秒时间戳
 * @returns 是否过期
 */
function isStale(payload: StatusPayload, now: number): boolean {
  if (payload.meta?.fresh === false) return true;
  const checkedAt = parseTs(payload.meta?.checked_at);
  return checkedAt !== undefined && now - checkedAt > STALE_AFTER_MS;
}

/**
 * 取当前用于通知去重的公告 id.
 * 以 latest_update(最新公告)为准: 任何新公告都会先出现在 latest_update 中,
 * 因此它是最可靠的 "有新公告" 信号.
 *
 * @param payload 状态数据
 * @returns 公告 id 或 null
 */
export function currentAnnouncementId(payload: StatusPayload): string | null {
  return payload.latest_update?.id ?? payload.scheduled?.event?.id ?? null;
}

/**
 * 检测是否有需要提醒的新公告.
 * 仅当此前已建立通知基线且公告 id 变化时返回新 id, 首次运行静默建基线避免刷屏.
 *
 * @param payload 状态数据
 * @param lastNotifiedId 上次已通知的公告 id
 * @returns 需要提醒的新公告 id, 无需提醒返回 null
 */
export function detectNewAnnouncement(payload: StatusPayload, lastNotifiedId: string | null): string | null {
  const candidate = currentAnnouncementId(payload);
  if (!lastNotifiedId || !candidate || candidate === lastNotifiedId) return null;
  return candidate;
}

/**
 * 读取共享缓存文件, 损坏或缺失返回 null.
 *
 * @param cachePath 缓存文件路径
 * @returns 缓存内容或 null
 */
export function readCache(cachePath: string): CacheFile | null {
  try {
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as CacheFile;
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 原子写入共享缓存(先写临时文件再改名), 多实例并发下避免半写文件.
 *
 * @param cachePath 缓存文件路径
 * @param cache 缓存内容
 */
export function writeCache(cachePath: string, cache: CacheFile): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(cache), "utf8");
  renameSync(tmpPath, cachePath);
}

/**
 * 判断是否需要发起网络请求(多实例共享缓存时避免重复请求).
 *
 * @param cache 当前缓存
 * @param now 当前毫秒时间戳
 * @param intervalMs 刷新间隔
 * @returns 是否需要拉取
 */
export function shouldFetch(cache: CacheFile | null, now: number, intervalMs: number): boolean {
  return !cache || typeof cache.fetchedAt !== "number" || now - cache.fetchedAt >= intervalMs;
}

/**
 * 将链接复制到系统剪贴板(Windows/macOS/Linux 通用).
 *
 * @param text 待复制文本
 * @returns 是否复制成功
 */
function copyToClipboard(text: string): boolean {
  const attempts: Array<{ cmd: string; args: string[] }> = process.platform === "win32"
    ? [{ cmd: "clip.exe", args: [] }]
    : process.platform === "darwin"
      ? [{ cmd: "pbcopy", args: [] }]
      : [{ cmd: "wl-copy", args: [] }, { cmd: "xclip", args: ["-selection", "clipboard"] }];
  for (const attempt of attempts) {
    try {
      const result = spawnSync(attempt.cmd, attempt.args, { input: text, timeout: 5000 });
      if (result.status === 0) return true;
    } catch {
      // 继续尝试下一个剪贴板命令
    }
  }
  return false;
}

/**
 * 截断文本用于面板展示.
 *
 * @param text 原文
 * @param limit 最大长度
 * @returns 截断后的文本
 */
function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * 组装 /codex-reset-tracker 面板的详情行.
 *
 * @param payload 当前状态数据
 * @param offline 是否处于拉取失败沿用旧数据状态
 * @returns 详情行数组
 */
function buildPanelLines(payload: StatusPayload | null, offline: boolean): string[] {
  const display = buildDisplay(payload, Date.now(), { offline });
  const lines: string[] = [`· 状态: ${display.text}`];
  const event = payload?.scheduled?.event;
  const scheduledFor = parseTs(payload?.scheduled?.scheduledFor);
  if (scheduledFor !== undefined) {
    const deadline = isDeadlineWording(announcementText(event));
    lines.push(`· 计划: ${formatBeijing(scheduledFor)}(北京时间)${deadline ? " 前" : ""}`);
  } else {
    lines.push("· 计划: 暂无");
  }
  const title = event?.title?.zh ?? event?.title?.en ?? payload?.latest_update?.title?.zh ?? payload?.latest_update?.title?.en;
  lines.push(`· 公告: ${title ? truncate(title, 60) : "无"}`);
  const summary = event?.summary?.zh ?? event?.summary?.en ?? payload?.latest_update?.summary?.zh ?? payload?.latest_update?.summary?.en;
  lines.push(`· 摘要: ${summary ? truncate(summary, 120) : "无"}`);
  const url = event?.sourceUrl ?? payload?.latest_update?.sourceUrl;
  lines.push(`· 原文: ${url ?? "无"}`);
  const checkedAt = parseTs(payload?.meta?.checked_at);
  const freshness = payload?.meta?.fresh === false ? "已过期" : "正常";
  lines.push(`· 数据: ${checkedAt !== undefined ? formatBeijing(checkedAt) : "未知"} 采集, 时效${freshness}`);
  return lines;
}

/** 默认缓存路径(用户级, 多实例共享), 可用 PI_CODEX_RESET_TRACKER_CACHE 环境变量覆盖 */
function defaultCachePath(): string {
  return process.env.PI_CODEX_RESET_TRACKER_CACHE || join(homedir(), ".pi", "agent", "pi-codex-reset-tracker-cache.json");
}

/**
 * 扩展入口: 注册状态栏刷新, 新公告通知与 /codex-reset-tracker 命令.
 * 定时器仅在 session_start 后启动, session_shutdown 时清理, 符合 Pi 扩展生命周期约束.
 *
 * @param pi Pi 扩展 API
 */
export default function (pi: ExtensionAPI): void {
  const cachePath = defaultCachePath();
  let ctxRef: ExtensionContext | undefined;
  let payload: StatusPayload | null = null;
  let offline = false;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * 渲染状态栏(仅 GPT 订阅模型显示, 其余模型清除本扩展状态).
   */
  const render = (): void => {
    if (!ctxRef) return;
    try {
      if (!isOfficialCodexModel(ctxRef.model)) {
        ctxRef.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      const display = buildDisplay(payload, Date.now(), { offline });
      ctxRef.ui.setStatus(STATUS_KEY, display.text);
    } catch {
      // 会话切换等场景 ctx 可能已失效, 静默忽略
    }
  };

  /**
   * 刷新数据: 多实例共享缓存新鲜时跳过网络请求, 拉取失败保留旧数据并标记离线.
   *
   * @param force 是否强制拉取(忽略缓存新鲜度)
   */
  const refresh = async (force: boolean): Promise<void> => {
    const cache = readCache(cachePath);
    if (!force && !shouldFetch(cache, Date.now(), REFRESH_INTERVAL_MS)) {
      payload = cache?.payload ?? payload;
      offline = false;
      render();
      return;
    }
    try {
      const res = await fetch(API_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as StatusPayload;
      payload = data;
      offline = false;
      const newId = detectNewAnnouncement(data, cache?.lastNotifiedId ?? null);
      if (newId && ctxRef) {
        try {
          const event = data.scheduled?.event ?? data.latest_update;
          const title = event?.title?.zh ?? event?.title?.en ?? "Codex 重置公告有更新";
          ctxRef.ui.notify(`Tibo 新公告: ${truncate(title, 60)}`, "info");
        } catch {
          // 通知失败不影响数据更新
        }
      }
      writeCache(cachePath, {
        fetchedAt: Date.now(),
        payload: data,
        lastNotifiedId: currentAnnouncementId(data) ?? cache?.lastNotifiedId ?? null,
      });
    } catch {
      offline = true;
      payload = cache?.payload ?? payload;
    }
    render();
  };

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    void refresh(false);
    if (!refreshTimer) {
      refreshTimer = setInterval(() => void refresh(false), REFRESH_INTERVAL_MS);
      refreshTimer.unref?.();
    }
    if (!tickTimer) {
      tickTimer = setInterval(render, TICK_INTERVAL_MS);
      tickTimer.unref?.();
    }
  });

  pi.on("model_select", () => {
    render();
  });

  pi.on("session_shutdown", () => {
    if (refreshTimer) clearInterval(refreshTimer);
    if (tickTimer) clearInterval(tickTimer);
    refreshTimer = undefined;
    tickTimer = undefined;
    ctxRef = undefined;
  });

  pi.registerCommand("codex-reset-tracker", {
    description: "查看 Codex 额度重置动态详情与原始 X 链接, 并手动刷新数据",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const REFRESH = "[立即刷新]";
      const COPY = "[复制 X 链接]";
      const CLOSE = "[关闭]";
      for (;;) {
        const lines = buildPanelLines(payload, offline);
        const selected = await ctx.ui.select("Codex 重置动态", [...lines, "────────", REFRESH, COPY, CLOSE]);
        if (!selected || selected === CLOSE || selected.startsWith("·") || selected.startsWith("─")) break;
        if (selected === REFRESH) {
          await refresh(true);
          ctx.ui.notify("已刷新重置动态", "info");
          continue;
        }
        if (selected === COPY) {
          const url = payload?.scheduled?.event?.sourceUrl ?? payload?.latest_update?.sourceUrl;
          if (!url) {
            ctx.ui.notify("暂无原始链接", "warning");
            continue;
          }
          if (copyToClipboard(url)) {
            ctx.ui.notify("已复制 X 链接", "info");
          } else {
            ctx.ui.notify(`复制失败, 链接: ${url}`, "warning");
          }
          continue;
        }
        break;
      }
    },
  });
}
