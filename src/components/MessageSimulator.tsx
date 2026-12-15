import { useMemo, useState } from 'react';
import { ArrowRight, CheckCircle2, Clock, Play, Send, ShieldAlert, XCircle } from 'lucide-react';
import {
  calculateStoppageDelayRange,
  evaluateMessage,
  evaluateOnScheduleNotice,
  normalizeTelegramTarget,
  type ChannelConfig,
  type EnvCapabilities,
  type FilterRule,
} from '../shared/filterEngine';

interface MessageSimulatorProps {
  config: ChannelConfig;
  rules: FilterRule[];
  capabilities: EnvCapabilities;
  onSimulateRun: (text: string, deliver: boolean) => Promise<void>;
  onStoppageAction: (
    action: 'start' | 'clear' | 'set_minutes_ago',
    minutesAgo?: number
  ) => Promise<void>;
}

const PRESET_MESSAGES = [
  {
    label: 'Затримка ➡️Б07 (10 хв)',
    text: '➡️Б07 Святошин  - Вокзальна - Дарниця курсує зі станції Київ-Волинський із затримкою 10 хв.',
  },
  {
    label: 'Мульти-рейс (А10 + Б12)',
    text: '➡️А10 Дарниця - Вокзальна - Святошин курсує зі станції Борщагівка із затримкою 12 хв.\n➡️Б12 Святошин  - Вокзальна - Дарниця курсує зі станції Вокзальна із затримкою 15 хв.',
  },
  {
    label: 'Повітряна загроза (УЗ)',
    text: '❗️Через підвищену повітряну загрозу для столиці, за вказівкою моніторингової групи Укрзалізниці, рух поїздів Kyiv City Express в обох напрямках тимчасово призупинено.\n\nПросимо бути обачними під час безпекових зупинок. Перебувайте на відстані 200 м від залізничної інфраструктури або в укриттях. Рух по кільцю відновимо після завершення повітряної загрози.',
  },
  {
    label: 'Відновлення руху (Поїхала)',
    text: '✅️Після безпекових зупинок відновили рух кільцем. Kyiv City Express продовжує рух за маршрутом. \nМаксимально скорочуємо хвилини відставання.',
  },
  {
    label: 'Стоп-слово (ігнорувати)',
    text: 'Графік без змін, приємної подорожі пасажири!',
  },
];

export function MessageSimulator({
  config,
  rules,
  capabilities,
  onSimulateRun,
  onStoppageAction,
}: MessageSimulatorProps) {
  const [inputText, setInputText] = useState(PRESET_MESSAGES[0].text);
  const [submitting, setSubmitting] = useState(false);
  const [timerBusy, setTimerBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const liveResult = useMemo(
    () => evaluateMessage(inputText, config, rules),
    [inputText, config, rules]
  );

  const stoppageStats = useMemo(
    () => calculateStoppageDelayRange(config.stoppageStartedAt),
    [config.stoppageStartedAt]
  );

  const scheduleStats = useMemo(
    () => evaluateOnScheduleNotice(config),
    [config]
  );

  const canDeliverLive =
    capabilities.botTokenConfigured || capabilities.mtprotoConnected;

  async function handleStoppage(
    action: 'start' | 'clear' | 'set_minutes_ago',
    minutesAgo?: number
  ) {
    setTimerBusy(true);
    try {
      await onStoppageAction(action, minutesAgo);
    } finally {
      setTimerBusy(false);
    }
  }

  async function handleRun(deliver: boolean) {
    if (!inputText.trim()) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await onSimulateRun(inputText, deliver);
      setFeedback(
        deliver && canDeliverLive
          ? `Перевірено та надіслано до ${normalizeTelegramTarget(config.targetChannel)}`
          : 'Перевірку зафіксовано у журналі подій'
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Помилка виконання перевірки');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Тестування фільтрації та пересилання
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Миттєвий попередній перегляд перетворення повідомлень перед публікацією у{' '}
            <span className="font-mono text-slate-700">
              {normalizeTelegramTarget(config.targetChannel) || '@kyivcityexpress'}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {PRESET_MESSAGES.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setInputText(preset.text);
                setFeedback(null);
              }}
              className={`whitespace-nowrap shrink-0 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                inputText === preset.text
                  ? 'border-blue-600 bg-blue-50 text-blue-700'
                  : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="lg:col-span-6">
          <div className="mb-2 flex items-center justify-between text-xs text-slate-500">
            <span>Вхідне повідомлення з джерела</span>
            <span className="font-mono">
              {normalizeTelegramTarget(config.sourceChat) || 'Особистий чат'}
            </span>
          </div>
          <textarea
            rows={4}
            value={inputText}
            onChange={(e) => {
              setInputText(e.target.value);
              setFeedback(null);
            }}
            placeholder="Вставте текст повідомлення, наприклад: Б10 святошин-почайна-дарниця затримується на 10 хвилин"
            className="w-full rounded-lg border border-slate-300 bg-slate-50/50 px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:bg-white focus:outline-none"
          />

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={submitting || !inputText.trim()}
              onClick={() => void handleRun(false)}
              className="inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 disabled:opacity-50"
            >
              <Play className="h-4 w-4 text-slate-600" />
              <span>Тест у журнал</span>
            </button>

            <button
              type="button"
              disabled={submitting || !inputText.trim() || !canDeliverLive || liveResult.action !== 'forward'}
              onClick={() => void handleRun(true)}
              title={
                canDeliverLive
                  ? 'Надіслати реальне повідомлення у цільовий Telegram-канал'
                  : 'Для реальної доставки налаштуйте TELEGRAM_BOT_TOKEN або MTProto у Secrets'
              }
              className="inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send className="h-4 w-4" />
              <span>Надіслати в Telegram</span>
            </button>

            {feedback && (
              <span className="text-xs font-medium text-slate-600">{feedback}</span>
            )}
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-lg border border-slate-200 bg-slate-50 p-4 lg:col-span-6">
          <div>
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2 text-sm font-medium">
                {liveResult.action === 'forward' ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    <span className="text-emerald-800">Буде переслано у канал</span>
                  </>
                ) : (
                  <>
                    <XCircle className="h-4 w-4 text-amber-600" />
                    <span className="text-amber-800">Відфільтровано (не пересилається)</span>
                  </>
                )}
              </div>
              <span className="font-mono text-xs text-slate-500">
                {liveResult.extractedTrain ? `Рейс: ${liveResult.extractedTrain}` : 'Без номера рейсу'}
                {liveResult.extractedMinutes !== null
                  ? ` · +${liveResult.extractedMinutes} хв`
                  : ''}
              </span>
            </div>

            <div className="mt-3">
              {liveResult.action === 'forward' && liveResult.outputText ? (
                <div className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="mb-1.5 flex items-center gap-1.5 text-xs text-slate-500">
                    <ArrowRight className="h-3.5 w-3.5 text-blue-600" />
                    <span>
                      Вихід у {normalizeTelegramTarget(config.targetChannel) || '@kyivcityexpress'}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap text-base font-medium text-slate-900">
                    {liveResult.outputText}
                  </p>
                </div>
              ) : (
                <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50/70 p-3.5 text-sm text-amber-900">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                  <div>
                    <p className="font-medium">Повідомлення зупинено фільтром</p>
                    <p className="mt-0.5 text-xs text-amber-800">{liveResult.reason}</p>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 text-xs text-slate-500">
            <span>Правило: {liveResult.matchedRuleName || 'Немає збігу'}</span>
            <span aria-hidden="true">·</span>
            <span>{liveResult.reason}</span>
          </div>
        </div>
      </div>

      <div className="mt-5 flex flex-col gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5 text-xs text-slate-700">
          <Clock className="h-4 w-4 shrink-0 text-slate-500" />
          <div>
            {config.stoppageStartedAt && stoppageStats.elapsedMinutes !== null ? (
              <span>
                Безпекова зупинка активна від{' '}
                <span className="font-mono font-medium text-slate-900">
                  {new Date(config.stoppageStartedAt).toLocaleTimeString('uk-UA', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
                <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                <span className="font-mono">триває {stoppageStats.elapsedMinutes} хв</span>
                <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                <span>
                  орієнтовна затримка при відновленні:{' '}
                  <strong className="font-mono text-slate-900">
                    {stoppageStats.delayMin}-{stoppageStats.delayMax} хв
                  </strong>
                </span>
              </span>
            ) : (
              <span>
                Таймер зупинки руху не активний — запускається автоматично при повідомленні про повітряну загрозу (або задайте вручну для тесту).
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={timerBusy}
            onClick={() => void handleStoppage('start')}
            className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            Зупинка зараз
          </button>
          <button
            type="button"
            disabled={timerBusy}
            onClick={() => void handleStoppage('set_minutes_ago', 25)}
            className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            Тест 25 хв тому
          </button>
          <button
            type="button"
            disabled={timerBusy}
            onClick={() => void handleStoppage('set_minutes_ago', 45)}
            className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            Тест 45 хв тому
          </button>
          {config.stoppageStartedAt && (
            <button
              type="button"
              disabled={timerBusy}
              onClick={() => void handleStoppage('clear')}
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50"
            >
              Скинути
            </button>
          )}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2.5 text-xs text-slate-600">
        <span>
          Автозвіт <span className="font-medium text-slate-900">«Кільцева за розкладом✅️»</span> (
          {String(config.onScheduleStartHour).padStart(2, '0')}:00–
          {String(config.onScheduleEndHour).padStart(2, '0')}:00 Київ · кожні{' '}
          {config.onScheduleIntervalHours} год без затримок):{' '}
          {!config.onScheduleEnabled ? (
            <span className="font-medium text-slate-700">вимкнено</span>
          ) : config.stoppageStartedAt ? (
            <span className="font-medium text-amber-700">пауза на час зупинки</span>
          ) : !scheduleStats.inActiveWindow ? (
            <span className="font-medium text-slate-700">нічна пауза (поза денним вікном)</span>
          ) : scheduleStats.remainingMinutes <= 0 ? (
            <span className="font-medium text-emerald-700">готовий до надсилання</span>
          ) : (
            <span className="font-mono text-slate-800">
              через {Math.floor(scheduleStats.remainingMinutes / 60)} год{' '}
              {scheduleStats.remainingMinutes % 60} хв
            </span>
          )}
        </span>
        {config.lastDelayOrStoppageAt && (
          <span className="font-mono text-[11px] text-slate-500">
            Остання затримка:{' '}
            {new Date(config.lastDelayOrStoppageAt).toLocaleTimeString('uk-UA', {
              hour: '2-digit',
              minute: '2-digit',
              timeZone: 'Europe/Kyiv',
            })}
          </span>
        )}
      </div>
    </section>
  );
}
