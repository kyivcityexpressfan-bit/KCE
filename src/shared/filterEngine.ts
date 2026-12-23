export type RuleType = 'train_delay' | 'keyword_replace' | 'ignore' | 'forward_raw';
export type KeywordMatchMode = 'any' | 'all' | 'regex';
export type TrainFilterMode = 'all' | 'whitelist' | 'blacklist';
export type StoppageAction = 'none' | 'start' | 'resume';

export interface FilterRule {
  id: string;
  name: string;
  description: string;
  type: RuleType;
  enabled: boolean;
  priority: number;
  keywords: string[];
  matchMode: KeywordMatchMode;
  caseSensitive: boolean;
  template: string;
  templateVariants?: string[];
  respectTrainFilter: boolean;
  stoppageAction?: StoppageAction;
}

export interface TrainFilterConfig {
  mode: TrainFilterMode;
  allowedTrains: string[];
  excludedTrains: string[];
  allowedDirections: ('Б' | 'А')[];
}

export interface ChannelConfig {
  sourceChat: string;
  sourceLabel: string;
  sourceType: 'personal_chat' | 'channel';
  targetChannel: string;
  targetLabel: string;
  relayEnabled: boolean;
  deduplicateMinutes: number;
  forwardUnmatched: boolean;
  stoppageStartedAt: string | null;
  onScheduleEnabled: boolean;
  onScheduleIntervalHours: number;
  onScheduleStartHour: number;
  onScheduleEndHour: number;
  lastDelayOrStoppageAt: string | null;
  lastOnScheduleSentAt: string | null;
  trainFilter: TrainFilterConfig;
}

export interface EvaluationResult {
  matched: boolean;
  action: 'forward' | 'filtered_out';
  outputText: string | null;
  matchedRuleId: string | null;
  matchedRuleName: string | null;
  extractedTrain: string | null;
  extractedMinutes: number | null;
  stoppageAction: StoppageAction;
  stoppageElapsedMinutes: number | null;
  reason: string;
}

export interface RelayLogEntry {
  id: string;
  timestamp: string;
  sourceChat: string;
  targetChannel: string;
  inputText: string;
  outputText: string | null;
  action: 'forward' | 'filtered_out';
  deliveryStatus: 'sent' | 'simulated' | 'filtered' | 'error';
  deliveryError?: string;
  matchedRuleName: string | null;
  extractedTrain: string | null;
  extractedMinutes: number | null;
  reason: string;
  transport: 'mtproto' | 'bot_api' | 'webhook' | 'channel_web' | 'scheduler' | 'simulator';
}

export interface EnvCapabilities {
  botTokenConfigured: boolean;
  mtprotoConfigured: boolean;
  webhookSecretConfigured: boolean;
  activeTransports: string[];
  botUsername: string | null;
  mtprotoUser: string | null;
  mtprotoConnected: boolean;
  pollingActive: boolean;
  channelWebMonitorActive: boolean;
  channelWebTarget: string | null;
  channelWebLastPostId: number | null;
  webAppUrl: string | null;
  isDevPreviewUrl: boolean;
  lastError: string | null;
}

export const ALLOWED_PANEL_USERNAMES: readonly string[] = [
  'kdzshnik_1',
  'bohdankrasavtsev',
];

export const KYIV_CITY_EXPRESS_TRAINS: string[] = [
  'Б01', 'Б02', 'Б03', 'Б04', 'Б05', 'Б06', 'Б07', 'Б08', 'Б09', 'Б10',
  'Б11', 'Б12', 'Б13', 'Б14', 'Б15', 'Б16', 'Б17', 'Б18', 'Б19', 'Б20',
  'Б21', 'Б22', 'Б23', 'Б24', 'Б25', 'Б26',
  'А01', 'А02', 'А03', 'А04', 'А05', 'А06', 'А07', 'А08', 'А09', 'А10',
  'А11', 'А12', 'А13', 'А14', 'А15', 'А16', 'А17', 'А18', 'А19', 'А20',
  'А21', 'А22', 'А23', 'А24', 'А25', 'А26',
];

export const DEFAULT_CONFIG: ChannelConfig = {
  sourceChat: 'https://t.me/kyiv_city_express',
  sourceLabel: 'Особистий чат / t.me/kyiv_city_express',
  sourceType: 'channel',
  targetChannel: 'https://t.me/kyivcityexpress',
  targetLabel: 'Публічний канал @kyivcityexpress',
  relayEnabled: true,
  deduplicateMinutes: 5,
  forwardUnmatched: false,
  stoppageStartedAt: null,
  onScheduleEnabled: true,
  onScheduleIntervalHours: 5,
  onScheduleStartHour: 6,
  onScheduleEndHour: 22,
  lastDelayOrStoppageAt: null,
  lastOnScheduleSentAt: null,
  trainFilter: {
    mode: 'all',
    allowedTrains: ['Б10', 'Б12', 'А10'],
    excludedTrains: [],
    allowedDirections: ['Б', 'А'],
  },
};

export const DEFAULT_RULES: FilterRule[] = [
  {
    id: 'rule-ignore-noise',
    name: 'Стоп-слова та службові повідомлення',
    description: 'Блокує рекламні пости, вітання та повідомлення про рух без змін.',
    type: 'ignore',
    enabled: true,
    priority: 1,
    keywords: ['графік без змін', 'реклама', 'підписуйтесь на канал'],
    matchMode: 'any',
    caseSensitive: false,
    template: '',
    respectTrainFilter: false,
    stoppageAction: 'none',
  },
  {
    id: 'rule-air-threat',
    name: 'Підвищена загроза та зупинка руху',
    description: 'Перетворює сповіщення про зупинку руху через загрозу на різні короткі повідомлення про евакуацію (без копіювання офіційного тексту) та запускає таймер зупинки.',
    type: 'keyword_replace',
    enabled: true,
    priority: 2,
    keywords: [
      'підвищен.{0,24}загроз.*(?:не курсують|тимчасово призупинено|зупинено)',
      'рух\\s+поїздів.*(?:тимчасово\\s+призупинено|не\\s+курсують|зупинено)',
      'безпеков(?:их|ої)\\s+зупинок?.*призупинено',
    ],
    matchMode: 'regex',
    caseSensitive: false,
    template: '🚨 Евакуація з поїздів! Через повітряну загрозу кільцева стала — переходьте в безпечні місця.',
    templateVariants: [
      '🚨 Евакуація з поїздів! Через повітряну загрозу кільцева стала — переходьте в безпечні місця.',
      '⚠️ Увага, зупинка кільцевої! Висадка пасажирів через загрозу з неба, прямуйте до укриттів.',
      '🛑 Поїзди кільця поставлено на паузу через небезпеку. Залишайте вагони та бережіть себе!',
      '⭕️ Стоп на кільці: через повітряну небезпеку просимо вийти з вагонів і йти в укриття.',
      '🚨 Пауза в русі через загрозу з повітря! Не залишайтесь у поїздах, рушайте в безпечне місце.',
      '❗️Кільцева стоїть: загроза для міста. Евакуюємося з поїздів, про старт повідомимо окремо.',
      '🔴 Вимушена зупинка на лінії через тривожну ситуацію. Виходьте з вагонів та тримайтесь укриттів!',
    ],
    respectTrainFilter: false,
    stoppageAction: 'start',
  },
  {
    id: 'rule-train-delay',
    name: 'Затримка поїзда за номером рейсу',
    description: 'Виділяє номер рейсу (Б/А) та час затримки у хвилинах (включно з годинами), застосовує фільтр рейсів і чергує короткі шаблони.',
    type: 'train_delay',
    enabled: true,
    priority: 3,
    keywords: ['затримується', 'затримк', 'опізнен', 'опізню', 'відставан', '+'],
    matchMode: 'any',
    caseSensitive: false,
    template: '⭕️{train} +{minutes} {minutes_word}.',
    templateVariants: [
      '⭕️{train} +{minutes} {minutes_word}.',
      '⏱ {train} відстає на {minutes} {minutes_word}.',
      '🔸 {train}: +{minutes} хв від графіка.',
      '⚠️ Рейс {train} запізнюється на {minutes} {minutes_word}.',
      '🚆 {train} іде зі зсувом +{minutes} {minutes_word}.',
      '⏳ {train} — запізнення {minutes} {minutes_word}.',
    ],
    respectTrainFilter: true,
    stoppageAction: 'none',
  },
  {
    id: 'rule-resumed',
    name: 'Відновлення руху кільцем (Поїхала)',
    description: 'Рахує час від початку зупинки, підставляє орієнтовний діапазон затримки та чергує варіанти повідомлень про відправлення.',
    type: 'keyword_replace',
    enabled: true,
    priority: 4,
    keywords: [
      'після безпекових зупинок',
      'відновили рух кільцем',
      'продовжує рух за маршрутом',
      'рух відновлено',
    ],
    matchMode: 'any',
    caseSensitive: false,
    template: '✅ Поїхала!\nОрієнтовне відставання: {delay_min}-{delay_max} хв.',
    templateVariants: [
      '✅ Поїхала!\nОрієнтовне відставання: {delay_min}-{delay_max} хв.',
      '🚆 Поїзди знову на лінії!\nЗараз запізнення приблизно {delay_min}-{delay_max} хв.',
      '🟢 Кільцева рушила!\nНаздоганяємо графік, орієнтовно +{delay_min}-{delay_max} хв.',
      '✅ Відправлення відновлено!\nОчікувані затримки в межах {delay_min}-{delay_max} хв.',
      '🚀 Рушаємо далі кільцем!\nПоточний зсув за часом: {delay_min}-{delay_max} хв.',
      '✅ Знову в дорозі!\nПоки що їдемо із запізненням близько {delay_min}-{delay_max} хв.',
      '🟢 Старт рейсів по кільцю!\nНакопичений зсув графіка: приблизно {delay_min}-{delay_max} хв.',
    ],
    respectTrainFilter: false,
    stoppageAction: 'resume',
  },
];

export function normalizeTelegramTarget(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (trimmed === 'me' || /^-?\d+$/.test(trimmed)) {
    return trimmed;
  }
  const urlMatch = trimmed.match(/(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([a-zA-Z0-9_]+)/i);
  if (urlMatch && urlMatch[1]) {
    return `@${urlMatch[1]}`;
  }
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

export function normalizeTrainCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, '').replace(/-/g, '');
  if (!cleaned) return '';
  const first = cleaned[0];
  let prefix = first;
  if (first === 'B') prefix = 'Б';
  if (first === 'A') prefix = 'А';
  const digits = cleaned.slice(1);
  return `${prefix}${digits}`;
}

export function canonicalTrainKey(trainCode: string): string {
  const norm = normalizeTrainCode(trainCode);
  if (norm.length < 2) return norm;
  const prefix = norm[0];
  const num = parseInt(norm.slice(1), 10);
  if (Number.isNaN(num)) return norm;
  return `${prefix}${num}`;
}

export function extractTrainNumber(text: string): string | null {
  const regex = /(?:^|[^\p{L}\p{N}])([АБABабab]\s*-?\s*\d{1,2})(?![\p{L}\p{N}])/gu;
  const match = regex.exec(text);
  if (!match || !match[1]) return null;
  return normalizeTrainCode(match[1]);
}

export function extractDelayMinutes(text: string): number | null {
  const trigger =
    '(?:затриму(?:є|е|ватиме)ться|затримк(?:а|и|ою|у|і)|опізн(?:енн[яію]|ю[єе]ться)|відставанн[яію](?:\\s+від\\s+графіка)?)';
  const filler =
    '\\s+(?:орієнтовно\\s+|приблизно\\s+|в\\s+межах\\s+|на\\s+|до\\s+|понад\\s+|більше\\s+(?:ніж\\s+)?|близько\\s+|майже\\s+|~\\s*)*';
  const hourUnit = '(?:(?:годин[аиу]?|год\\.?|г\\.?|hrs?|hours?|h)(?![\\p{L}]))';
  const minUnit = '(?:(?:хвилин[уиа]?|хв\\.?|mins?|minutes?|m)(?![\\p{L}]))';
  const joiner = '(?:[\\s,]+(?:і|та|й)?\\s*|\\s*)';

  const normalizeTotal = (hours: number, minutes: number): number | null => {
    const total = Math.round(hours * 60 + minutes);
    if (!Number.isNaN(total) && total > 0 && total <= 720) {
      return total;
    }
    return null;
  };

  // 1. Hours + minutes (e.g. "затримується на 1 годину 20 хвилин", "із затримкою 1 год 20 хв", "+1 год 20 хв")
  const hoursAndMinutesPatterns = [
    new RegExp(`${trigger}${filler}(\\d{1,2})\\s*${hourUnit}${joiner}(\\d{1,2})\\s*${minUnit}`, 'iu'),
    new RegExp(`\\+\\s*~?\\s*(\\d{1,2})\\s*${hourUnit}${joiner}(\\d{1,2})\\s*${minUnit}`, 'iu'),
    new RegExp(`на\\s+(\\d{1,2})\\s*${hourUnit}${joiner}(\\d{1,2})\\s*${minUnit}\\s+(?:пізніше|довше)`, 'iu'),
  ];
  for (const pattern of hoursAndMinutesPatterns) {
    const match = pattern.exec(text);
    if (match && match[1] && match[2]) {
      const value = normalizeTotal(parseInt(match[1], 10), parseInt(match[2], 10));
      if (value !== null) return value;
    }
  }

  // 2. Colon format H:MM after delay trigger (e.g. "затримується на 1:20", "із затримкою 1:05", "+1:20")
  const colonPatterns = [
    new RegExp(`${trigger}${filler}(\\d{1,2}):([0-5]\\d)(?!\\d)`, 'iu'),
    /\+\s*~?\s*(\d{1,2}):([0-5]\d)(?!\d)/u,
  ];
  for (const pattern of colonPatterns) {
    const match = pattern.exec(text);
    if (match && match[1] && match[2]) {
      const value = normalizeTotal(parseInt(match[1], 10), parseInt(match[2], 10));
      if (value !== null) return value;
    }
  }

  // 3. Fractional / spoken Ukrainian half-hour forms (e.g. "затримується на півтори години", "на півгодини")
  const spokenPatterns: Array<{ pattern: RegExp; minutes: number }> = [
    { pattern: new RegExp(`${trigger}${filler}півтори\\s+години`, 'iu'), minutes: 90 },
    { pattern: new RegExp(`${trigger}${filler}пів\\s*години`, 'iu'), minutes: 30 },
  ];
  for (const item of spokenPatterns) {
    if (item.pattern.test(text)) {
      return item.minutes;
    }
  }

  // 4. Hours only, including decimals (e.g. "затримується на 1 годину", "затримується на 1,5 години", "+2 год")
  const hoursOnlyPatterns = [
    new RegExp(`${trigger}${filler}(\\d{1,2}(?:[.,]\\d{1,2})?)\\s*${hourUnit}`, 'iu'),
    new RegExp(`\\+\\s*~?\\s*(\\d{1,2}(?:[.,]\\d{1,2})?)\\s*${hourUnit}`, 'iu'),
    new RegExp(`на\\s+(\\d{1,2}(?:[.,]\\d{1,2})?)\\s*${hourUnit}\\s+(?:пізніше|довше)`, 'iu'),
  ];
  for (const pattern of hoursOnlyPatterns) {
    const match = pattern.exec(text);
    if (match && match[1]) {
      const hours = parseFloat(match[1].replace(',', '.'));
      const value = normalizeTotal(hours, 0);
      if (value !== null) return value;
    }
  }

  // 5. Minutes only (e.g. "із затримкою 10 хв", "затримується на 15 хвилин", "+10 хв")
  const minutesPatterns = [
    new RegExp(`${trigger}${filler}(\\d{1,3})\\s*${minUnit}`, 'iu'),
    new RegExp(`\\+\\s*~?\\s*(\\d{1,3})\\s*${minUnit}`, 'iu'),
    new RegExp(`на\\s+(\\d{1,3})\\s*${minUnit}\\s+(?:пізніше|довше)`, 'iu'),
  ];
  for (const pattern of minutesPatterns) {
    const match = pattern.exec(text);
    if (match && match[1]) {
      const value = normalizeTotal(0, parseInt(match[1], 10));
      if (value !== null) return value;
    }
  }

  return null;
}

export function extractAllTrainDelays(
  text: string
): Array<{ train: string; minutes: number }> {
  const segments = text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?=➡️)/u))
    .map((s) => s.trim())
    .filter(Boolean);

  const results: Array<{ train: string; minutes: number }> = [];
  const seen = new Set<string>();

  for (const seg of segments) {
    const train = extractTrainNumber(seg);
    const minutes = extractDelayMinutes(seg);
    if (train && minutes !== null) {
      const dedupeKey = `${train}:${minutes}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        results.push({ train, minutes });
      }
    }
  }

  if (results.length === 0) {
    const train = extractTrainNumber(text);
    const minutes = extractDelayMinutes(text);
    if (train && minutes !== null) {
      results.push({ train, minutes });
    }
  }

  return results;
}

export function getUkrainianMinutesWord(minutes: number): string {
  const abs = Math.abs(minutes) % 100;
  const lastDigit = abs % 10;
  if (abs >= 11 && abs <= 19) {
    return 'хвилин';
  }
  if (lastDigit === 1) {
    return 'хвилина';
  }
  if (lastDigit >= 2 && lastDigit <= 4) {
    return 'хвилини';
  }
  return 'хвилин';
}

export function checkTrainAllowed(
  trainCode: string,
  trainFilter: TrainFilterConfig
): { allowed: boolean; reason: string } {
  const norm = normalizeTrainCode(trainCode);
  const direction = norm[0] as 'Б' | 'А';

  if (
    trainFilter.allowedDirections.length > 0 &&
    !trainFilter.allowedDirections.includes(direction)
  ) {
    return {
      allowed: false,
      reason: `Напрямок «${direction}» вимкнено у фільтрі рейсів`,
    };
  }

  const key = canonicalTrainKey(norm);

  if (trainFilter.mode === 'whitelist') {
    const allowedSet = new Set(trainFilter.allowedTrains.map(canonicalTrainKey));
    if (!allowedSet.has(key)) {
      return {
        allowed: false,
        reason: `Рейс ${norm} відсутній у білому списку (${trainFilter.allowedTrains.join(', ') || 'порожній'})`,
      };
    }
  } else if (trainFilter.mode === 'blacklist') {
    const excludedSet = new Set(trainFilter.excludedTrains.map(canonicalTrainKey));
    if (excludedSet.has(key)) {
      return {
        allowed: false,
        reason: `Рейс ${norm} заблоковано чорним списком`,
      };
    }
  }

  return { allowed: true, reason: 'Рейс дозволено фільтром' };
}

function matchesRuleKeywords(text: string, rule: FilterRule): boolean {
  const keywords = rule.keywords.map((k) => k.trim()).filter(Boolean);
  if (keywords.length === 0) {
    return rule.type === 'forward_raw' || rule.type === 'train_delay';
  }

  const haystack = rule.caseSensitive ? text : text.toLowerCase();

  if (rule.matchMode === 'regex') {
    return keywords.some((pattern) => {
      try {
        const flags = rule.caseSensitive ? 'u' : 'iu';
        return new RegExp(pattern, flags).test(text);
      } catch {
        return false;
      }
    });
  }

  if (rule.matchMode === 'all') {
    return keywords.every((kw) => {
      const needle = rule.caseSensitive ? kw : kw.toLowerCase();
      return haystack.includes(needle);
    });
  }

  return keywords.some((kw) => {
    const needle = rule.caseSensitive ? kw : kw.toLowerCase();
    return haystack.includes(needle);
  });
}

export function calculateStoppageDelayRange(
  stoppageStartedAt: string | null | undefined,
  nowMs = Date.now()
): { elapsedMinutes: number | null; delayMin: number; delayMax: number } {
  if (!stoppageStartedAt) {
    return { elapsedMinutes: null, delayMin: 10, delayMax: 20 };
  }
  const startMs = Date.parse(stoppageStartedAt);
  if (Number.isNaN(startMs) || startMs > nowMs) {
    return { elapsedMinutes: null, delayMin: 10, delayMax: 20 };
  }
  const elapsedMinutes = Math.max(1, Math.round((nowMs - startMs) / 60000));
  const delayMin = Math.max(5, Math.round((elapsedMinutes * 0.8) / 5) * 5);
  const delayMax = Math.max(delayMin + 5, Math.round((elapsedMinutes * 1.15) / 5) * 5);
  return { elapsedMinutes, delayMin, delayMax };
}

function stableHash(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function pickTemplateVariant(
  rule: Pick<FilterRule, 'template' | 'templateVariants'>,
  seed: string,
  fallbackTemplate: string
): string {
  const variants = Array.isArray(rule.templateVariants)
    ? rule.templateVariants.map((v) => v.trim()).filter(Boolean)
    : [];
  const pool =
    variants.length > 0
      ? variants
      : [rule.template || fallbackTemplate].map((v) => v.trim()).filter(Boolean);
  if (pool.length === 0) return fallbackTemplate;
  if (pool.length === 1) return pool[0];
  return pool[stableHash(seed) % pool.length];
}

function formatTemplate(
  template: string,
  params: {
    train?: string | null;
    minutes?: number | null;
    delayMin?: number;
    delayMax?: number;
    stoppageMinutes?: number | null;
    original: string;
  }
): string {
  const minutesWord =
    params.minutes !== null && params.minutes !== undefined
      ? getUkrainianMinutesWord(params.minutes)
      : 'хвилин';

  return template
    .replace(/\{train\}/g, params.train ?? '')
    .replace(
      /\{minutes\}/g,
      params.minutes !== null && params.minutes !== undefined ? String(params.minutes) : ''
    )
    .replace(/\{minutes_word\}/g, minutesWord)
    .replace(/\{delay_min\}/g, String(params.delayMin ?? 10))
    .replace(/\{delay_max\}/g, String(params.delayMax ?? 20))
    .replace(
      /\{stoppage_minutes\}/g,
      params.stoppageMinutes !== null && params.stoppageMinutes !== undefined
        ? String(params.stoppageMinutes)
        : '—'
    )
    .replace(/\{original\}/g, params.original)
    .trim();
}

export function evaluateMessage(
  inputText: string,
  config: ChannelConfig,
  rules: FilterRule[],
  nowMs = Date.now()
): EvaluationResult {
  const text = inputText.trim();
  if (!text) {
    return {
      matched: false,
      action: 'filtered_out',
      outputText: null,
      matchedRuleId: null,
      matchedRuleName: null,
      extractedTrain: null,
      extractedMinutes: null,
      stoppageAction: 'none',
      stoppageElapsedMinutes: null,
      reason: 'Порожнє повідомлення',
    };
  }

  const extractedTrain = extractTrainNumber(text);
  const extractedMinutes = extractDelayMinutes(text);
  const stoppageStats = calculateStoppageDelayRange(config.stoppageStartedAt, nowMs);

  const sortedRules = [...rules]
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  const kyiv = getKyivTimeParts(nowMs);
  const dayKey = `${kyiv.year}-${kyiv.month}-${kyiv.day}`;
  const hourBucket = Math.floor(kyiv.hour / 2);

  for (const rule of sortedRules) {
    if (rule.type === 'ignore') {
      if (matchesRuleKeywords(text, rule)) {
        return {
          matched: false,
          action: 'filtered_out',
          outputText: null,
          matchedRuleId: rule.id,
          matchedRuleName: rule.name,
          extractedTrain,
          extractedMinutes,
          stoppageAction: 'none',
          stoppageElapsedMinutes: null,
          reason: `Заблоковано правилом стоп-слів «${rule.name}»`,
        };
      }
      continue;
    }

    if (rule.type === 'train_delay') {
      const extractedDelays = extractAllTrainDelays(text);
      if (extractedDelays.length === 0) {
        continue;
      }
      if (rule.keywords.length > 0 && !matchesRuleKeywords(text, rule)) {
        continue;
      }

      let activeDelays = extractedDelays;
      if (rule.respectTrainFilter) {
        let firstRejectionReason = '';
        activeDelays = extractedDelays.filter((item) => {
          const check = checkTrainAllowed(item.train, config.trainFilter);
          if (!check.allowed && !firstRejectionReason) {
            firstRejectionReason = check.reason;
          }
          return check.allowed;
        });

        if (activeDelays.length === 0) {
          return {
            matched: false,
            action: 'filtered_out',
            outputText: null,
            matchedRuleId: rule.id,
            matchedRuleName: rule.name,
            extractedTrain: extractedDelays.map((d) => d.train).join(', '),
            extractedMinutes: extractedDelays[0].minutes,
            stoppageAction: 'none',
            stoppageElapsedMinutes: null,
            reason: firstRejectionReason || 'Рейс відфільтровано налаштуваннями',
          };
        }
      }

      const outputLines = activeDelays.map((item) => {
        const chosenTemplate = pickTemplateVariant(
          rule,
          `delay:${dayKey}:${item.train}:${item.minutes}`,
          '⭕️{train} +{minutes} {minutes_word}.'
        );
        return formatTemplate(chosenTemplate, {
          train: item.train,
          minutes: item.minutes,
          delayMin: stoppageStats.delayMin,
          delayMax: stoppageStats.delayMax,
          stoppageMinutes: stoppageStats.elapsedMinutes,
          original: text,
        });
      });

      const trainSummary = activeDelays.map((d) => d.train).join(', ');
      const firstMinutes = activeDelays[0].minutes;
      const reason =
        activeDelays.length === 1
          ? `Визначено затримку рейсу ${activeDelays[0].train} (+${firstMinutes} хв)`
          : `Визначено затримки рейсів: ${activeDelays
              .map((d) => `${d.train} (+${d.minutes} хв)`)
              .join(', ')}`;

      return {
        matched: true,
        action: 'forward',
        outputText: outputLines.join('\n'),
        matchedRuleId: rule.id,
        matchedRuleName: rule.name,
        extractedTrain: trainSummary,
        extractedMinutes: firstMinutes,
        stoppageAction: rule.stoppageAction ?? 'none',
        stoppageElapsedMinutes: null,
        reason,
      };
    }

    if (rule.type === 'keyword_replace' || rule.type === 'forward_raw') {
      if (!matchesRuleKeywords(text, rule)) {
        continue;
      }
      if (rule.respectTrainFilter && extractedTrain) {
        const trainCheck = checkTrainAllowed(extractedTrain, config.trainFilter);
        if (!trainCheck.allowed) {
          return {
            matched: false,
            action: 'filtered_out',
            outputText: null,
            matchedRuleId: rule.id,
            matchedRuleName: rule.name,
            extractedTrain,
            extractedMinutes,
            stoppageAction: 'none',
            stoppageElapsedMinutes: null,
            reason: trainCheck.reason,
          };
        }
      }

      const stoppageAction: StoppageAction = rule.stoppageAction ?? 'none';
      const variantSeed =
        stoppageAction === 'start'
          ? `stop:${dayKey}:${hourBucket}`
          : stoppageAction === 'resume'
            ? `resume:${dayKey}:${hourBucket}:${stoppageStats.delayMin}-${stoppageStats.delayMax}`
            : `rule:${rule.id}:${dayKey}:${hourBucket}:${text.slice(0, 60)}`;
      const template =
        rule.type === 'forward_raw'
          ? '{original}'
          : pickTemplateVariant(rule, variantSeed, rule.template);
      const outputText = formatTemplate(template, {
        train: extractedTrain,
        minutes: extractedMinutes,
        delayMin: stoppageStats.delayMin,
        delayMax: stoppageStats.delayMax,
        stoppageMinutes: stoppageStats.elapsedMinutes,
        original: text,
      });

      let reason = `Спрацювало правило «${rule.name}»`;
      if (stoppageAction === 'start') {
        reason = 'Зафіксовано початок безпекової зупинки руху';
      } else if (stoppageAction === 'resume') {
        reason =
          stoppageStats.elapsedMinutes !== null
            ? `Зупинка тривала ${stoppageStats.elapsedMinutes} хв · розраховано затримку ${stoppageStats.delayMin}-${stoppageStats.delayMax} хв`
            : `Час початку зупинки не зафіксовано · використано базовий діапазон ${stoppageStats.delayMin}-${stoppageStats.delayMax} хв`;
      }

      return {
        matched: true,
        action: 'forward',
        outputText,
        matchedRuleId: rule.id,
        matchedRuleName: rule.name,
        extractedTrain,
        extractedMinutes,
        stoppageAction,
        stoppageElapsedMinutes:
          stoppageAction === 'resume' ? stoppageStats.elapsedMinutes : null,
        reason,
      };
    }
  }

  if (config.forwardUnmatched) {
    if (extractedTrain) {
      const trainCheck = checkTrainAllowed(extractedTrain, config.trainFilter);
      if (!trainCheck.allowed) {
        return {
          matched: false,
          action: 'filtered_out',
          outputText: null,
          matchedRuleId: null,
          matchedRuleName: null,
          extractedTrain,
          extractedMinutes,
          stoppageAction: 'none',
          stoppageElapsedMinutes: null,
          reason: trainCheck.reason,
        };
      }
    }
    return {
      matched: true,
      action: 'forward',
      outputText: text,
      matchedRuleId: null,
      matchedRuleName: 'Пряме пересилання без трансформації',
      extractedTrain,
      extractedMinutes,
      stoppageAction: 'none',
      stoppageElapsedMinutes: null,
      reason: 'Увімкнено пересилання всіх невідфільтрованих повідомлень',
    };
  }

  return {
    matched: false,
    action: 'filtered_out',
    outputText: null,
    matchedRuleId: null,
    matchedRuleName: null,
    extractedTrain,
    extractedMinutes,
    stoppageAction: 'none',
    stoppageElapsedMinutes: null,
    reason: 'Повідомлення не відповідає жодному активному правилу фільтрації',
  };
}

export const ON_SCHEDULE_MESSAGE = 'Кільцева за розкладом✅️';

export const ON_SCHEDULE_VARIANTS: readonly string[] = [
  'Кільцева за розкладом✅️',
  '✅ На кільці все спокійно — поїзди йдуть вчасно!',
  '🟢 Кільцева тримає графік, запізнень не фіксуємо.',
  '✅ По кільцю без збоїв — усі рейси за часом!',
];

export function pickOnScheduleMessage(nowMs = Date.now()): string {
  const kyiv = getKyivTimeParts(nowMs);
  const seed = `on-schedule:${kyiv.year}-${kyiv.month}-${kyiv.day}:${Math.floor(kyiv.hour / 5)}`;
  return ON_SCHEDULE_VARIANTS[stableHash(seed) % ON_SCHEDULE_VARIANTS.length];
}

export function getKyivTimeParts(nowMs = Date.now()): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offsetMs: number;
} {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(new Date(nowMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number.parseInt(part.value, 10);
    }
  }

  const year = map.year || 2026;
  const month = map.month || 1;
  const day = map.day || 1;
  const hour = map.hour === 24 ? 0 : map.hour ?? 0;
  const minute = map.minute ?? 0;
  const second = map.second ?? 0;

  const kyivAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const roundedNowMs = Math.floor(nowMs / 1000) * 1000;
  const offsetMs = Math.round((kyivAsUtcMs - roundedNowMs) / 60000) * 60000;

  return { year, month, day, hour, minute, second, offsetMs };
}

export function evaluateOnScheduleNotice(
  config: ChannelConfig,
  nowMs = Date.now()
): {
  shouldSend: boolean;
  inActiveWindow: boolean;
  quietMinutes: number;
  remainingMinutes: number;
  nextEligibleAt: string | null;
  text: string;
} {
  const startHour =
    typeof config.onScheduleStartHour === 'number' ? config.onScheduleStartHour : 6;
  const endHour =
    typeof config.onScheduleEndHour === 'number' ? config.onScheduleEndHour : 22;
  const intervalHours =
    typeof config.onScheduleIntervalHours === 'number' && config.onScheduleIntervalHours > 0
      ? config.onScheduleIntervalHours
      : 5;

  const kyiv = getKyivTimeParts(nowMs);
  const inActiveWindow = kyiv.hour >= startHour && kyiv.hour < endHour;
  const scheduleText = pickOnScheduleMessage(nowMs);

  if (!config.relayEnabled || !config.onScheduleEnabled || config.stoppageStartedAt || !inActiveWindow) {
    return {
      shouldSend: false,
      inActiveWindow,
      quietMinutes: 0,
      remainingMinutes: intervalHours * 60,
      nextEligibleAt: null,
      text: scheduleText,
    };
  }

  const todayWindowStartMs =
    Date.UTC(kyiv.year, kyiv.month - 1, kyiv.day, startHour, 0, 0) - kyiv.offsetMs;
  const lastDelayMs = config.lastDelayOrStoppageAt ? Date.parse(config.lastDelayOrStoppageAt) : 0;
  const lastSentMs = config.lastOnScheduleSentAt ? Date.parse(config.lastOnScheduleSentAt) : 0;

  const sinceMs = Math.max(
    todayWindowStartMs,
    Number.isNaN(lastDelayMs) ? 0 : lastDelayMs,
    Number.isNaN(lastSentMs) ? 0 : lastSentMs
  );

  const intervalMs = intervalHours * 60 * 60 * 1000;
  const elapsedMs = Math.max(0, nowMs - sinceMs);
  const remainingMs = Math.max(0, intervalMs - elapsedMs);
  const nextEligibleMs = sinceMs + intervalMs;

  return {
    shouldSend: elapsedMs >= intervalMs,
    inActiveWindow,
    quietMinutes: Math.floor(elapsedMs / 60000),
    remainingMinutes: Math.ceil(remainingMs / 60000),
    nextEligibleAt: new Date(nextEligibleMs).toISOString(),
    text: scheduleText,
  };
}
