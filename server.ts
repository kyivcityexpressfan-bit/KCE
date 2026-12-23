import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { TelegramClient } from 'telegram';
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js';
import { StringSession } from 'telegram/sessions/index.js';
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
  type EnvCapabilities,
  type FilterRule,
  type RelayLogEntry,
} from './src/shared/filterEngine.ts';

dotenv.config();

interface PersistedState {
  config: ChannelConfig;
  rules: FilterRule[];
  logs: RelayLogEntry[];
  lastSeenChannelPostIds: Record<string, number>;
  processedPostKeys?: string[];
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.resolve(DATA_DIR, 'bridge-state.json');
const MAX_LOGS = 120;
const MAX_POST_KEYS = 300;

const dedupeMap = new Map<string, number>();

function migrateLegacyBuiltInRules(rules: FilterRule[]): FilterRule[] {
  const defaultMap = new Map(DEFAULT_RULES.map((r) => [r.id, r]));

  return rules.map((rule) => {
    let nextRule = rule;
    const def = defaultMap.get(rule.id);

    if (
      rule.id === 'rule-air-threat' &&
      def &&
      rule.matchMode === 'all' &&
      rule.keywords.length === 2 &&
      rule.keywords.includes('підвищену загрозу') &&
      rule.keywords.includes('поїзди не курсують')
    ) {
      nextRule = {
        ...nextRule,
        keywords: [...def.keywords],
        matchMode: def.matchMode,
        template:
          nextRule.template === 'Евакуація з поїздів через повітряну загрозу'
            ? def.template
            : nextRule.template,
      };
    }

    if (
      rule.id === 'rule-train-delay' &&
      def &&
      rule.keywords.includes('затримка') &&
      !rule.keywords.includes('затримк')
    ) {
      nextRule = {
        ...nextRule,
        keywords: [...def.keywords],
      };
    }

    if (
      def &&
      Array.isArray(def.templateVariants) &&
      def.templateVariants.length > 0 &&
      (!Array.isArray(nextRule.templateVariants) || nextRule.templateVariants.length === 0)
    ) {
      nextRule = {
        ...nextRule,
        template: def.template,
        templateVariants: [...def.templateVariants],
      };
    }

    return nextRule;
  });
}

function loadInitialState(): PersistedState {
  const defaultSource = process.env.TELEGRAM_SOURCE_CHAT?.trim();
  const defaultTarget = process.env.TELEGRAM_TARGET_CHANNEL?.trim();

  const fallbackConfig: ChannelConfig = {
    ...DEFAULT_CONFIG,
    sourceChat: defaultSource || DEFAULT_CONFIG.sourceChat,
    targetChannel: defaultTarget || DEFAULT_CONFIG.targetChannel,
  };

  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      const rawRules =
        Array.isArray(parsed.rules) && parsed.rules.length > 0 ? parsed.rules : DEFAULT_RULES;
      return {
        config: {
          ...fallbackConfig,
          ...(parsed.config ?? {}),
          trainFilter: {
            ...fallbackConfig.trainFilter,
            ...(parsed.config?.trainFilter ?? {}),
          },
        },
        rules: migrateLegacyBuiltInRules(rawRules),
        logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0, MAX_LOGS) : [],
        lastSeenChannelPostIds:
          parsed.lastSeenChannelPostIds && typeof parsed.lastSeenChannelPostIds === 'object'
            ? parsed.lastSeenChannelPostIds
            : {},
        processedPostKeys: Array.isArray(parsed.processedPostKeys)
          ? parsed.processedPostKeys.filter((k): k is string => typeof k === 'string').slice(-MAX_POST_KEYS)
          : [],
      };
    }
  } catch (err) {
    console.error('Failed to load persisted state, using defaults:', err);
  }

  return {
    config: fallbackConfig,
    rules: structuredClone(DEFAULT_RULES),
    logs: [],
    lastSeenChannelPostIds: {},
    processedPostKeys: [],
  };
}

let state: PersistedState = loadInitialState();

function persistState(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to persist state:', err);
  }
}

function appendLog(entry: RelayLogEntry): void {
  state.logs = [entry, ...state.logs].slice(0, MAX_LOGS);
  persistState();
}

function resolvePublicAppUrl(): { url: string | null; isDevPreviewUrl: boolean } {
  const explicit = process.env.TELEGRAM_WEBAPP_URL?.trim();
  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol === 'https:') {
        return {
          url: parsed.toString().replace(/\/$/, ''),
          isDevPreviewUrl: parsed.hostname.startsWith('ais-dev-'),
        };
      }
    } catch {
      // Ignore invalid override
    }
  }

  const raw = process.env.APP_URL?.trim();
  if (!raw || raw === 'MY_APP_URL') {
    return { url: null, isDevPreviewUrl: false };
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') {
      const isDev = parsed.hostname.startsWith('ais-dev-');
      if (isDev) {
        parsed.hostname = parsed.hostname.replace(/^ais-dev-/, 'ais-pre-');
      }
      return {
        url: parsed.toString().replace(/\/$/, ''),
        isDevPreviewUrl: isDev,
      };
    }
  } catch {
    return { url: null, isDevPreviewUrl: false };
  }
  return { url: null, isDevPreviewUrl: false };
}

const initialPublicUrl = resolvePublicAppUrl();

const capabilities: EnvCapabilities = {
  botTokenConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
  mtprotoConfigured: Boolean(
    process.env.TELEGRAM_API_ID?.trim() &&
      process.env.TELEGRAM_API_HASH?.trim() &&
      process.env.TELEGRAM_SESSION?.trim()
  ),
  webhookSecretConfigured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET?.trim()),
  activeTransports: [],
  botUsername: null,
  mtprotoUser: null,
  mtprotoConnected: false,
  pollingActive: false,
  channelWebMonitorActive: false,
  channelWebTarget: null,
  channelWebLastPostId: null,
  webAppUrl: initialPublicUrl.url,
  isDevPreviewUrl: initialPublicUrl.isDevPreviewUrl,
  lastError: null,
};

let mtprotoClient: TelegramClient | null = null;
let pollingOffset = 0;
let pollingTimer: ReturnType<typeof setTimeout> | null = null;
let pollingStopped = false;
let channelWebTimer: ReturnType<typeof setTimeout> | null = null;
let scheduleTimer: ReturnType<typeof setInterval> | null = null;
let lastScheduleAttemptMs = 0;
let lastChannelPollMs = 0;
let webAppLiveCache: { url: string; ok: boolean; checkedAt: number } = {
  url: '',
  ok: false,
  checkedAt: 0,
};

function refreshActiveTransports(): void {
  const active: string[] = [];
  if (capabilities.mtprotoConnected) active.push('MTProto Userbot');
  if (capabilities.channelWebMonitorActive && capabilities.channelWebTarget) {
    active.push(`Моніторинг @${capabilities.channelWebTarget}`);
  }
  if (capabilities.pollingActive) active.push('Bot API Polling');
  if (capabilities.botTokenConfigured && !capabilities.pollingActive) {
    active.push('Bot API Webhook / Send');
  }
  capabilities.activeTransports = active;
}

async function sendViaBotApi(targetChannel: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN не налаштовано' };
  }

  const chatId = normalizeTelegramTarget(targetChannel);
  if (!chatId) {
    return { ok: false, error: 'Не вказано цільовий канал' };
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    const data = (await response.json()) as { ok?: boolean; description?: string };
    if (!response.ok || !data.ok) {
      return { ok: false, error: data.description || `HTTP ${response.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Помилка запиту до Telegram API' };
  }
}

async function sendViaMtproto(targetChannel: string, text: string): Promise<{ ok: boolean; error?: string }> {
  if (!mtprotoClient || !capabilities.mtprotoConnected) {
    return { ok: false, error: 'MTProto клієнт не підключено' };
  }
  const target = normalizeTelegramTarget(targetChannel);
  try {
    await mtprotoClient.sendMessage(target, { message: text });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Помилка надсилання через MTProto' };
  }
}

async function dispatchToTargetChannel(
  targetChannel: string,
  text: string
): Promise<{ status: 'sent' | 'error'; error?: string }> {
  if (capabilities.botTokenConfigured) {
    const botRes = await sendViaBotApi(targetChannel, text);
    if (botRes.ok) {
      return { status: 'sent' };
    }
    if (capabilities.mtprotoConnected) {
      const mtRes = await sendViaMtproto(targetChannel, text);
      if (mtRes.ok) return { status: 'sent' };
      return { status: 'error', error: `${botRes.error}; MTProto: ${mtRes.error}` };
    }
    return { status: 'error', error: botRes.error };
  }

  if (capabilities.mtprotoConnected) {
    const mtRes = await sendViaMtproto(targetChannel, text);
    if (mtRes.ok) return { status: 'sent' };
    return { status: 'error', error: mtRes.error };
  }

  return { status: 'error', error: 'Немає активного Telegram транспорту' };
}

function hasProcessedPostKey(postKey: string): boolean {
  return Boolean(state.processedPostKeys?.includes(postKey));
}

function recordProcessedPostKey(postKey: string): void {
  const existing = state.processedPostKeys ?? [];
  if (!existing.includes(postKey)) {
    state.processedPostKeys = [...existing, postKey].slice(-MAX_POST_KEYS);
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

  for (const [key, ts] of dedupeMap.entries()) {
    if (now - ts > windowMs) {
      dedupeMap.delete(key);
    }
  }

  const lastSent = dedupeMap.get(outputText);
  if (lastSent && now - lastSent <= windowMs) {
    return true;
  }

  for (const entry of state.logs) {
    if (entry.deliveryStatus === 'sent' && entry.outputText === outputText) {
      const ts = Date.parse(entry.timestamp);
      if (!Number.isNaN(ts) && now - ts <= windowMs) {
        return true;
      }
    }
  }

  return false;
}

function markDelivered(outputText: string): void {
  dedupeMap.set(outputText, Date.now());
}

async function isRecentlyPublishedInTarget(outputText: string, windowMinutes = 10): Promise<boolean> {
  const targetUser = extractPublicChannelUsername(state.config.targetChannel);
  if (!targetUser) return false;
  try {
    const posts = await fetchPublicChannelPosts(targetUser);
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
}): Promise<{ evaluation: ReturnType<typeof evaluateMessage>; logEntry: RelayLogEntry }> {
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
      (await isRecentlyPublishedInTarget(evaluation.outputText, Math.max(10, state.config.deduplicateMinutes)));

    if (dupLocal || dupTarget) {
      const dedupeEval = {
        ...evaluation,
        matched: false,
        action: 'filtered_out' as const,
        outputText: null,
        reason: dupTarget
          ? 'Вже опубліковано в цільовому каналі іншим екземпляром (пропущено)'
          : `Дублікат сповіщення за останні ${Math.max(5, state.config.deduplicateMinutes)} хв (пропущено)`,
      };
      const logEntry: RelayLogEntry = {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        sourceChat: params.sourceLabel,
        targetChannel: state.config.targetChannel,
        inputText: params.text,
        outputText: null,
        action: 'filtered_out',
        deliveryStatus: 'filtered',
        matchedRuleName: evaluation.matchedRuleName,
        extractedTrain: evaluation.extractedTrain,
        extractedMinutes: evaluation.extractedMinutes,
        reason: dedupeEval.reason,
        transport: params.transport,
      };
      appendLog(logEntry);
      return { evaluation: dedupeEval, logEntry };
    }

    let deliveryStatus: RelayLogEntry['deliveryStatus'] = 'simulated';
    let deliveryError: string | undefined;

    if (params.deliver && state.config.relayEnabled) {
      if (capabilities.botTokenConfigured || capabilities.mtprotoConnected) {
        const result = await dispatchToTargetChannel(state.config.targetChannel, evaluation.outputText);
        deliveryStatus = result.status;
        deliveryError = result.error;
        if (result.status === 'sent') {
          markDelivered(evaluation.outputText);
        }
      } else {
        deliveryStatus = 'simulated';
      }
    } else if (!state.config.relayEnabled) {
      deliveryStatus = 'filtered';
      deliveryError = 'Пересилання тимчасово призупинено в налаштуваннях';
    }

    if (params.deliver && state.config.relayEnabled) {
      if (evaluation.stoppageAction === 'start') {
        state.config.stoppageStartedAt = eventIso;
        state.config.lastDelayOrStoppageAt = eventIso;
      } else if (evaluation.stoppageAction === 'resume') {
        state.config.stoppageStartedAt = null;
        state.config.lastDelayOrStoppageAt = eventIso;
      } else if (evaluation.extractedTrain !== null || evaluation.matchedRuleId === 'rule-train-delay') {
        state.config.lastDelayOrStoppageAt = eventIso;
      }
    }

    const logEntry: RelayLogEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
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
    appendLog(logEntry);
    return { evaluation, logEntry };
  }

  const logEntry: RelayLogEntry = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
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
  appendLog(logEntry);
  return { evaluation, logEntry };
}

function doesChatMatchSource(params: {
  username?: string | null;
  chatId?: string | number | null;
  isPrivate?: boolean;
  forwardFromUsername?: string | null;
}): boolean {
  const configured = normalizeTelegramTarget(state.config.sourceChat).toLowerCase();
  if (!configured || configured === '@any' || configured === 'any') {
    return true;
  }
  if (configured === 'me' && params.isPrivate) {
    return true;
  }

  const normalizedUser = params.username ? `@${params.username.toLowerCase()}` : null;
  const normalizedForward = params.forwardFromUsername
    ? `@${params.forwardFromUsername.toLowerCase()}`
    : null;
  const idStr = params.chatId !== undefined && params.chatId !== null ? String(params.chatId) : null;

  if (normalizedUser && normalizedUser === configured) return true;
  if (normalizedForward && normalizedForward === configured) return true;
  if (idStr && idStr === configured) return true;

  // In personal chat mode, messages sent directly to the bot by the owner are also accepted
  if (state.config.sourceType === 'personal_chat' && params.isPrivate) {
    return true;
  }

  return false;
}

interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
}

interface TelegramUpdateMessage {
  message_id?: number;
  chat?: { id?: number; type?: string; username?: string; title?: string };
  from?: { id?: number; username?: string };
  forward_from_chat?: { id?: number; username?: string; title?: string };
  text?: string;
  caption?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from?: { id?: number; username?: string };
  message?: TelegramUpdateMessage;
  data?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramUpdateMessage;
  channel_post?: TelegramUpdateMessage;
  edited_channel_post?: TelegramUpdateMessage;
  callback_query?: TelegramCallbackQuery;
}

const ALLOWED_USER_SET = new Set(ALLOWED_PANEL_USERNAMES.map((u) => u.toLowerCase()));
const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

interface LoginChallenge {
  id: string;
  code: string;
  status: 'pending' | 'approved' | 'rejected';
  username?: string;
  error?: string;
  expiresAt: number;
}

const loginChallenges = new Map<string, LoginChallenge>();

function pruneChallenges(): void {
  const now = Date.now();
  for (const [id, ch] of loginChallenges.entries()) {
    if (now > ch.expiresAt) {
      loginChallenges.delete(id);
    }
  }
}

function normalizeTelegramUsername(username?: string | null): string | null {
  if (!username || typeof username !== 'string') return null;
  const clean = username.trim().replace(/^@+/, '').toLowerCase();
  return clean || null;
}

function isAllowedPanelUsername(username?: string | null): boolean {
  const clean = normalizeTelegramUsername(username);
  return clean !== null && ALLOWED_USER_SET.has(clean);
}

function signPanelToken(username: string): string {
  const clean = normalizeTelegramUsername(username) || username;
  const payload = Buffer.from(
    JSON.stringify({
      u: clean,
      exp: Date.now() + SESSION_TTL_MS,
    })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyPanelToken(token: string): { valid: boolean; username?: string } {
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false };
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      u?: string;
      exp?: number;
    };
    if (!decoded.u || !decoded.exp || Date.now() > decoded.exp) {
      return { valid: false };
    }
    if (!isAllowedPanelUsername(decoded.u)) {
      return { valid: false };
    }
    return { valid: true, username: `@${normalizeTelegramUsername(decoded.u)}` };
  } catch {
    return { valid: false };
  }
}

function verifyTelegramInitData(
  initData: string,
  botToken: string
): { ok: boolean; username?: string; error?: string } {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
    return { ok: false, error: 'Недійсний підпис Telegram Mini App' };
  }

  const authDateStr = params.get('auth_date');
  const authDate = authDateStr ? Number.parseInt(authDateStr, 10) : 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || Number.isNaN(authDate) || nowSec - authDate > 86400) {
    return { ok: false, error: 'Сесія Telegram Mini App застаріла. Відкрийте панель заново.' };
  }

  params.delete('hash');
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const expectedBuf = Buffer.from(computedHash, 'hex');
  const providedBuf = Buffer.from(hash, 'hex');
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { ok: false, error: 'Підпис Telegram Mini App не пройшов перевірку' };
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    return { ok: false, error: 'Дані користувача Telegram відсутні' };
  }

  let parsedUser: { username?: string } | null = null;
  try {
    parsedUser = JSON.parse(userRaw) as { username?: string };
  } catch {
    return { ok: false, error: 'Некоректний формат даних користувача' };
  }

  const cleanUser = normalizeTelegramUsername(parsedUser?.username);
  if (!cleanUser || !isAllowedPanelUsername(cleanUser)) {
    return {
      ok: false,
      error: 'Доступ заборонено. Панель доступна лише для @kdzshnik_1 та @bohdankrasavtsev.',
    };
  }

  return { ok: true, username: `@${cleanUser}` };
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim() || null;
}

function requirePanelAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({
      error: 'Потрібна авторизація через Telegram (@kdzshnik_1 або @bohdankrasavtsev)',
    });
    return;
  }
  const verified = verifyPanelToken(token);
  if (!verified.valid) {
    res.status(401).json({
      error: 'Сесія недійсна або завершилась. Увійдіть через Telegram повторно.',
    });
    return;
  }
  next();
}

function getValidWebAppUrl(): string | null {
  const resolved = resolvePublicAppUrl();
  capabilities.webAppUrl = resolved.url;
  capabilities.isDevPreviewUrl = resolved.isDevPreviewUrl;
  return resolved.url;
}

function isAuthorizedBotAdmin(username?: string | null, userId?: number): boolean {
  if (!isAllowedPanelUsername(username)) {
    return false;
  }
  const adminId = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (adminId && userId !== undefined && String(userId) !== adminId) {
    return false;
  }
  return true;
}

async function callBotApi(
  method: string,
  payload: Record<string, unknown>
): Promise<{ ok?: boolean; result?: unknown; description?: string }> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return { ok: false, description: 'TELEGRAM_BOT_TOKEN не налаштовано' };
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
}

async function isPublicWebAppLive(url: string | null): Promise<boolean> {
  if (!url) return false;
  if (url.includes('ais-dev-') || url.includes('ais-pre-')) return false;
  const now = Date.now();
  if (webAppLiveCache.url === url && now - webAppLiveCache.checkedAt < 60000) {
    return webAppLiveCache.ok;
  }
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/api/health`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.status === 200 && contentType.includes('application/json')) {
      const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (data?.ok) {
        webAppLiveCache = { url, ok: true, checkedAt: now };
        return true;
      }
    }

    const pageRes = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(3500),
    });
    let finalRes = pageRes;
    if (pageRes.status >= 300 && pageRes.status < 400) {
      const location = pageRes.headers.get('location') || '';
      if (
        location.includes('accounts.google.com') ||
        location.includes('__cookie_check') ||
        location.includes('aistudio.google.com')
      ) {
        webAppLiveCache = { url, ok: false, checkedAt: now };
        return false;
      }
      const nextUrl = new URL(location, url);
      if (nextUrl.origin === new URL(url).origin) {
        finalRes = await fetch(nextUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(3500),
        });
      }
    }
    const ok = finalRes.status === 200;
    webAppLiveCache = { url, ok, checkedAt: now };
    return ok;
  } catch {
    webAppLiveCache = { url, ok: false, checkedAt: now };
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

function buildBotMenuKeyboard(includeWebApp = webAppLiveCache.ok): {
  inline_keyboard: TelegramInlineButton[][];
} {
  const webAppUrl = getValidWebAppUrl();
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
  if (includeWebApp && webAppUrl) {
    rows.push([{ text: '📱 Веб-панель (Mini App)', web_app: { url: webAppUrl } }]);
  }
  return { inline_keyboard: rows };
}

function formatRulesMenuText(): string {
  const sorted = [...state.rules].sort((a, b) => a.priority - b.priority);
  const lines = ['⚙️ Правила фільтрації (натисніть, щоб увімкнути/вимкнути):', ''];
  for (const r of sorted.slice(0, 10)) {
    lines.push(`${r.enabled ? '✅' : '⏸'} #${r.priority} ${r.name}`);
  }
  return lines.join('\n');
}

function buildRulesMenuKeyboard(): { inline_keyboard: TelegramInlineButton[][] } {
  const sorted = [...state.rules].sort((a, b) => a.priority - b.priority).slice(0, 10);
  const rows: TelegramInlineButton[][] = sorted.map((r) => [
    {
      text: `${r.enabled ? '✅' : '⏸'} ${r.name}`,
      callback_data: `kce_rule_toggle:${r.id}`,
    },
  ]);
  rows.push([{ text: '⬅️ Назад до панелі', callback_data: 'kce_menu' }]);
  return { inline_keyboard: rows };
}

function buildQuickDelayTrainsKeyboard(dirPage: 'Б' | 'А'): {
  inline_keyboard: TelegramInlineButton[][];
} {
  const trains = KYIV_CITY_EXPRESS_TRAINS.filter((t) => t.startsWith(dirPage));
  const rows: TelegramInlineButton[][] = [
    [
      { text: `${dirPage === 'Б' ? '• ' : ''}Рейси Б01–Б26`, callback_data: 'kce_quick_delay:Б' },
      { text: `${dirPage === 'А' ? '• ' : ''}Рейси А01–А26`, callback_data: 'kce_quick_delay:А' },
    ],
  ];
  for (let i = 0; i < trains.length; i += 5) {
    rows.push(
      trains.slice(i, i + 5).map((t) => ({
        text: t,
        callback_data: `kce_qd_train:${t}`,
      }))
    );
  }
  rows.push([{ text: '⬅️ Назад до панелі', callback_data: 'kce_menu' }]);
  return { inline_keyboard: rows };
}

function buildQuickDelayMinutesKeyboard(train: string): {
  inline_keyboard: TelegramInlineButton[][];
} {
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

function formatBotStatusText(): string {
  const target = normalizeTelegramTarget(state.config.targetChannel) || '@kyivcityexpress';
  const source = normalizeTelegramTarget(state.config.sourceChat) || 'Особистий чат';
  const trainMode =
    state.config.trainFilter.mode === 'all'
      ? `Усі рейси (${state.config.trainFilter.allowedDirections.join(', ')})`
      : state.config.trainFilter.mode === 'whitelist'
        ? `Лише обрані (${state.config.trainFilter.allowedTrains.join(', ') || 'порожньо'})`
        : `Виключені (${state.config.trainFilter.excludedTrains.join(', ') || 'порожньо'})`;

  let timerLine = 'Таймер зупинки: не активний';
  if (state.config.stoppageStartedAt) {
    const startMs = Date.parse(state.config.stoppageStartedAt);
    const elapsed = Number.isNaN(startMs)
      ? 1
      : Math.max(1, Math.round((Date.now() - startMs) / 60000));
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

  const monitorLine = capabilities.mtprotoConnected
    ? `Читання джерела: MTProto (${capabilities.mtprotoUser || 'активно'})`
    : capabilities.channelWebMonitorActive && capabilities.channelWebTarget
      ? `Читання каналу: @${capabilities.channelWebTarget} (кожні 30 с · #${capabilities.channelWebLastPostId ?? '—'})`
      : 'Читання джерела: лише особисті повідомлення боту';

  return [
    '🚆 Панель керування Kyiv City Express',
    `Маршрут: ${source} → ${target}`,
    `Трансляція: ${state.config.relayEnabled ? '🟢 активна' : '⏸ призупинена'}`,
    monitorLine,
    `Фільтр рейсів: ${trainMode}`,
    timerLine,
    scheduleLine,
    '',
    'Керуйте кнопками нижче або надішліть сюди текст затримки для пересилання:',
  ].join('\n');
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
      ? 'Перемикайте режим «Лише обрані» або «Виключити», щоб вибирати окремі номери поїздів.'
      : `Список: ${list.length > 0 ? list.join(', ') : 'порожньо'}`,
  ].join('\n');
}

function buildTrainFilterKeyboard(dirPage: 'Б' | 'А'): {
  inline_keyboard: TelegramInlineButton[][];
} {
  const mode = state.config.trainFilter.mode;
  const dirs = state.config.trainFilter.allowedDirections;
  const activeList = new Set(
    (mode === 'blacklist'
      ? state.config.trainFilter.excludedTrains
      : state.config.trainFilter.allowedTrains
    ).map(normalizeTrainCode)
  );

  const rows: TelegramInlineButton[][] = [
    [
      { text: `${mode === 'all' ? '• ' : ''}Усі`, callback_data: 'kce_tf_mode:all' },
      { text: `${mode === 'whitelist' ? '• ' : ''}Лише обрані`, callback_data: 'kce_tf_mode:whitelist' },
      { text: `${mode === 'blacklist' ? '• ' : ''}Виключити`, callback_data: 'kce_tf_mode:blacklist' },
    ],
    [
      {
        text: `Напрямок Б ${dirs.includes('Б') ? '✅' : '❌'}`,
        callback_data: 'kce_tf_dir:Б',
      },
      {
        text: `Напрямок А ${dirs.includes('А') ? '✅' : '❌'}`,
        callback_data: 'kce_tf_dir:А',
      },
    ],
    [
      {
        text: `${dirPage === 'Б' ? '• ' : ''}Рейси Б01–Б26`,
        callback_data: 'kce_tf_page:Б',
      },
      {
        text: `${dirPage === 'А' ? '• ' : ''}Рейси А01–А26`,
        callback_data: 'kce_tf_page:А',
      },
    ],
  ];

  const trains = KYIV_CITY_EXPRESS_TRAINS.filter((t) => t.startsWith(dirPage));
  for (let i = 0; i < trains.length; i += 5) {
    rows.push(
      trains.slice(i, i + 5).map((t) => {
        const selected = activeList.has(t);
        const prefix = mode === 'all' ? '' : selected ? '✓' : '';
        return {
          text: `${prefix}${t}`,
          callback_data: `kce_tf_toggle:${t}:${dirPage}`,
        };
      })
    );
  }

  rows.push([{ text: '⬅️ Назад до панелі', callback_data: 'kce_menu' }]);
  return { inline_keyboard: rows };
}

function formatBotLogsText(): string {
  const recent = state.logs.slice(0, 6);
  if (recent.length === 0) {
    return '📋 Журнал подій порожній. Щойно з’являться нові пости або затримки, вони відобразяться тут.';
  }
  const lines = ['📋 Останні події (до 6):', ''];
  for (const item of recent) {
    const t = new Date(item.timestamp).toLocaleTimeString('uk-UA', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Europe/Kyiv',
    });
    const icon =
      item.deliveryStatus === 'sent'
        ? '✅'
        : item.deliveryStatus === 'error'
          ? '⚠️'
          : item.action === 'filtered_out'
            ? '🚫'
            : '🧪';
    const summary = (item.outputText || item.reason || item.inputText).replace(/\n+/g, ' ').slice(0, 75);
    lines.push(`${icon} ${t} · ${item.extractedTrain || '—'} — ${summary}`);
  }
  return lines.join('\n');
}

async function renderOrEditPanelMessage(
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

async function configureBotUi(): Promise<void> {
  try {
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
    const webAppUrl = getValidWebAppUrl();
    const isLive = await isPublicWebAppLive(webAppUrl);
    if (isLive && webAppUrl) {
      await callBotApi('setChatMenuButton', {
        menu_button: {
          type: 'web_app',
          text: 'Панель KCE',
          web_app: { url: webAppUrl },
        },
      });
    } else {
      await callBotApi('setChatMenuButton', {
        menu_button: {
          type: 'commands',
        },
      });
    }
  } catch (err) {
    console.error('Failed to configure bot menu UI:', err);
  }
}

async function handleBotCommand(
  chatId: number,
  commandText: string,
  fromUser: { id?: number; username?: string } | undefined,
  transport: 'bot_api' | 'webhook'
): Promise<void> {
  const parts = commandText.trim().split(/\s+/);
  const cmd = parts[0].split('@')[0].toLowerCase();
  const arg = parts[1]?.trim() || '';

  if ((cmd === '/start' && arg.startsWith('auth_')) || cmd === '/login') {
    pruneChallenges();
    const challengeKey = cmd === '/start' ? arg.slice(5) : arg;
    let matchedChallenge: LoginChallenge | undefined;
    for (const ch of loginChallenges.values()) {
      if (ch.status === 'pending' && (ch.id === challengeKey || ch.code === challengeKey)) {
        matchedChallenge = ch;
        break;
      }
    }

    if (!isAuthorizedBotAdmin(fromUser?.username, fromUser?.id)) {
      if (matchedChallenge) {
        matchedChallenge.status = 'rejected';
        matchedChallenge.error = 'Доступ заборонено. Панель доступна лише для @kdzshnik_1 та @bohdankrasavtsev.';
      }
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: '⛔ Доступ заборонено. Панель доступна лише для @kdzshnik_1 та @bohdankrasavtsev.',
      });
      return;
    }

    if (!matchedChallenge) {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: 'Код входу не знайдено або його термін дії минув. Створіть новий запит на сторінці входу.',
      });
      return;
    }

    const cleanUser = normalizeTelegramUsername(fromUser?.username)!;
    matchedChallenge.status = 'approved';
    matchedChallenge.username = `@${cleanUser}`;
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: `✅ Вхід у панель підтверджено для @${cleanUser}. Можете повернутися до браузера.`,
    });
    return;
  }

  if (!isAuthorizedBotAdmin(fromUser?.username, fromUser?.id)) {
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: '⛔ Доступ заборонено. Бот доступний лише для @kdzshnik_1 та @bohdankrasavtsev.',
    });
    return;
  }

  if (cmd === '/start' || cmd === '/menu' || cmd === '/panel' || cmd === '/status') {
    const webAppLive = await isPublicWebAppLive(getValidWebAppUrl());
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
      reply_markup: buildBotMenuKeyboard(webAppLive),
    });
    return;
  }

  if (cmd === '/rules') {
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: formatRulesMenuText(),
      reply_markup: buildRulesMenuKeyboard(),
    });
    return;
  }

  if (cmd === '/delay') {
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: '⚡ Швидке надсилання затримки\nОберіть номер поїзда:',
      reply_markup: buildQuickDelayTrainsKeyboard('Б'),
    });
    return;
  }

  if (cmd === '/logs') {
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

  if (cmd === '/stop') {
    const res = await processIncomingMessage({
      text: 'Через підвищену загрозу для столиці поїзди не курсують',
      sourceLabel: 'Команда бота /stop',
      transport,
      deliver: true,
    });
    const statusText =
      res.logEntry.deliveryStatus === 'sent'
        ? `Надіслано у ${state.config.targetChannel}:\n${res.logEntry.outputText}`
        : `Не вдалося надіслати: ${res.logEntry.deliveryError || res.logEntry.reason}`;
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: statusText,
      reply_markup: buildBotMenuKeyboard(),
    });
    return;
  }

  if (cmd === '/resume') {
    const res = await processIncomingMessage({
      text: '✅️Після безпекових зупинок відновили рух кільцем. Kyiv City Express продовжує рух за маршрутом.',
      sourceLabel: 'Команда бота /resume',
      transport,
      deliver: true,
    });
    const statusText =
      res.logEntry.deliveryStatus === 'sent'
        ? `Надіслано у ${state.config.targetChannel}:\n${res.logEntry.outputText}`
        : `Не вдалося надіслати: ${res.logEntry.deliveryError || res.logEntry.reason}`;
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: statusText,
      reply_markup: buildBotMenuKeyboard(),
    });
  }
}

async function handleCallbackQuery(
  cq: TelegramCallbackQuery,
  transport: 'bot_api' | 'webhook'
): Promise<void> {
  if (!isAuthorizedBotAdmin(cq.from?.username, cq.from?.id)) {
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

  if (action === 'kce_status' || action === 'kce_menu') {
    const webAppLive = await isPublicWebAppLive(getValidWebAppUrl());
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanelMessage(
        chatId,
        messageId,
        formatBotStatusText(),
        buildBotMenuKeyboard(webAppLive)
      );
    }
    return;
  }

  if (action === 'kce_toggle_relay') {
    state.config.relayEnabled = !state.config.relayEnabled;
    persistState();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: state.config.relayEnabled ? 'Трансляцію увімкнено' : 'Трансляцію призупинено',
    });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    }
    return;
  }

  if (action === 'kce_toggle_schedule') {
    state.config.onScheduleEnabled = !state.config.onScheduleEnabled;
    persistState();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: state.config.onScheduleEnabled
        ? 'Автозвіт 5 год увімкнено'
        : 'Автозвіт 5 год вимкнено',
    });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    }
    return;
  }

  if (action === 'kce_poll_now') {
    await pollPublicChannelWeb();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: capabilities.channelWebLastPostId
        ? `Перевірено · останній пост #${capabilities.channelWebLastPostId}`
        : 'Канал перевірено',
    });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    }
    return;
  }

  if (action === 'kce_logs') {
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatBotLogsText(), {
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

  if (action === 'kce_trains_menu' || action.startsWith('kce_tf_page:')) {
    const dirPage: 'Б' | 'А' = action.endsWith(':А') ? 'А' : 'Б';
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanelMessage(
        chatId,
        messageId,
        buildTrainFilterText(dirPage),
        buildTrainFilterKeyboard(dirPage)
      );
    }
    return;
  }

  if (action.startsWith('kce_tf_mode:')) {
    const mode = action.split(':')[1];
    if (mode === 'all' || mode === 'whitelist' || mode === 'blacklist') {
      state.config.trainFilter.mode = mode;
      persistState();
    }
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'Режим фільтра оновлено' });
    if (chatId) {
      await renderOrEditPanelMessage(
        chatId,
        messageId,
        buildTrainFilterText('Б'),
        buildTrainFilterKeyboard('Б')
      );
    }
    return;
  }

  if (action.startsWith('kce_tf_dir:')) {
    const dir = action.split(':')[1] as 'Б' | 'А';
    const current = state.config.trainFilter.allowedDirections;
    const exists = current.includes(dir);
    const next = exists ? current.filter((d) => d !== dir) : [...current, dir];
    if (next.length === 0) {
      await callBotApi('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: 'Має бути активний хоча б один напрямок',
        show_alert: true,
      });
      return;
    }
    state.config.trainFilter.allowedDirections = next;
    persistState();
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanelMessage(
        chatId,
        messageId,
        buildTrainFilterText(dir),
        buildTrainFilterKeyboard(dir)
      );
    }
    return;
  }

  if (action.startsWith('kce_tf_toggle:')) {
    const [, rawTrain, rawDir] = action.split(':');
    const dirPage: 'Б' | 'А' = rawDir === 'А' ? 'А' : 'Б';
    const train = normalizeTrainCode(rawTrain || '');
    if (state.config.trainFilter.mode === 'all') {
      state.config.trainFilter.mode = 'whitelist';
    }
    const field =
      state.config.trainFilter.mode === 'blacklist' ? 'excludedTrains' : 'allowedTrains';
    const set = new Set(state.config.trainFilter[field].map(normalizeTrainCode));
    if (set.has(train)) set.delete(train);
    else if (train) set.add(train);
    state.config.trainFilter[field] = Array.from(set);
    persistState();
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id, text: `${train} оновлено` });
    if (chatId) {
      await renderOrEditPanelMessage(
        chatId,
        messageId,
        buildTrainFilterText(dirPage),
        buildTrainFilterKeyboard(dirPage)
      );
    }
    return;
  }

  if (action === 'kce_stop_clear') {
    state.config.stoppageStartedAt = null;
    persistState();
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: 'Таймер зупинки скинуто',
    });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatBotStatusText(), buildBotMenuKeyboard());
    }
    return;
  }

  if (action === 'kce_rules_menu') {
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatRulesMenuText(), buildRulesMenuKeyboard());
    }
    return;
  }

  if (action.startsWith('kce_rule_toggle:')) {
    const ruleId = action.slice('kce_rule_toggle:'.length);
    const targetRule = state.rules.find((r) => r.id === ruleId);
    if (targetRule) {
      targetRule.enabled = !targetRule.enabled;
      persistState();
    }
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: targetRule ? (targetRule.enabled ? 'Правило увімкнено' : 'Правило вимкнено') : 'Не знайдено',
    });
    if (chatId) {
      await renderOrEditPanelMessage(chatId, messageId, formatRulesMenuText(), buildRulesMenuKeyboard());
    }
    return;
  }

  if (action.startsWith('kce_quick_delay:')) {
    const dirPage: 'Б' | 'А' = action.endsWith(':А') ? 'А' : 'Б';
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId) {
      await renderOrEditPanelMessage(
        chatId,
        messageId,
        `⚡ Швидке надсилання затримки (сторінка ${dirPage})\nОберіть поїзд:`,
        buildQuickDelayTrainsKeyboard(dirPage)
      );
    }
    return;
  }

  if (action.startsWith('kce_qd_train:')) {
    const train = normalizeTrainCode(action.slice('kce_qd_train:'.length));
    await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
    if (chatId && train) {
      await renderOrEditPanelMessage(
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
    const res = await processIncomingMessage({
      text: `➡️${train} курсує із затримкою ${mins} хв.`,
      sourceLabel: `Швидка панель (${train} +${mins})`,
      transport,
      deliver: true,
    });
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: res.logEntry.deliveryStatus === 'sent' ? 'Надіслано в канал' : 'Не надіслано',
    });
    if (chatId) {
      const msgText =
        res.logEntry.deliveryStatus === 'sent'
          ? `✅ Опубліковано в ${state.config.targetChannel}:\n${res.logEntry.outputText}`
          : res.logEntry.action === 'filtered_out'
            ? `🚫 Відфільтровано: ${res.logEntry.reason}`
            : `⚠️ ${res.logEntry.deliveryError || res.logEntry.reason}`;
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text: msgText,
        reply_markup: buildBotMenuKeyboard(),
      });
    }
    return;
  }

  if (action === 'kce_stop_send') {
    const res = await processIncomingMessage({
      text: 'Через підвищену загрозу для столиці поїзди не курсують',
      sourceLabel: 'Меню бота (Загроза)',
      transport,
      deliver: true,
    });
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: res.logEntry.deliveryStatus === 'sent' ? 'Опубліковано в канал' : 'Помилка надсилання',
    });
    if (chatId) {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text:
          res.logEntry.deliveryStatus === 'sent'
            ? `✅ Опубліковано:\n${res.logEntry.outputText}`
            : `⚠️ ${res.logEntry.deliveryError || res.logEntry.reason}`,
        reply_markup: buildBotMenuKeyboard(),
      });
    }
    return;
  }

  if (action === 'kce_resume_send') {
    const res = await processIncomingMessage({
      text: '✅️Після безпекових зупинок відновили рух кільцем. Kyiv City Express продовжує рух за маршрутом.',
      sourceLabel: 'Меню бота (Поїхала)',
      transport,
      deliver: true,
    });
    await callBotApi('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: res.logEntry.deliveryStatus === 'sent' ? 'Опубліковано в канал' : 'Помилка надсилання',
    });
    if (chatId) {
      await callBotApi('sendMessage', {
        chat_id: chatId,
        text:
          res.logEntry.deliveryStatus === 'sent'
            ? `✅ Опубліковано:\n${res.logEntry.outputText}`
            : `⚠️ ${res.logEntry.deliveryError || res.logEntry.reason}`,
        reply_markup: buildBotMenuKeyboard(),
      });
    }
    return;
  }

  await callBotApi('answerCallbackQuery', { callback_query_id: cq.id });
}

async function handleTelegramUpdate(update: TelegramUpdate, transport: 'bot_api' | 'webhook'): Promise<void> {
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, transport);
    return;
  }

  const msg = update.channel_post || update.message || update.edited_channel_post;
  if (!msg) return;
  const text = (msg.text || msg.caption || '').trim();
  if (!text) return;

  const isPrivate = msg.chat?.type === 'private';

  if (isPrivate && msg.chat?.id && text.startsWith('/')) {
    await handleBotCommand(msg.chat.id, text, msg.from, transport);
    return;
  }

  if (isPrivate && !isAuthorizedBotAdmin(msg.from?.username, msg.from?.id)) {
    if (msg.chat?.id) {
      await callBotApi('sendMessage', {
        chat_id: msg.chat.id,
        text: '⛔ Доступ заборонено. Особистий пересилач доступний лише для @kdzshnik_1 та @bohdankrasavtsev.',
      });
    }
    return;
  }

  if (isPrivate && msg.chat?.id) {
    if (text === '📊 Панель') {
      await handleBotCommand(msg.chat.id, '/menu', msg.from, transport);
      return;
    }
    if (text === '🚨 Загроза') {
      await handleBotCommand(msg.chat.id, '/stop', msg.from, transport);
      return;
    }
    if (text === '✅ Поїхала') {
      await handleBotCommand(msg.chat.id, '/resume', msg.from, transport);
      return;
    }
    if (text === '⚡ Затримка') {
      await handleBotCommand(msg.chat.id, '/delay', msg.from, transport);
      return;
    }
    if (text === '⚙️ Правила') {
      await handleBotCommand(msg.chat.id, '/rules', msg.from, transport);
      return;
    }
    if (text === '📋 Події') {
      await handleBotCommand(msg.chat.id, '/logs', msg.from, transport);
      return;
    }
    if (text === '🚆 Рейси') {
      await callBotApi('sendMessage', {
        chat_id: msg.chat.id,
        text: buildTrainFilterText('Б'),
        reply_markup: buildTrainFilterKeyboard('Б'),
      });
      return;
    }
    if (text === '🔎 Перевірити') {
      await pollPublicChannelWeb();
      await callBotApi('sendMessage', {
        chat_id: msg.chat.id,
        text: formatBotStatusText(),
        reply_markup: buildBotMenuKeyboard(),
      });
      return;
    }
  }

  const matchedSource = doesChatMatchSource({
    username: msg.chat?.username ?? null,
    chatId: msg.chat?.id ?? null,
    isPrivate,
    forwardFromUsername: msg.forward_from_chat?.username ?? null,
  });

  if (!matchedSource) return;

  const sourceLabel = msg.chat?.username
    ? `@${msg.chat.username}`
    : msg.chat?.title || (isPrivate ? 'Особистий чат (Bot DM)' : String(msg.chat?.id ?? 'Telegram'));

  const result = await processIncomingMessage({
    text,
    sourceLabel,
    transport,
    deliver: true,
  });

  if (isPrivate && msg.chat?.id) {
    const reply =
      result.logEntry.deliveryStatus === 'sent'
        ? `✅ Переслано у ${normalizeTelegramTarget(state.config.targetChannel)}:\n${result.logEntry.outputText}`
        : result.logEntry.action === 'filtered_out'
          ? `🚫 Відфільтровано: ${result.logEntry.reason}`
          : `⚠️ Помилка доставки: ${result.logEntry.deliveryError || result.logEntry.reason}`;
    await callBotApi('sendMessage', {
      chat_id: msg.chat.id,
      text: reply,
    });
  }
}

async function pollBotUpdates(): Promise<void> {
  if (pollingStopped) return;
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return;

  let nextDelayMs = 1200;

  try {
    const res = await fetch(
      `https://api.telegram.org/bot${token}/getUpdates?offset=${pollingOffset}&timeout=20&allowed_updates=${encodeURIComponent(
        JSON.stringify(['message', 'channel_post', 'edited_channel_post', 'callback_query'])
      )}`
    );
    const data = (await res.json()) as {
      ok?: boolean;
      result?: TelegramUpdate[];
      error_code?: number;
      description?: string;
    };

    if (!data.ok) {
      if (data.error_code === 409) {
        capabilities.pollingActive = false;
        refreshActiveTransports();
        const whRes = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`).catch(() => null);
        const whData = whRes
          ? ((await whRes.json().catch(() => null)) as { result?: { url?: string } } | null)
          : null;
        if (whData?.result?.url) {
          capabilities.lastError = null;
          return;
        }
        capabilities.lastError = 'Тимчасовий конфлікт getUpdates (409) — повторна спроба через 15 с';
        nextDelayMs = 15000;
      } else {
        capabilities.lastError = data.description || 'Помилка Bot API getUpdates';
        nextDelayMs = 5000;
      }
    } else if (Array.isArray(data.result)) {
      capabilities.pollingActive = true;
      capabilities.lastError = null;
      refreshActiveTransports();
      for (const update of data.result) {
        if (typeof update.update_id === 'number') {
          pollingOffset = Math.max(pollingOffset, update.update_id + 1);
        }
        await handleTelegramUpdate(update, 'bot_api');
      }
    }
  } catch (err) {
    capabilities.lastError = err instanceof Error ? err.message : 'Мережева помилка Bot API';
    nextDelayMs = 5000;
  }

  if (!pollingStopped) {
    pollingTimer = setTimeout(() => {
      void pollBotUpdates();
    }, nextDelayMs);
  }
}

async function initBotApi(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = (await res.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
    if (data.ok && data.result) {
      capabilities.botUsername = data.result.username ? `@${data.result.username}` : null;
      refreshActiveTransports();
      void configureBotUi();

      const publicUrl = resolvePublicAppUrl().url;
      if (process.env.NODE_ENV === 'production' && publicUrl && !publicUrl.includes('ais-dev-')) {
        const expectedWebhookUrl = `${publicUrl}/api/webhook/telegram`;
        const whRes = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`).catch(() => null);
        const whData = whRes
          ? ((await whRes.json().catch(() => null)) as { result?: { url?: string } } | null)
          : null;

        if (whData?.result?.url === expectedWebhookUrl) {
          pollingStopped = true;
          capabilities.pollingActive = false;
          refreshActiveTransports();
          return;
        }

        const live = await isPublicWebAppLive(publicUrl);
        if (live) {
          const payload: Record<string, string> = { url: expectedWebhookUrl };
          const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
          if (secret) {
            payload.secret_token = secret;
          }
          const setRes = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }).catch(() => null);
          const setData = setRes
            ? ((await setRes.json().catch(() => null)) as { ok?: boolean } | null)
            : null;
          if (setData?.ok) {
            pollingStopped = true;
            capabilities.pollingActive = false;
            capabilities.lastError = null;
            refreshActiveTransports();
            return;
          }
        }
      }

      capabilities.pollingActive = true;
      refreshActiveTransports();
      void pollBotUpdates();
    } else {
      capabilities.lastError = data.description || 'Недійсний TELEGRAM_BOT_TOKEN';
    }
  } catch (err) {
    capabilities.lastError = err instanceof Error ? err.message : 'Не вдалося підключитися до Telegram Bot API';
  }
}

function extractPublicChannelUsername(sourceChat: string): string | null {
  const normalized = normalizeTelegramTarget(sourceChat);
  if (!normalized || normalized === 'me' || normalized === '@any' || /^-?\d+$/.test(normalized)) {
    return null;
  }
  const match = normalized.match(/^@([a-zA-Z0-9_]{3,})$/);
  return match ? match[1] : null;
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

interface ParsedWebChannelPost {
  id: number;
  datetime: string | null;
  text: string;
}

async function fetchPublicChannelPosts(username: string): Promise<ParsedWebChannelPost[]> {
  const res = await fetch(`https://t.me/s/${encodeURIComponent(username)}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; KyivCityExpressRelay/1.0)',
      'Accept-Language': 'uk,en;q=0.8',
    },
  });
  if (!res.ok) {
    throw new Error(`t.me/s/${username} повернув HTTP ${res.status}`);
  }
  const html = await res.text();
  const chunks = html.split('data-post="').slice(1);
  const posts: ParsedWebChannelPost[] = [];
  const lowerUser = username.toLowerCase();

  for (const chunk of chunks) {
    const idMatch = chunk.match(/^([a-zA-Z0-9_]+)\/(\d+)"/);
    if (!idMatch || idMatch[1].toLowerCase() !== lowerUser) continue;
    const id = Number.parseInt(idMatch[2], 10);
    if (Number.isNaN(id)) continue;

    const textMatch = chunk.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const timeMatch = chunk.match(/<time[^>]*datetime="([^"]+)"/);
    const text = textMatch ? decodeTelegramHtml(textMatch[1]) : '';
    if (!text) continue;

    posts.push({
      id,
      datetime: timeMatch?.[1] || null,
      text,
    });
  }

  return posts.sort((a, b) => a.id - b.id);
}

async function pollPublicChannelWeb(): Promise<void> {
  if (channelWebTimer) {
    clearTimeout(channelWebTimer);
    channelWebTimer = null;
  }

  const username = extractPublicChannelUsername(state.config.sourceChat);
  if (!username || capabilities.mtprotoConnected) {
    capabilities.channelWebMonitorActive = false;
    capabilities.channelWebTarget = username;
    capabilities.channelWebLastPostId = username
      ? state.lastSeenChannelPostIds[username.toLowerCase()] ?? null
      : null;
    refreshActiveTransports();
  } else {
    try {
      const posts = await fetchPublicChannelPosts(username);
      const key = username.toLowerCase();
      capabilities.channelWebMonitorActive = true;
      capabilities.channelWebTarget = username;

      if (posts.length > 0) {
        const maxId = posts[posts.length - 1].id;
        const lastSeen = state.lastSeenChannelPostIds[key];

        if (typeof lastSeen !== 'number') {
          state.lastSeenChannelPostIds[key] = maxId;
          capabilities.channelWebLastPostId = maxId;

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
          persistState();
        } else {
          const newPosts = posts.filter((p) => p.id > lastSeen);
          for (const post of newPosts) {
            const postKey = `${key}#${post.id}`;
            if (hasProcessedPostKey(postKey)) {
              state.lastSeenChannelPostIds[key] = Math.max(state.lastSeenChannelPostIds[key] || 0, post.id);
              continue;
            }
            await processIncomingMessage({
              text: post.text,
              sourceLabel: `@${username} (#${post.id})`,
              transport: 'channel_web',
              deliver: true,
              eventTimestampIso: post.datetime ?? undefined,
            });
            recordProcessedPostKey(postKey);
            state.lastSeenChannelPostIds[key] = post.id;
            capabilities.channelWebLastPostId = post.id;
            persistState();
          }
          capabilities.channelWebLastPostId = state.lastSeenChannelPostIds[key] ?? maxId;
        }
      }
      refreshActiveTransports();
    } catch (err) {
      capabilities.channelWebMonitorActive = false;
      capabilities.lastError =
        err instanceof Error ? err.message : `Помилка читання @${username}`;
      refreshActiveTransports();
    }
  }

  lastChannelPollMs = Date.now();
  channelWebTimer = setTimeout(() => {
    void pollPublicChannelWeb();
  }, 30000);
}

async function checkOnScheduleNotice(): Promise<void> {
  const nowMs = Date.now();
  const evalRes = evaluateOnScheduleNotice(state.config, nowMs);
  if (!evalRes.shouldSend) return;
  if (nowMs - lastScheduleAttemptMs < 15 * 60 * 1000) return;

  if (!capabilities.botTokenConfigured && !capabilities.mtprotoConnected) {
    return;
  }

  const windowMinutes = (state.config.onScheduleIntervalHours || 5) * 60;
  for (const variant of ON_SCHEDULE_VARIANTS) {
    if (await isRecentlyPublishedInTarget(variant, windowMinutes)) {
      state.config.lastOnScheduleSentAt = new Date(nowMs).toISOString();
      persistState();
      return;
    }
  }

  const messageText = evalRes.text;
  lastScheduleAttemptMs = nowMs;
  const result = await dispatchToTargetChannel(state.config.targetChannel, messageText);
  const nowIso = new Date(nowMs).toISOString();

  if (result.status === 'sent') {
    state.config.lastOnScheduleSentAt = nowIso;
    markDelivered(messageText);
  }

  appendLog({
    id: crypto.randomUUID(),
    timestamp: nowIso,
    sourceChat: 'Таймер графіка (5 год без затримок)',
    targetChannel: state.config.targetChannel,
    inputText: `Відсутні затримки протягом ${state.config.onScheduleIntervalHours} год (${String(state.config.onScheduleStartHour).padStart(2, '0')}:00–${String(state.config.onScheduleEndHour).padStart(2, '0')}:00 Київ)`,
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

async function initMtproto(): Promise<void> {
  const apiIdRaw = process.env.TELEGRAM_API_ID?.trim();
  const apiHash = process.env.TELEGRAM_API_HASH?.trim();
  const sessionStr = process.env.TELEGRAM_SESSION?.trim();

  if (!apiIdRaw || !apiHash || !sessionStr) return;

  const apiId = Number.parseInt(apiIdRaw, 10);
  if (Number.isNaN(apiId)) {
    capabilities.lastError = 'TELEGRAM_API_ID має бути числом';
    return;
  }

  try {
    const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
      connectionRetries: 5,
    });
    await client.connect();
    const me = await client.getMe();
    capabilities.mtprotoConnected = true;
    capabilities.mtprotoUser =
      me && 'username' in me && me.username
        ? `@${me.username}`
        : me && 'firstName' in me && me.firstName
          ? String(me.firstName)
          : 'Підключено';
    mtprotoClient = client;
    refreshActiveTransports();

    client.addEventHandler(async (event: NewMessageEvent) => {
      const message = event.message;
      const text = message?.message?.trim();
      if (!text) return;

      const chat = await event.getChat().catch(() => null);
      const username = chat && 'username' in chat && typeof chat.username === 'string' ? chat.username : null;
      const title = chat && 'title' in chat && typeof chat.title === 'string' ? chat.title : null;
      const chatId = message.chatId ? String(message.chatId) : null;

      const matched = doesChatMatchSource({
        username,
        chatId,
        isPrivate: Boolean(event.isPrivate),
      });

      if (!matched) return;

      const sourceLabel = username
        ? `@${username}`
        : title || (event.isPrivate ? 'Особистий чат (MTProto)' : chatId || 'MTProto');

      await processIncomingMessage({
        text,
        sourceLabel,
        transport: 'mtproto',
        deliver: true,
      });
    }, new NewMessage({}));
  } catch (err) {
    capabilities.mtprotoConnected = false;
    capabilities.lastError = err instanceof Error ? err.message : 'Помилка підключення MTProto';
    refreshActiveTransports();
  }
}

function validateRuleInput(body: Record<string, unknown>, existing?: FilterRule): FilterRule | { error: string } {
  const name = typeof body.name === 'string' ? body.name.trim() : existing?.name;
  if (!name || name.length > 120) {
    return { error: 'Назва правила є обов’язковою (до 120 символів)' };
  }

  const validTypes = ['train_delay', 'keyword_replace', 'ignore', 'forward_raw'] as const;
  const rawType = typeof body.type === 'string' ? body.type : existing?.type ?? 'keyword_replace';
  if (!validTypes.includes(rawType as (typeof validTypes)[number])) {
    return { error: 'Неприпустимий тип правила' };
  }

  const validMatchModes = ['any', 'all', 'regex'] as const;
  const rawMode = typeof body.matchMode === 'string' ? body.matchMode : existing?.matchMode ?? 'any';
  if (!validMatchModes.includes(rawMode as (typeof validMatchModes)[number])) {
    return { error: 'Неприпустимий режим збігу ключових слів' };
  }

  let keywords: string[] = existing?.keywords ?? [];
  if (Array.isArray(body.keywords)) {
    keywords = body.keywords
      .filter((k): k is string => typeof k === 'string')
      .map((k) => k.trim())
      .filter(Boolean)
      .slice(0, 50);
  }

  const template =
    typeof body.template === 'string' ? body.template.slice(0, 1000) : existing?.template ?? '';
  const description =
    typeof body.description === 'string' ? body.description.trim().slice(0, 300) : existing?.description ?? '';
  const priority =
    typeof body.priority === 'number' && Number.isFinite(body.priority)
      ? Math.max(1, Math.min(999, Math.round(body.priority)))
      : existing?.priority ?? state.rules.length + 1;

  const validStoppageActions = ['none', 'start', 'resume'] as const;
  const rawStoppageAction =
    typeof body.stoppageAction === 'string' &&
    validStoppageActions.includes(body.stoppageAction as (typeof validStoppageActions)[number])
      ? (body.stoppageAction as FilterRule['stoppageAction'])
      : existing?.stoppageAction ?? 'none';

  const templateVariants = Array.isArray(body.templateVariants)
    ? body.templateVariants
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim().slice(0, 1000))
        .filter(Boolean)
        .slice(0, 20)
    : existing?.templateVariants;

  return {
    id: existing?.id ?? `rule-${crypto.randomUUID().slice(0, 8)}`,
    name,
    description,
    type: rawType as FilterRule['type'],
    enabled: typeof body.enabled === 'boolean' ? body.enabled : existing?.enabled ?? true,
    priority,
    keywords,
    matchMode: rawMode as FilterRule['matchMode'],
    caseSensitive: typeof body.caseSensitive === 'boolean' ? body.caseSensitive : existing?.caseSensitive ?? false,
    template,
    ...(templateVariants && templateVariants.length > 0 ? { templateVariants } : {}),
    respectTrainFilter:
      typeof body.respectTrainFilter === 'boolean'
        ? body.respectTrainFilter
        : existing?.respectTrainFilter ?? false,
    stoppageAction: rawStoppageAction,
  };
}

function buildStandaloneScript(): string {
  const serializedConfig = JSON.stringify(
    {
      sourceChat: state.config.sourceChat,
      targetChannel: state.config.targetChannel,
      trainFilter: state.config.trainFilter,
      deduplicateMinutes: state.config.deduplicateMinutes,
      onScheduleEnabled: state.config.onScheduleEnabled,
      onScheduleIntervalHours: state.config.onScheduleIntervalHours,
      onScheduleStartHour: state.config.onScheduleStartHour,
      onScheduleEndHour: state.config.onScheduleEndHour,
      allowedAdmins: ALLOWED_PANEL_USERNAMES,
      rules: state.rules,
    },
    null,
    2
  );

  return `// Автономний скрипт 24/7 для Kyiv City Express Relay (Node.js 20+)
// Працює навіть лише з TELEGRAM_BOT_TOKEN (читає t.me/s/ + команди бота)
// Опціонально для MTProto: npm install telegram
// Запуск: TELEGRAM_BOT_TOKEN=xxx node kyiv-city-express-relay.mjs

import 'dotenv/config';

const BRIDGE_CONFIG = ${serializedConfig};
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
const ALLOWED_ADMINS = new Set((BRIDGE_CONFIG.allowedAdmins || []).map((u) => u.toLowerCase()));

function normalizeTarget(v) {
  const m = String(v || '').trim().match(/(?:https?:\\/\\/)?(?:t\\.me|telegram\\.me)\\/([a-zA-Z0-9_]+)/i);
  return m ? '@' + m[1] : String(v || '').trim();
}

function normalizeTrain(raw) {
  const c = raw.trim().toUpperCase().replace(/[\\s-]+/g, '');
  return c.replace(/^B/, 'Б').replace(/^A/, 'А');
}

function extractTrain(text) {
  const m = /(?:^|[^\\p{L}\\p{N}])([АБABабab]\\s*-?\\s*\\d{1,2})(?![\\p{L}\\p{N}])/gu.exec(text);
  return m ? normalizeTrain(m[1]) : null;
}

function extractMinutes(text) {
  const trigger = '(?:затриму(?:є|е|ватиме)ться|затримк(?:а|и|ою|у|і)|опізн(?:енн[яію]|ю[єе]ться)|відставанн[яію](?:\\\\s+від\\\\s+графіка)?)';
  const filler = '\\\\s+(?:орієнтовно\\\\s+|приблизно\\\\s+|в\\\\s+межах\\\\s+|на\\\\s+|до\\\\s+|понад\\\\s+|більше\\\\s+(?:ніж\\\\s+)?|близько\\\\s+|майже\\\\s+|~\\\\s*)*';
  const hourUnit = '(?:(?:годин[аиу]?|год\\\\.?|г\\\\.?|hrs?|hours?|h)(?![\\\\p{L}]))';
  const minUnit = '(?:(?:хвилин[уиа]?|хв\\\\.?|mins?|minutes?|m)(?![\\\\p{L}]))';
  const joiner = '(?:[\\\\s,]+(?:і|та|й)?\\\\s*|\\\\s*)';
  const toTotal = (h, m) => {
    const t = Math.round(h * 60 + m);
    return !Number.isNaN(t) && t > 0 && t <= 720 ? t : null;
  };
  for (const p of [
    new RegExp(trigger + filler + '(\\\\d{1,2})\\\\s*' + hourUnit + joiner + '(\\\\d{1,2})\\\\s*' + minUnit, 'iu'),
    new RegExp('\\\\+\\\\s*~?\\\\s*(\\\\d{1,2})\\\\s*' + hourUnit + joiner + '(\\\\d{1,2})\\\\s*' + minUnit, 'iu'),
    new RegExp('на\\\\s+(\\\\d{1,2})\\\\s*' + hourUnit + joiner + '(\\\\d{1,2})\\\\s*' + minUnit + '\\\\s+(?:пізніше|довше)', 'iu'),
    new RegExp(trigger + filler + '(\\\\d{1,2}):([0-5]\\\\d)(?!\\\\d)', 'iu'),
    /\\+\\s*~?\\s*(\\d{1,2}):([0-5]\\d)(?!\\d)/u,
  ]) {
    const m = p.exec(text);
    if (m) {
      const v = toTotal(parseInt(m[1], 10), parseInt(m[2], 10));
      if (v !== null) return v;
    }
  }
  if (new RegExp(trigger + filler + 'півтори\\\\s+години', 'iu').test(text)) return 90;
  if (new RegExp(trigger + filler + 'пів\\\\s*години', 'iu').test(text)) return 30;
  for (const p of [
    new RegExp(trigger + filler + '(\\\\d{1,2}(?:[.,]\\\\d{1,2})?)\\\\s*' + hourUnit, 'iu'),
    new RegExp('\\\\+\\\\s*~?\\\\s*(\\\\d{1,2}(?:[.,]\\\\d{1,2})?)\\\\s*' + hourUnit, 'iu'),
  ]) {
    const m = p.exec(text);
    if (m) {
      const v = toTotal(parseFloat(m[1].replace(',', '.')), 0);
      if (v !== null) return v;
    }
  }
  for (const p of [
    new RegExp(trigger + filler + '(\\\\d{1,3})\\\\s*' + minUnit, 'iu'),
    new RegExp('\\\\+\\\\s*~?\\\\s*(\\\\d{1,3})\\\\s*' + minUnit, 'iu'),
    new RegExp('на\\\\s+(\\\\d{1,3})\\\\s*' + minUnit + '\\\\s+(?:пізніше|довше)', 'iu'),
  ]) {
    const m = p.exec(text);
    if (m) {
      const v = toTotal(0, parseInt(m[1], 10));
      if (v !== null) return v;
    }
  }
  return null;
}

function minutesWord(n) {
  const a = Math.abs(n) % 100, d = a % 10;
  if (a >= 11 && a <= 19) return 'хвилин';
  if (d === 1) return 'хвилина';
  if (d >= 2 && d <= 4) return 'хвилини';
  return 'хвилин';
}

let stoppageStartedAtMs = null;
let lastDelayOrStoppageMs = 0;
let lastOnScheduleSentMs = 0;

function calcDelayRange() {
  if (!stoppageStartedAtMs) return { elapsed: null, min: 10, max: 20 };
  const elapsed = Math.max(1, Math.round((Date.now() - stoppageStartedAtMs) / 60000));
  const min = Math.max(5, Math.round((elapsed * 0.8) / 5) * 5);
  const max = Math.max(min + 5, Math.round((elapsed * 1.15) / 5) * 5);
  return { elapsed, min, max };
}

function matchesKeywords(text, rule) {
  const kws = (rule.keywords || []).map((k) => k.trim()).filter(Boolean);
  if (kws.length === 0) return true;
  if (rule.matchMode === 'regex') {
    return kws.some((pat) => {
      try { return new RegExp(pat, rule.caseSensitive ? 'u' : 'iu').test(text); } catch { return false; }
    });
  }
  const hay = rule.caseSensitive ? text : text.toLowerCase();
  return rule.matchMode === 'all'
    ? kws.every((k) => hay.includes(rule.caseSensitive ? k : k.toLowerCase()))
    : kws.some((k) => hay.includes(rule.caseSensitive ? k : k.toLowerCase()));
}

function pickVariant(rule, seed, fallback) {
  const list = Array.isArray(rule.templateVariants)
    ? rule.templateVariants.map((v) => v.trim()).filter(Boolean)
    : [];
  const pool = list.length > 0 ? list : [rule.template || fallback].filter(Boolean);
  if (pool.length === 0) return fallback;
  if (pool.length === 1) return pool[0];
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return pool[(h >>> 0) % pool.length];
}

function evaluate(text, eventMs = Date.now()) {
  const range = calcDelayRange();
  const sorted = [...BRIDGE_CONFIG.rules].filter((r) => r.enabled).sort((a, b) => a.priority - b.priority);
  const d = new Date(eventMs);
  const dayKey = d.toISOString().slice(0, 10);
  const hourBucket = Math.floor(d.getUTCHours() / 2);

  for (const rule of sorted) {
    if (rule.type === 'ignore' && matchesKeywords(text, rule)) return null;
    if (rule.type === 'train_delay' && matchesKeywords(text, rule)) {
      const segs = text.split(/\\n+/).flatMap((l) => l.split(/(?=➡️)/u));
      const outs = [];
      for (const seg of segs) {
        const train = extractTrain(seg);
        const minutes = extractMinutes(seg);
        if (!train || minutes === null) continue;
        if (BRIDGE_CONFIG.trainFilter.mode === 'whitelist') {
          const allowed = new Set(BRIDGE_CONFIG.trainFilter.allowedTrains.map(normalizeTrain));
          if (!allowed.has(train)) continue;
        }
        const tpl = pickVariant(rule, 'delay:' + dayKey + ':' + train + ':' + minutes, '⭕️{train} +{minutes} {minutes_word}.');
        outs.push(
          tpl
            .replace(/\\{train\\}/g, train)
            .replace(/\\{minutes\\}/g, String(minutes))
            .replace(/\\{minutes_word\\}/g, minutesWord(minutes))
            .replace(/\\{original\\}/g, text)
        );
      }
      if (outs.length > 0) {
        lastDelayOrStoppageMs = Math.max(lastDelayOrStoppageMs, eventMs);
        return outs.join('\\n');
      }
    }
    if (rule.type === 'keyword_replace' && matchesKeywords(text, rule)) {
      const seed =
        rule.stoppageAction === 'start'
          ? 'stop:' + dayKey + ':' + hourBucket
          : rule.stoppageAction === 'resume'
            ? 'resume:' + dayKey + ':' + hourBucket + ':' + range.min + '-' + range.max
            : 'rule:' + rule.id + ':' + dayKey + ':' + hourBucket + ':' + text.slice(0, 60);
      const tpl = pickVariant(rule, seed, rule.template);
      const out = tpl
        .replace(/\\{delay_min\\}/g, String(range.min))
        .replace(/\\{delay_max\\}/g, String(range.max))
        .replace(/\\{stoppage_minutes\\}/g, range.elapsed !== null ? String(range.elapsed) : '—')
        .replace(/\\{original\\}/g, text);
      if (rule.stoppageAction === 'start') {
        stoppageStartedAtMs = eventMs;
        lastDelayOrStoppageMs = Math.max(lastDelayOrStoppageMs, eventMs);
      }
      if (rule.stoppageAction === 'resume') {
        stoppageStartedAtMs = null;
        lastDelayOrStoppageMs = Math.max(lastDelayOrStoppageMs, eventMs);
      }
      return out;
    }
  }
  return null;
}

async function botCall(method, body) {
  if (!BOT_TOKEN) return null;
  const res = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function sendToChannel(text) {
  const target = normalizeTarget(BRIDGE_CONFIG.targetChannel);
  return botCall('sendMessage', { chat_id: target, text, disable_web_page_preview: true });
}

let lastPostId = null;

async function pollPublicChannel() {
  const src = normalizeTarget(BRIDGE_CONFIG.sourceChat);
  if (!src.startsWith('@')) return;
  const uname = src.slice(1);
  try {
    const html = await fetch('https://t.me/s/' + encodeURIComponent(uname)).then((r) => r.text());
    const posts = [];
    for (const chunk of html.split('data-post="').slice(1)) {
      const mId = chunk.match(/^([a-zA-Z0-9_]+)\\/(\\d+)"/);
      if (!mId || mId[1].toLowerCase() !== uname.toLowerCase()) continue;
      const mTxt = chunk.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\\s\\S]*?)<\\/div>/);
      const mTime = chunk.match(/<time[^>]*datetime="([^"]+)"/);
      if (!mTxt) continue;
      const text = mTxt[1]
        .replace(/<br\\s*\\/?>/gi, '\\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim();
      posts.push({ id: Number(mId[2]), timeMs: mTime ? Date.parse(mTime[1]) : Date.now(), text });
    }
    posts.sort((a, b) => a.id - b.id);
    if (posts.length === 0) return;
    if (lastPostId === null) {
      lastPostId = posts[posts.length - 1].id;
      console.log('Моніторинг каналу @' + uname + ' активний (старт з #' + lastPostId + ')');
      return;
    }
    for (const p of posts.filter((x) => x.id > lastPostId)) {
      lastPostId = p.id;
      const out = evaluate(p.text, p.timeMs);
      if (out) {
        await sendToChannel(out);
        console.log('Переслано #' + p.id + ':', out);
      }
    }
  } catch (err) {
    console.error('Помилка читання t.me/s/' + uname + ':', err.message);
  }
}

async function checkSchedule() {
  if (!BRIDGE_CONFIG.onScheduleEnabled || stoppageStartedAtMs) return;
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const map = Object.fromEntries(fmt.formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const hour = map.hour === 24 ? 0 : map.hour;
  const startH = BRIDGE_CONFIG.onScheduleStartHour ?? 6;
  const endH = BRIDGE_CONFIG.onScheduleEndHour ?? 22;
  if (hour < startH || hour >= endH) return;
  const offset = Math.round((Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second) - now.getTime()) / 60000) * 60000;
  const todayStartMs = Date.UTC(map.year, map.month - 1, map.day, startH, 0, 0) - offset;
  const sinceMs = Math.max(todayStartMs, lastDelayOrStoppageMs, lastOnScheduleSentMs);
  const intervalMs = (BRIDGE_CONFIG.onScheduleIntervalHours || 5) * 3600 * 1000;
  if (Date.now() - sinceMs >= intervalMs) {
    const res = await sendToChannel('Кільцева за розкладом✅️');
    if (res?.ok) {
      lastOnScheduleSentMs = Date.now();
      console.log('Надіслано автозвіт: Кільцева за розкладом✅️');
    }
  }
}

import http from 'node:http';

let relayEnabled = true;
const recentEvents = [];

function statusSummary() {
  const r = calcDelayRange();
  return [
    '🚆 Панель керування 24/7 (Kyiv City Express)',
    'Маршрут: ' + normalizeTarget(BRIDGE_CONFIG.sourceChat) + ' -> ' + normalizeTarget(BRIDGE_CONFIG.targetChannel),
    'Трансляція: ' + (relayEnabled ? '🟢 активна' : '⏸ пауза'),
    'Монітор каналу: кожні 30 с (останній пост #' + (lastPostId || '—') + ')',
    stoppageStartedAtMs ? ('Таймер зупинки: ' + r.elapsed + ' хв (прогноз ' + r.min + '-' + r.max + ' хв)') : 'Таймер зупинки: не активний',
  ].join('\\n');
}

function menuMarkup() {
  return {
    inline_keyboard: [
      [
        { text: '🚨 Загроза', callback_data: 's_stop' },
        { text: '✅ Поїхала', callback_data: 's_resume' },
      ],
      [
        { text: relayEnabled ? '⏸ Пауза' : '▶️ Увімкнути', callback_data: 's_toggle' },
        { text: '🔎 Перевірити канал', callback_data: 's_poll' },
      ],
      [
        { text: '📋 Події', callback_data: 's_logs' },
        { text: '🔄 Скинути таймер', callback_data: 's_clear' },
      ],
    ],
  };
}

let botOffset = 0;
async function pollBot() {
  try {
    const res = await fetch('https://api.telegram.org/bot' + BOT_TOKEN + '/getUpdates?timeout=20&offset=' + botOffset);
    const data = await res.json();
    if (data.ok && Array.isArray(data.result)) {
      for (const u of data.result) {
        botOffset = Math.max(botOffset, u.update_id + 1);
        if (u.callback_query) {
          const cq = u.callback_query;
          const uname = (cq.from?.username || '').toLowerCase();
          if (!ALLOWED_ADMINS.has(uname)) {
            await botCall('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ Доступ заборонено', show_alert: true });
            continue;
          }
          const cid = cq.message?.chat?.id;
          const d = cq.data;
          await botCall('answerCallbackQuery', { callback_query_id: cq.id });
          if (d === 's_toggle') {
            relayEnabled = !relayEnabled;
            if (cid) await botCall('sendMessage', { chat_id: cid, text: statusSummary(), reply_markup: menuMarkup() });
          } else if (d === 's_poll') {
            await pollPublicChannel();
            if (cid) await botCall('sendMessage', { chat_id: cid, text: statusSummary(), reply_markup: menuMarkup() });
          } else if (d === 's_clear') {
            stoppageStartedAtMs = null;
            if (cid) await botCall('sendMessage', { chat_id: cid, text: statusSummary(), reply_markup: menuMarkup() });
          } else if (d === 's_stop') {
            const out = evaluate('Через підвищену загрозу для столиці поїзди не курсують');
            if (out) { await sendToChannel(out); recentEvents.unshift(out); }
            if (cid) await botCall('sendMessage', { chat_id: cid, text: '✅ Надіслано:\\n' + out, reply_markup: menuMarkup() });
          } else if (d === 's_resume') {
            const out = evaluate('✅️Після безпекових зупинок відновили рух кільцем.');
            if (out) { await sendToChannel(out); recentEvents.unshift(out); }
            if (cid) await botCall('sendMessage', { chat_id: cid, text: '✅ Надіслано:\\n' + out, reply_markup: menuMarkup() });
          } else if (d === 's_logs') {
            if (cid) await botCall('sendMessage', { chat_id: cid, text: recentEvents.slice(0, 8).join('\\n---\\n') || 'Подій поки немає', reply_markup: menuMarkup() });
          }
          continue;
        }
        const msg = u.message;
        if (!msg?.chat?.id || !msg?.text) continue;
        const uname = (msg.from?.username || '').toLowerCase();
        if (!ALLOWED_ADMINS.has(uname)) {
          await botCall('sendMessage', { chat_id: msg.chat.id, text: '⛔ Доступ заборонено.' });
          continue;
        }
        const cmd = msg.text.trim().split(/\\s+/)[0].toLowerCase();
        if (cmd === '/stop') {
          const out = evaluate('Через підвищену загрозу для столиці поїзди не курсують');
          if (out) { await sendToChannel(out); recentEvents.unshift(out); }
          await botCall('sendMessage', { chat_id: msg.chat.id, text: '✅ Надіслано: ' + out, reply_markup: menuMarkup() });
        } else if (cmd === '/resume') {
          const out = evaluate('✅️Після безпекових зупинок відновили рух кільцем.');
          if (out) { await sendToChannel(out); recentEvents.unshift(out); }
          await botCall('sendMessage', { chat_id: msg.chat.id, text: '✅ Надіслано: ' + out, reply_markup: menuMarkup() });
        } else if (cmd === '/start' || cmd === '/menu' || cmd === '/panel' || cmd === '/status') {
          await botCall('sendMessage', { chat_id: msg.chat.id, text: statusSummary(), reply_markup: menuMarkup() });
        } else if (relayEnabled) {
          const out = evaluate(msg.text);
          if (out) {
            await sendToChannel(out);
            recentEvents.unshift(out);
            await botCall('sendMessage', { chat_id: msg.chat.id, text: '✅ Переслано:\\n' + out });
          }
        }
      }
    }
  } catch {}
  setTimeout(pollBot, 1200);
}

if (!BOT_TOKEN) {
  console.error('Задайте TELEGRAM_BOT_TOKEN');
  process.exit(1);
}

const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, lastPostId }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(statusSummary());
}).listen(port, '0.0.0.0', () => console.log('HTTP статус 24/7 на порту', port));

console.log('Kyiv City Express Relay 24/7 запущено:', normalizeTarget(BRIDGE_CONFIG.sourceChat), '->', normalizeTarget(BRIDGE_CONFIG.targetChannel));
pollPublicChannel();
setInterval(pollPublicChannel, 30000);
setInterval(checkSchedule, 60000);
pollBot();
`;
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    const now = Date.now();
    if (now - lastChannelPollMs > 28000) {
      lastChannelPollMs = now;
      void pollPublicChannelWeb();
      void checkOnScheduleNotice();
    }
    res.json({
      ok: true,
      botUsername: capabilities.botUsername,
      lastPostId: capabilities.channelWebLastPostId,
    });
  });

  app.get('/api/auth/session', (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    const verified = token ? verifyPanelToken(token) : { valid: false };
    res.json({
      authenticated: verified.valid,
      username: verified.username ?? null,
      botUsername: capabilities.botUsername,
      botTokenConfigured: capabilities.botTokenConfigured,
      webAppUrl: capabilities.webAppUrl,
      isDevPreviewUrl: capabilities.isDevPreviewUrl,
      allowedUsers: ALLOWED_PANEL_USERNAMES.map((u) => `@${u}`),
    });
  });

  app.post('/api/auth/telegram-webapp', (req: Request, res: Response) => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!botToken) {
      res.status(503).json({
        error: 'TELEGRAM_BOT_TOKEN не налаштовано на сервері для перевірки Telegram Mini App',
      });
      return;
    }

    const initData = typeof (req.body as { initData?: unknown })?.initData === 'string'
      ? (req.body as { initData: string }).initData
      : '';
    if (!initData) {
      res.status(400).json({ error: 'Відсутні дані авторизації Telegram Mini App' });
      return;
    }

    const verified = verifyTelegramInitData(initData, botToken);
    if (!verified.ok || !verified.username) {
      res.status(403).json({ error: verified.error || 'Доступ заборонено' });
      return;
    }

    const token = signPanelToken(verified.username);
    res.json({ token, username: verified.username });
  });

  app.post('/api/auth/challenge', (_req: Request, res: Response) => {
    pruneChallenges();
    if (loginChallenges.size >= 200) {
      const oldestKey = loginChallenges.keys().next().value;
      if (oldestKey) loginChallenges.delete(oldestKey);
    }
    const id = crypto.randomBytes(12).toString('hex');
    const code = String(crypto.randomInt(100000, 999999));
    const expiresAt = Date.now() + 5 * 60 * 1000;

    loginChallenges.set(id, {
      id,
      code,
      status: 'pending',
      expiresAt,
    });

    res.json({
      challengeId: id,
      code,
      botUsername: capabilities.botUsername,
      botTokenConfigured: capabilities.botTokenConfigured,
      expiresAt,
    });
  });

  app.get('/api/auth/challenge/:id', (req: Request, res: Response) => {
    pruneChallenges();
    const ch = loginChallenges.get(String(req.params.id || ''));
    if (!ch) {
      res.status(404).json({ status: 'expired' });
      return;
    }
    if (ch.status === 'rejected') {
      loginChallenges.delete(ch.id);
      res.json({ status: 'rejected', error: ch.error || 'Доступ заборонено' });
      return;
    }
    if (ch.status === 'approved' && ch.username) {
      const token = signPanelToken(ch.username);
      const username = ch.username;
      loginChallenges.delete(ch.id);
      res.json({ status: 'approved', token, username });
      return;
    }
    res.json({ status: 'pending' });
  });

  app.get('/api/state', requirePanelAuth, (_req: Request, res: Response) => {
    res.json({
      config: state.config,
      rules: state.rules,
      logs: state.logs,
      capabilities,
    });
  });

  app.put('/api/config', requirePanelAuth, (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Некоректні дані конфігурації' });
      return;
    }

    const sourceChat =
      typeof body.sourceChat === 'string' ? body.sourceChat.trim().slice(0, 200) : state.config.sourceChat;
    const targetChannel =
      typeof body.targetChannel === 'string'
        ? body.targetChannel.trim().slice(0, 200)
        : state.config.targetChannel;
    const sourceLabel =
      typeof body.sourceLabel === 'string' ? body.sourceLabel.trim().slice(0, 120) : state.config.sourceLabel;
    const targetLabel =
      typeof body.targetLabel === 'string' ? body.targetLabel.trim().slice(0, 120) : state.config.targetLabel;
    const sourceType =
      body.sourceType === 'personal_chat' || body.sourceType === 'channel'
        ? body.sourceType
        : state.config.sourceType;
    const relayEnabled =
      typeof body.relayEnabled === 'boolean' ? body.relayEnabled : state.config.relayEnabled;
    const forwardUnmatched =
      typeof body.forwardUnmatched === 'boolean'
        ? body.forwardUnmatched
        : state.config.forwardUnmatched;
    const deduplicateMinutes =
      typeof body.deduplicateMinutes === 'number' && Number.isFinite(body.deduplicateMinutes)
        ? Math.max(0, Math.min(120, Math.round(body.deduplicateMinutes)))
        : state.config.deduplicateMinutes;

    let nextTrainFilter = state.config.trainFilter;
    if (body.trainFilter && typeof body.trainFilter === 'object') {
      const tf = body.trainFilter as Record<string, unknown>;
      const validModes = ['all', 'whitelist', 'blacklist'] as const;
      const mode = validModes.includes(tf.mode as (typeof validModes)[number])
        ? (tf.mode as ChannelConfig['trainFilter']['mode'])
        : state.config.trainFilter.mode;

      const allowedTrains = Array.isArray(tf.allowedTrains)
        ? Array.from(
            new Set(
              tf.allowedTrains
                .filter((t): t is string => typeof t === 'string')
                .map(normalizeTrainCode)
                .filter(Boolean)
            )
          ).slice(0, 100)
        : state.config.trainFilter.allowedTrains;

      const excludedTrains = Array.isArray(tf.excludedTrains)
        ? Array.from(
            new Set(
              tf.excludedTrains
                .filter((t): t is string => typeof t === 'string')
                .map(normalizeTrainCode)
                .filter(Boolean)
            )
          ).slice(0, 100)
        : state.config.trainFilter.excludedTrains;

      const allowedDirections = Array.isArray(tf.allowedDirections)
        ? tf.allowedDirections.filter((d): d is 'Б' | 'А' => d === 'Б' || d === 'А')
        : state.config.trainFilter.allowedDirections;

      nextTrainFilter = {
        mode,
        allowedTrains,
        excludedTrains,
        allowedDirections: allowedDirections.length > 0 ? allowedDirections : ['Б', 'А'],
      };
    }

    const stoppageStartedAt =
      body.stoppageStartedAt === null
        ? null
        : typeof body.stoppageStartedAt === 'string' && !Number.isNaN(Date.parse(body.stoppageStartedAt))
          ? body.stoppageStartedAt
          : state.config.stoppageStartedAt;

    const onScheduleEnabled =
      typeof body.onScheduleEnabled === 'boolean'
        ? body.onScheduleEnabled
        : state.config.onScheduleEnabled;
    const onScheduleIntervalHours =
      typeof body.onScheduleIntervalHours === 'number' && Number.isFinite(body.onScheduleIntervalHours)
        ? Math.max(1, Math.min(24, Math.round(body.onScheduleIntervalHours)))
        : state.config.onScheduleIntervalHours;
    const onScheduleStartHour =
      typeof body.onScheduleStartHour === 'number' && Number.isFinite(body.onScheduleStartHour)
        ? Math.max(0, Math.min(23, Math.round(body.onScheduleStartHour)))
        : state.config.onScheduleStartHour;
    const onScheduleEndHour =
      typeof body.onScheduleEndHour === 'number' && Number.isFinite(body.onScheduleEndHour)
        ? Math.max(1, Math.min(24, Math.round(body.onScheduleEndHour)))
        : state.config.onScheduleEndHour;

    state.config = {
      sourceChat,
      sourceLabel,
      sourceType,
      targetChannel,
      targetLabel,
      relayEnabled,
      deduplicateMinutes,
      forwardUnmatched,
      stoppageStartedAt,
      onScheduleEnabled,
      onScheduleIntervalHours,
      onScheduleStartHour,
      onScheduleEndHour,
      lastDelayOrStoppageAt: state.config.lastDelayOrStoppageAt,
      lastOnScheduleSentAt: state.config.lastOnScheduleSentAt,
      trainFilter: nextTrainFilter,
    };

    persistState();
    void pollPublicChannelWeb();
    res.json({ config: state.config });
  });

  app.post('/api/stoppage', requirePanelAuth, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = body.action;
    if (action === 'clear') {
      state.config.stoppageStartedAt = null;
    } else if (action === 'start') {
      state.config.stoppageStartedAt = new Date().toISOString();
    } else if (action === 'set_minutes_ago') {
      const mins =
        typeof body.minutesAgo === 'number' && Number.isFinite(body.minutesAgo)
          ? Math.max(1, Math.min(360, Math.round(body.minutesAgo)))
          : 20;
      state.config.stoppageStartedAt = new Date(Date.now() - mins * 60000).toISOString();
    } else {
      res.status(400).json({ error: 'Неприпустима дія для таймера зупинки' });
      return;
    }
    persistState();
    res.json({ config: state.config });
  });

  app.post('/api/rules', requirePanelAuth, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const validated = validateRuleInput(body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }
    state.rules = [...state.rules, validated];
    persistState();
    res.status(201).json({ rule: validated, rules: state.rules });
  });

  app.put('/api/rules/:id', requirePanelAuth, (req: Request, res: Response) => {
    const existing = state.rules.find((r) => r.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Правило не знайдено' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const validated = validateRuleInput(body, existing);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }
    state.rules = state.rules.map((r) => (r.id === existing.id ? validated : r));
    persistState();
    res.json({ rule: validated, rules: state.rules });
  });

  app.delete('/api/rules/:id', requirePanelAuth, (req: Request, res: Response) => {
    const exists = state.rules.some((r) => r.id === req.params.id);
    if (!exists) {
      res.status(404).json({ error: 'Правило не знайдено' });
      return;
    }
    state.rules = state.rules.filter((r) => r.id !== req.params.id);
    persistState();
    res.json({ rules: state.rules });
  });

  app.post('/api/rules/reset', requirePanelAuth, (_req: Request, res: Response) => {
    state.rules = structuredClone(DEFAULT_RULES);
    persistState();
    res.json({ rules: state.rules });
  });

  app.post('/api/simulate', requirePanelAuth, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof body.text === 'string' ? body.text : '';
    const deliver = Boolean(body.deliver);
    if (!text.trim() || text.length > 4000) {
      res.status(400).json({ error: 'Введіть текст повідомлення (від 1 до 4000 символів)' });
      return;
    }

    const result = await processIncomingMessage({
      text,
      sourceLabel: state.config.sourceChat || 'Тестовий симулятор',
      transport: 'simulator',
      deliver,
    });

    res.json({ ...result, config: state.config });
  });

  app.delete('/api/logs', requirePanelAuth, (_req: Request, res: Response) => {
    state.logs = [];
    dedupeMap.clear();
    persistState();
    res.json({ logs: [] });
  });

  app.post('/api/webhook/telegram', async (req: Request, res: Response) => {
    const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (configuredSecret) {
      const provided = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      const expectedBuf = Buffer.from(configuredSecret);
      const providedBuf = Buffer.from(provided);
      if (
        expectedBuf.length !== providedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, providedBuf)
      ) {
        res.status(403).json({ error: 'Invalid webhook secret' });
        return;
      }
    }

    const now = Date.now();
    if (now - lastChannelPollMs > 28000) {
      lastChannelPollMs = now;
      void pollPublicChannelWeb();
      void checkOnScheduleNotice();
    }

    const update = req.body as TelegramUpdate;
    if (update && typeof update.update_id === 'number') {
      await handleTelegramUpdate(update, 'webhook');
    }
    res.json({ ok: true });
  });

  app.post('/api/telegram/register-webhook', requirePanelAuth, async (req: Request, res: Response) => {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN не налаштовано у змінних оточення' });
      return;
    }

    const mode = (req.body as { mode?: string })?.mode === 'polling' ? 'polling' : 'webhook';
    if (mode === 'polling') {
      const resp = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`);
      const data = (await resp.json()) as { ok?: boolean; description?: string };
      if (!data.ok) {
        res.status(400).json({ error: data.description || 'Не вдалося вимкнути webhook' });
        return;
      }
      pollingStopped = false;
      capabilities.pollingActive = true;
      refreshActiveTransports();
      void pollBotUpdates();
      res.json({ ok: true, mode: 'polling', capabilities });
      return;
    }

    const publicUrl = resolvePublicAppUrl().url;
    if (!publicUrl) {
      res.status(400).json({ error: 'Публічний HTTPS URL (APP_URL або TELEGRAM_WEBAPP_URL) не визначено для реєстрації webhook' });
      return;
    }

    const webhookUrl = `${publicUrl}/api/webhook/telegram`;
    const payload: Record<string, string> = { url: webhookUrl };
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (secret) {
      payload.secret_token = secret;
    }

    const resp = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await resp.json()) as { ok?: boolean; description?: string };
    if (!data.ok) {
      res.status(400).json({ error: data.description || 'Не вдалося зареєструвати webhook' });
      return;
    }

    if (pollingTimer) {
      clearTimeout(pollingTimer);
      pollingTimer = null;
    }
    capabilities.pollingActive = false;
    refreshActiveTransports();
    res.json({ ok: true, mode: 'webhook', webhookUrl, capabilities });
  });

  app.post('/api/telegram/check', requirePanelAuth, async (_req: Request, res: Response) => {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      res.json({
        ok: false,
        botValid: false,
        botUsername: null,
        channelAccessible: false,
        channelAdmin: false,
        canPostMessages: false,
        updateMode: 'none',
        pendingUpdates: 0,
        message: 'Змінну TELEGRAM_BOT_TOKEN ще не додано в Secrets.',
      });
      return;
    }

    try {
      const meRes = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const meData = (await meRes.json()) as {
        ok?: boolean;
        result?: { id?: number; username?: string; first_name?: string };
        description?: string;
      };

      if (!meData.ok || !meData.result?.id) {
        capabilities.lastError = meData.description || 'Недійсний токен бота';
        res.json({
          ok: false,
          botValid: false,
          botUsername: null,
          channelAccessible: false,
          channelAdmin: false,
          canPostMessages: false,
          updateMode: 'none',
          pendingUpdates: 0,
          message: meData.description || 'Telegram відхилив токен бота.',
        });
        return;
      }

      const botId = meData.result.id;
      const botUsername = meData.result.username ? `@${meData.result.username}` : meData.result.first_name || 'Bot';
      capabilities.botTokenConfigured = true;
      capabilities.botUsername = botUsername;

      const whRes = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
      const whData = (await whRes.json()) as {
        ok?: boolean;
        result?: { url?: string; pending_update_count?: number; last_error_message?: string };
      };
      const webhookUrl = whData.result?.url || '';
      const pendingUpdates = whData.result?.pending_update_count || 0;
      const updateMode = webhookUrl ? 'webhook' : capabilities.pollingActive ? 'polling' : 'ready';

      if (!webhookUrl && !capabilities.pollingActive && !pollingStopped) {
        capabilities.pollingActive = true;
        refreshActiveTransports();
        void pollBotUpdates();
      } else {
        refreshActiveTransports();
      }
      void configureBotUi();

      const targetChat = normalizeTelegramTarget(state.config.targetChannel);
      let channelAccessible = false;
      let channelAdmin = false;
      let canPostMessages = false;
      let channelNote = '';

      if (targetChat) {
        const memberRes = await fetch(
          `https://api.telegram.org/bot${token}/getChatMember?chat_id=${encodeURIComponent(targetChat)}&user_id=${botId}`
        );
        const memberData = (await memberRes.json()) as {
          ok?: boolean;
          result?: { status?: string; can_post_messages?: boolean };
          description?: string;
        };

        if (memberData.ok && memberData.result) {
          channelAccessible = true;
          const st = memberData.result.status;
          channelAdmin = st === 'administrator' || st === 'creator';
          canPostMessages =
            st === 'creator' || (st === 'administrator' && memberData.result.can_post_messages !== false);
          channelNote = canPostMessages
            ? `Бот має права адміністратора у ${targetChat} та може публікувати пости.`
            : `Бот присутній у ${targetChat} (статус: ${st}), але без права публікації повідомлень.`;
        } else {
          channelNote =
            memberData.description ||
            `Бот ще не доданий адміністратором у ${targetChat} або канал недоступний.`;
        }
      }

      res.json({
        ok: true,
        botValid: true,
        botUsername,
        channelAccessible,
        channelAdmin,
        canPostMessages,
        updateMode,
        webhookUrl: webhookUrl || null,
        pendingUpdates,
        webhookLastError: whData.result?.last_error_message || null,
        message: channelNote || `Бот ${botUsername} підключений та готовий до роботи.`,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        botValid: false,
        message: err instanceof Error ? err.message : 'Помилка перевірки Telegram API',
      });
    }
  });

  app.get('/api/export-script', requirePanelAuth, (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(buildStandaloneScript());
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const port = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Kyiv City Express Relay listening on http://0.0.0.0:${port}`);
    void initBotApi();
    void initMtproto();
    void pollPublicChannelWeb();
    scheduleTimer = setInterval(() => {
      void checkOnScheduleNotice();
    }, 60 * 1000);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
