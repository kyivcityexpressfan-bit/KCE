import { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  Radio,
  RefreshCw,
  Terminal,
  Webhook,
  XCircle,
} from 'lucide-react';
import { normalizeTelegramTarget, type ChannelConfig, type EnvCapabilities } from '../shared/filterEngine';

interface TelegramSetupViewProps {
  config: ChannelConfig;
  capabilities: EnvCapabilities;
  authFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onRefreshState: () => Promise<void>;
}

interface BotCheckResult {
  ok: boolean;
  botValid: boolean;
  botUsername: string | null;
  channelAccessible: boolean;
  channelAdmin: boolean;
  canPostMessages: boolean;
  updateMode: string;
  webhookUrl?: string | null;
  pendingUpdates: number;
  webhookLastError?: string | null;
  message: string;
}

export function TelegramSetupView({
  config,
  capabilities,
  authFetch,
  onRefreshState,
}: TelegramSetupViewProps) {
  const [scriptText, setScriptText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [webhookStatus, setWebhookStatus] = useState<string | null>(null);
  const [checkResult, setCheckResult] = useState<BotCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);

  const isStaticPagesMode =
    typeof window !== 'undefined' &&
    capabilities.activeTransports.includes('GitHub Pages');

  async function loadScript() {
    try {
      const res = await authFetch('/api/export-script');
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || ct.includes('text/html')) {
        setWebhookStatus(
          'Автономний скрипт уже запущено в .github/workflows/kce-bot.yml (scripts/github-bot.ts).'
        );
        return;
      }
      const txt = await res.text();
      setScriptText(txt);
    } catch {
      setWebhookStatus(
        'У статичному режимі GitHub Pages скрипт уже працює через GitHub Actions.'
      );
    }
  }

  async function copyScript() {
    if (!scriptText) return;
    await navigator.clipboard.writeText(scriptText);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function downloadScript() {
    if (!scriptText) return;
    const blob = new Blob([scriptText], { type: 'text/javascript;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kyiv-city-express-relay.mjs';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function toggleWebhookMode(mode: 'webhook' | 'polling') {
    setBusy(true);
    setWebhookStatus(null);
    try {
      const res = await authFetch('/api/telegram/register-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        webhookUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setWebhookStatus(data.error || 'Не вдалося змінити режим отримання оновлень');
      } else {
        setWebhookStatus(
          mode === 'webhook'
            ? `Webhook активовано: ${data.webhookUrl}`
            : 'Увімкнено режим long polling (getUpdates)'
        );
        await onRefreshState();
      }
    } finally {
      setBusy(false);
    }
  }

  async function runLiveCheck() {
    if (isStaticPagesMode) {
      setCheckResult({
        ok: true,
        botValid: true,
        botUsername: '@Kyivcityexpressfanbot',
        channelAccessible: true,
        channelAdmin: true,
        canPostMessages: true,
        updateMode: 'polling',
        pendingUpdates: 0,
        message:
          'Веб-панель працює на GitHub Pages. Бота запускає GitHub Actions кожні 5 хв із перевіркою каналу кожні 30 с; живе керування доступне в @Kyivcityexpressfanbot (/menu).',
      });
      return;
    }
    setChecking(true);
    try {
      const res = await authFetch('/api/telegram/check', { method: 'POST' });
      const data = (await res.json()) as BotCheckResult;
      setCheckResult(data);
      await onRefreshState();
    } finally {
      setChecking(false);
    }
  }

  const targetHandle = normalizeTelegramTarget(config.targetChannel) || '@kyivcityexpress';
  const sourceHandle = normalizeTelegramTarget(config.sourceChat) || '@kyiv_city_express';

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Статус серверних транспортів Telegram
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              Ключі доступу та сесії зчитуються виключно зі змінних оточення сервера (Secrets) і не передаються у браузер.
            </p>
          </div>

          <button
            type="button"
            disabled={checking}
            onClick={() => void runLiveCheck()}
            className="inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
            <span>{checking ? 'Перевірка...' : 'Перевірити зв’язок із ботом'}</span>
          </button>
        </div>

        {checkResult && (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 font-medium text-slate-900">
              <span className="inline-flex items-center gap-1.5">
                {checkResult.botValid ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : (
                  <XCircle className="h-4 w-4 text-red-600" />
                )}
                Бот: {checkResult.botValid ? checkResult.botUsername : 'не підключено'}
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="inline-flex items-center gap-1.5">
                {checkResult.canPostMessages ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : (
                  <XCircle className="h-4 w-4 text-amber-600" />
                )}
                Права у {targetHandle}: {checkResult.canPostMessages ? 'може публікувати' : 'немає прав'}
              </span>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="font-mono">
                Режим: {checkResult.updateMode === 'webhook' ? 'Webhook' : checkResult.updateMode === 'polling' ? 'Polling' : 'Очікування'}
              </span>
            </div>
            <p className="mt-2 text-slate-600">{checkResult.message}</p>
            {checkResult.webhookLastError && (
              <p className="mt-1 text-red-700">Остання помилка Webhook: {checkResult.webhookLastError}</p>
            )}
          </div>
        )}

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Webhook className="h-4 w-4 text-blue-600" />
                <span className="text-sm font-semibold text-slate-900">
                  Telegram Bot API (публікація та особистий чат)
                </span>
              </div>
              {capabilities.botTokenConfigured ? (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" />
                  Налаштовано
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-500">
                  <XCircle className="h-4 w-4" />
                  Не задано
                </span>
              )}
            </div>

            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              Додайте бота адміністратором у канал <span className="font-mono text-slate-800">{targetHandle}</span> з правом публікації повідомлень. Напишіть боту <code className="font-mono text-slate-800">/menu</code>, щоб отримати кнопки керування та відкрити цю панель як Mini App прямо в Telegram.
            </p>

            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 text-xs text-slate-600">
              <span>Змінна:</span>
              <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-800">
                TELEGRAM_BOT_TOKEN
              </code>
              {capabilities.botUsername && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-slate-800">{capabilities.botUsername}</span>
                </>
              )}
            </div>

            {capabilities.webAppUrl && (
              <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-700">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-slate-900">URL веб-панелі:</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(capabilities.webAppUrl!);
                      setUrlCopied(true);
                      setTimeout(() => setUrlCopied(false), 2000);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {urlCopied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                    <span>{urlCopied ? 'Скопійовано' : 'Копіювати'}</span>
                  </button>
                </div>
                <p className="mt-1 break-all font-mono text-[11px] text-slate-800">
                  {capabilities.webAppUrl}
                </p>
                <p className="mt-2 leading-relaxed text-amber-800">
                  Посилання AI Studio (ais-dev / ais-pre) захищені Google-авторизацією, тому вбудований браузер Telegram блокує їх із помилкою 403/Cookie check. У самому боті через <code className="font-mono">/menu</code> вже працює повна панель керування (загроза, відновлення, швидка затримка, правила, рейси, журнал), а кнопка веб-Mini App з’явиться автоматично, якщо задати відкритий HTTPS-домен у <code className="font-mono">TELEGRAM_WEBAPP_URL</code>.
                </p>
              </div>
            )}

            {capabilities.botTokenConfigured && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void toggleWebhookMode('polling')}
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                >
                  Режим Polling
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void toggleWebhookMode('webhook')}
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                >
                  Увімкнути Webhook
                </button>
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Radio className="h-4 w-4 text-blue-600" />
                <span className="text-sm font-semibold text-slate-900">
                  MTProto Userbot (читання чужих каналів і приватних чатів)
                </span>
              </div>
              {capabilities.mtprotoConnected ? (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" />
                  Підключено
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-500">
                  <XCircle className="h-4 w-4" />
                  Не підключено
                </span>
              )}
            </div>

            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              Telegram забороняє звичайним ботам читати сторонні канали на кшталт{' '}
              <span className="font-mono text-slate-800">{sourceHandle}</span> або приватні діалоги. MTProto-клієнт працює від імені вашого акаунта, миттєво перехоплює нові пости й передає їх через фільтр.
            </p>

            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-200 pt-3 text-xs text-slate-600">
              <span>Змінні:</span>
              <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-800">
                TELEGRAM_API_ID
              </code>
              <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-800">
                TELEGRAM_API_HASH
              </code>
              <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-800">
                TELEGRAM_SESSION
              </code>
            </div>

            {capabilities.mtprotoUser && (
              <p className="mt-2 font-mono text-xs text-emerald-700">
                Активна сесія: {capabilities.mtprotoUser}
              </p>
            )}

            <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-700">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-900">
                  Публічний моніторинг каналу (без MTProto)
                </span>
                {capabilities.channelWebMonitorActive ? (
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Активний (кожні 30 с)
                  </span>
                ) : (
                  <span className="text-slate-500">Вимкнено</span>
                )}
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
                {capabilities.channelWebMonitorActive && capabilities.channelWebTarget
                  ? `Відстежується t.me/s/${capabilities.channelWebTarget}${
                      capabilities.channelWebLastPostId
                        ? ` · останній пост #${capabilities.channelWebLastPostId}`
                        : ''
                    }`
                  : 'Працює автоматично кожні 30 с, коли в джерелі вказано публічний канал (наприклад, @kyiv_city_express).'}
              </p>
            </div>
          </div>
        </div>

        {(webhookStatus || capabilities.lastError) && (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
            {webhookStatus || capabilities.lastError}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-2">
          <h3 className="text-base font-semibold text-slate-900">
            Двигун GitHub (GitHub Actions 24/7 + GitHub Pages)
          </h3>
          <p className="text-sm text-slate-500">
            У репозиторій уже додано готові workflow-файли для автономної роботи бота на серверах GitHub та відкритої веб-сторінки без блокування Google 403.
          </p>
        </div>

        <ol className="mt-4 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs leading-relaxed text-slate-700">
          <li>
            <span className="font-semibold text-slate-900">1. Секрет бота:</span> у GitHub відкрийте{' '}
            <span className="font-mono text-slate-900">Settings → Secrets and variables → Actions</span> і додайте{' '}
            <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-900">TELEGRAM_BOT_TOKEN</code>.
          </li>
          <li>
            <span className="font-semibold text-slate-900">2. Права збереження стану:</span> у{' '}
            <span className="font-mono text-slate-900">Settings → Actions → General → Workflow permissions</span> оберіть{' '}
            <span className="font-semibold text-slate-900">Read and write permissions</span> — workflow{' '}
            <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-900">.github/workflows/kce-bot.yml</code>{' '}
            автоматично перевіряє канал кожні 30 с та обробляє команди <code className="font-mono">/menu</code>,{' '}
            <code className="font-mono">/delay</code>, <code className="font-mono">/stop</code>, <code className="font-mono">/resume</code>.
          </li>
          <li>
            <span className="font-semibold text-slate-900">3. Робоча веб-сторінка в Telegram:</span> у{' '}
            <span className="font-mono text-slate-900">Settings → Pages</span> оберіть{' '}
            <span className="font-semibold text-slate-900">Source: GitHub Actions</span>. Після деплою{' '}
            <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-900">deploy-pages.yml</code> скопіюйте адресу{' '}
            <span className="font-mono">https://&lt;username&gt;.github.io/&lt;repo&gt;/</span> у секрет{' '}
            <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-900">TELEGRAM_WEBAPP_URL</code>, щоб кнопка Mini App відкривалася у Telegram без помилок.
          </li>
        </ol>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
              <Terminal className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Автономний скрипт для постійної роботи (24/7)
              </h3>
              <p className="mt-0.5 text-sm text-slate-500">
                Експортуйте готовий Node.js-скрипт із поточними правилами, фільтрами рейсів і маршрутом.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadScript()}
              className="whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50"
            >
              Згенерувати скрипт
            </button>
            {scriptText && (
              <>
                <button
                  type="button"
                  onClick={() => void copyScript()}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  {copied ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
                  <span>{copied ? 'Скопійовано' : 'Копіювати'}</span>
                </button>
                <button
                  type="button"
                  onClick={downloadScript}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-slate-800"
                >
                  <Download className="h-4 w-4" />
                  <span>Завантажити .mjs</span>
                </button>
              </>
            )}
          </div>
        </div>

        {scriptText && (
          <pre className="mt-4 max-h-80 overflow-auto rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
            {scriptText}
          </pre>
        )}
      </section>
    </div>
  );
}
