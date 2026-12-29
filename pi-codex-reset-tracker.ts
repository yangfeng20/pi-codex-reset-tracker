/**
 * pi-codex-reset-tracker
 *
 * 追踪 Tibo(OpenAI Codex 负责人)在 X 上宣布的 Codex 全局额度重置计划,
 * 在 Pi 底部状态栏独立展示最近重置动态与下一次计划(北京时间).
 *
 * 特性:
 *   - 启动即取数据, 之后每 5 分钟自动刷新, 全程不调用 LLM
 *   - 仅在当前模型为 GPT 订阅(官方 Codex)模型时显示, 口径与 @narumitw/pi-usage 一致
 *   - 区分重置记录、实际触发、完成确认、未来计划和待核实动态
 *   - 公告含推测时间(如 "by EOD")时以 "前" 标注截止语义, 不显示为确定时间
 *   - /codex-reset-tracker 命令查看详情公告, 原始 X 链接, 并可主动刷新
 *   - 检测到新公告时通过 ctx.ui.notify 提醒, 按公告 id 去重, 首次运行静默建立基线
 *   - 多 Pi 实例共享本地缓存文件, 网络异常时保留最近一次有效数据并标记时效性
 *   - 状态栏 key 为 "usage-tibo-reset", 紧随 @narumitw/pi-usage 的 "usage" 状态之后展示, 不互相覆盖
 *
 * 数据来源: WillCodexReset 公开卡片, LimitDigest RSS 和 NextReset JSON, 无需密钥
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
export const DIGEST_URL = "https://limitdigest.com/resets/feed.xml";
export const WATCH_URL = "https://willcodexreset.com/";

/** 官网地址 */
export const SITE_URL = "https://nextreset.net/zh/#codex";

/** 数据刷新间隔(5 分钟), API 端缓存 1 分钟, 满足其轮询下限 */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** 倒计时重绘间隔(60 秒), 仅本地计算不发请求 */
const TICK_INTERVAL_MS = 60 * 1000;

/** 单次拉取超时 */
const FETCH_TIMEOUT_MS = 15 * 1000;

/** 数据超过该时长未成功采集则标记为过期(官方 meta.fresh 在 45 分钟后置 false, 这里放宽到 90 分钟兜底) */
const STALE_AFTER_MS = 90 * 60 * 1000;

/** 到点未确认仅保留两个小时, 到期不视作自动完成. */
const PLAN_GRACE_MS = 2 * 60 * 60 * 1000;

/** 只有预告没有截止时间时的展示上限, 不代表预测周期. */
const UNDATED_PLAN_MS = 48 * 60 * 60 * 1000;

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

/** cloud_radar 验证过的近期推文摘要 */
export interface RadarPost {
  id?: string;
  url?: string;
  excerpt?: string;
  checkedAt?: string;
}

interface ResetRecord {
  event: Announcement;
  digest?: boolean;
  confirmed?: boolean;
  triggeredAt?: number;
  observedAt?: number;
}

/** NextReset 摘要与本地归并数据. 历史字段可选, 兼容旧缓存. */
export interface StatusPayload {
  history?: ResetRecord[];
  syncedAt?: number;
  sources?: string[];
  missingSource?: "NextReset" | "LimitDigest";
  latest_update?: Announcement;
  latest_broad_reset?: Announcement;
  latest_confirmed_reset?: Announcement;
  scheduled?: { event?: Announcement; scheduledFor?: string | null } | null;
  statistics?: { total?: number; average?: number; longest?: number };
  meta?: {
    checked_at?: string;
    fresh?: boolean;
    upstream_generated_at?: string;
    x_source?: {
      cloud_radar?: {
        checkedAt?: string;
        verifiedUnreviewedPosts?: RadarPost[];
      };
    };
  };
}

/** 共享缓存文件结构 */
export interface CacheFile {
  fetchedAt: number;
  payload: StatusPayload | null;
  lastNotifiedId: string | null;
}

/** 状态栏展示状态 */
export interface DisplayState {
  kind: "scheduled" | "in_progress" | "completed" | "reported" | "update" | "no_plan" | "fetch_failed";
  planText: string;
  evidence?: string;
  text: string;
}

/** Pi 模型对象的最小结构(只关心 provider/api/baseUrl) */
export type PiModelLike = {
  provider?: string;
  api?: string | string[];
  baseUrl?: string;
} | null | undefined;

/** 英文完成类措辞(含 "Reset landed." 类落地措辞, 间隔容忍如 "the reset finally landed") */
const EN_COMPLETION_RE = /\b(?:resets?\s+(?:(?:is|are|has|have|finally|all)\s+)*(?:done|landed)|resets?\s+all propagated|rollout confirmed complete)\b/i;

/** 中文完成类措辞(不依赖 \b, 含 "重置已落地/到账" 类表述) */
const ZH_COMPLETION_RE = /(?:已完成(?:本次)?重置|已(?:全部)?重置|重置(?:已|已全部)?(?:完成|推送|落地|到账|恢复))/;

/** 否定/未完成语境, 用于过滤如 "does not confirm ... finished" / "尚未落地" 或 "未确认加载已完成" */
const NEGATED_COMPLETION_RE = /\b(?:not|no|never|haven't|hasn't|didn't|unconfirmed|doesn't|does not|did not)\b[^.?!;\n]{0,40}\b(?:done|propagated|confirmed|complete[ds]?|finished|applied|landed|back|restored|refreshed|credited)\b|(?:未|尚未|并未|没有|并非)[^。；！\n]{0,12}(?:确认[^。；！\n]{0,12})?(?:重置|完成|推送|落地|到账|恢复)/i;

/** 精确时间措辞, 如 "at 4pm" / "at 16:00"; 未命中一律按截止语义("前")展示 */
const PRECISE_TIME_RE = /\bat\s+\d{1,2}(:\d{2})?\s*(a\.?m\.?|p\.?m\.?|utc|pt|et|est|pst)?\b/i;

/** 非确定时间措辞, 命中则强制按截止语义展示 */
const VAGUE_TIME_RE = /not a specific time|no specific time|eod/i;

const EN_MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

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
 * 将过去时间戳格式化为面板可读的相对时间, 如 "刚刚" / "12分钟前" / "3小时前" / "5天前".
 *
 * @param ts 过去毫秒时间戳
 * @param now 当前毫秒时间戳
 * @returns 中文相对时间字符串
 */
export function formatRelativeAgo(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m}分钟前`;
  const h = Math.floor(diff / 3_600_000);
  if (h < 24) return `${h}小时前`;
  const d = Math.floor(diff / 86_400_000);
  return `${d}天前`;
}

/**
 * 将过去时间戳格式化为状态栏紧凑相对时长, 如 "<1m" / "12m" / "3h" / "5d".
 *
 * @param ts 过去毫秒时间戳
 * @param now 当前毫秒时间戳
 * @returns 紧凑相对时长字符串
 */
export function formatCompactAgo(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(diff / 3_600_000);
  if (h < 24) return `${h}h`;
  const d = Math.floor(diff / 86_400_000);
  return `${d}d`;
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

/** 只读取该公开 RSS 的纯文本字段, 不展开外部实体或执行标记. */
export function parseDigest(xml: string, now: number): Announcement[] {
  if (!/<channel\b/i.test(xml) || !/<\/rss>\s*$/i.test(xml)) throw new Error("无效的 LimitDigest RSS");
  const records: Announcement[] = [];
  for (const [, item] of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const field = (name: string) => {
      const raw = item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i"))?.[1] ?? "";
      return decodeHtmlEntities(raw.trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1"))
        .replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
    };
    const title = field("title");
    const link = field("link");
    const id = link.match(/^https:\/\/x\.com\/thsottiaux\/status\/(\d+)$/)?.[1];
    const at = parseTs(field("pubDate"));
    if (!id || at === undefined || at > now || !/^Codex\s*\/\s*ChatGPT:/i.test(title)) continue;
    if (!/^Limit reset\.\s+Status: (?:Staff post|Official)\./i.test(field("description"))) continue;
    records.push({
      id, announcedAt: new Date(at).toISOString(), sourceUrl: link, kind: "regular",
      title: { zh: "Codex 用量重置记录", en: title }, summary: { en: title },
    });
  }
  return records;
}

/** 从已分类的重置记录中取明确的过去时刻. 仅接受带固定时区的当日时钟, 不把发帖时间当执行时间. */
function explicitTime(text: string, published: number): number | undefined {
  const clock = text.match(/\bat\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\s+(PST|PDT|UTC)\b/i);
  if (!clock || /\b(tomorrow|yesterday|will|by|next)\b/i.test(text)) return undefined;
  const offset = ({ PST: -8, PDT: -7, UTC: 0 }[clock[4].toUpperCase()] ?? 0) * 3_600_000;
  const local = new Date(published + offset);
  const hour = Number(clock[1]) % 12 + (clock[3].toLowerCase() === "pm" ? 12 : 0);
  const at = local.setUTCHours(hour, Number(clock[2] ?? 0), 0, 0) - offset;
  return at <= published && published - at <= 12 * 3_600_000 ? at : undefined;
}

function publication(a?: Announcement): number {
  return parseTs(a?.announcedAt) ?? 0;
}

/** 结构化计划必须有时间, 储备重置与普通用量重置彼此独立. */
export function hasActiveSchedule(payload: StatusPayload | null | undefined): boolean {
  const plan = payload?.scheduled;
  return !!plan?.event && plan.event.kind !== "banked" && parseTs(plan.scheduledFor ?? undefined) !== undefined;
}

/** 无时间的普通预告仅作提示. 缺少类型、时间非法或长期悬挂的记录不作为计划. */
function hasUndatedPlan(payload: StatusPayload | null | undefined, now: number): boolean {
  const plan = payload?.scheduled;
  const announced = publication(plan?.event);
  return plan?.event?.kind === "regular" && plan.scheduledFor === null && announced > 0 &&
    announced <= now && now - announced < UNDATED_PLAN_MS;
}

export interface WatchSnapshot {
  resets: ResetRecord[];
  plan?: Announcement;
}

/** 只解析公开展示的预告卡和对应的 Tibo 帖, 不执行页面脚本. */
export function parseWatch(html: string, now: number): WatchSnapshot {
  const snapshot: WatchSnapshot = { resets: [] };
  const clean = (s: string) => decodeHtmlEntities(s.replace(/<[^>]*>/g, " "))
    .replace(/&#x27;/gi, "'").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
  const posts = new Map<string, string>();
  for (const [, id, body] of html.matchAll(/<a\b[^>]*href="https:\/\/x\.com\/thsottiaux\/status\/(\d{18,20})"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const excerpt = body.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1];
    if (excerpt) posts.set(id, clean(excerpt).slice(0, 1000));
  }
  for (const [, id, body] of html.matchAll(/<article\b[^>]*id="reset-forecast-forecast-(\d{18,20})"[^>]*>([\s\S]*?)<\/article>/gi)) {
    // X 帖子 ID 的高位记录发布时间, 与站点观测到的重置时刻分开.
    const posted = Number(BigInt(id) >> 22n) + 1288834974657;
    const sourceUrl = "https://x.com/thsottiaux/status/" + id;
    if (posted > now || (!posts.has(id) && !body.includes('href="' + sourceUrl + '"'))) continue;
    const label = clean(body);
    const heading = clean(body.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i)?.[1] ?? "");
    const event: Announcement = {
      id, sourceUrl, kind: "regular", announcedAt: new Date(posted).toISOString(),
      summary: { en: posts.get(id) ?? clean(body.match(/<p\b[^>]*>([^<]+)<\/p>/i)?.[1] ?? "") },
    };
    if (heading === "Reset has occurred" && label.includes("Direct quota reset")) {
      const at = parseTs(body.match(/<time\b[^>]*datetime="([^"]+)"/i)?.[1]);
      if (at === undefined || at > now || at < posted - 3600000) continue;
      event.title = { zh: "Codex 普通重置 (第三方观测)" };
      snapshot.resets.push({ event, observedAt: at });
    } else if (heading === "Tibo announced a reset" && !/\b(banked|reset card|credits?)\b/i.test(label)
        && posted > publication(snapshot.plan) && now - posted < UNDATED_PLAN_MS) {
      event.title = { zh: "Codex 重置预告" };
      snapshot.plan = event;
    }
  }
  if (!snapshot.resets.length && !snapshot.plan) throw new Error("未取得可核对的公开预告或重置记录");
  return snapshot;
}

/** 不用相对日期的窗口结束时刻生成倒计时. 有明确钟点或 EOD 时保留原有截止语义. */
function hasOnlyDay(event: Announcement): boolean {
  const text = announcementText(event);
  return /\b(?:tomorrow|today)\b/i.test(text) && !/\b(?:eod|end of (?:the )?day|\d{1,2}(?::\d{2}|\s*[ap]\.?m\.?))\b/i.test(text);
}

function recordTime(record: ResetRecord): number {
  return record.observedAt ?? record.triggeredAt ?? publication(record.event);
}

/** 两个数据源以原帖 ID 关联. 历史只保存有效重置证据, 不能用一次空响应清掉上次记录. */
function collectHistory(payload: StatusPayload, feed: Announcement[], now: number): ResetRecord[] {
  const byId = new Map<string, ResetRecord>();
  const add = (record: ResetRecord) => {
    const a = record.event;
    const at = publication(a);
    if (!at || at > now || a.kind === "banked") return;
    const key = a.id || a.sourceUrl || String(at);
    const old = byId.get(key);
    const confirmed = record.confirmed || old?.confirmed || false;
    const digest = record.digest || old?.digest || false;
    // 同帖优先保留 NextReset 原文, RSS 分类与显式时刻单独合并.
    const event = record.digest && old ? old.event : a;
    const triggeredAt = old?.triggeredAt ?? record.triggeredAt ??
      (digest ? explicitTime(announcementText(a), at) : undefined);
    byId.set(key, { event, confirmed, digest, triggeredAt, observedAt: record.observedAt ?? old?.observedAt });
  };
  for (const record of payload.history ?? []) add(record);
  for (const event of feed) add({ event, digest: true });
  const plan = hasActiveSchedule(payload) ? payload.scheduled?.event : undefined;
  for (const event of [payload.latest_confirmed_reset, payload.latest_broad_reset, payload.latest_update]) {
    if (!event || (plan?.id && plan.id === event.id && event !== payload.latest_confirmed_reset)) continue;
    const confirmed = event === payload.latest_confirmed_reset || isCompletionAnnouncement(event);
    if (confirmed || (event.id && byId.has(event.id))) add({ event, confirmed });
  }
  return [...byId.values()].sort((a, b) => recordTime(b) - recordTime(a)).slice(0, 64);
}

/** 归并一次采集. 各来源独立降级, 旧版缓存也可作为历史输入. */
export function mergeSources(
  previous: StatusPayload | null, status: StatusPayload | null, feed: Announcement[] | null, now: number,
  watch?: WatchSnapshot | null,
): StatusPayload | null {
  if (!status && !feed?.length && !watch) return previous;
  const prior = previous ? collectHistory(previous, [], now) : [];
  const data: StatusPayload = { ...(status ?? previous), history: prior };
  if (previous && publication(previous.latest_update) > publication(data.latest_update)) {
    data.latest_update = previous.latest_update;
  }
  const oldPlan = previous?.scheduled;
  const keepPlan = hasUndatedPlan(previous, now) ||
    (hasActiveSchedule(previous) && (parseTs(oldPlan?.scheduledFor ?? undefined) ?? 0) + PLAN_GRACE_MS > now);
  if (keepPlan && ((!hasActiveSchedule(data) && !hasUndatedPlan(data, now)) ||
      publication(oldPlan?.event) > publication(data.scheduled?.event))) {
    data.scheduled = oldPlan;
  }
  data.missingSource = !status ? "NextReset" : !feed ? "LimitDigest" : undefined;
  data.sources = [...(status ? ["NextReset"] : []), ...(feed ? ["LimitDigest"] : []), ...(watch ? ["WillCodexReset"] : [])];
  const plan = watch?.plan;
  if (plan && plan.id !== data.scheduled?.event?.id && publication(plan) > publication(data.scheduled?.event)) {
    data.scheduled = { event: plan, scheduledFor: null };
  }
  if (data.scheduled?.event && (hasOnlyDay(data.scheduled.event) || (plan && plan.id === data.scheduled.event.id && hasOnlyDay(plan)))) {
    data.scheduled = { ...data.scheduled, scheduledFor: null };
  }
  data.history = collectHistory({ ...data, history: [...prior, ...(watch?.resets ?? [])] }, feed ?? [], now);
  const last = data.history[0];
  if (last?.observedAt && data.scheduled?.event && (last.event.id === data.scheduled.event.id ||
      (publication(data.scheduled.event) < last.observedAt && (parseTs(data.scheduled.scheduledFor ?? undefined) ?? 0) <= now))) {
    data.scheduled = null;
  }
  data.syncedAt = now;
  return data;
}

/** 主公告、打开原帖、复制链接和通知使用同一条记录. */
export function pickPrimaryAnnouncement(payload: StatusPayload | null | undefined, now = Date.now()): Announcement | undefined {
  if (!payload) return undefined;
  const candidates = [payload.latest_update, payload.history?.[0]?.event, payload.latest_confirmed_reset,
    payload.latest_broad_reset, hasActiveSchedule(payload) || hasUndatedPlan(payload, now) ? payload.scheduled?.event : undefined];
  return candidates.filter((a): a is Announcement => !!a && a.kind !== "banked")
    .sort((a, b) => publication(b) - publication(a))[0];
}

/**
 * 判断文本是否包含非否定语境下的完成信号(按句拆分避免整段相互干扰).
 *
 * @param text 待检测文本
 * @returns 是否命中有效完成措辞
 */
export function isCompletionText(text: string): boolean {
  if (typeof text !== "string" || !text) return false;
  const sentences = text.split(/[.?!。；！\n]+/);
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if ((EN_COMPLETION_RE.test(trimmed) || ZH_COMPLETION_RE.test(trimmed)) && !NEGATED_COMPLETION_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查公告各语言字段是否含完成信号(分字段判定, 避免英文与中文拼接互相干扰).
 *
 * @param a 公告
 * @returns 是否为完成公告
 */
function isCompletionAnnouncement(a: Announcement | undefined): boolean {
  if (!a) return false;
  const fields = [a.title?.en, a.summary?.en, a.sourceExcerpt?.en, a.title?.zh, a.summary?.zh, a.sourceExcerpt?.zh];
  return fields.some((field) => (field ? isCompletionText(field) : false));
}

/** 兼容旧版调用者: 仅返回明确确认的公告时间, 不将计划时间当成完成时间. */
export function findCompletionTs(payload: StatusPayload, scheduledEvent?: Announcement): number | undefined {
  const record = collectHistory(payload, [], Infinity).find(({ confirmed, event }) =>
    confirmed && (!scheduledEvent || ((!event.id || event.id !== scheduledEvent.id) &&
      publication(event) > publication(scheduledEvent))));
  return record && publication(record.event);
}

/** 同时推导上次事件与下一计划. 状态栏和两种详情面板共用这一结果. */
export function buildDisplay(payload: StatusPayload | null, now: number, opts: { offline?: boolean } = {}): DisplayState {
  if (!payload) return { kind: "fetch_failed", text: "Tibo: 获取失败", planText: "未知" };
  const last = payload.history?.[0] ?? collectHistory(payload, [], now)[0];
  const posted = last ? Math.max(publication(last.event), last.observedAt ?? 0) : 0;
  const update = payload.latest_update;
  const undated = hasUndatedPlan(payload, now) && publication(payload.scheduled?.event) > posted;
  const plan = hasActiveSchedule(payload) || undated ? payload.scheduled : undefined;
  const due = parseTs(plan?.scheduledFor ?? undefined);
  const pending = update && update.kind !== "banked" && publication(update) > posted &&
    publication(update) <= now && (!update.id || update.id !== payload.scheduled?.event?.id);
  const when = last && formatBeijing(recordTime(last));
  const phase = last?.confirmed ? "已重置" : last?.triggeredAt ? "已触发" : "重置记录";
  const lastText = last?.observedAt ? `上次 ${when} 左右`
    : last ? (last.triggeredAt ? `上次 ${when} ${phase}` : `上次公告 ${when} ${phase}`) : "上次 未知";
  const recent = pending ? `动态 ${formatBeijing(publication(update))} 待核实` : lastText;
  let kind: DisplayState["kind"] = pending ? "update" : last?.confirmed ? "completed" : last ? "reported" : "no_plan";
  let planText = "待公布";
  if (undated) {
    kind = "scheduled";
    planText = "已预告, 时间待定";
  } else if (due !== undefined && due > now) {
    kind = "scheduled";
    const deadline = isDeadlineWording(announcementText(plan?.event));
    planText = `${formatBeijing(due)}${deadline ? " 前" : ""} (${formatCountdown(due - now)})`;
  } else if (due !== undefined && now - due < PLAN_GRACE_MS && posted < due) {
    kind = "in_progress";
    planText = `${formatBeijing(due)} 已到点, 待确认`;
  }
  const flags = (isStale(payload, now) ? " !过期" : "") + (opts.offline ? " !离线" : payload.sources?.length === 1 ? " !单源" : "");
  const icon = !pending && last?.confirmed ? "✓" : "↻";
  const basis = last?.observedAt ? "WillCodexReset (第三方观测)" : last?.digest ? "LimitDigest" : "NextReset";
  const label = last?.observedAt ? "重置约" : last?.triggeredAt ? "触发" : "公告";
  const evidence = last && `${pending ? "历史" : "上次"}${label} ${when} (${formatRelativeAgo(recordTime(last), now)}) · ${basis}`;
  return { kind, text: `Tibo ${icon} ${recent} | 下次 ${planText}${flags}`, planText, evidence };
}

function sourceLabel(payload: StatusPayload | null): string {
  if (!payload) return "未采集";
  if (payload.sources?.length) return payload.sources.join(" + ");
  if (payload.missingSource) return `${payload.missingSource} 未更新`;
  return payload.syncedAt ? "LimitDigest + NextReset" : "NextReset";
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
  const checkedAt = payload.missingSource === "NextReset" ? payload.syncedAt : parseTs(payload.meta?.checked_at) ?? payload.syncedAt;
  return checkedAt !== undefined && now - checkedAt > STALE_AFTER_MS;
}

/**
 * 取当前用于通知去重的公告 id.
 * 与面板的主公告使用相同的选择规则.
 *
 * @param payload 状态数据
 * @returns 公告 id 或 null
 */
export function currentAnnouncementId(payload: StatusPayload): string | null {
  return pickPrimaryAnnouncement(payload)?.id ?? null;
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
    if (typeof parsed !== "object" || parsed === null || !Number.isFinite(parsed.fetchedAt)) return null;
    const history = parsed.payload?.history;
    if (history !== undefined && (!Array.isArray(history) || history.some(record => !record?.event))) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 原子写入共享缓存(先写带随机后缀的临时文件再改名), 避免同进程/多实例并发碰撞并清理失败残留.
 *
 * @param cachePath 缓存文件路径
 * @param cache 缓存内容
 */
export function writeCache(cachePath: string, cache: CacheFile): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const rand = Math.random().toString(36).slice(2, 6);
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(cache), "utf8");
    renameSync(tmpPath, cachePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // 清理失败忽略
    }
    throw err;
  }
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
 * 跨平台在默认浏览器打开指定 http/https 链接.
 *
 * @param url 目标 URL
 * @returns 是否成功唤起浏览器
 */
function openInBrowser(url: string): boolean {
  let safeUrl: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    safeUrl = parsed.toString();
  } catch {
    return false;
  }
  const attempt = process.platform === "win32"
    ? { cmd: "rundll32.exe", args: ["url.dll,FileProtocolHandler", safeUrl], windowsHide: true }
    : process.platform === "darwin"
      ? { cmd: "open", args: [safeUrl], windowsHide: false }
      : { cmd: "xdg-open", args: [safeUrl], windowsHide: false };
  try {
    const result = spawnSync(attempt.cmd, attempt.args, { timeout: 5000, windowsHide: attempt.windowsHide });
    return result.status === 0;
  } catch {
    return false;
  }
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
 * 解码常见 HTML 实体用于清理 X/cloud_radar 原帖摘录.
 *
 * @param text 含 HTML 实体的文本
 * @returns 解码后的文本
 */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/**
 * 解析 cloud_radar 单条摘录, 解码 HTML 实体并剥离尾部作者签名.
 *
 * @param post cloud_radar 帖子
 * @returns 日期标签(如 "12/03")与清理后正文, 无有效正文返回 null
 */
function parseRadarPost(post: RadarPost): { dateLabel: string; body: string } | null {
  if (!post.excerpt) return null;
  let body = decodeHtmlEntities(post.excerpt).replace(/\s+/g, " ").trim();
  let dateLabel = "";
  const sigMatch = body.match(/\s*[—–-]{1,2}\s*Tibo\s*\(@thsottiaux\)\s*([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s*$/i);
  if (sigMatch) {
    body = body.slice(0, sigMatch.index).trim();
    const month = EN_MONTHS[sigMatch[1].toLowerCase()];
    const day = Number(sigMatch[2]);
    if (month && day >= 1 && day <= 31) {
      dateLabel = `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
    }
  }
  if (!body) return null;
  return { dateLabel, body };
}

/**
 * 将 cloud_radar 单条摘录格式化为面板行(纯文本降级面板使用).
 *
 * @param post cloud_radar 帖子
 * @returns 格式化后的行文本, 无有效正文返回 null
 */
function formatRadarPostLine(post: RadarPost): string | null {
  const parsed = parseRadarPost(post);
  if (!parsed) return null;
  const dateTag = parsed.dateLabel ? `[${parsed.dateLabel}]` : "";
  return `· 近期${dateTag}: ${truncate(parsed.body, 72)}`;
}

/**
 * 提取主公告的完整中文/英文摘要.
 *
 * @param primary 主公告
 * @returns 摘要或 undefined
 */
function pickPrimarySummary(primary: Announcement | undefined): string | undefined {
  return primary?.summary?.zh ?? primary?.summary?.en;
}

/**
 * 组装 /codex-reset-tracker 面板的详情行.
 *
 * @param payload 当前状态数据
 * @param offline 是否处于拉取失败沿用旧数据状态
 * @param now 当前毫秒时间戳(用于测试注入)
 * @returns 详情行数组
 */
export function buildPanelLines(payload: StatusPayload | null, offline: boolean, now = Date.now()): string[] {
  const display = buildDisplay(payload, now, { offline });
  const lines: string[] = [`· 状态: ${display.text}`];
  lines.push(`· 计划: ${display.planText} (北京时间) · ${sourceLabel(payload)}`);
  const primary = pickPrimaryAnnouncement(payload, now);
  const announcedTs = parseTs(primary?.announcedAt);
  const timePrefix = announcedTs !== undefined ? `${formatBeijing(announcedTs)} (${formatRelativeAgo(announcedTs, now)}) · ` : "";
  const title = primary?.title?.zh ?? primary?.title?.en;
  lines.push(`· 公告: ${title ? `${timePrefix}${truncate(title, 60)}` : timePrefix ? timePrefix.slice(0, -3) : "无"}`);
  const summary = pickPrimarySummary(primary);
  lines.push(`· 摘要: ${summary ? truncate(summary, 120) : "无"}`);
  const url = primary?.sourceUrl;
  lines.push(`· 原文: ${url ?? "无"}`);
  if (payload) {
    const avg = payload.statistics?.average;
    const total = payload.statistics?.total;
    const parts: string[] = display.evidence ? [display.evidence] : [];
    const statParts: string[] = [];
    if (typeof avg === "number" && Number.isFinite(avg)) statParts.push(`均隔 ${avg.toFixed(1)}天`);
    if (typeof total === "number" && Number.isFinite(total)) statParts.push(`共 ${total} 次`);
    if (statParts.length > 0) parts.push(statParts.join(", "));
    if (parts.length > 0) {
      lines.push(`· 节奏: ${parts.join(" · ")}`);
    }
  }
  const radarPosts = payload?.meta?.x_source?.cloud_radar?.verifiedUnreviewedPosts ?? [];
  for (const post of radarPosts.slice(0, 3)) {
    const line = formatRadarPostLine(post);
    if (line) lines.push(line);
  }
  const checkedAt = payload?.syncedAt ?? parseTs(payload?.meta?.checked_at);
  const freshness = payload && isStale(payload, now) ? "已过期" : "正常";
  lines.push(`· 数据: ${checkedAt !== undefined ? formatBeijing(checkedAt) : "未知"} 采集, 时效${freshness}${offline ? " (离线缓存)" : ""}`);
  return lines;
}

/* ==================== 终端排版与自定义 TUI 面板 ==================== */

/** 最小主题接口(兼容 Pi Theme, 方便单测无依赖注入) */
export interface PanelThemeLike {
  fg(color: "accent" | "border" | "borderMuted" | "success" | "error" | "warning" | "muted" | "dim" | "text", text: string): string;
  bold(text: string): string;
}

/** 最小快捷键管理器接口 */
export interface PanelKeybindingsLike {
  matches?(data: string, keybinding: string): boolean;
}

/** 最小 TUI 宿主接口 */
export interface PanelTuiLike {
  requestRender(): void;
}

/** 自定义面板外部依赖 */
export interface TrackerPanelDeps {
  getPayload: () => StatusPayload | null;
  isOffline: () => boolean;
  onRefresh: () => Promise<boolean>;
  onOpenUrl: (url: string) => boolean;
  onCopyUrl: (url: string) => boolean;
  now?: () => number;
}

type PanelActionId = "refresh" | "open_x" | "open_site" | "copy_x" | "close";

interface PanelActionItem {
  id: PanelActionId;
  key: string;
  label: string;
  hint: string;
  disabled?: boolean;
}

interface PanelFeedback {
  tone: "info" | "success" | "warning";
  text: string;
}

/** 剥离 ANSI 转义序列以计算真实终端列宽 */
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

/** 计算单个 Unicode 码点的近似终端列宽(全角/CJK/Emoji 计 2, 控制符计 0, 其余计 1) */
function charDisplayWidth(cp: number): number {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

/** 计算包含 ANSI 序列的字符串在终端中的可见列宽 */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

/** 按终端显示宽度安全截断纯文本, 超出部分补 "…" */
function truncateDisplay(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const cw = cp !== undefined ? charDisplayWidth(cp) : 1;
    if (w + cw > maxWidth - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** 将纯文本按最大终端列宽折行(优先在空白处断行, 长词/URL/中文按字符安全折行) */
function wrapText(text: string, maxWidth: number): string[] {
  const safeWidth = Math.max(8, maxWidth);
  const result: string[] = [];
  for (const rawParagraph of text.split(/\r?\n/)) {
    const paragraph = rawParagraph.trim();
    if (!paragraph) {
      result.push("");
      continue;
    }
    let line = "";
    let lineW = 0;
    let lastSpaceIdx = -1;
    for (const ch of paragraph) {
      const cp = ch.codePointAt(0);
      const cw = cp !== undefined ? charDisplayWidth(cp) : 1;
      if (lineW + cw > safeWidth && line.length > 0) {
        if (lastSpaceIdx > 0 && lastSpaceIdx >= Math.floor(line.length * 0.4)) {
          result.push(line.slice(0, lastSpaceIdx).trimEnd());
          const rest = line.slice(lastSpaceIdx + 1).trimStart();
          line = rest;
          lineW = displayWidth(line);
          lastSpaceIdx = line.lastIndexOf(" ");
          if (lineW + cw <= safeWidth) {
            if (ch === " ") lastSpaceIdx = line.length;
            line += ch;
            lineW += cw;
            continue;
          }
        }
        result.push(line.trimEnd());
        line = ch === " " ? "" : ch;
        lineW = ch === " " ? 0 : cw;
        lastSpaceIdx = -1;
        continue;
      }
      if (ch === " ") lastSpaceIdx = line.length;
      line += ch;
      lineW += cw;
    }
    if (line.trimEnd().length > 0) {
      result.push(line.trimEnd());
    }
  }
  return result.length > 0 ? result : [""];
}

/** 构造带标题与右侧状态的横向分隔线 */
function buildHeaderRule(
  titleText: string,
  metaText: string,
  panelWidth: number,
  theme: PanelThemeLike,
  metaTone: "dim" | "warning",
): string {
  const leftLead = "── ";
  const rightTail = " ──";
  const usedFixed = displayWidth(leftLead) + displayWidth(titleText) + 1 + 1 + displayWidth(metaText) + displayWidth(rightTail);
  if (usedFixed + 2 <= panelWidth) {
    const fill = "─".repeat(panelWidth - usedFixed);
    return (
      theme.fg("border", leftLead) +
      theme.fg("accent", theme.bold(titleText)) +
      theme.fg("border", ` ${fill} `) +
      theme.fg(metaTone, metaText) +
      theme.fg("border", rightTail)
    );
  }
  const simpleUsed = displayWidth(leftLead) + displayWidth(titleText) + 1;
  const fill = "─".repeat(Math.max(2, panelWidth - simpleUsed));
  return theme.fg("border", leftLead) + theme.fg("accent", theme.bold(titleText)) + theme.fg("border", ` ${fill}`);
}

/** 格式化单行两端对齐文本(左 + 空格 + 右) */
function padBetween(leftPlain: string, rightPlain: string, maxWidth: number): { left: string; gap: string; right: string } {
  const leftW = displayWidth(leftPlain);
  const rightW = displayWidth(rightPlain);
  if (leftW + 2 + rightW <= maxWidth) {
    return { left: leftPlain, gap: " ".repeat(maxWidth - leftW - rightW), right: rightPlain };
  }
  const maxRight = Math.max(0, maxWidth - leftW - 2);
  if (maxRight >= 6) {
    const trimmedRight = truncateDisplay(rightPlain, maxRight);
    const gapLen = Math.max(2, maxWidth - leftW - displayWidth(trimmedRight));
    return { left: leftPlain, gap: " ".repeat(gapLen), right: trimmedRight };
  }
  return { left: truncateDisplay(leftPlain, maxWidth), gap: "", right: "" };
}

/**
 * 创建 /codex-reset-tracker 自定义 TUI 面板组件.
 * 信息展示区完全只读不可选, 键盘上下键/快捷键/鼠标点击仅作用于底部操作区, 彻底消除文案可选却回车无效的问题.
 *
 * @param tui Pi TUI 宿主
 * @param theme Pi 主题
 * @param keybindings Pi 快捷键管理器
 * @param done 关闭面板回调
 * @param deps 数据读取与操作回调
 * @returns 符合 Pi Component 协议的交互组件
 */
export function createTrackerPanel(
  tui: PanelTuiLike,
  theme: PanelThemeLike,
  keybindings: PanelKeybindingsLike | undefined,
  done: (result: undefined) => void,
  deps: TrackerPanelDeps,
) {
  let selectedIdx = 0;
  let refreshing = false;
  let feedback: PanelFeedback | null = null;
  let actionRows = new Map<number, number>();
  const nowFn = deps.now ?? Date.now;

  const getActions = (payload: StatusPayload | null): PanelActionItem[] => {
    const xUrl = pickPrimaryAnnouncement(payload)?.sourceUrl;
    return [
      {
        id: "refresh",
        key: "r",
        label: "[r] 立即刷新",
        hint: refreshing ? "正在拉取最新数据..." : "重新拉取最新数据",
      },
      {
        id: "open_x",
        key: "x",
        label: "[x] 打开 Tibo 原帖 (X)",
        hint: xUrl ? xUrl : "暂无链接",
        disabled: !xUrl,
      },
      {
        id: "open_site",
        key: "w",
        label: "[w] 打开 nextreset.net",
        hint: SITE_URL,
      },
      {
        id: "copy_x",
        key: "c",
        label: "[c] 复制 X 链接",
        hint: xUrl ? "复制原帖链接到剪贴板" : "暂无链接",
        disabled: !xUrl,
      },
      {
        id: "close",
        key: "q",
        label: "[q] 关闭面板",
        hint: "Esc 退出",
      },
    ];
  };

  const executeAction = (action: PanelActionItem): void => {
    const payload = deps.getPayload();
    const xUrl = pickPrimaryAnnouncement(payload)?.sourceUrl;
    if (action.id === "close") {
      done(undefined);
      return;
    }
    if (action.id === "refresh") {
      if (refreshing) return;
      refreshing = true;
      feedback = { tone: "info", text: "↻ 正在刷新数据..." };
      tui.requestRender();
      void deps.onRefresh().then(
        (ok) => {
          refreshing = false;
          const timeStr = formatBeijing(nowFn()).slice(6);
          if (ok) {
            feedback = { tone: "success", text: `✓ 已刷新 (${timeStr})` };
          } else {
            feedback = {
              tone: "warning",
              text: deps.getPayload() ? "⚠ 刷新失败, 当前沿用缓存" : "⚠ 刷新失败, 请检查网络",
            };
          }
          tui.requestRender();
        },
        () => {
          refreshing = false;
          feedback = { tone: "warning", text: "⚠ 刷新异常, 请稍后重试" };
          tui.requestRender();
        },
      );
      return;
    }
    if (action.id === "open_site") {
      if (deps.onOpenUrl(SITE_URL)) {
        feedback = { tone: "success", text: "✓ 已在浏览器打开 nextreset.net" };
      } else {
        feedback = { tone: "warning", text: `⚠ 打开失败: ${SITE_URL}` };
      }
      tui.requestRender();
      return;
    }
    if (action.id === "open_x") {
      if (!xUrl) {
        feedback = { tone: "warning", text: "⚠ 暂无 Tibo 原帖链接" };
      } else if (deps.onOpenUrl(xUrl)) {
        feedback = { tone: "success", text: "✓ 已在浏览器打开 X 原帖" };
      } else {
        feedback = { tone: "warning", text: `⚠ 打开失败: ${xUrl}` };
      }
      tui.requestRender();
      return;
    }
    if (action.id === "copy_x") {
      if (!xUrl) {
        feedback = { tone: "warning", text: "⚠ 暂无 Tibo 原帖链接" };
      } else if (deps.onCopyUrl(xUrl)) {
        feedback = { tone: "success", text: "✓ 已复制 X 链接到剪贴板" };
      } else {
        feedback = { tone: "warning", text: `⚠ 复制失败: ${xUrl}` };
      }
      tui.requestRender();
    }
  };

  const triggerById = (id: PanelActionId): void => {
    const actions = getActions(deps.getPayload());
    const idx = actions.findIndex((item) => item.id === id);
    if (idx < 0) return;
    selectedIdx = idx;
    executeAction(actions[idx]);
  };

  return {
    render(width: number): string[] {
      const panelWidth = Math.max(32, Math.min(width, 92));
      const innerWidth = panelWidth - 2;
      const now = nowFn();
      const payload = deps.getPayload();
      const offline = deps.isOffline();
      const display = buildDisplay(payload, now, { offline });
      const checkedAt = payload?.syncedAt ?? parseTs(payload?.meta?.checked_at);
      const stale = payload ? isStale(payload, now) : false;
      const metaLabel = checkedAt !== undefined
        ? `${formatBeijing(checkedAt)} 采集 · ${offline ? "离线缓存" : stale ? "已过期" : "正常"}`
        : offline
          ? "离线缓存"
          : "未采集";

      const lines: string[] = [];
      const pushLine = (raw: string) => {
        lines.push(displayWidth(raw) <= width ? raw : truncateDisplay(stripAnsi(raw), width));
      };

      // 1. 顶栏
      pushLine(buildHeaderRule("Codex 重置动态", metaLabel, panelWidth, theme, offline || stale ? "warning" : "dim"));

      // 2. 状态总览块
      const statusTone =
        offline || stale || display.kind === "in_progress"
          ? "warning"
          : display.kind === "scheduled"
            ? "accent"
            : display.kind === "completed"
              ? "success"
              : display.kind === "fetch_failed"
                ? "error"
                : "text";
      const labelPad = "  ";
      const contentIndent = "        ";
      const contentWidth = Math.max(12, innerWidth - displayWidth(contentIndent));

      const statusWrapped = wrapText(display.text, contentWidth);
      statusWrapped.forEach((seg, i) => {
        if (i === 0) {
          pushLine(`${theme.fg(statusTone, "●")} ${theme.fg("muted", "状态")}  ${theme.fg(statusTone, theme.bold(seg))}`);
        } else {
          pushLine(`${contentIndent}${theme.fg(statusTone, theme.bold(seg))}`);
        }
      });

      const planText = `${display.planText} (北京时间) · ${sourceLabel(payload)}`;
      wrapText(planText, contentWidth).forEach((seg, i) => {
        if (i === 0) {
          pushLine(`${labelPad}${theme.fg("muted", "计划")}  ${theme.fg(display.kind === "scheduled" ? "text" : "dim", seg)}`);
        } else {
          pushLine(`${contentIndent}${theme.fg("text", seg)}`);
        }
      });

      if (payload) {
        const avg = payload.statistics?.average;
        const total = payload.statistics?.total;
        const rhythmParts: string[] = display.evidence ? [display.evidence] : [];
        if (typeof avg === "number" && Number.isFinite(avg)) rhythmParts.push(`均隔 ${avg.toFixed(1)}天`);
        if (typeof total === "number" && Number.isFinite(total)) rhythmParts.push(`共 ${total} 次`);
        if (rhythmParts.length > 0) {
          wrapText(rhythmParts.join(" · "), contentWidth).forEach((seg, i) => {
            if (i === 0) {
              pushLine(`${labelPad}${theme.fg("muted", "节奏")}  ${theme.fg("text", seg)}`);
            } else {
              pushLine(`${contentIndent}${theme.fg("text", seg)}`);
            }
          });
        }
      }

      // 3. 最新动态块
      pushLine("");
      const primary = pickPrimaryAnnouncement(payload, now);
      const announcedTs = parseTs(primary?.announcedAt);
      const timeBadge = announcedTs !== undefined ? `${formatBeijing(announcedTs)} · ${formatRelativeAgo(announcedTs, now)}` : "";
      const secTitle = padBetween("最新动态", timeBadge, innerWidth);
      pushLine(
        `${labelPad}${theme.fg("accent", theme.bold(secTitle.left))}${secTitle.gap}${secTitle.right ? theme.fg("dim", secTitle.right) : ""}`,
      );

      if (primary) {
        const title = primary.title?.zh ?? primary.title?.en;
        if (title) {
          for (const seg of wrapText(title, innerWidth)) {
            pushLine(`${labelPad}${theme.bold(seg)}`);
          }
        }
        const summary = pickPrimarySummary(primary);
        if (summary) {
          for (const seg of wrapText(summary, innerWidth)) {
            pushLine(`${labelPad}${theme.fg("text", seg)}`);
          }
        }
        if (primary.sourceUrl) {
          pushLine(`${labelPad}${theme.fg("dim", truncateDisplay(primary.sourceUrl, innerWidth))}`);
        }
      } else {
        pushLine(`${labelPad}${theme.fg("dim", "暂无公告详情")}`);
      }

      // 4. 近期记录块
      const radarPosts = payload?.meta?.x_source?.cloud_radar?.verifiedUnreviewedPosts ?? [];
      const radarParsed = radarPosts
        .slice(0, 3)
        .map((p) => parseRadarPost(p))
        .filter((x): x is { dateLabel: string; body: string } => x !== null);
      if (radarParsed.length > 0) {
        pushLine("");
        pushLine(`${labelPad}${theme.fg("accent", theme.bold("近期记录"))}`);
        for (const item of radarParsed) {
          const dateCol = item.dateLabel || "--/--";
          const bodyBudget = Math.max(12, innerWidth - displayWidth(dateCol) - 2);
          const bodyStr = truncateDisplay(item.body, bodyBudget);
          pushLine(`${labelPad}${theme.fg("accent", dateCol)}  ${theme.fg("muted", bodyStr)}`);
        }
      }

      // 5. 操作区
      pushLine("");
      pushLine(theme.fg("borderMuted", "─".repeat(panelWidth)));
      const actions = getActions(payload);
      if (selectedIdx >= actions.length) selectedIdx = 0;
      const nextActionRows = new Map<number, number>();
      actions.forEach((action, idx) => {
        const isSelected = idx === selectedIdx;
        const rowIndex = lines.length;
        nextActionRows.set(rowIndex, idx);
        const prefix = isSelected ? "› " : "  ";
        const { left, gap, right } = padBetween(action.label, action.hint, innerWidth);
        const prefixStyled = isSelected ? theme.fg("accent", prefix) : prefix;
        const labelStyled = action.disabled
          ? theme.fg("dim", left)
          : isSelected
            ? theme.fg("accent", theme.bold(left))
            : theme.fg("text", left);
        const rightStyled = right ? theme.fg(isSelected && !action.disabled ? "muted" : "dim", right) : "";
        pushLine(`${prefixStyled}${labelStyled}${gap}${rightStyled}`);
      });
      actionRows = nextActionRows;

      // 6. 底栏反馈与快捷键提示
      pushLine(theme.fg("border", "─".repeat(panelWidth)));
      const hintLine = "↑↓ 选择 · Enter 执行 · r/x/w/c 快捷 · Esc 关闭";
      if (feedback) {
        const fbTone = feedback.tone === "success" ? "success" : feedback.tone === "warning" ? "warning" : "accent";
        const fbColor = feedback.tone === "warning" ? "warning" : fbTone;
        const { left, gap, right } = padBetween(feedback.text, "Esc 关闭", innerWidth);
        pushLine(`${labelPad}${theme.fg(fbColor, left)}${gap}${right ? theme.fg("dim", right) : ""}`);
      } else {
        pushLine(`${labelPad}${theme.fg("dim", truncateDisplay(hintLine, innerWidth))}`);
      }

      return lines;
    },

    handleInput(data: string): void {
      const actions = getActions(deps.getPayload());
      const matches = (binding: string) => Boolean(keybindings?.matches?.(data, binding));

      if (matches("tui.select.cancel") || data === "\x1b" || data === "\x03" || data === "q" || data === "Q") {
        done(undefined);
        return;
      }
      if (matches("tui.select.up") || data === "\x1b[A" || data === "k" || data === "K") {
        selectedIdx = (selectedIdx - 1 + actions.length) % actions.length;
        tui.requestRender();
        return;
      }
      if (matches("tui.select.down") || data === "\x1b[B" || data === "j" || data === "J") {
        selectedIdx = (selectedIdx + 1) % actions.length;
        tui.requestRender();
        return;
      }
      if (matches("tui.select.confirm") || data === "\r" || data === "\n") {
        executeAction(actions[selectedIdx]);
        return;
      }
      if (data === "r" || data === "R") {
        triggerById("refresh");
        return;
      }
      if (data === "x" || data === "X") {
        triggerById("open_x");
        return;
      }
      if (data === "w" || data === "W") {
        triggerById("open_site");
        return;
      }
      if (data === "c" || data === "C") {
        triggerById("copy_x");
      }
    },

    handleMouse(event: { type: string; button: string; y: number }): { handled?: boolean; render?: boolean } | undefined {
      if (event.type !== "click" || event.button !== "left") return undefined;
      const idx = actionRows.get(event.y);
      if (idx === undefined) return { handled: true, render: false };
      const actions = getActions(deps.getPayload());
      if (!actions[idx]) return undefined;
      selectedIdx = idx;
      executeAction(actions[idx]);
      return { handled: true, render: true };
    },

    invalidate(): void {
      // 无缓存渲染状态, 每次 render 按最新数据与宽度计算
    },
  };
}

async function fetchStatus(): Promise<StatusPayload> {
  const res = await fetch(API_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`NextReset HTTP ${res.status}`);
  const { latest_update, latest_confirmed_reset, latest_broad_reset, scheduled, statistics, meta } = await res.json() as StatusPayload;
  if (!latest_update && !latest_confirmed_reset && !latest_broad_reset && !scheduled?.event) throw new Error("无效的 NextReset 数据");
  return { latest_update, latest_confirmed_reset, latest_broad_reset, scheduled, statistics, meta };
}

async function fetchWatch(): Promise<WatchSnapshot> {
  const res = await fetch(WATCH_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`WillCodexReset HTTP ${res.status}`);
  return parseWatch(await res.text(), Date.now());
}

async function fetchDigest(): Promise<Announcement[]> {
  const res = await fetch(DIGEST_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`LimitDigest HTTP ${res.status}`);
  return parseDigest(await res.text(), Date.now());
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
  let inFlight: Promise<boolean> | null = null;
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
   * 刷新数据: 合并并发请求, 多实例共享缓存新鲜时跳过网络请求, 拉取失败保留旧数据并标记离线.
   * 写缓存失败不影响内存数据与在线状态.
   *
   * @param force 是否强制拉取(忽略缓存新鲜度)
   * @returns 是否成功取得可用最新/缓存数据
   */
  const refresh = (force: boolean): Promise<boolean> => {
    if (inFlight) return inFlight;
    const run = (async (): Promise<boolean> => {
      const cache = readCache(cachePath);
      if (!force && cache?.payload?.sources && !shouldFetch(cache, Date.now(), REFRESH_INTERVAL_MS)) {
        payload = cache?.payload ?? payload;
        offline = false;
        render();
        return true;
      }
      if (cache?.payload && !payload) {
        payload = cache.payload;
        render();
      }
      const [statusResult, feedResult, watchResult] = await Promise.allSettled([
        fetchStatus(), fetchDigest(), fetchWatch(),
      ]);
      const status = statusResult.status === "fulfilled" ? statusResult.value : null;
      const feed = feedResult.status === "fulfilled" ? feedResult.value : null;
      // 拉取期间其他实例可能已更新缓存. 提交前重新读取通知基线和历史.
      const shared = readCache(cachePath) ?? cache;
      const previous = (payload?.syncedAt ?? 0) > (shared?.payload?.syncedAt ?? 0)
        ? payload : shared?.payload ?? payload;
      const watch = watchResult.status === "fulfilled" ? watchResult.value : null;
      offline = !status && !feed?.length && !watch;
      if (offline) {
        payload = previous;
        render();
        return false;
      }
      const now = Date.now();
      const data = mergeSources(previous, status, feed, now, watch)!;
      payload = data;
      const baseline = shared?.lastNotifiedId ?? null;
      const event = pickPrimaryAnnouncement(data, now);
      const regressed = publication(event) < publication(pickPrimaryAnnouncement(previous, now));
      const newId = regressed ? null : detectNewAnnouncement(data, baseline);
      if (newId && ctxRef) {
        try {
          const title = event?.title?.zh ?? event?.title?.en ?? "Codex 重置公告有更新";
          ctxRef.ui.notify(`Tibo 新公告: ${truncate(title, 60)}\n${buildDisplay(data, now).text}`, "info");
        } catch {
          // 通知失败不影响数据更新
        }
      }
      try {
        writeCache(cachePath, { fetchedAt: now, payload: data, lastNotifiedId: regressed ? baseline : event?.id ?? baseline });
      } catch {
        // 写缓存失败不影响本次的内存数据
      }
      render();
      return true;
    })();
    inFlight = run.finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    if (isOfficialCodexModel(ctx.model)) {
      void refresh(false);
    } else {
      render();
    }
    if (!refreshTimer) {
      refreshTimer = setInterval(() => {
        if (isOfficialCodexModel(ctxRef?.model)) void refresh(false);
      }, REFRESH_INTERVAL_MS);
      refreshTimer.unref?.();
    }
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        if (isOfficialCodexModel(ctxRef?.model)) render();
      }, TICK_INTERVAL_MS);
      tickTimer.unref?.();
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    if (ctx) ctxRef = ctx;
    render();
    if (isOfficialCodexModel(ctxRef?.model)) {
      await refresh(false);
    }
  });

  pi.on("session_shutdown", () => {
    if (refreshTimer) clearInterval(refreshTimer);
    if (tickTimer) clearInterval(tickTimer);
    refreshTimer = undefined;
    tickTimer = undefined;
    ctxRef = undefined;
  });

  pi.registerCommand("codex-reset-tracker", {
    description: "查看上次 Codex 重置、下次计划及原帖, 刷新三个公开来源",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (inFlight || !payload?.syncedAt || Date.now() - payload.syncedAt >= REFRESH_INTERVAL_MS) {
        await refresh(false);
      }
      if (ctx.hasUI && ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
        await ctx.ui.custom<undefined>((tui, theme, keybindings, done) =>
          createTrackerPanel(tui, theme, keybindings, done, {
            getPayload: () => payload,
            isOffline: () => offline,
            onRefresh: () => refresh(true),
            onOpenUrl: openInBrowser,
            onCopyUrl: copyToClipboard,
          }),
        );
        return;
      }
      const REFRESH = "[立即刷新]";
      const OPEN_X = "[打开 Tibo 原帖 (X)]";
      const OPEN_SITE = "[打开 nextreset.net]";
      const COPY = "[复制 X 链接]";
      const FULL_SUMMARY = "[查看完整摘要]";
      const CLOSE = "[关闭]";
      for (;;) {
        const lines = buildPanelLines(payload, offline);
        const fullSummary = pickPrimarySummary(pickPrimaryAnnouncement(payload));
        const actions = [REFRESH, OPEN_X, OPEN_SITE, COPY];
        if (fullSummary && fullSummary.length > 120) actions.push(FULL_SUMMARY);
        actions.push(CLOSE);
        const selected = await ctx.ui.select("Codex 重置动态", [...lines, "────────", ...actions]);
        if (!selected || selected === CLOSE || selected.startsWith("·") || selected.startsWith("─")) break;
        if (selected === REFRESH) {
          const ok = await refresh(true);
          if (ok) {
            ctx.ui.notify("已刷新重置动态", "info");
          } else {
            ctx.ui.notify(payload ? "刷新失败, 当前沿用缓存数据" : "刷新失败, 请检查网络", "warning");
          }
          continue;
        }
        if (selected === OPEN_X) {
          const url = pickPrimaryAnnouncement(payload)?.sourceUrl;
          if (!url) {
            ctx.ui.notify("暂无原始链接", "warning");
            continue;
          }
          if (openInBrowser(url)) {
            ctx.ui.notify("已在浏览器打开 X 链接", "info");
          } else {
            ctx.ui.notify(`打开失败, 链接: ${url}`, "warning");
          }
          continue;
        }
        if (selected === OPEN_SITE) {
          if (openInBrowser(SITE_URL)) {
            ctx.ui.notify("已在浏览器打开 nextreset.net", "info");
          } else {
            ctx.ui.notify(`打开失败, 链接: ${SITE_URL}`, "warning");
          }
          continue;
        }
        if (selected === COPY) {
          const url = pickPrimaryAnnouncement(payload)?.sourceUrl;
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
        if (selected === FULL_SUMMARY && fullSummary) {
          ctx.ui.notify(fullSummary, "info");
          continue;
        }
        break;
      }
    },
  });
}
