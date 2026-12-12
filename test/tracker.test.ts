/**
 * pi-codex-reset-tracker 测试
 *
 * 覆盖: 北京时间格式化 / 倒计时 / 截止语义判定 / GPT 订阅模型判定 /
 * 状态机推导(已宣布/重置中/已完成/暂无计划/过期/离线/拉取失败) /
 * 完成信号保守判定 / 通知去重 / 共享缓存读写与去请求 /
 * 扩展集成(mock ExtensionAPI: 启动拉取/多实例/模型切换/命令面板/失败降级).
 */

import { test } from "node:test";
import { strictEqual as eq, ok, match } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import extension, {
  buildDisplay,
  buildPanelLines,
  createTrackerPanel,
  currentAnnouncementId,
  detectNewAnnouncement,
  findCompletionTs,
  formatBeijing,
  formatCompactAgo,
  formatCountdown,
  formatRelativeAgo,
  hasActiveSchedule,
  isCompletionText,
  isDeadlineWording,
  isOfficialCodexModel,
  pickPrimaryAnnouncement,
  readCache,
  shouldFetch,
  writeCache,
  SITE_URL,
  STATUS_KEY,
  type Announcement,
  type PanelThemeLike,
  type StatusPayload,
} from "../pi-codex-reset-tracker.ts";

const CODEX_MODEL = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
};

const EVENT_TEXT_VAGUE = 'Source excerpt: "Tomorrow, we reset again. Will just say that it will by EOD."';
const EVENT_TEXT_PRECISE = "We will reset usage at 4pm PT today.";

function makeEvent(overrides: Partial<Announcement> = {}): Announcement {
  return {
    id: "EVT-1",
    announcedAt: "2026-12-02T04:44:12.000Z",
    sourceUrl: "https://x.com/thsottiaux/status/1",
    title: { zh: "Codex 用量重置记录", en: "A Codex usage reset was reported" },
    summary: { zh: "明天再次重置", en: EVENT_TEXT_VAGUE },
    ...overrides,
  };
}

function makePayload(overrides: Partial<StatusPayload> = {}): StatusPayload {
  return {
    latest_update: makeEvent(),
    scheduled: { event: makeEvent(), scheduledFor: "2026-12-03T08:00:00.000Z" },
    meta: { checked_at: "2026-12-03T06:30:20.703Z", fresh: true },
    ...overrides,
  };
}

/* ==================== 单元测试 ==================== */

test("formatBeijing 使用固定 UTC+8, 不随系统时区变化", () => {
  eq(formatBeijing(Date.parse("2026-12-03T08:00:00Z")), "12/03 16:00");
  eq(formatBeijing(Date.parse("2026-12-03T00:00:00Z")), "12/03 08:00");
  eq(formatBeijing(Date.parse("2026-01-01T16:30:00Z")), "01/02 00:30");
});

test("formatCountdown 紧凑格式与边界", () => {
  eq(formatCountdown(0), "<1m");
  eq(formatCountdown(59_999), "<1m");
  eq(formatCountdown(60_000), "1m");
  eq(formatCountdown(3_600_000), "1h");
  eq(formatCountdown(3_660_000), "1h1m");
  eq(formatCountdown(5_400_000), "1h30m");
  eq(formatCountdown(86_400_000), "1d");
  eq(formatCountdown(90_000_000), "1d1h");
  eq(formatCountdown(-5), "<1m");
});

test("isDeadlineWording: 模糊措辞与默认按截止语义, 精确时间才不加「前」", () => {
  eq(isDeadlineWording(EVENT_TEXT_VAGUE), true);
  eq(isDeadlineWording("Resets will be pushed by EOD"), true);
  eq(isDeadlineWording("not a specific time to give flexibility"), true);
  eq(isDeadlineWording("Tomorrow we reset again"), true);
  eq(isDeadlineWording(EVENT_TEXT_PRECISE), false);
  eq(isDeadlineWording("the reset lands at 16:00 UTC"), false);
});

test("isOfficialCodexModel 判定口径与 pi-usage 一致", () => {
  eq(isOfficialCodexModel(CODEX_MODEL), true);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, api: ["openai-codex-responses"] }), true);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, provider: "anthropic" }), false);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, api: "openai-completions" }), false);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, baseUrl: "https://api.openai.com/v1" }), false);
  eq(isOfficialCodexModel({ ...CODEX_MODEL, baseUrl: "not-a-url" }), false);
  eq(isOfficialCodexModel(null), false);
  eq(isOfficialCodexModel(undefined), false);
});

test("buildDisplay: 已宣布重置显示时间与倒计时", () => {
  const now = Date.parse("2026-12-03T04:30:00Z");
  const display = buildDisplay(makePayload(), now);
  eq(display.kind, "scheduled");
  eq(display.text, "Tibo ↻ 12/03 16:00 前 (3h30m)");
});

test("buildDisplay: 公告含精确时间时不加「前」", () => {
  const now = Date.parse("2026-12-03T04:30:00Z");
  const payload = makePayload({
    scheduled: {
      event: makeEvent({ summary: { en: EVENT_TEXT_PRECISE } }),
      scheduledFor: "2026-12-03T08:00:00.000Z",
    },
    latest_update: makeEvent({ summary: { en: EVENT_TEXT_PRECISE } }),
  });
  const display = buildDisplay(payload, now);
  eq(display.text, "Tibo ↻ 12/03 16:00 (3h30m)");
});

test("buildDisplay: 到点且无完成信号显示重置中(保守)", () => {
  const now = Date.parse("2026-12-03T09:00:00Z");
  const display = buildDisplay(makePayload({ meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true } }), now);
  eq(display.kind, "in_progress");
  eq(display.text, "Tibo ↻ 12/03 16:00 重置中");
});

test("buildDisplay: 到点且有严格晚于计划公告的完成信号显示已重置", () => {
  const now = Date.parse("2026-12-03T09:00:00Z");
  const payload = makePayload({
    meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true },
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-12-03T08:40:00.000Z",
      summary: { zh: "重置已全部推送", en: "Resets all propagated." },
    }),
  });
  const display = buildDisplay(payload, now);
  eq(display.kind, "completed");
  eq(display.text, "Tibo ✓ 12/03 16:00 已重置");
});

test("buildDisplay: 无计划时 48 小时内确认显示已重置, 超过 48 小时显示上次重置时间", () => {
  const recent = makePayload({
    scheduled: null,
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-12-03T08:40:00.000Z",
      summary: { en: "Resets all propagated." },
    }),
  });
  eq(buildDisplay(recent, Date.parse("2026-12-03T09:00:00Z")).kind, "completed");

  const old = makePayload({
    scheduled: null,
    meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true },
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-11-20T08:40:00.000Z",
      summary: { en: "Resets all propagated." },
    }),
  });
  const oldDisplay = buildDisplay(old, Date.parse("2026-12-03T09:00:00Z"));
  eq(oldDisplay.kind, "no_plan");
  eq(oldDisplay.text, "Tibo: 暂无计划 (上次 13d 前)");
});

test("buildDisplay: 暂无计划且无历史确认记录", () => {
  const display = buildDisplay(
    makePayload({ scheduled: null, meta: { checked_at: "2026-12-03T08:55:00.000Z", fresh: true } }),
    Date.parse("2026-12-03T09:00:00Z"),
  );
  eq(display.kind, "no_plan");
  eq(display.text, "Tibo: 暂无重置计划");
});

test("buildDisplay: 拉取失败且无缓存", () => {
  const display = buildDisplay(null, Date.now());
  eq(display.kind, "fetch_failed");
  eq(display.text, "Tibo: 获取失败");
});

test("buildDisplay: 数据过期标记", () => {
  const payload = makePayload({
    scheduled: null,
    meta: { checked_at: "2026-12-03T06:30:20.703Z", fresh: false },
  });
  const display = buildDisplay(payload, Date.parse("2026-12-03T09:00:00Z"));
  ok(display.text.endsWith(" !过期"), display.text);
});

test("buildDisplay: 离线标记(沿用旧数据)", () => {
  const now = Date.parse("2026-12-03T04:30:00Z");
  const display = buildDisplay(makePayload(), now, { offline: true });
  eq(display.text, "Tibo ↻ 12/03 16:00 前 (3h30m) !离线");
});

test("findCompletionTs: 计划公告自身的 all done 历史描述不算本次完成", () => {
  const payload = makePayload();
  eq(findCompletionTs(payload, payload.scheduled!.event), undefined);
});

test("findCompletionTs: 早于计划公告的确认记录不算本次完成", () => {
  const payload = makePayload({
    latest_confirmed_reset: makeEvent({
      id: "OLD-1",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { en: "Resets all propagated." },
    }),
    latest_broad_reset: makeEvent({
      id: "OLD-1",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { en: "Resets all propagated." },
    }),
    latest_update: makeEvent(),
  });
  eq(findCompletionTs(payload, payload.scheduled!.event), undefined);
});

test("findCompletionTs: 严格晚于计划公告且含完成措辞才认定", () => {
  const payload = makePayload({
    latest_update: makeEvent({
      id: "EVT-2",
      announcedAt: "2026-12-03T08:40:00.000Z",
      summary: { en: "Resets all propagated." },
    }),
  });
  eq(findCompletionTs(payload, payload.scheduled!.event), Date.parse("2026-12-03T08:40:00.000Z"));
});

test("detectNewAnnouncement: 首次静默建基线, 仅 id 变化时提醒", () => {
  eq(detectNewAnnouncement(makePayload(), null), null);
  eq(detectNewAnnouncement(makePayload(), "EVT-1"), null);
  const changed = makePayload({
    latest_update: makeEvent({ id: "EVT-9", announcedAt: "2026-12-03T02:00:00.000Z" }),
  });
  eq(detectNewAnnouncement(changed, "EVT-1"), "EVT-9");
  eq(currentAnnouncementId(makePayload()), "EVT-1");
  eq(currentAnnouncementId(makePayload({ latest_update: undefined, scheduled: null })), null);
});

test("共享缓存: 原子写读回环, 损坏文件容忍为 null", () => {
  const dir = mkdtempSync(join(tmpdir(), "pcrt-"));
  try {
    const cachePath = join(dir, "cache.json");
    const cache = { fetchedAt: 123, payload: makePayload(), lastNotifiedId: "EVT-1" };
    writeCache(cachePath, cache);
    eq(readCache(cachePath)?.fetchedAt, 123);
    eq(readCache(cachePath)?.lastNotifiedId, "EVT-1");
    writeFileSync(cachePath, "{broken json", "utf8");
    eq(readCache(cachePath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldFetch: 缓存新鲜时多实例不重复请求", () => {
  const now = 1_000_000;
  eq(shouldFetch(null, now, 300_000), true);
  eq(shouldFetch({ fetchedAt: now - 1000, payload: null, lastNotifiedId: null }, now, 300_000), false);
  eq(shouldFetch({ fetchedAt: now - 300_000, payload: null, lastNotifiedId: null }, now, 300_000), true);
  eq(shouldFetch({ fetchedAt: undefined as unknown as number, payload: null, lastNotifiedId: null }, now, 300_000), true);
});

test("formatRelativeAgo 与 formatCompactAgo 边界", () => {
  const now = 10_000_000_000;
  eq(formatRelativeAgo(now - 30_000, now), "刚刚");
  eq(formatRelativeAgo(now - 15 * 60_000, now), "15分钟前");
  eq(formatRelativeAgo(now - 5 * 3_600_000, now), "5小时前");
  eq(formatRelativeAgo(now - 5 * 86_400_000, now), "5天前");

  eq(formatCompactAgo(now - 30_000, now), "<1m");
  eq(formatCompactAgo(now - 15 * 60_000, now), "15m");
  eq(formatCompactAgo(now - 5 * 3_600_000, now), "5h");
  eq(formatCompactAgo(now - 5 * 86_400_000, now), "5d");
});

test("isCompletionText 与 findCompletionTs: 兼容 is done 与纯中文, 并排除否定句", () => {
  eq(isCompletionText("My dot just confirmed that the reset is done"), true);
  eq(isCompletionText("重置已全部推送"), true);
  eq(isCompletionText("已完成本次重置"), true);
  eq(isCompletionText("原帖未说明额度数值或完成时间，也未确认加载已完成；应视为进行中。"), false);
  eq(isCompletionText("The post does not confirm that the reset has finished applying."), false);

  const realLike = makePayload({
    scheduled: {
      scheduledFor: null,
      event: makeEvent({
        id: "OLD-SEPT",
        announcedAt: "2026-09-22T18:23:37.000Z",
        summary: {
          zh: "原帖未说明额度数值或完成时间，也未确认加载已完成；应视为进行中。",
          en: "does not confirm that the reset has finished applying.",
        },
      }),
    },
    latest_update: makeEvent({
      id: "DEC-03",
      announcedAt: "2026-12-03T07:47:17.000Z",
      summary: { en: 'Source excerpt: "My dot just confirmed that the reset is done"' },
    }),
    latest_confirmed_reset: makeEvent({
      id: "SEPT-26",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { zh: "重置已全部推送" },
    }),
  });
  eq(findCompletionTs(realLike, undefined), Date.parse("2026-12-03T07:47:17.000Z"));
});

test("回归: 'Reset landed.' 类用量重置记录应认定为最近一次重置(12/12 线上真实数据)", () => {
  eq(isCompletionText("Reset landed."), true);
  eq(isCompletionText("The reset finally landed overnight."), true);
  eq(isCompletionText("重置已落地。"), true);
  eq(isCompletionText("The reset will land by EOD."), false);
  eq(isCompletionText("The reset has not landed yet."), false);
  eq(isCompletionText("明天再次重置"), false);

  const payload: StatusPayload = {
    latest_update: {
      id: "2131602423676641488",
      announcedAt: "2026-12-12T04:09:55.000Z",
      title: { en: "A Codex usage reset was reported", zh: "Codex 用量重置记录" },
      summary: {
        en: 'Source excerpt: “Happy GPT-6.3 Astra day. Reset landed.” Read the original for full eligibility and timing.',
        zh: '原帖摘录：“Happy GPT-6.3 Astra day. Reset landed.” 完整适用条件和发放时间请查看原文。',
      },
    },
    latest_confirmed_reset: {
      id: "2103911959544610829",
      announcedAt: "2026-09-26T18:17:54.000Z",
      title: { en: "Paid-user reset rollout confirmed complete", zh: "付费用户重置推送已确认完成" },
      summary: { en: "Resets all propagated.", zh: "重置已全部推送。" },
    },
    latest_broad_reset: {
      id: "2103911959544610829",
      announcedAt: "2026-09-26T18:17:54.000Z",
      title: { en: "Paid-user reset rollout confirmed complete", zh: "付费用户重置推送已确认完成" },
      summary: { en: "Resets all propagated.", zh: "重置已全部推送。" },
    },
    scheduled: {
      scheduledFor: null,
      event: {
        id: "2102463847714247142",
        announcedAt: "2026-09-22T18:23:37.000Z",
        title: { zh: "正在向 Plus、Pro 和 Business 账户加载储备重置额度" },
        summary: { zh: "原帖未说明额度数值或完成时间，也未确认加载已完成；应视为进行中。" },
      },
    },
    meta: { checked_at: "2026-12-12T07:46:05.974Z", fresh: true },
  };

  eq(buildDisplay(payload, Date.parse("2026-12-12T07:46:00.000Z")).text, "Tibo ✓ 12/12 12:09 已重置");

  const nextDay: StatusPayload = { ...payload, meta: { checked_at: "2026-12-14T05:00:00.000Z", fresh: true } };
  eq(buildDisplay(nextDay, Date.parse("2026-12-14T05:09:55.000Z")).text, "Tibo: 暂无计划 (上次 2d 前)");
});

test("hasActiveSchedule 与 pickPrimaryAnnouncement: scheduledFor 为 null 时不被旧 scheduled.event 遮挡", () => {
  const staleScheduled = makePayload({
    scheduled: {
      scheduledFor: null,
      event: makeEvent({ id: "OLD-SEPT", title: { zh: "9月旧储备额度" }, announcedAt: "2026-09-22T18:23:37.000Z" }),
    },
    latest_update: makeEvent({ id: "DEC-03", title: { zh: "12月最新动态" }, announcedAt: "2026-12-03T07:47:17.000Z" }),
  });
  eq(hasActiveSchedule(staleScheduled), false);
  eq(pickPrimaryAnnouncement(staleScheduled)?.id, "DEC-03");
  eq(currentAnnouncementId(staleScheduled), "DEC-03");

  const active = makePayload({
    scheduled: {
      scheduledFor: "2026-12-09T08:00:00.000Z",
      event: makeEvent({ id: "PLAN-1", announcedAt: "2026-12-08T01:00:00.000Z" }),
    },
    latest_update: makeEvent({ id: "PLAN-1", announcedAt: "2026-12-08T01:00:00.000Z" }),
  });
  eq(hasActiveSchedule(active), true);
  eq(pickPrimaryAnnouncement(active)?.id, "PLAN-1");

  const activeWithNewerUpdate = makePayload({
    scheduled: {
      scheduledFor: "2026-12-09T08:00:00.000Z",
      event: makeEvent({ id: "PLAN-1", announcedAt: "2026-12-08T01:00:00.000Z" }),
    },
    latest_update: makeEvent({ id: "PLAN-2", announcedAt: "2026-12-08T05:00:00.000Z" }),
  });
  eq(pickPrimaryAnnouncement(activeWithNewerUpdate)?.id, "PLAN-2");
});

test("buildPanelLines: 真实结构下展示最新动态、发布时间、节奏统计与清理后的近期动态", () => {
  const now = Date.parse("2026-12-08T08:07:33.000Z");
  const payload: StatusPayload = {
    latest_update: {
      id: "2128395632465576043",
      announcedAt: "2026-12-03T07:47:17.000Z",
      sourceUrl: "https://x.com/thsottiaux/status/2128395632465576043",
      title: { zh: "Codex 用量重置记录" },
      summary: { zh: '原帖摘录：“My dot just confirmed that the reset is done”' },
    },
    latest_confirmed_reset: {
      id: "2103911959544610829",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { zh: "重置已全部推送" },
    },
    scheduled: {
      scheduledFor: null,
      event: {
        id: "2102463847714247142",
        announcedAt: "2026-09-22T18:23:37.000Z",
        sourceUrl: "https://x.com/thsottiaux/status/2102463847714247142",
        title: { zh: "正在向 Plus、Pro 和 Business 账户加载储备重置额度" },
        summary: { zh: "旧摘要不应出现" },
      },
    },
    statistics: { total: 76, average: 5.8954 },
    meta: {
      checked_at: "2026-12-08T08:00:26.338Z",
      fresh: true,
      x_source: {
        cloud_radar: {
          verifiedUnreviewedPosts: [
            {
              id: "1",
              excerpt: "My dot just confirmed that the reset is done &mdash; Tibo (@thsottiaux) December 3, 2026",
            },
            {
              id: "2",
              excerpt: "Took a while longer to propagate, but all done. &mdash; Tibo (@thsottiaux) December 2, 2026",
            },
            {
              id: "3",
              excerpt: "Banked reset is online &mdash; Tibo (@thsottiaux) November 26, 2026",
            },
          ],
        },
      },
    },
  };

  const lines = buildPanelLines(payload, false, now);
  const joined = lines.join("\n");
  ok(!joined.includes("储备重置额度"), "不应展示 9 月旧推文");
  ok(!joined.includes("2102463847714247142"), "不应展示旧链接");
  ok(!joined.includes("&mdash;"), "HTML 实体应已解码/剥离");
  ok(lines.some((l) => l.includes("· 公告: 12/03 15:47 (5天前) · Codex 用量重置记录")));
  ok(lines.some((l) => l.includes("· 节奏: 上次重置 12/03 15:47 (5天前) · 均隔 5.9天, 共 76 次")));
  ok(lines.some((l) => l.includes("· 近期[12/03]: My dot just confirmed that the reset is done")));
  ok(lines.some((l) => l.includes("· 近期[11/26]: Banked reset is online")));
});

/* ==================== 扩展集成测试(模拟 ExtensionAPI) ==================== */

interface MockCtx {
  model: unknown;
  ui: {
    setStatus: (key: string, value: string | undefined) => void;
    notify: (msg: string, level?: string) => void;
    select: (title: string, items: string[]) => Promise<string | undefined>;
  };
}

function createMockPi() {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => unknown>> = {};
  const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  return {
    pi: {
      on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
        (handlers[name] ??= []).push(fn);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands[name] = def;
      },
    } as never,
    handlers,
    commands,
  };
}

function createMockCtx(model: unknown, selectSequence: string[] = []) {
  const statuses: Array<[string, string | undefined]> = [];
  const notifications: string[] = [];
  let selectIndex = 0;
  const ctx: MockCtx = {
    model,
    ui: {
      setStatus(key, value) {
        statuses.push([key, value]);
      },
      notify(msg) {
        notifications.push(msg);
      },
      async select() {
        return selectSequence[selectIndex++] ?? "[关闭]";
      },
    },
  };
  return { ctx, statuses, notifications };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stubFetch(payloads: StatusPayload[]) {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    const payload = payloads[Math.min(calls, payloads.length - 1)];
    calls += 1;
    return { ok: true, status: 200, json: async () => payload } as Response;
  }) as typeof fetch;
  return {
    get calls() {
      return calls;
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}

function stubFetchFailure() {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as typeof fetch;
  return {
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** 生成相对当前时间的计划, 倒计时稳定落在 3h30m */
function payloadIn30m30s(): StatusPayload {
  const scheduledFor = new Date(Date.now() + 3 * 3_600_000 + 30 * 60_000 + 30_000).toISOString();
  const event = makeEvent({ announcedAt: new Date().toISOString() });
  return {
    latest_update: event,
    scheduled: { event, scheduledFor },
    meta: { checked_at: new Date().toISOString(), fresh: true },
  };
}

function withTempCache(fn: (cachePath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pcrt-int-"));
  const cachePath = join(dir, "cache.json");
  const previous = process.env.PI_CODEX_RESET_TRACKER_CACHE;
  process.env.PI_CODEX_RESET_TRACKER_CACHE = cachePath;
  return fn(cachePath).finally(() => {
    if (previous === undefined) delete process.env.PI_CODEX_RESET_TRACKER_CACHE;
    else process.env.PI_CODEX_RESET_TRACKER_CACHE = previous;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("集成: 启动即拉取并渲染状态栏, 首次不通知", async () => {
  await withTempCache(async () => {
    const fetchStub = stubFetch([payloadIn30m30s()]);
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses, notifications } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      const last = statuses.at(-1);
      eq(last?.[0], STATUS_KEY);
      match(last?.[1] ?? "", /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\)$/);
      eq(notifications.length, 0);
      eq(fetchStub.calls, 1);
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 非 GPT 订阅模型启动不拉取且不显示, 切回后触发拉取并恢复", async () => {
  await withTempCache(async () => {
    const fetchStub = stubFetch([payloadIn30m30s()]);
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses } = createMockCtx({ provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      eq(fetchStub.calls, 0, "非 GPT 订阅模型启动不应发起网络请求");
      eq(statuses.at(-1)?.[0], STATUS_KEY);
      eq(statuses.at(-1)?.[1], undefined, "非 GPT 订阅模型应清除状态栏");

      ctx.model = CODEX_MODEL;
      await mock.handlers["model_select"][0]({ model: CODEX_MODEL }, ctx);
      eq(fetchStub.calls, 1, "切回 GPT 订阅模型应触发拉取");
      match(statuses.at(-1)?.[1] ?? "", /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\)$/, "切回 GPT 订阅模型应恢复状态栏");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 多实例共享缓存不重复请求, 新公告只通知一次", async () => {
  await withTempCache(async (cachePath) => {
    const first = payloadIn30m30s();
    const second = payloadIn30m30s();
    second.latest_update = makeEvent({ id: "EVT-NEW", announcedAt: new Date().toISOString() });
    second.scheduled = { event: second.latest_update, scheduledFor: second.scheduled?.scheduledFor };
    const fetchStub = stubFetch([first, second]);
    try {
      const mockA = createMockPi();
      extension(mockA.pi);
      const a = createMockCtx(CODEX_MODEL);
      await mockA.handlers["session_start"][0](undefined, a.ctx);
      await delay(50);

      const mockB = createMockPi();
      extension(mockB.pi);
      const b = createMockCtx(CODEX_MODEL);
      await mockB.handlers["session_start"][0](undefined, b.ctx);
      await delay(50);
      eq(fetchStub.calls, 1, "实例 B 应命中共享缓存, 不再发请求");
      eq(b.statuses.at(-1)?.[0], STATUS_KEY);

      const mockC = createMockPi();
      extension(mockC.pi);
      const c = createMockCtx(CODEX_MODEL, ["[立即刷新]", "[关闭]"]);
      await mockC.handlers["session_start"][0](undefined, c.ctx);
      await delay(50);
      await mockC.commands["codex-reset-tracker"].handler("", c.ctx);
      eq(fetchStub.calls, 2, "命令中立即刷新应强制拉取");
      ok(c.notifications.some((msg) => msg.includes("Tibo 新公告")), "新公告应触发一次通知");
      eq(readCache(cachePath)?.lastNotifiedId, "EVT-NEW", "通知基线应更新");

      const mockD = createMockPi();
      extension(mockD.pi);
      const d = createMockCtx(CODEX_MODEL, ["[立即刷新]", "[关闭]"]);
      await mockD.handlers["session_start"][0](undefined, d.ctx);
      await delay(50);
      await mockD.commands["codex-reset-tracker"].handler("", d.ctx);
      eq(d.notifications.filter((msg) => msg.includes("Tibo 新公告")).length, 0, "同一公告不重复通知");

      for (const mock of [mockA, mockB, mockC, mockD]) {
        await mock.handlers["session_shutdown"][0](undefined, a.ctx);
      }
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 拉取失败保留旧数据并标记离线", async () => {
  await withTempCache(async (cachePath) => {
    const payload = payloadIn30m30s();
    writeCache(cachePath, { fetchedAt: Date.now() - 10 * 60_000, payload, lastNotifiedId: currentAnnouncementId(payload) });
    const failStub = stubFetchFailure();
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      const last = statuses.at(-1);
      eq(last?.[0], STATUS_KEY);
      match(last?.[1] ?? "", /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\) !离线$/);
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      failStub.restore();
    }
  });
});

test("集成: 拉取失败且无缓存显示获取失败", async () => {
  await withTempCache(async () => {
    const failStub = stubFetchFailure();
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, statuses } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      eq(statuses.at(-1)?.[1], "Tibo: 获取失败");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      failStub.restore();
    }
  });
});

test("集成: scheduledFor 为 null 带旧 event 时, 新公告通知标题取 latest_update", async () => {
  await withTempCache(async (cachePath) => {
    const first = payloadIn30m30s();
    writeCache(cachePath, { fetchedAt: Date.now() - 10 * 60_000, payload: first, lastNotifiedId: "EVT-1" });
    const next: StatusPayload = {
      latest_update: makeEvent({ id: "EVT-NEW-2", title: { zh: "12月新通知标题" }, announcedAt: new Date().toISOString() }),
      scheduled: {
        scheduledFor: null,
        event: makeEvent({ id: "OLD-EVENT", title: { zh: "9月旧标题不应播报" }, announcedAt: "2026-09-22T00:00:00.000Z" }),
      },
      meta: { checked_at: new Date().toISOString(), fresh: true },
    };
    const fetchStub = stubFetch([next]);
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const { ctx, notifications } = createMockCtx(CODEX_MODEL);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      ok(notifications.some((m) => m.includes("12月新通知标题")), "通知应取 latest_update 标题");
      ok(!notifications.some((m) => m.includes("9月旧标题")), "通知不应被旧 scheduled.event 遮盖");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      fetchStub.restore();
    }
  });
});

test("集成: 命令面板立即刷新失败时提示 warning 而非成功, 非 Codex 直接打开面板也会拉取", async () => {
  await withTempCache(async () => {
    const first = payloadIn30m30s();
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return { ok: true, status: 200, json: async () => first } as Response;
      throw new Error("network down");
    }) as typeof fetch;
    try {
      const mock = createMockPi();
      extension(mock.pi);
      const nonCodex = { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
      const { ctx, notifications } = createMockCtx(nonCodex, ["[立即刷新]", "[关闭]"]);
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      eq(calls, 0);
      await mock.commands["codex-reset-tracker"].handler("", ctx);
      eq(calls, 2, "打开面板应自动拉取一次, 点立即刷新再拉取一次");
      ok(notifications.some((m) => m.includes("刷新失败")), "刷新失败应提示失败信息");
      ok(!notifications.some((m) => m === "已刷新重置动态"), "失败时不应提示成功");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test("集成: 写缓存失败时不误标离线", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pcrt-lock-"));
  const badCachePath = join(dir, "occupied");
  mkdirSync(badCachePath, { recursive: true });
  const previous = process.env.PI_CODEX_RESET_TRACKER_CACHE;
  process.env.PI_CODEX_RESET_TRACKER_CACHE = badCachePath;
  const fetchStub = stubFetch([payloadIn30m30s()]);
  try {
    const mock = createMockPi();
    extension(mock.pi);
    const { ctx, statuses } = createMockCtx(CODEX_MODEL);
    await mock.handlers["session_start"][0](undefined, ctx);
    await delay(50);
    const lastText = statuses.at(-1)?.[1] ?? "";
    match(lastText, /^Tibo ↻ \d{2}\/\d{2} \d{2}:\d{2} 前 \(3h30m\)$/);
    ok(!lastText.includes("!离线"), "写缓存失败不应误判为网络离线");
    await mock.handlers["session_shutdown"][0](undefined, ctx);
  } finally {
    fetchStub.restore();
    if (previous === undefined) delete process.env.PI_CODEX_RESET_TRACKER_CACHE;
    else process.env.PI_CODEX_RESET_TRACKER_CACHE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ==================== 自定义 TUI 面板测试 ==================== */

const PLAIN_THEME: PanelThemeLike = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function approxTermWidth(line: string): number {
  const plain = line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide =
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
        (cp >= 0x20000 && cp <= 0x3fffd));
    w += isWide ? 2 : 1;
  }
  return w;
}

test("自定义面板: 分区排版、完整摘要折行与宽度约束 (88 与 48 列)", () => {
  const now = Date.parse("2026-12-08T08:15:00.000Z");
  const longSummary =
    "这是一段超过一百二十个字符的完整重置公告摘要，用来验证自定义 TUI 面板会直接按容器宽度自动折行展示全文，而不再被截断成一百二十字省略号，同时包含英文单词 propagation 和末尾校验标记 END_MARKER。";
  const payload: StatusPayload = {
    latest_update: {
      id: "2128395632465576043",
      announcedAt: "2026-12-03T07:47:17.000Z",
      sourceUrl: "https://x.com/thsottiaux/status/2128395632465576043",
      title: { zh: "Codex 用量重置记录" },
      summary: { zh: longSummary },
    },
    latest_confirmed_reset: {
      id: "2103911959544610829",
      announcedAt: "2026-09-26T18:17:54.000Z",
      summary: { zh: "重置已全部推送" },
    },
    scheduled: { scheduledFor: null, event: makeEvent({ id: "OLD", announcedAt: "2026-09-22T00:00:00.000Z" }) },
    statistics: { total: 76, average: 5.8954 },
    meta: {
      checked_at: "2026-12-08T08:00:26.338Z",
      fresh: true,
      x_source: {
        cloud_radar: {
          verifiedUnreviewedPosts: [
            { id: "1", excerpt: "My dot just confirmed that the reset is done &mdash; Tibo (@thsottiaux) December 3, 2026" },
            { id: "2", excerpt: "Took a while longer to propagate, but all done. &mdash; Tibo (@thsottiaux) December 2, 2026" },
          ],
        },
      },
    },
  };

  const panel = createTrackerPanel(
    { requestRender() {} },
    PLAIN_THEME,
    undefined,
    () => {},
    {
      getPayload: () => payload,
      isOffline: () => false,
      onRefresh: async () => true,
      onOpenUrl: () => true,
      onCopyUrl: () => true,
      now: () => now,
    },
  );

  for (const width of [88, 48]) {
    const lines = panel.render(width);
    const joined = lines.join("\n");
    ok(joined.includes("Codex 重置动态"), `width=${width} 应含标题`);
    ok(joined.includes("END_MARKER"), `width=${width} 应完整展示超长摘要`);
    ok(joined.includes("打开 nextreset.net"), `width=${width} 应包含官网操作项`);
    ok(joined.includes("近期记录"), `width=${width} 应包含近期记录`);
    for (const line of lines) {
      ok(approxTermWidth(line) <= width, `width=${width} 行宽超限 (${approxTermWidth(line)}): ${line}`);
    }
  }
});

test("自定义面板: 键盘快捷键、光标仅在操作区移动、鼠标点击、原位刷新与关闭", async () => {
  let payload: StatusPayload = makePayload({
    scheduled: null,
    latest_update: makeEvent({
      id: "DEC-03",
      announcedAt: "2026-12-03T07:47:17.000Z",
      sourceUrl: "https://x.com/thsottiaux/status/2128395632465576043",
    }),
  });
  let offline = false;
  let renderCount = 0;
  let closed = false;
  let refreshReturn = true;
  const openedUrls: string[] = [];
  const copiedUrls: string[] = [];

  const panel = createTrackerPanel(
    {
      requestRender() {
        renderCount += 1;
      },
    },
    PLAIN_THEME,
    undefined,
    () => {
      closed = true;
    },
    {
      getPayload: () => payload,
      isOffline: () => offline,
      onRefresh: async () => {
        if (!refreshReturn) {
          offline = true;
          return false;
        }
        offline = false;
        payload = makePayload({
          scheduled: null,
          latest_update: makeEvent({
            id: "DEC-09",
            title: { zh: "刷新后最新标题" },
            announcedAt: "2026-12-08T08:10:00.000Z",
            sourceUrl: "https://x.com/thsottiaux/status/999",
          }),
        });
        return true;
      },
      onOpenUrl: (url) => {
        openedUrls.push(url);
        return true;
      },
      onCopyUrl: (url) => {
        copiedUrls.push(url);
        return true;
      },
      now: () => Date.parse("2026-12-08T08:20:00.000Z"),
    },
  );

  // 1. 默认选中第一个操作项 [r] 立即刷新, 信息展示行无选中前缀 ›
  let lines = panel.render(84);
  const selectedLines = lines.filter((l) => l.startsWith("› "));
  eq(selectedLines.length, 1);
  ok(selectedLines[0].includes("[r] 立即刷新"));

  // 2. 下移 5 次回到第一项, 说明光标只在 5 个操作项循环, 绝不选中信息区
  for (let i = 0; i < 5; i++) panel.handleInput("\x1b[B");
  lines = panel.render(84);
  ok(lines.filter((l) => l.startsWith("› "))[0].includes("[r] 立即刷新"));

  // 3. 快捷键 w 打开 nextreset.net
  panel.handleInput("w");
  eq(openedUrls.at(-1), SITE_URL);
  lines = panel.render(84);
  ok(lines.join("\n").includes("已在浏览器打开 nextreset.net"));

  // 4. 快捷键 x 打开 X 原帖, c 复制 X 链接
  panel.handleInput("x");
  eq(openedUrls.at(-1), "https://x.com/thsottiaux/status/2128395632465576043");
  panel.handleInput("c");
  eq(copiedUrls.at(-1), "https://x.com/thsottiaux/status/2128395632465576043");

  // 5. 快捷键 r 异步刷新成功后原位更新面板且未关闭
  panel.handleInput("r");
  await delay(10);
  eq(closed, false);
  lines = panel.render(84);
  ok(lines.join("\n").includes("刷新后最新标题"));
  ok(lines.join("\n").includes("✓ 已刷新"));

  // 6. 刷新失败在面板底栏提示 warning
  refreshReturn = false;
  panel.handleInput("r");
  await delay(10);
  lines = panel.render(84);
  ok(lines.join("\n").includes("⚠ 刷新失败"));

  // 7. 鼠标左键点击 [w] 打开 nextreset.net 所在行
  const siteRow = lines.findIndex((l) => l.includes("[w] 打开 nextreset.net"));
  ok(siteRow >= 0);
  const countBefore = openedUrls.length;
  panel.handleMouse({ type: "click", button: "left", y: siteRow });
  eq(openedUrls.length, countBefore + 1);
  eq(openedUrls.at(-1), SITE_URL);

  // 8. 按 q 关闭
  ok(renderCount > 0);
  panel.handleInput("q");
  eq(closed, true);
});

test("集成: TUI 模式走 ctx.ui.custom 面板, 非 TUI 回退 select", async () => {
  await withTempCache(async () => {
    const fetchStub = stubFetch([payloadIn30m30s()]);
    try {
      const mock = createMockPi();
      extension(mock.pi);
      let customCalled = 0;
      const ctx = {
        hasUI: true,
        mode: "tui",
        model: CODEX_MODEL,
        ui: {
          setStatus() {},
          notify() {},
          async select() {
            throw new Error("TUI 模式下不应回退 select");
          },
          async custom(factory: (tui: unknown, theme: PanelThemeLike, kb: unknown, done: (r: undefined) => void) => unknown) {
            customCalled += 1;
            let resolved = false;
            const comp = factory(
              { requestRender() {} },
              PLAIN_THEME,
              undefined,
              () => {
                resolved = true;
              },
            ) as { render: (w: number) => string[]; handleInput: (d: string) => void };
            const rendered = comp.render(80);
            ok(rendered.some((l) => l.includes("Codex 重置动态")));
            comp.handleInput("\x1b");
            ok(resolved);
          },
        },
      };
      await mock.handlers["session_start"][0](undefined, ctx);
      await delay(50);
      await mock.commands["codex-reset-tracker"].handler("", ctx as never);
      eq(customCalled, 1, "TUI 模式下应调用 ctx.ui.custom");
      await mock.handlers["session_shutdown"][0](undefined, ctx);
    } finally {
      fetchStub.restore();
    }
  });
});
