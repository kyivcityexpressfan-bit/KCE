import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Edit3,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  XCircle,
} from 'lucide-react';
import { AuthGate } from './components/AuthGate';
import { ChannelPipelineCard } from './components/ChannelPipelineCard';
import { MessageSimulator } from './components/MessageSimulator';
import { RuleModal } from './components/RuleModal';
import { TelegramSetupView } from './components/TelegramSetupView';
import {
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  evaluateMessage,
  normalizeTelegramTarget,
  type ChannelConfig,
  type EnvCapabilities,
  type FilterRule,
  type RelayLogEntry,
} from './shared/filterEngine';

type TabId = 'overview' | 'rules' | 'logs' | 'setup';
type LogFilter = 'all' | 'forward' | 'filtered_out' | 'error';

const RULE_TYPE_LABELS: Record<FilterRule['type'], string> = {
  train_delay: 'Затримка рейсу',
  keyword_replace: 'Ключові слова → Шаблон',
  ignore: 'Стоп-слова',
  forward_raw: 'Без змін',
};

const MATCH_MODE_LABELS: Record<FilterRule['matchMode'], string> = {
  all: 'Усі слова',
  any: 'Будь-яке слово',
  regex: 'Regex',
};

const EMPTY_CAPABILITIES: EnvCapabilities = {
  botTokenConfigured: false,
  mtprotoConfigured: false,
  webhookSecretConfigured: false,
  activeTransports: [],
  botUsername: null,
  mtprotoUser: null,
  mtprotoConnected: false,
  pollingActive: false,
  channelWebMonitorActive: false,
  channelWebTarget: null,
  channelWebLastPostId: null,
  webAppUrl: null,
  isDevPreviewUrl: false,
  lastError: null,
};

const TOKEN_STORAGE_KEY = 'kce_panel_token';

interface TelegramMiniAppWindow extends Window {
  Telegram?: {
    WebApp?: {
      ready?: () => void;
      expand?: () => void;
    };
  };
}

export default function App() {
  const [backendMode, setBackendMode] = useState<'checking' | 'server' | 'static'>('checking');
  const [authToken, setAuthToken] = useState<string | null>(() => {
    try {
      return localStorage.getItem(TOKEN_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [authUsername, setAuthUsername] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const [config, setConfig] = useState<ChannelConfig>(DEFAULT_CONFIG);
  const [rules, setRules] = useState<FilterRule[]>(DEFAULT_RULES);
  const [logs, setLogs] = useState<RelayLogEntry[]>([]);
  const [capabilities, setCapabilities] = useState<EnvCapabilities>(EMPTY_CAPABILITIES);
  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [editingRule, setEditingRule] = useState<FilterRule | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const [logSearch, setLogSearch] = useState('');
  const [logFilter, setLogFilter] = useState<LogFilter>('all');

  const clearSession = useCallback(() => {
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    setAuthToken(null);
    setAuthUsername(null);
  }, []);

  const authFetch = useCallback(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (authToken) {
        headers.set('Authorization', `Bearer ${authToken}`);
      }
      const res = await fetch(input, { ...init, headers });
      if (res.status === 401) {
        clearSession();
      }
      return res;
    },
    [authToken, clearSession]
  );

  useEffect(() => {
    const tgWin = window as TelegramMiniAppWindow;
    tgWin.Telegram?.WebApp?.ready?.();
    tgWin.Telegram?.WebApp?.expand?.();
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function detectBackend() {
      try {
        const headers: Record<string, string> = {};
        if (authToken) headers.Authorization = `Bearer ${authToken}`;
        const res = await fetch('/api/auth/session', { headers });
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('application/json')) {
          const data = (await res.json()) as {
            authenticated?: boolean;
            username?: string | null;
          };
          if (cancelled) return;
          setBackendMode('server');
          if (authToken) {
            if (data.authenticated && data.username) {
              setAuthUsername(data.username);
            } else {
              clearSession();
            }
          }
          return;
        }
      } catch {
        // Network error or static host without /api
      }

      if (cancelled) return;
      setBackendMode('static');
      try {
        const statusRes = await fetch(`./status.json?t=${Date.now()}`, { cache: 'no-store' });
        if (statusRes.ok) {
          const st = (await statusRes.json()) as {
            config?: ChannelConfig;
            rules?: FilterRule[];
            logs?: RelayLogEntry[];
            lastSeenChannelPostIds?: Record<string, number>;
          };
          if (!cancelled) {
            if (st.config) setConfig(st.config);
            if (Array.isArray(st.rules) && st.rules.length > 0) setRules(st.rules);
            if (Array.isArray(st.logs)) setLogs(st.logs);
            const lastId = st.lastSeenChannelPostIds?.kyiv_city_express ?? null;
            setCapabilities({
              ...EMPTY_CAPABILITIES,
              botTokenConfigured: false,
              botUsername: '@Kyivcityexpressfanbot',
              activeTransports: ['GitHub Actions Bot (30 с)', 'GitHub Pages'],
              channelWebMonitorActive: true,
              channelWebTarget: 'kyiv_city_express',
              channelWebLastPostId: lastId,
              webAppUrl: window.location.origin + window.location.pathname,
            });
          }
        }
      } catch {
        // Use defaults
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void detectBackend();
    return () => {
      cancelled = true;
    };
  }, [authToken, clearSession]);

  const fetchState = useCallback(
    async (silent = false) => {
      if (backendMode !== 'server' || !authToken) return;
      try {
        const res = await authFetch('/api/state');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as {
          config: ChannelConfig;
          rules: FilterRule[];
          logs: RelayLogEntry[];
          capabilities: EnvCapabilities;
        };
        setConfig(data.config);
        setRules(data.rules);
        setLogs(data.logs);
        setCapabilities(data.capabilities);
        if (!silent) setErrorBanner(null);
      } catch (err) {
        if (!silent) {
          setErrorBanner(
            err instanceof Error ? err.message : 'Не вдалося завантажити стан сервера'
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [authFetch, authToken, backendMode]
  );

  useEffect(() => {
    if (backendMode !== 'server' || !authToken) return;
    void fetchState();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchState(true);
      }
    }, 8000);
    return () => clearInterval(interval);
  }, [authToken, backendMode, fetchState]);

  async function handleSaveConfig(next: ChannelConfig) {
    if (backendMode !== 'server') {
      setConfig(next);
      return;
    }
    const res = await authFetch('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    const data = (await res.json()) as { config?: ChannelConfig; error?: string };
    if (!res.ok || !data.config) {
      throw new Error(data.error || 'Помилка збереження конфігурації');
    }
    setConfig(data.config);
  }

  async function handleSaveRule(ruleData: Omit<FilterRule, 'id'>, existingId?: string) {
    if (backendMode !== 'server') {
      if (existingId) {
        setRules((prev) => prev.map((r) => (r.id === existingId ? { ...ruleData, id: existingId } : r)));
      } else {
        setRules((prev) => [...prev, { ...ruleData, id: `rule-${Date.now()}` }]);
      }
      return;
    }
    const url = existingId ? `/api/rules/${existingId}` : '/api/rules';
    const method = existingId ? 'PUT' : 'POST';
    const res = await authFetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ruleData),
    });
    const data = (await res.json()) as { rules?: FilterRule[]; error?: string };
    if (!res.ok || !data.rules) {
      throw new Error(data.error || 'Помилка збереження правила');
    }
    setRules(data.rules);
  }

  async function handleToggleRule(rule: FilterRule) {
    await handleSaveRule({ ...rule, enabled: !rule.enabled }, rule.id);
  }

  async function handleDeleteRule(ruleId: string) {
    if (backendMode !== 'server') {
      setRules((prev) => prev.filter((r) => r.id !== ruleId));
      return;
    }
    const res = await authFetch(`/api/rules/${ruleId}`, { method: 'DELETE' });
    const data = (await res.json()) as { rules?: FilterRule[] };
    if (res.ok && data.rules) {
      setRules(data.rules);
    }
  }

  async function handleResetRules() {
    if (backendMode !== 'server') {
      setRules(DEFAULT_RULES);
      return;
    }
    const res = await authFetch('/api/rules/reset', { method: 'POST' });
    const data = (await res.json()) as { rules?: FilterRule[] };
    if (res.ok && data.rules) {
      setRules(data.rules);
    }
  }

  async function handleSimulateRun(text: string, deliver: boolean) {
    if (backendMode !== 'server') {
      const ev = evaluateMessage(text, config, rules);
      if (ev.stoppageAction === 'start') {
        setConfig((prev) => ({ ...prev, stoppageStartedAt: new Date().toISOString() }));
      } else if (ev.stoppageAction === 'resume') {
        setConfig((prev) => ({ ...prev, stoppageStartedAt: null }));
      }
      const entry: RelayLogEntry = {
        id: `sim-${Date.now()}`,
        timestamp: new Date().toISOString(),
        sourceChat: 'Симулятор (GitHub Pages)',
        targetChannel: config.targetChannel,
        inputText: text,
        outputText: ev.outputText,
        action: ev.action,
        deliveryStatus: ev.action === 'forward' ? 'simulated' : 'filtered',
        matchedRuleName: ev.matchedRuleName,
        extractedTrain: ev.extractedTrain,
        extractedMinutes: ev.extractedMinutes,
        reason: deliver
          ? `${ev.reason} · Для живої публікації використовуйте @Kyivcityexpressfanbot (/menu)`
          : ev.reason,
        transport: 'simulator',
      };
      setLogs((prev) => [entry, ...prev].slice(0, 120));
      return;
    }

    const res = await authFetch('/api/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, deliver }),
    });
    const data = (await res.json()) as {
      logEntry?: RelayLogEntry;
      config?: ChannelConfig;
      error?: string;
    };
    if (!res.ok || !data.logEntry) {
      throw new Error(data.error || 'Не вдалося виконати перевірку');
    }
    if (data.config) {
      setConfig(data.config);
    }
    setLogs((prev) => [data.logEntry!, ...prev].slice(0, 120));
  }

  async function handleStoppageAction(
    action: 'start' | 'clear' | 'set_minutes_ago',
    minutesAgo?: number
  ) {
    if (backendMode !== 'server') {
      setConfig((prev) => ({
        ...prev,
        stoppageStartedAt:
          action === 'clear'
            ? null
            : action === 'start'
              ? new Date().toISOString()
              : new Date(Date.now() - (minutesAgo || 20) * 60000).toISOString(),
      }));
      return;
    }
    const res = await authFetch('/api/stoppage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, minutesAgo }),
    });
    const data = (await res.json()) as { config?: ChannelConfig };
    if (res.ok && data.config) {
      setConfig(data.config);
    }
  }

  async function handleClearLogs() {
    if (backendMode !== 'server') {
      setLogs([]);
      return;
    }
    const res = await authFetch('/api/logs', { method: 'DELETE' });
    if (res.ok) {
      setLogs([]);
    }
  }

  const stats = useMemo(() => {
    const forwarded = logs.filter((l) => l.action === 'forward').length;
    const filtered = logs.filter((l) => l.action === 'filtered_out').length;
    const activeRules = rules.filter((r) => r.enabled).length;
    const trainModeText =
      config.trainFilter.mode === 'all'
        ? 'Усі рейси'
        : config.trainFilter.mode === 'whitelist'
          ? `Обрані (${config.trainFilter.allowedTrains.length})`
          : `Виключені (${config.trainFilter.excludedTrains.length})`;
    return { forwarded, filtered, activeRules, trainModeText };
  }, [logs, rules, config.trainFilter]);

  const sortedRules = useMemo(
    () => [...rules].sort((a, b) => a.priority - b.priority),
    [rules]
  );

  const filteredLogs = useMemo(() => {
    const query = logSearch.trim().toLowerCase();
    return logs.filter((entry) => {
      if (logFilter === 'forward' && entry.action !== 'forward') return false;
      if (logFilter === 'filtered_out' && entry.action !== 'filtered_out') return false;
      if (logFilter === 'error' && entry.deliveryStatus !== 'error') return false;
      if (!query) return true;
      return (
        entry.inputText.toLowerCase().includes(query) ||
        (entry.outputText?.toLowerCase().includes(query) ?? false) ||
        (entry.extractedTrain?.toLowerCase().includes(query) ?? false) ||
        (entry.matchedRuleName?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [logs, logFilter, logSearch]);

  function openNewRuleModal() {
    setEditingRule(null);
    setModalOpen(true);
  }

  function openEditRuleModal(rule: FilterRule) {
    setEditingRule(rule);
    setModalOpen(true);
  }

  if (backendMode === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 text-sm text-slate-600">
        Завантаження Kyiv City Express Relay...
      </div>
    );
  }

  if (backendMode === 'server' && !authToken) {
    return (
      <AuthGate
        onAuthenticated={(token, username) => {
          try {
            localStorage.setItem(TOKEN_STORAGE_KEY, token);
          } catch {
            // Ignore storage errors
          }
          setAuthToken(token);
          setAuthUsername(username);
          setLoading(true);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-8 px-6 py-3.5">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('overview');
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Kyiv City Express Relay
          </a>

          <nav className="hidden items-center gap-6 text-sm font-medium md:flex" aria-label="Основна навігація">
            {(
              [
                { id: 'overview', label: 'Огляд і тест' },
                { id: 'rules', label: 'Правила фільтрації' },
                { id: 'logs', label: 'Журнал подій' },
                { id: 'setup', label: 'Підключення' },
              ] as { id: TabId; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`whitespace-nowrap shrink-0 border-b-2 py-1 transition-colors ${
                  activeTab === tab.id
                    ? 'border-blue-600 text-slate-900'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={openNewRuleModal}
              className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800"
            >
              <Plus className="h-4 w-4" />
              <span>Додати правило</span>
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 overflow-x-auto border-t border-slate-100 px-4 py-2 md:hidden">
          {(
            [
              { id: 'overview', label: 'Огляд' },
              { id: 'rules', label: 'Правила' },
              { id: 'logs', label: 'Журнал' },
              { id: 'setup', label: 'Підключення' },
            ] as { id: TabId; label: string }[]
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`whitespace-nowrap shrink-0 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === tab.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      <main className="mx-auto max-w-[1200px] space-y-6 px-6 py-8">
        <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 lg:flex-row lg:items-end">
          <div>
            <h1 className="max-w-2xl text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              Моніторинг затримок та пересилання сповіщень
            </h1>
            <p className="mt-1.5 text-sm text-slate-600">
              <span>Джерело: </span>
              <span className="font-mono text-slate-800">
                {normalizeTelegramTarget(config.sourceChat) || 'Особистий чат'}
              </span>
              <span className="mx-2 text-slate-400" aria-hidden="true">→</span>
              <span>Публічний канал: </span>
              <span className="font-mono text-slate-800">
                {normalizeTelegramTarget(config.targetChannel) || '@kyivcityexpress'}
              </span>
              <span className="mx-2 text-slate-400" aria-hidden="true">·</span>
              <span>
                {capabilities.activeTransports.length > 0
                  ? `Активно: ${capabilities.activeTransports.join(', ')}`
                  : 'Режим локальної перевірки та налаштування'}
              </span>
              {authUsername && (
                <>
                  <span className="mx-2 text-slate-400" aria-hidden="true">·</span>
                  <span className="font-mono text-slate-800">{authUsername}</span>
                  <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={clearSession}
                    className="text-slate-600 underline-offset-2 hover:text-slate-900 hover:underline"
                  >
                    Вийти
                  </button>
                </>
              )}
            </p>
          </div>
        </div>

        {errorBanner && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {errorBanner}
          </div>
        )}

        <section
          aria-label="Ключові показники"
          className="grid grid-cols-2 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-4 sm:divide-x sm:divide-y-0"
        >
          <div className="p-5">
            <p className="text-xs font-medium text-slate-500">Переслано у канал</p>
            <p className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-slate-900">
              {loading ? '—' : stats.forwarded}
            </p>
          </div>
          <div className="p-5">
            <p className="text-xs font-medium text-slate-500">Відсіяно фільтром</p>
            <p className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-slate-900">
              {loading ? '—' : stats.filtered}
            </p>
          </div>
          <div className="p-5">
            <p className="text-xs font-medium text-slate-500">Активних правил</p>
            <p className="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-slate-900">
              {loading ? '—' : `${stats.activeRules} / ${rules.length}`}
            </p>
          </div>
          <div className="p-5">
            <p className="text-xs font-medium text-slate-500">Фільтр поїздів</p>
            <p className="mt-1.5 truncate font-mono text-xl font-semibold tabular-nums text-slate-900">
              {loading ? '—' : stats.trainModeText}
            </p>
          </div>
        </section>

        {activeTab === 'overview' && (
          <div className="space-y-6">
            <MessageSimulator
              config={config}
              rules={rules}
              capabilities={capabilities}
              onSimulateRun={handleSimulateRun}
              onStoppageAction={handleStoppageAction}
            />

            <ChannelPipelineCard config={config} onSaveConfig={handleSaveConfig} />
          </div>
        )}

        {activeTab === 'rules' && (
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-col gap-3 border-b border-slate-200 px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Правила ключових слів та трансформації тексту
                </h2>
                <p className="mt-0.5 text-sm text-slate-500">
                  Правила перевіряються зверху вниз за пріоритетом. Перше спрацювання визначає результат.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleResetRules()}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Стандартні правила</span>
                </button>
                <button
                  type="button"
                  onClick={openNewRuleModal}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Нове правило</span>
                </button>
              </div>
            </div>

            {sortedRules.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <p className="text-sm font-medium text-slate-900">Список правил порожній</p>
                <p className="mt-1 text-sm text-slate-500">
                  Додайте правило для фільтрації затримок поїздів або ключових слів.
                </p>
                <button
                  type="button"
                  onClick={openNewRuleModal}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                >
                  <Plus className="h-4 w-4" />
                  <span>Створити перше правило</span>
                </button>
              </div>
            ) : (
              <div className="divide-y divide-slate-200">
                {sortedRules.map((rule) => (
                  <div
                    key={rule.id}
                    className={`flex flex-col justify-between gap-4 px-6 py-4 transition-colors hover:bg-slate-50/70 lg:flex-row lg:items-center ${
                      !rule.enabled ? 'opacity-60' : ''
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span className="font-mono font-semibold tabular-nums text-slate-700">
                          #{rule.priority}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{RULE_TYPE_LABELS[rule.type]}</span>
                        <span aria-hidden="true">·</span>
                        <span>{MATCH_MODE_LABELS[rule.matchMode]}</span>
                        {rule.respectTrainFilter && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Фільтр рейсів</span>
                          </>
                        )}
                      </div>

                      <h3 className="mt-1 text-sm font-semibold text-slate-900">
                        {rule.name}
                      </h3>
                      {rule.description && (
                        <p className="mt-0.5 text-xs text-slate-500">{rule.description}</p>
                      )}

                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                        <span className="text-slate-600">
                          Ключі:{' '}
                          <span className="font-mono text-slate-900">
                            {rule.keywords.length > 0 ? rule.keywords.join(', ') : 'будь-який текст'}
                          </span>
                        </span>
                        {rule.type !== 'ignore' && rule.template && (
                          <span className="flex items-center gap-1 text-slate-600">
                            <ArrowRight className="h-3 w-3 text-blue-600" />
                            <span className="font-mono text-slate-900">{rule.template}</span>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleToggleRule(rule)}
                        className={`whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                          rule.enabled
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                            : 'border-slate-200 bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                      >
                        {rule.enabled ? 'Активне' : 'Вимкнено'}
                      </button>

                      <button
                        type="button"
                        onClick={() => openEditRuleModal(rule)}
                        className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
                        aria-label={`Редагувати ${rule.name}`}
                      >
                        <Edit3 className="h-4 w-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleDeleteRule(rule.id)}
                        className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                        aria-label={`Видалити ${rule.name}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === 'logs' && (
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-col gap-4 border-b border-slate-200 px-6 py-5 lg:flex-row lg:items-center lg:justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Журнал пересилання та фільтрації
                </h2>
                <p className="mt-0.5 text-sm text-slate-500">
                  Усі вхідні повідомлення з чатів/каналів та результат їх обробки
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={logSearch}
                    onChange={(e) => setLogSearch(e.target.value)}
                    placeholder="Пошук за рейсом або текстом..."
                    className="w-56 rounded-lg border border-slate-300 py-1.5 pl-9 pr-3 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                  {(
                    [
                      { id: 'all', label: 'Усі' },
                      { id: 'forward', label: 'Переслано' },
                      { id: 'filtered_out', label: 'Відсіяно' },
                      { id: 'error', label: 'Помилки' },
                    ] as { id: LogFilter; label: string }[]
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setLogFilter(item.id)}
                      className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        logFilter === item.id
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {logs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleClearLogs()}
                    className="whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Очистити
                  </button>
                )}
              </div>
            </div>

            {filteredLogs.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <p className="text-sm font-medium text-slate-900">Записів поки немає</p>
                <p className="mt-1 text-sm text-slate-500">
                  Виконайте перевірку у симуляторі або надішліть повідомлення через підключеного Telegram-бота.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('overview')}
                  className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                >
                  Перейти до симулятора
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                      <th className="px-6 py-3">Час</th>
                      <th className="px-4 py-3">Рейс</th>
                      <th className="px-4 py-3">Вхідне повідомлення</th>
                      <th className="px-4 py-3">Результат у канал</th>
                      <th className="px-6 py-3 text-right">Статус</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {filteredLogs.map((entry) => {
                      const timeStr = new Date(entry.timestamp).toLocaleTimeString('uk-UA', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      });
                      return (
                        <tr key={entry.id} className="hover:bg-slate-50/70">
                          <td className="whitespace-nowrap px-6 py-3.5 align-top font-mono text-xs tabular-nums text-slate-500">
                            <div>{timeStr}</div>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              {entry.transport}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-xs font-semibold tabular-nums text-slate-900">
                            {entry.extractedTrain || '—'}
                            {entry.extractedMinutes !== null && (
                              <span className="ml-1 font-normal text-slate-500">
                                +{entry.extractedMinutes}хв
                              </span>
                            )}
                          </td>
                          <td className="max-w-xs px-4 py-3.5 align-top text-xs text-slate-700">
                            <p className="line-clamp-3">{entry.inputText}</p>
                            <p className="mt-1 text-[11px] text-slate-400">
                              {entry.sourceChat}
                            </p>
                          </td>
                          <td className="max-w-xs px-4 py-3.5 align-top text-xs">
                            {entry.outputText ? (
                              <p className="font-medium text-slate-900">{entry.outputText}</p>
                            ) : (
                              <p className="text-slate-500">{entry.reason}</p>
                            )}
                            {entry.matchedRuleName && (
                              <p className="mt-1 text-[11px] text-slate-400">
                                Правило: {entry.matchedRuleName}
                              </p>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-6 py-3.5 text-right align-top text-xs">
                            {entry.deliveryStatus === 'sent' && (
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                Надіслано
                              </span>
                            )}
                            {entry.deliveryStatus === 'simulated' && (
                              <span className="inline-flex items-center gap-1 font-medium text-blue-700">
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                Тест ОК
                              </span>
                            )}
                            {entry.deliveryStatus === 'filtered' && (
                              <span className="inline-flex items-center gap-1 font-medium text-slate-500">
                                <XCircle className="h-3.5 w-3.5" />
                                Відсіяно
                              </span>
                            )}
                            {entry.deliveryStatus === 'error' && (
                              <span
                                className="inline-flex items-center gap-1 font-medium text-red-700"
                                title={entry.deliveryError}
                              >
                                <XCircle className="h-3.5 w-3.5" />
                                Помилка
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {activeTab === 'setup' && (
          <TelegramSetupView
            config={config}
            capabilities={capabilities}
            authFetch={authFetch}
            onRefreshState={() => fetchState()}
          />
        )}
      </main>

      {modalOpen && (
        <RuleModal
          initialRule={editingRule}
          nextPriority={rules.length + 1}
          onClose={() => setModalOpen(false)}
          onSave={handleSaveRule}
        />
      )}
    </div>
  );
}
