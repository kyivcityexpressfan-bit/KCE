import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_PANEL_USERNAMES,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  KYIV_CITY_EXPRESS_TRAINS,
  ON_SCHEDULE_VARIANTS,
  evaluateMessage,
  evaluateOnScheduleNotice,
  normalizeTelegramTarget,
  normalizeTrainCode,
  type ChannelConfig,
  type FilterRule,
  type RelayLogEntry,
} from '../src/shared/filterEngine.ts';

interface PersistedState {
  savedAt?: string;
  config: ChannelConfig;
  rules: FilterRule[];
  logs: RelayLogEntry[];
  lastSeenChannelPostIds: Record<string, number>;
  processedPostKeys?: string[];
  botUpdateOffset?: number;
}

interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
}

interface TelegramMessage {
  message_id?: number;
  text?: string;
  caption?: string;
  chat?: { id?: number; type?: string; username?: string; title?: string };
  from?: { id?: number; username?: string };
  forward_from_chat?: { username?: string };
}

interface TelegramCallbackQuery {
  id: string;
  from?: { id?: number; username?: string };
  message?: TelegramMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.resolve(DATA_DIR, 'bridge-state.json');
const CACHE_STATE_FILE = path.resolve(DATA_DIR, 'bridge-state.cache.json');
const PUBLIC_STATUS_FILE = path.resolve(process.cwd(), 'public', 'status.json');
const MAX_LOGS = 120;
const MAX_POST_KEYS = 300;

function resolveWebAppUrl(): string {
  const explicit = process.env.TELEGRAM_WEBAPP_URL?.trim();
  if (explicit) {
    return explicit;
  }
  const fullRepo = process.env.GITHUB_REPOSITORY?.trim();
  const [owner, repo] = fullRepo ? fullRepo.split('/') : ['', ''];
  if (owner && repo) {
    if (repo.toLowerCase() === `${owner.toLowerCase()}.github.io`) {
      return `https://${owner.toLowerCase()}.github.io/`;
    }
    return `https://${owner.toLowerCase()}.github.io/${repo}/`;
  }
  return '';
}

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
const WEBAPP_URL = resolveWebAppUrl();
const ADMIN_CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim() || '';

const RUN_DURATION_MS = Math.max(
  15000,
  Math.min(285000, Number.parseInt(process.env.GITHUB_RUN_DURATION_MS || '255000', 10) || 255000)
);
const CHANNEL_POLL_INTERVAL_MS = 30000;

let stateDirty = false;
let lastScheduleAttemptMs = 0;
let lastPostId: number | null = null;
const dedupeMap = new Map<string, number>();

function readJsonFile(filePath: string): Partial<PersistedState> | null {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<PersistedState>;
    }
  } catch (err) {
    console.error(`Failed to read ${filePath}:`, err);
  }
  return null;
}

function getStateFreshnessScore(parsed: Partial<PersistedState> | null): number {
  if (!parsed) return 0;
  const savedMs = parsed.savedAt ? Date.parse(parsed.savedAt) : 0;
  if (!Number.isNaN(savedMs) && savedMs > 0) return savedMs;
  const latestLogMs =
    Array.isArray(parsed.logs) && parsed.logs[0]?.timestamp
      ? Date.parse(parsed.logs[0].timestamp)
      : 0;
  return Number.isNaN(latestLogMs) ? 0 : latestLogMs;
}

function loadState(): PersistedState {
  const fallback: PersistedState = {
    config: structuredClone(DEFAULT_CONFIG),
    rules: structuredClone(DEFAULT_RULES),
    logs: [],
    lastSeenChannelPostIds: {},
    processedPostKeys: [],
    botUpdateOffset: 0,
  };

  const mainParsed = readJsonFile(STATE_FILE);
  const cacheParsed = readJsonFile(CACHE_STATE_FILE);
  if (!mainParsed && !cacheParsed) return fallback;

  const mainOffset = typeof mainParsed?.botUpdateOffset === 'number' ? mainParsed.botUpdateOffset : 0;
  const cacheOffset = typeof cacheParsed?.botUpdateOffset === 'number' ? cacheParsed.botUpdateOffset : 0;
  const mainScore = getStateFreshnessScore(mainParsed);
  const cacheScore = getStateFreshnessScore(cacheParsed);

  const useCacheAsNewer =
    Boolean(cacheParsed) &&
    (cacheOffset > mainOffset || (cacheOffset === mainOffset && cacheScore >= mainScore));
  const newerParsed = useCacheAsNewer ? cacheParsed! : mainParsed || cacheParsed!;

  const mergedLastSeen: Record<string, number> = { ...(mainParsed?.lastSeenChannelPostIds ?? {}) };
  for (const [ch, id] of Object.entries(cacheParsed?.lastSeenChannelPostIds ?? {})) {
    if (typeof id === 'number' && (!mergedLastSeen[ch] || id > mergedLastSeen[ch])) {
      mergedLastSeen[ch] = id;
    }
  }

  const mergedKeys = Array.from(
    new Set([
      ...(Array.isArray(mainParsed?.processedPostKeys) ? mainParsed.processedPostKeys : []),
      ...(Array.isArray(cacheParsed?.processedPostKeys) ? cacheParsed.processedPostKeys : []),
    ])
  ).slice(-MAX_POST_KEYS);

  const logMap = new Map<string, RelayLogEntry>();
  for (const item of [...(cacheParsed?.logs ?? []), ...(mainParsed?.logs ?? [])]) {
    if (item && typeof item.id === 'string') {
      logMap.set(item.id, item);
    }
  }
  const mergedLogs = Array.from(logMap.values())
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .slice(0, MAX_LOGS);

  return {
    savedAt: newerParsed.savedAt,
    config: {
      ...fallback.config,
      ...(newerParsed.config ?? {}),
      trainFilter: {
        ...fallback.config.trainFilter,
        ...(newerParsed.config?.trainFilter ?? {}),
      },
    },
    rules: (
      Array.isArray(newerParsed.rules) && newerParsed.rules.length > 0
        ? newerParsed.rules
        : fallback.rules
    ).map((rule) => {
      const def = DEFAULT_RULES.find((d) => d.id === rule.id);
      if (
        def &&
        Array.isArray(def.templateVariants) &&
        def.templateVariants.length > 0 &&
        (!Array.isArray(rule.templateVariants) || rule.templateVariants.length === 0)
      ) {
        return {
          ...rule,
          template: def.template,
          templateVariants: [...def.templateVariants],
        };
      }
      return rule;
    }),
    logs: mergedLogs,
    lastSeenChannelPostIds: mergedLastSeen,
    processedPostKeys: mergedKeys,
    botUpdateOffset: Math.max(mainOffset, cacheOffset),
  };
}

const state = loadState();

function saveStateFiles(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  state.savedAt = new Date().toISOString();
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  fs.writeFileSync(CACHE_STATE_FILE, serialized, 'utf8');

  if (!stateDirty) return;

  fs.writeFileSync(STATE_FILE, serialized, 'utf8');

  const publicDir = path.dirname(PUBLIC_STATUS_FILE);
  if (!fs.existsSync(publicDir)) {
    fs.mkdirSync(publicDir, { recursive: true });
  }
  const sanitizedStatus = {
    updatedAt: state.savedAt,
    engine: 'github-actions',
    config: state.config,
    rules: state.rules,
    logs: state.logs.slice(0, 30),
    lastSeenChannelPostIds: state.lastSeenChannelPostIds,
  };
  fs.writeFileSync(PUBLIC_STATUS_FILE, `${JSON.stringify(sanitizedStatus, null, 2)}\n`, 'utf8');
  stateDirty = false;
}

function markDirty(): void {
  stateDirty = true;
}

function normalizeUsername(raw?: string | null): string | null {
  if (!raw) return null;
  const clean = raw.trim().replace(/^@/, '').toLowerCase();
  return clean || null;
}

function isAuthorizedAdmin(username?: string | null, userId?: number): boolean {
  const clean = normalizeUsername(username);
  if (!clean || !ALLOWED_PANEL_USERNAMES.includes(clean)) {
    return false;
  }
  if (ADMIN_CHAT_ID && userId !== undefined && String(userId) !== ADMIN_CHAT_ID) {
    return false;
  }
  return true;
}

async function callBotApi<T = unknown>(
  method: string,
  payload?: Record<string, unknown>,
  timeoutMs = 20000
): Promise<{ ok?: boolean; result?: T; error_code?: number; description?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: payload ? 'POST' : 'GET',
      headers: payload ? { 'Content-Type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as {
        ok?: boolean;
        result?: T;
        error_code?: number;
        description?: string;
      };
    } catch {
      return {
        ok: false,
        error_code: res.status,
        description: `Invalid JSON from Telegram API (HTTP ${res.status})`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      description: err instanceof Error ? err.message : 'Telegram network timeout',
    };
  }
}

async function sendToChannel(text: string): Promise<{ status: 'sent' | 'error'; error?: string }> {
  const chatId = normalizeTelegramTarget(state.config.targetChannel);
  if (!chatId) {
    return { status: 'error', error: 'Цільовий канал не задано' };
  }
  try {
    const res = await callBotApi('sendMessage', {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    });
    if (!res.ok) {
      return { status: 'error', error: res.description || 'Помилка Telegram Bot API' };
    }
    return { status: 'sent' };
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : 'Мережева помилка' };
  }
}

function appendLog(entry: RelayLogEntry): void {
  state.logs = [entry, ...state.logs].slice(0, MAX_LOGS);
  markDirty();
}

function hasProcessedPostKey(postKey: string): boolean {
  return Boolean(state.processedPostKeys?.includes(postKey));
}

function recordProcessedPostKey(postKey: string): void {
  const existing = state.processedPostKeys ?? [];
  if (!existing.includes(postKey)) {
    state.processedPostKeys = [...existing, postKey].slice(-MAX_POST_KEYS);
    markDirty();
  }
}

function isDuplicateOutput(outputText: string, stoppageAction?: string): boolean {
  const windowMinutes = Math.max(5, state.config.deduplicateMinutes || 5);
  const now = Date.now();
  const windowMs = windowMinutes * 60 * 1000;

  if (stoppageAction === 'start' && state.config.stoppageStartedAt) {
    const startMs = Date.parse(state.config.stoppageStartedAt);
    if (!Number.isNaN(startMs) && now - startMs <= 60 * 60 * 1000) {
      return true;
    }
  }

  for (const [k, ts] of dedupeMap.entries()) {
    if (now - ts > windowMs) dedupeMap.delete(k);
  }
  const prev = dedupeMap.get(outputText);
  if (prev && now - prev <= windowMs) return true;

  for (const log of state.logs) {
    if (log.deliveryStatus === 'sent' && log.outputText === outputText) {
      const ts = Date.parse(log.timestamp);
      if (!Number.isNaN(ts) && now - ts <= windowMs) return true;
    }
  }
  return false;
}

async function fetchChannelPostsFromWeb(
  username: string
): Promise<{ id: number; datetime: string | null; text: string }[]> {
  const res = await fetch(`https://t.me/s/${encodeURIComponent(username)}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; KyivCityExpressRelay/1.0)',
      'Accept-Language': 'uk,en;q=0.8',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`t.me/s/${username} HTTP ${res.status}`);
  }
  const html = await res.text();
  const posts: { id: number; datetime: string | null; text: string }[] = [];
  const lower = username.toLowerCase();

  for (const chunk of html.split('data-post="').slice(1)) {
    const idMatch = chunk.match(/^([a-zA-Z0-9_]+)\/(\d+)"/);
    if (!idMatch || idMatch[1].toLowerCase() !== lower) continue;
    const id = Number.parseInt(idMatch[2], 10);
    if (Number.isNaN(id)) continue;
    const textMatch = chunk.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const timeMatch = chunk.match(/<time[^>]*datetime="([^"]+)"/);
    const text = textMatch ? decodeTelegramHtml(textMatch[1]) : '';
    if (!text) continue;
    posts.push({ id, datetime: timeMatch?.[1] || null, text });
  }
  return posts.sort((a, b) => a.id - b.id);
}

async function isAlreadyPublishedInTarget(outputText: string, windowMinutes = 10): Promise<boolean> {
  const targetUser = extractPublicChannelUsername(state.config.targetChannel);
  if (!targetUser) return false;
  try {
    const posts = await fetchChannelPostsFromWeb(targetUser);
    const cutoffMs = Date.now() - Math.max(5, windowMinutes) * 60 * 1000;
    const normTarget = outputText.replace(/\s+/g, ' ').trim();
    return posts.some((p) => {
      if (p.datetime) {
        const ts = Date.parse(p.datetime);
        if (!Number.isNaN(ts) && ts < cutoffMs) return false;
      }
      return p.text.replace(/\s+/g, ' ').trim() === normTarget;
    });
  } catch {
    return false;
  }
}

async function processIncomingMessage(params: {
  text: string;
  sourceLabel: string;
  transport: RelayLogEntry['transport'];
  deliver: boolean;
  eventTimestampIso?: string;
}): Promise<RelayLogEntry> {
  const evaluation = evaluateMessage(params.text, state.config, state.rules);
  const eventIso =
    params.eventTimestampIso && !Number.isNaN(Date.parse(params.eventTimestampIso))
      ? params.eventTimestampIso
      : new Date().toISOString();

  if (evaluation.action === 'forward' && evaluation.outputText) {
    const isAutoRelay = params.transport === 'channel_web' || params.transport === 'mtproto';
    const dupLocal = isDuplicateOutput(
      evaluation.outputText,
      isAutoRelay ? evaluation.stoppageAction : undefined
    );
    const dupTarget =
      !dupLocal &&
      params.deliver &&
      isAutoRelay &&
      (await isAlreadyPublishedInTarget(evaluation.outputText, Math.max(10, state.config.deduplicateMinutes)));

    if (dupLocal || dupTarget) {
      const entry: RelayLogEntry = {
        id: crypto.randomUUID(),
        timestamp: eventIso,
        sourceChat: params.sourceLabel,
        targetChannel: state.config.targetChannel,
        inputText: params.text,
        outputText: null,
        action: 'filtered_out',
        deliveryStatus: 'filtered',
        matchedRuleName: evaluation.matchedRuleName,
        extractedTrain: evaluation.extractedTrain,
        extractedMinutes: evaluation.extractedMinutes,
        reason: dupTarget
          ? 'Вже опубліковано в цільовому каналі (дублікат пропущено)'
          : `Дублікат сповіщення за останні ${Math.max(5, state.config.deduplicateMinutes)} хв`,
        transport: params.transport,
      };
      appendLog(entry);
      return entry;
    }

    if (evaluation.stoppageAction === 'start') {
      state.config.stoppageStartedAt = eventIso;
      state.config.lastDelayOrStoppageAt = eventIso;
      markDirty();
    } else if (evaluation.stoppageAction === 'resume') {
      state.config.stoppageStartedAt = null;
      state.config.lastDelayOrStoppageAt = eventIso;
      markDirty();
    } else if (evaluation.extractedTrain !== null) {
      const curMs = state.config.lastDelayOrStoppageAt ? Date.parse(state.config.lastDelayOrStoppageAt) : 0;
      const evMs = Date.parse(eventIso);
      if (!Number.isNaN(evMs) && (Number.isNaN(curMs) || evMs > curMs)) {
        state.config.lastDelayOrStoppageAt = eventIso;
        markDirty();
      }
    }

    let deliveryStatus: RelayLogEntry['deliveryStatus'] = 'simulated';
    let deliveryError: string | undefined;

    if (params.deliver) {
      if (!state.config.relayEnabled) {
        deliveryStatus = 'filtered';
        deliveryError = 'Трансляцію призупинено';
      } else {
        const res = await sendToChannel(evaluation.outputText);
        deliveryStatus = res.status;
        deliveryError = res.error;
        if (res.status === 'sent') {
          dedupeMap.set(evaluation.outputText, Date.now());
        }
      }
    }

    const entry: RelayLogEntry = {
      id: crypto.randomUUID(),
      timestamp: eventIso,
      sourceChat: params.sourceLabel,
      targetChannel: state.config.targetChannel,
      inputText: params.text,
      outputText: evaluation.outputText,
      action: 'forward',
      deliveryStatus,
      deliveryError,
      matchedRuleName: evaluation.matchedRuleName,
      extractedTrain: evaluation.extractedTrain,
      extractedMinutes: evaluation.extractedMinutes,
      reason: evaluation.reason,
      transport: params.transport,
    };
    appendLog(entry);
    return entry;
  }

  const entry: RelayLogEntry = {
    id: crypto.randomUUID(),
    timestamp: eventIso,
    sourceChat: params.sourceLabel,
    targetChannel: state.config.targetChannel,
    inputText: params.text,
    outputText: null,
    action: 'filtered_out',
    deliveryStatus: 'filtered',
    matchedRuleName: evaluation.matchedRuleName,
    extractedTrain: evaluation.extractedTrain,
    extractedMinutes: evaluation.extractedMinutes,
    reason: evaluation.reason,
    transport: params.transport,
  };
  appendLog(entry);
  return entry;
}

function decodeTelegramHtml(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .trim();
}

function extractPublicChannelUsername(sourceChat: string): string | null {
  const normalized = normalizeTelegramTarget(sourceChat);
  if (!normalized || normalized === 'me' || normalized === '@any' || /^-?\d+$/.test(normalized)) {
    return null;
  }
  const m = normalized.match(/^@([a-zA-Z0-9_]{3,})$/);
  return m ? m[1] : null;
}

async function pollPublicChannelWeb(): Promise<void> {
  const username = extractPublicChannelUsername(state.config.sourceChat);
  if (!username) return;

  try {
    const posts = await fetchChannelPostsFromWeb(username);
    const lower = username.toLowerCase();
    if (posts.length === 0) return;

    const maxId = posts[posts.length - 1].id;
    const prevLastSeen = state.lastSeenChannelPostIds[lower];
    lastPostId = prevLastSeen ?? maxId;

    if (typeof prevLastSeen !== 'number') {
      state.lastSeenChannelPostIds[lower] = maxId;
      lastPostId = maxId;
      for (const p of posts) {
        if (!p.datetime) continue;
        const ev = evaluateMessage(p.text, state.config, state.rules);
        if (
          ev.action === 'forward' &&
          (ev.extractedTrain !== null ||
            ev.stoppageAction === 'start' ||
            ev.stoppageAction === 'resume')
        ) {
          const curMs = state.config.lastDelayOrStoppageAt
            ? Date.parse(state.config.lastDelayOrStoppageAt)
            : 0;
          const postMs = Date.parse(p.datetime);
          if (!Number.isNaN(postMs) && (Number.isNaN(curMs) || postMs > curMs)) {
            state.config.lastDelayOrStoppageAt = new Date(postMs).toISOString();
          }
        }
      }
      markDirty();
      console.log(`Initialized @${username} tracking at #${maxId}`);
      return;
    }

    const newPosts = posts.filter((p) => p.id > prevLastSeen);
    for (const post of newPosts) {
      const postKey = `${lower}#${post.id}`;
      if (hasProcessedPostKey(postKey)) {
        state.lastSeenChannelPostIds[lower] = Math.max(state.lastSeenChannelPostIds[lower] || 0, post.id);
        continue;
      }
      console.log(`Processing @${username} #${post.id}`);
      await processIncomingMessage({
        text: post.text,
        sourceLabel: `@${username} (#${post.id})`,
        transport: 'channel_web',
        deliver: true,
        eventTimestampIso: post.datetime ?? undefined,
      });
      recordProcessedPostKey(postKey);
      state.lastSeenChannelPostIds[lower] = post.id;
      lastPostId = post.id;
      markDirty();
    }
  } catch (err) {
    console.error('Channel poll error:', err instanceof Error ? err.message : err);
  }
}

async function checkOnScheduleNotice(): Promise<void> {
  const nowMs = Date.now();
  const evalRes = evaluateOnScheduleNotice(state.config, nowMs);
  if (!evalRes.shouldSend) return;
  if (nowMs - lastScheduleAttemptMs < 15 * 60 * 1000) return;

  const windowMinutes = (state.config.onScheduleIntervalHours || 5) * 60;
  for (const variant of ON_SCHEDULE_VARIANTS) {
    if (await isAlreadyPublishedInTarget(variant, windowMinutes)) {
      state.config.lastOnScheduleSentAt = new Date(nowMs).toISOString();
      markDirty();
      return;
    }
  }

  const messageText = evalRes.text;
  lastScheduleAttemptMs = nowMs;
  const result = await sendToChannel(messageText);
  const nowIso = new Date(nowMs).toISOString();

  if (result.status === 'sent') {
    state.config.lastOnScheduleSentAt = nowIso;
    markDirty();
  }

  appendLog({
    id: crypto.randomUUID(),
    timestamp: nowIso,
    sourceChat: 'Таймер графіка (5 год без затримок)',
    targetChannel: state.config.targetChannel,
    inputText: `Відсутні затримки протягом ${state.config.onScheduleIntervalHours} год`,
    outputText: messageText,
    action: 'forward',
    deliveryStatus: result.status,
    deliveryError: result.error,
    matchedRuleName: 'Кільцева за розкладом (автозвіт)',
    extractedTrain: null,
    extractedMinutes: null,
    reason: `Немає затримок ${Math.floor(evalRes.quietMinutes / 60)} год ${evalRes.quietMinutes % 60} хв`,
    transport: 'scheduler',
  });
}

let cachedWebAppLive = false;

async function checkWebAppUrlLive(): Promise<boolean> {
  if (!WEBAPP_URL || !WEBAPP_URL.startsWith('https://')) return false;
  if (WEBAPP_URL.includes('ais-dev-') || WEBAPP_URL.includes('ais-pre-')) return false;
  try {
    const res = await fetch(WEBAPP_URL, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') || '';
      if (
        location.includes('accounts.google.com') ||
        location.includes('__cookie_check') ||
        location.includes('aistudio.google.com')
      ) {
        cachedWebAppLive = false;
        return false;
      }
      const nextUrl = new URL(location, WEBAPP_URL);
      if (nextUrl.origin === new URL(WEBAPP_URL).origin) {
        const res2 = await fetch(nextUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(4000),
        });
        cachedWebAppLive = res2.status === 200;
        return cachedWebAppLive;
      }
      cachedWebAppLive = false;
      return false;
    }
    cachedWebAppLive = res.status === 200;
    return cachedWebAppLive;
  } catch {
    cachedWebAppLive = false;
    return false;
  }
}

function buildBotReplyKeyboard() {
  return {
    keyboard: [
      [{ text: '📊 Панель' }, { text: '🔎 Перевірити' }, { text: '📋 Події' }],
      [{ text: '🚨 Загроза' }, { text: '✅ Поїхала' }, { text: '⚡ Затримка' }],
      [{ text: '🚆 Рейси' }, { text: '⚙️ Правила' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}

function buildBotMenuKeyboard(): { inline_keyboard: TelegramInlineButton[][] } {
  const rows: TelegramInlineButton[][] = [
    [
      { text: '🚨 Загроза (Евакуація)', callback_data: 'kce_stop_send' },
      { text: '✅ Поїхала (Прогноз)', callback_data: 'kce_resume_send' },
    ],
    [
      {
        text: state.config.relayEnabled ? '⏸ Пауза трансляції' : '▶️ Увімкнути трансляцію',
        callback_data: 'kce_toggle_relay',
      },
      { text: '🔎 Перевірити канал', callback_data: 'kce_poll_now' },
    ],
    [
      { text: '⚡ Швидка затримка', callback_data: 'kce_quick_delay:Б' },
      { text: '🚆 Фільтр рейсів', callback_data: 'kce_trains_menu' },
    ],
    [
      { text: '⚙️ Правила фільтра', callback_data: 'kce_rules_menu' },
      { text: '📋 Останні події', callback_data: 'kce_logs' },
    ],
    [
      {
        text: state.config.onScheduleEnabled ? '⏰ Автозвіт 5 год: Увімк' : '⏰ Автозвіт 5 год: Вимк',
        callback_data: 'kce_toggle_schedule',
      },
      { text: '🔄 Скинути таймер', callback_data: 'kce_stop_clear' },
    ],
    [{ text: '🔄 Оновити панель', callback_data: 'kce_menu' }],
  ];
  if (cachedWebAppLive && WEBAPP_URL) {
    rows.push([{ text: '📱 Веб-панель (Mini App)', web_app: { url: WEBAPP_URL } }]);
  }
  return { inline_keyboard: rows };
}

function formatBotStatusText(): string {
  const target = normalizeTelegramTarget(state.config.targetChannel) || '@kyivcityexpress';
  const source = normalizeTelegramTarget(state.config.sourceChat) || '@kyiv_city_express';
  const trainMode =
    state.config.trainFilter.mode === 'all'
      ? `Усі рейси (${state.config.trainFilter.allowedDirections.join(', ')})`
      : state.config.trainFilter.mode === 'whitelist'
        ? `Лише обрані (${state.config.trainFilter.allowedTrains.join(', ') || 'порожньо'})`
        : `Виключені (${state.config.trainFilter.excludedTrains.join(', ') || 'порожньо'})`;

  let timerLine = 'Таймер зупинки: не активний';
  if (state.config.stoppageStartedAt) {
    const startMs = Date.parse(state.config.stoppageStartedAt);
    const elapsed = Number.isNaN(startMs) ? 1 : Math.max(1, Math.round((Date.now() - startMs) / 60000));
    const min = Math.max(5, Math.round((elapsed * 0.8) / 5) * 5);
    const max = Math.max(min + 5, Math.round((elapsed * 1.15) / 5) * 5);
    timerLine = `Таймер зупинки: активний (${elapsed} хв · прогноз ${min}-${max} хв)`;
  }

  const scheduleEval = evaluateOnScheduleNotice(state.config);
  const scheduleLine = !state.config.onScheduleEnabled
    ? 'Автозвіт за розкладом: вимкнено'
    : !scheduleEval.inActiveWindow
      ? `Автозвіт за розкладом: нічна пауза (${String(state.config.onScheduleStartHour).padStart(2, '0')}:00–${String(state.config.onScheduleEndHour).padStart(2, '0')}:00 Київ)`
      : `Автозвіт «Кільцева за розкладом✅️»: через ${Math.floor(scheduleEval.remainingMinutes / 60)} год ${scheduleEval.remainingMinutes % 60} хв без затримок`;

  return [
    '🚆 Панель керування Kyiv City Express (GitHub Engine)',
    `Маршрут: ${source} → ${target}`,
    `Трансляція: ${state.config.relayEnabled ? '🟢 активна' : '⏸ призупинена'}`,
    `Моніторинг каналу: кожні 30 с (останній пост #${lastPostId ?? '—'})`,
    `Фільтр рейсів: ${trainMode}`,
    timerLine,
    scheduleLine,
  ].join('\n');
}

function formatBotLogsText(): string {
  const recent = state.logs.slice(0, 6);
  if (recent.length === 0) return '📋 Журнал подій порожній.';
  const lines = ['📋 Останні події (до 6):', ''];
  for (const item of recent) {
    const t = new Date(item.timestamp).toLocaleTimeString('uk-UA', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Kyiv',
    });
    const icon = item.deliveryStatus === 'sent' ? '✅' : item.deliveryStatus === 'error' ? '⚠️' : '🚫';
    const summary = (item.outputText || item.reason || item.inputText).replace(/\n+/g, ' ').slice(0, 75);
    lines.push(`${icon} ${t} · ${item.extractedTrain || '—'} — ${summary}`);
  }
  return lines.join('\n');
}

function formatRulesMenuText(): string {
  const sorted = [...state.rules].sort((a, b) => a.priority - b.priority);
  return [
    '⚙️ Правила фільтрації (натисніть, щоб увімкнути/вимкнути):',
    '',
    ...sorted.slice(0, 10).map((r) => `${r.enabled ? '✅' : '⏸'} #${r.priority} ${r.name}`),
  ].join('\n');
}

function buildRulesMenuKeyboard(): { inline_keyboard: TelegramInlineButton[][] } {
  const sorted = [...state.rules].sort((a, b) => a.priority - b.priority).slice(0, 10);
  const rows: TelegramInlineButton[][] = sorted.map((r) => [
    { text: `${r.enabled ? '✅' : '⏸'} ${r.name}`, callback_data: `kce_rule_toggle:${r.id}` },
  ]);
  rows.push([{ text: '⬅️ Назад до панелі', callback_data: 'kce_menu' }]);
  return { inline_keyboard: rows };
}

function buildTrainFilterText(dirPage: 'Б' | 'А'): string {
  const modeLabel =
    state.config.trainFilter.mode === 'all'
      ? 'Усі рейси'
      : state.config.trainFilter.mode === 'whitelist'
        ? 'Лише обрані'
        : 'Виключити обрані';
  const list =
    state.config.trainFilter.mode === 'whitelist'
      ? state.config.trainFilter.allowedTrains
      : state.config.trainFilter.excludedTrains;
  return [
    `🚆 Фільтр рейсів (сторінка ${dirPage})`,
    `Режим: ${modeLabel}`,
    `Напрямки: ${state.config.trainFilter.allowedDirections.join(', ')}`,
    state.config.trainFilter.mode === 'all'
      ? 'Перемикайте режим нижче, щоб обирати конкретні поїзди.'
      : `Список: ${list.length > 0 ? list.join(', ') : 'порожньо'}`,
  ].join('\n');
}

function buildTrainFilterKeyboard(dirPage: 'Б' | 'А'): { inline_keyboard: TelegramInlineButton[][] } {
  const mode = state.config.trainFilter.mode;
  const dirs = state.config.trainFilter.allowedDirections;
  const activeList = new Set(
    (mode === 'blacklist' ? state.config.trainFilter.excludedTrains : state.config.trainFilter.allowedTrains).map(
      normalizeTrainCode
    )
  );
  const rows: TelegramInlineButton[][] = [
    [
      { text: `${mode === 'all' ? '• ' : ''}Усі`, callback_data: 'kce_tf_mode:all' },
      { text: `${mode === 'whitelist' ? '• ' : ''}Лише обрані`, callback_data: 'kce_tf_mode:whitelist' },
      { text: `${mode === 'blacklist' ? '• ' : ''}Виключити`, callback_data: 'kce_tf_mode:blacklist' },
    ],
    [
      { text: `Напрямок Б ${dirs.includes('Б') ? '✅' : '❌'}`, callback_data: 'kce_tf_dir:Б' },
      { text: `Напрямок А ${dirs.includes('А') ? '✅' : '❌'}`, callback_data: 'kce_tf_dir:А' },
    ],
    [
      { text: `${dirPage === 'Б' ? '• ' : ''}Рейси Б01–Б26`, callback_data: 'kce_tf_page:Б' },
      { text: `${dirPage === 'А' ? '• ' : ''}Рейси А01–А26`, callback_data: 'kce_tf_page:А' },
    ],
  ];
  const trains = KYIV_CITY_EXPRESS_TRAINS.filter((t) => t.startsWith(dirPage));
  for (let i = 0; i < trains.length; i += 5) {
    rows.push(
      trains.slice(i, i + 5).map((t) => ({
        text: `${mode !== 'all' && activeList.has(t) ? '✓' : ''}${t}`,
        callback_data: `kce_tf_toggle:${t}:${dirPage}`,
      }))
    );
  }
  rows.push([{ text: '⬅️ Назад до панелі', callback_data: 'kce_menu' }]);
  return { inline_keyboard: rows };
}

function buildQuickDelayTrainsKeyboard(dirPage: 'Б' | 'А'): { inline_keyboard: TelegramInlineButton[][] } {
  const trains = KYIV_CITY_EXPRESS_TRAINS.filter((t) => t.startsWith(dirPage));
  const rows: TelegramInlineButton[][] = [
    [
      { text: `${dirPage === 'Б' ? '• ' : ''}Рейси Б01–Б26`, callback_data: 'kce_quick_delay:Б' },
      { text: `${dirPage === 'А' ? '• ' : ''}Рейси А01–А26`, callback_data: 'kce_quick_delay:А' },
    ],
  ];
  for (let i = 0; i < trains.length; i += 5) {
    rows.push(trains.slice(i, i + 5).map((t) => ({ text: t, callback_data: `kce_qd_train:${t}` })));
  }
  rows.push([{ text: '⬅️ Назад до панелі', callback_data: 'kce_menu' }]);
  return { inline_keyboard: rows };
}

function buildQuickDelayMinutesKeyboard(train: string): { inline_keyboard: TelegramInlineButton[][] } {
  return {
    inline_keyboard: [
      [
        { text: '+5 хв', callback_data: `kce_qd_send:${train}:5` },
        { text: '+10 хв', callback_data: `kce_qd_send:${train}:10` },
        { text: '+15 хв', callback_data: `kce_qd_send:${train}:15` },
      ],
      [
        { text: '+20 хв', callback_data: `kce_qd_send:${train}:20` },
        { text: '+25 хв', callback_data: `kce_qd_send:${train}:25` },
        { text: '+30 хв', callback_data: `kce_qd_send:${train}:30` },
      ],
      [
        { text: '🚆 Інший рейс', callback_data: `kce_quick_delay:${train.startsWith('А') ? 'А' : 'Б'}` },
        { text: '⬅️ Назад до панелі', callback_data: 'kce_menu' },
      ],
    ],
  };
}

async function renderOrEditPanel(
  chatId: number,
  messageId: number | undefined,
  text: string,
  replyMarkup: { inline_keyboard: TelegramInlineButton[][] }
): Promise<void> {
  if (messageId) {
    const edited = await callBotApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      reply_markup: replyMarkup,
      disable_web_page_preview: true,
    });
    if (edited.ok || (edited.description && edited.description.includes('message is not modified'))) {
      return;
    }
  }
  await callBotApi('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: replyMarkup,
    disable_web_page_preview: true,
  });
}

async function handleCallbackQuery(cq: TelegramCallbackQuery): Promise<void> {
  if (!isAuthorizedAdmin(cq.from?.username, cq.from?.id)) {
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: 'Доступ лише для @kdzshnik_1 та @bohdankrasavtsev.',
      show_alert: true,
    });
    return;
  }

  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  const action = cq.data || '';

  if (action === 'kce_menu' || action === 'kce_status') {
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    return;
  }
  if (action === 'kce_toggle_relay') {
    state.config.relayEnabled = !state.config.relayEnabled;
    markDirty();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: state.config.relayEnabled ? 'Трансляцію увімкнено' : 'Трансляцію призупинено',
    });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    return;
  }
  if (action === 'kce_toggle_schedule') {
    state.config.onScheduleEnabled = !state.config.onScheduleEnabled;
    markDirty();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: state.config.onScheduleEnabled ? 'Автозвіт 5 год увімкнено' : 'Автозвіт 5 год вимкнено',
    });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    return;
  }
  if (action === 'kce_poll_now') {
    await pollPublicChannelWeb();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: lastPostId ? `Перевірено · пост #${lastPostId}` : 'Канал перевірено',
    });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    return;
  }
  if (action === 'kce_logs') {
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanel(chatId, messageId, formatBotLogsText(), {
        inline_keyboard: [
          [
            { text: '🔄 Оновити', callback_data: 'kce_logs' },
            { text: '⬅️ Назад до панелі', callback_data: 'kce_menu' },
          ],
        ],
      });
    }
    return;
  }
  if (action === 'kce_rules_menu') {
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatRulesMenuText(), buildRulesMenuKeyboard());
    return;
  }
  if (action.startsWith('kce_rule_toggle:')) {
    const ruleId = action.slice('kce_rule_toggle:'.length);
    const rule = state.rules.find((r) => r.id === ruleId);
    if (rule) {
      rule.enabled = !rule.enabled;
      markDirty();
    }
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: rule ? (rule.enabled ? 'Правило увімкнено' : 'Правило вимкнено') : 'Не знайдено',
    });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatRulesMenuText(), buildRulesMenuKeyboard());
    return;
  }
  if (action === 'kce_trains_menu' || action.startsWith('kce_tf_page:')) {
    const dir: 'Б' | 'А' = action.endsWith(':А') ? 'А' : 'Б';
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) await renderOrEditPanel(chatId, messageId, buildTrainFilterText(dir), buildTrainFilterKeyboard(dir));
    return;
  }
  if (action.startsWith('kce_tf_mode:')) {
    const mode = action.split(':')[1];
    if (mode === 'all' || mode === 'whitelist' || mode === 'blacklist') {
      state.config.trainFilter.mode = mode;
      markDirty();
    }
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Режим фільтра оновлено' });
    if (chatId) await renderOrEditPanel(chatId, messageId, buildTrainFilterText('Б'), buildTrainFilterKeyboard('Б'));
    return;
  }
  if (action.startsWith('kce_tf_dir:')) {
    const dir = action.split(':')[1] as 'Б' | 'А';
    const cur = state.config.trainFilter.allowedDirections;
    const next = cur.includes(dir) ? cur.filter((d) => d !== dir) : [...cur, dir];
    if (next.length === 0) {
      await callBotApi('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'Має бути активний хоча б один напрямок',
        show_alert: true,
      });
      return;
    }
    state.config.trainFilter.allowedDirections = next;
    markDirty();
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) await renderOrEditPanel(chatId, messageId, buildTrainFilterText(dir), buildTrainFilterKeyboard(dir));
    return;
  }
  if (action.startsWith('kce_tf_toggle:')) {
    const [, rawTrain, rawDir] = action.split(':');
    const dir: 'Б' | 'А' = rawDir === 'А' ? 'А' : 'Б';
    const train = normalizeTrainCode(rawTrain || '');
    if (state.config.trainFilter.mode === 'all') state.config.trainFilter.mode = 'whitelist';
    const field = state.config.trainFilter.mode === 'blacklist' ? 'excludedTrains' : 'allowedTrains';
    const set = new Set(state.config.trainFilter[field].map(normalizeTrainCode));
    if (set.has(train)) set.delete(train);
    else if (train) set.add(train);
    state.config.trainFilter[field] = Array.from(set);
    markDirty();
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: `${train} оновлено` });
    if (chatId) await renderOrEditPanel(chatId, messageId, buildTrainFilterText(dir), buildTrainFilterKeyboard(dir));
    return;
  }
  if (action.startsWith('kce_quick_delay:')) {
    const dir: 'Б' | 'А' = action.endsWith(':А') ? 'А' : 'Б';
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanel(
        chatId,
        messageId,
        `⚡ Швидке надсилання затримки (сторінка ${dir})\nОберіть поїзд:`,
        buildQuickDelayTrainsKeyboard(dir)
      );
    }
    return;
  }
  if (action.startsWith('kce_qd_train:')) {
    const train = normalizeTrainCode(action.slice('kce_qd_train:'.length));
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId && train) {
      await renderOrEditPanel(
        chatId,
        messageId,
        `⚡ Оберіть затримку для рейсу ${train}:`,
        buildQuickDelayMinutesKeyboard(train)
      );
    }
    return;
  }
  if (action.startsWith('kce_qd_send:')) {
    const [, rawTrain, rawMin] = action.split(':');
    const train = normalizeTrainCode(rawTrain || '');
    const mins = Number.parseInt(rawMin || '10', 10) || 10;
    const entry = await processIncomingMessage({
      text: `➡️${train} курсує із затримкою ${mins} хв.`,
      sourceLabel: `Швидка панель (${train} +${mins})`,
      transport: 'bot_api',
      deliver: true,
    });
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: entry.deliveryStatus === 'sent' ? 'Надіслано в канал' : 'Не надіслано',
    });
    if (chatId) {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text:
          entry.deliveryStatus === 'sent'
            ? `✅ Опубліковано в ${state.config.targetChannel}:\n${entry.outputText}`
            : `⚠️ ${entry.deliveryError || entry.reason}`,
        reply_markup: buildBotMenuKeyboard(),
      });
    }
    return;
  }
  if (action === 'kce_stop_clear') {
    state.config.stoppageStartedAt = null;
    markDirty();
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Таймер зупинки скинуто' });
    if (chatId) await renderOrEditPanel(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    return;
  }
  if (action === 'kce_stop_send' || action === 'kce_resume_send') {
    const entry = await processIncomingMessage({
      text:
        action === 'kce_stop_send'
          ? 'Через підвищену загрозу для столиці поїзди не курсують'
          : '✅️Після безпекових зупинок відновили рух кільцем. Kyiv City Express продовжує рух за маршрутом.',
      sourceLabel: action === 'kce_stop_send' ? 'Меню бота (Загроза)' : 'Меню бота (Поїхала)',
      transport: 'bot_api',
      deliver: true,
    });
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: entry.deliveryStatus === 'sent' ? 'Опубліковано в канал' : 'Помилка надсилання',
    });
    if (chatId) {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text:
          entry.deliveryStatus === 'sent'
            ? `✅ Опубліковано:\n${entry.outputText}`
            : `⚠️ ${entry.deliveryError || entry.reason}`,
        reply_markup: buildBotMenuKeyboard(),
      });
    }
    return;
  }

  await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
}

async function handleBotMessage(msg: TelegramMessage): Promise<void> {
  const text = (msg.text || msg.caption || '').trim();
  const chatId = msg.chat?.id;
  if (!text || !chatId) return;

  const isPrivate = msg.chat?.type === 'private';
  if (isPrivate && !isAuthorizedAdmin(msg.from?.username, msg.from?.id)) {
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: '⛔ Доступ заборонено. Бот доступний лише для @kdzshnik_1 та @bohdankrasavtsev.',
    });
    return;
  }

  if (isPrivate) {
    const cmd = text.startsWith('/') ? text.split(/\s+/)[0].split('@')[0].toLowerCase() : '';
    if (cmd === '/start' || cmd === '/menu' || cmd === '/panel' || cmd === '/status' || text === '📊 Панель') {
      if (cmd === '/start') {
        await callBotApi('sendMessage', {
          chat_id: chatId,
          text: '🎛 Швидка панель кнопок підключена внизу екрана.',
          reply_markup: buildBotReplyKeyboard(),
        });
      }
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: formatBotStatusText(),
        reply_markup: buildBotMenuKeyboard(),
      });
      return;
    }
    if (cmd === '/rules' || text === '⚙️ Правила') {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: formatRulesMenuText(),
        reply_markup: buildRulesMenuKeyboard(),
      });
      return;
    }
    if (cmd === '/delay' || text === '⚡ Затримка') {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: '⚡ Швидке надсилання затримки\nОберіть номер поїзда:',
        reply_markup: buildQuickDelayTrainsKeyboard('Б'),
      });
      return;
    }
    if (cmd === '/logs' || text === '📋 Події') {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: formatBotLogsText(),
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🔄 Оновити', callback_data: 'kce_logs' },
              { text: '⬅️ Назад до панелі', callback_data: 'kce_menu' },
            ],
          ],
        },
      });
      return;
    }
    if (text === '🚆 Рейси') {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: buildTrainFilterText('Б'),
        reply_markup: buildTrainFilterKeyboard('Б'),
      });
      return;
    }
    if (text === '🔎 Перевірити') {
      await pollPublicChannelWeb();
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: formatBotStatusText(),
        reply_markup: buildBotMenuKeyboard(),
      });
      return;
    }
    if (cmd === '/stop' || text === '🚨 Загроза') {
      const entry = await processIncomingMessage({
        text: 'Через підвищену загрозу для столиці поїзди не курсують',
        sourceLabel: 'Команда бота /stop',
        transport: 'bot_api',
        deliver: true,
      });
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text:
          entry.deliveryStatus === 'sent'
            ? `✅ Надіслано у ${state.config.targetChannel}:\n${entry.outputText}`
            : `⚠️ ${entry.deliveryError || entry.reason}`,
        reply_markup: buildBotMenuKeyboard(),
      });
      return;
    }
    if (cmd === '/resume' || text === '✅ Поїхала') {
      const entry = await processIncomingMessage({
        text: '✅️Після безпекових зупинок відновили рух кільцем. Kyiv City Express продовжує рух за маршрутом.',
        sourceLabel: 'Команда бота /resume',
        transport: 'bot_api',
        deliver: true,
      });
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text:
          entry.deliveryStatus === 'sent'
            ? `✅ Надіслано у ${state.config.targetChannel}:\n${entry.outputText}`
            : `⚠️ ${entry.deliveryError || entry.reason}`,
        reply_markup: buildBotMenuKeyboard(),
      });
      return;
    }

    const entry = await processIncomingMessage({
      text,
      sourceLabel: 'Особистий чат (GitHub Bot)',
      transport: 'bot_api',
      deliver: true,
    });
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text:
        entry.deliveryStatus === 'sent'
          ? `✅ Переслано у ${normalizeTelegramTarget(state.config.targetChannel)}:\n${entry.outputText}`
          : entry.action === 'filtered_out'
            ? `🚫 Відфільтровано: ${entry.reason}`
            : `⚠️ Помилка доставки: ${entry.deliveryError || entry.reason}`,
    });
  }
}

async function pollTelegramUpdates(timeoutSec: number): Promise<void> {
  const offset = state.botUpdateOffset || 0;
  const res = await callBotApi<TelegramUpdate[]>(
    'getUpdates',
    {
      offset,
      timeout: timeoutSec,
      allowed_updates: ['message', 'callback_query'],
    },
    (timeoutSec + 10) * 1000
  );

  if (!res.ok) {
    if (res.error_code === 409) {
      console.log('Detected webhook conflict (409); deleting webhook so GitHub runner can poll.');
      await callBotApi('deleteWebhook');
    } else {
      console.error('getUpdates error:', res.description);
    }
    return;
  }

  if (Array.isArray(res.result) && res.result.length > 0) {
    for (const update of res.result) {
      if (typeof update.update_id === 'number') {
        const nextOffset = update.update_id + 1;
        if (!state.botUpdateOffset || nextOffset > state.botUpdateOffset) {
          state.botUpdateOffset = nextOffset;
          markDirty();
        }
      }
      if (update.callback_query) {
        await handleCallbackQuery(update.callback_query);
      } else if (update.message) {
        await handleBotMessage(update.message);
      }
    }
  }
}

async function setupBotMenu(): Promise<void> {
  await callBotApi('setMyCommands', {
    commands: [
      { command: 'menu', description: 'Головна панель керування в Telegram' },
      { command: 'delay', description: 'Швидко надіслати затримку поїзда' },
      { command: 'rules', description: 'Правила фільтрації (увімк/вимк)' },
      { command: 'logs', description: 'Останні події та відправки' },
      { command: 'stop', description: 'Надіслати евакуацію та запустити таймер' },
      { command: 'resume', description: 'Надіслати «Поїхала✅️» з прогнозом' },
    ],
  });

  const live = await checkWebAppUrlLive();
  if (live && WEBAPP_URL) {
    await callBotApi('setChatMenuButton', {
      menu_button: {
        type: 'web_app',
        text: 'Панель KCE',
        web_app: { url: WEBAPP_URL },
      },
    });
  } else {
    await callBotApi('setChatMenuButton', {
      menu_button: { type: 'commands' },
    });
  }
}

async function main(): Promise<void> {
  if (!BOT_TOKEN) {
    console.error('TELEGRAM_BOT_TOKEN secret is not configured.');
    process.exit(1);
  }

  const me = await callBotApi<{ username?: string }>('getMe');
  if (!me.ok) {
    console.error('Failed to authenticate bot token:', me.description);
    process.exit(1);
  }
  console.log(`GitHub Engine Bot authenticated as @${me.result?.username || 'bot'}`);

  const wh = await callBotApi<{ url?: string }>('getWebhookInfo');
  if (wh.ok && wh.result?.url) {
    console.log(`Removing existing webhook (${wh.result.url}) for GitHub polling mode...`);
    await callBotApi('deleteWebhook');
  }

  await setupBotMenu();

  const runOnce = process.env.GITHUB_ONCE === '1';
  const startedAt = Date.now();
  let lastChannelCheckAt = 0;
  let lastScheduleCheckAt = 0;

  do {
    try {
      const now = Date.now();
      if (now - lastChannelCheckAt >= CHANNEL_POLL_INTERVAL_MS) {
        lastChannelCheckAt = now;
        await pollPublicChannelWeb();
      }
      if (now - lastScheduleCheckAt >= 60000) {
        lastScheduleCheckAt = now;
        await checkOnScheduleNotice();
      }

      const remainingMs = RUN_DURATION_MS - (Date.now() - startedAt);
      const pollTimeoutSec = runOnce ? 1 : Math.max(1, Math.min(15, Math.floor(remainingMs / 1000) - 2));
      await pollTelegramUpdates(pollTimeoutSec);
      saveStateFiles();
    } catch (loopErr) {
      console.error('Loop iteration error:', loopErr instanceof Error ? loopErr.message : loopErr);
      saveStateFiles();
    }

    if (runOnce) break;
  } while (Date.now() - startedAt < RUN_DURATION_MS - 4000);

  await pollPublicChannelWeb();
  await checkOnScheduleNotice();
  saveStateFiles();
  console.log('GitHub Engine run completed cleanly.');
}

main().catch((err) => {
  console.error('Fatal GitHub bot error:', err);
  process.exit(1);
});
