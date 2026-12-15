import { useEffect, useState, type FormEvent } from 'react';
import { ArrowRight, Check, Filter, Pause, Play, Plus } from 'lucide-react';
import {
  KYIV_CITY_EXPRESS_TRAINS,
  normalizeTelegramTarget,
  normalizeTrainCode,
  type ChannelConfig,
  type TrainFilterMode,
} from '../shared/filterEngine';

interface ChannelPipelineCardProps {
  config: ChannelConfig;
  onSaveConfig: (next: ChannelConfig) => Promise<void>;
}

export function ChannelPipelineCard({ config, onSaveConfig }: ChannelPipelineCardProps) {
  const [draft, setDraft] = useState<ChannelConfig>(config);
  const [isDirty, setIsDirty] = useState(false);
  const [customTrainsInput, setCustomTrainsInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    if (!isDirty && !saving) {
      setDraft(config);
    }
  }, [config, isDirty, saving]);

  function updateDraft(next: ChannelConfig) {
    setIsDirty(true);
    setDraft(next);
  }

  const activeTrainList =
    draft.trainFilter.mode === 'whitelist'
      ? draft.trainFilter.allowedTrains
      : draft.trainFilter.excludedTrains;

  async function handleSave(e?: FormEvent) {
    if (e) e.preventDefault();
    setSaving(true);
    setSavedNotice(false);
    try {
      await onSaveConfig({
        ...draft,
        stoppageStartedAt: config.stoppageStartedAt,
        lastDelayOrStoppageAt: config.lastDelayOrStoppageAt,
        lastOnScheduleSentAt: config.lastOnScheduleSentAt,
      });
      setIsDirty(false);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } finally {
      setSaving(false);
    }
  }

  async function toggleRelayActive() {
    const next = {
      ...draft,
      relayEnabled: !draft.relayEnabled,
      stoppageStartedAt: config.stoppageStartedAt,
      lastDelayOrStoppageAt: config.lastDelayOrStoppageAt,
      lastOnScheduleSentAt: config.lastOnScheduleSentAt,
    };
    setDraft(next);
    setIsDirty(false);
    await onSaveConfig(next);
  }

  function toggleTrainSelection(trainCode: string) {
    const norm = normalizeTrainCode(trainCode);
    const field = draft.trainFilter.mode === 'blacklist' ? 'excludedTrains' : 'allowedTrains';
    const current = new Set(draft.trainFilter[field]);
    if (current.has(norm)) {
      current.delete(norm);
    } else {
      current.add(norm);
    }
    updateDraft({
      ...draft,
      trainFilter: {
        ...draft.trainFilter,
        [field]: Array.from(current),
      },
    });
  }

  function addCustomTrains() {
    const items = customTrainsInput
      .split(/[\s,;]+/)
      .map(normalizeTrainCode)
      .filter((t) => /^[АБ]\d{1,2}$/.test(t));

    if (items.length === 0) return;

    const field = draft.trainFilter.mode === 'blacklist' ? 'excludedTrains' : 'allowedTrains';
    const merged = Array.from(new Set([...draft.trainFilter[field], ...items]));
    updateDraft({
      ...draft,
      trainFilter: {
        ...draft.trainFilter,
        [field]: merged,
      },
    });
    setCustomTrainsInput('');
  }

  function toggleDirection(dir: 'Б' | 'А') {
    const current = draft.trainFilter.allowedDirections;
    const exists = current.includes(dir);
    const next = exists ? current.filter((d) => d !== dir) : [...current, dir];
    if (next.length === 0) return;
    updateDraft({
      ...draft,
      trainFilter: {
        ...draft.trainFilter,
        allowedDirections: next,
      },
    });
  }

  return (
    <form onSubmit={handleSave} className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Маршрут пересилання Telegram
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              {normalizeTelegramTarget(draft.sourceChat) || 'Особистий чат'} →{' '}
              {normalizeTelegramTarget(draft.targetChannel) || '@kyivcityexpress'}
            </p>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void toggleRelayActive()}
              className={`inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors ${
                draft.relayEnabled
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                  : 'border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {draft.relayEnabled ? (
                <>
                  <Pause className="h-4 w-4" />
                  <span>Трансляція активна</span>
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  <span>Трансляцію призупинено</span>
                </>
              )}
            </button>

            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
            >
              {savedNotice ? (
                <>
                  <Check className="h-4 w-4 text-emerald-400" />
                  <span>Збережено</span>
                </>
              ) : (
                <span>{saving ? 'Збереження...' : 'Зберегти маршрут'}</span>
              )}
            </button>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 items-end gap-4 lg:grid-cols-11">
          <div className="lg:col-span-5">
            <label className="mb-1.5 block text-xs font-medium text-slate-700">
              Джерело (особистий чат або канал)
            </label>
            <input
              type="text"
              value={draft.sourceChat}
              onChange={(e) => updateDraft({ ...draft, sourceChat: e.target.value })}
              placeholder="https://t.me/kyiv_city_express або me"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => updateDraft({ ...draft, sourceType: 'personal_chat' })}
                className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  draft.sourceType === 'personal_chat'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                Особистий чат / DM
              </button>
              <button
                type="button"
                onClick={() => updateDraft({ ...draft, sourceType: 'channel' })}
                className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  draft.sourceType === 'channel'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                Публічний/приватний канал
              </button>
            </div>
          </div>

          <div className="hidden items-center justify-center pb-8 lg:col-span-1 lg:flex">
            <div className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200 bg-slate-50 text-slate-500">
              <ArrowRight className="h-4 w-4" />
            </div>
          </div>

          <div className="lg:col-span-5">
            <label className="mb-1.5 block text-xs font-medium text-slate-700">
              Цільовий публічний канал
            </label>
            <input
              type="text"
              value={draft.targetChannel}
              onChange={(e) => updateDraft({ ...draft, targetChannel: e.target.value })}
              placeholder="https://t.me/kyivcityexpress"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-slate-600">
              <label className="inline-flex items-center gap-1.5">
                <span>Захист від дублів (хв):</span>
                <input
                  type="number"
                  min={0}
                  max={120}
                  value={draft.deduplicateMinutes}
                  onChange={(e) =>
                    updateDraft({
                      ...draft,
                      deduplicateMinutes: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                  className="w-16 rounded border border-slate-300 px-2 py-0.5 font-mono text-xs tabular-nums text-slate-900"
                />
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={draft.forwardUnmatched}
                  onChange={(e) => updateDraft({ ...draft, forwardUnmatched: e.target.checked })}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                />
                <span>Пересилати без збігу правил</span>
              </label>
            </div>
          </div>
        </div>

        <div className="mt-5 flex flex-col gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
            <input
              type="checkbox"
              checked={draft.onScheduleEnabled}
              onChange={(e) => updateDraft({ ...draft, onScheduleEnabled: e.target.checked })}
              className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
            />
            <span>Автозвіт «Кільцева за розкладом✅️» за відсутності затримок</span>
          </label>

          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
            <label className="inline-flex items-center gap-1.5">
              <span>Інтервал (год):</span>
              <input
                type="number"
                min={1}
                max={24}
                value={draft.onScheduleIntervalHours}
                onChange={(e) =>
                  updateDraft({
                    ...draft,
                    onScheduleIntervalHours: Math.max(1, Math.min(24, Number(e.target.value) || 5)),
                  })
                }
                className="w-14 rounded border border-slate-300 bg-white px-2 py-0.5 font-mono text-xs tabular-nums text-slate-900"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              <span>Вікно (Київ):</span>
              <input
                type="number"
                min={0}
                max={23}
                value={draft.onScheduleStartHour}
                onChange={(e) =>
                  updateDraft({
                    ...draft,
                    onScheduleStartHour: Math.max(0, Math.min(23, Number(e.target.value) || 6)),
                  })
                }
                className="w-12 rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs tabular-nums text-slate-900"
              />
              <span>–</span>
              <input
                type="number"
                min={1}
                max={24}
                value={draft.onScheduleEndHour}
                onChange={(e) =>
                  updateDraft({
                    ...draft,
                    onScheduleEndHour: Math.max(1, Math.min(24, Number(e.target.value) || 22)),
                  })
                }
                className="w-12 rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs tabular-nums text-slate-900"
              />
              <span>год</span>
            </label>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-4 border-b border-slate-200 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
              <Filter className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Фільтрація за номером рейсу (Kyiv City Express)
              </h3>
              <p className="mt-0.5 text-sm text-slate-500">
                Оберіть, які номери поїздів (Б01–Б26, А01–А26) дозволено пересилати до каналу
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
            {(
              [
                { id: 'all', label: 'Усі рейси' },
                { id: 'whitelist', label: 'Лише обрані' },
                { id: 'blacklist', label: 'Виключити' },
              ] as { id: TrainFilterMode; label: string }[]
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() =>
                  updateDraft({
                    ...draft,
                    trainFilter: { ...draft.trainFilter, mode: m.id },
                  })
                }
                className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  draft.trainFilter.mode === m.id
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3 text-sm">
            <span className="text-xs font-medium text-slate-500">Напрямки кільця:</span>
            {(['Б', 'А'] as const).map((dir) => {
              const active = draft.trainFilter.allowedDirections.includes(dir);
              return (
                <button
                  key={dir}
                  type="button"
                  onClick={() => toggleDirection(dir)}
                  className={`whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'border-blue-600 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                  }`}
                >
                  {dir === 'Б'
                    ? 'Рейси Б (Святошин → Почайна → Дарниця)'
                    : 'Рейси А (Святошин → Вокзальна → Дарниця)'}
                </button>
              );
            })}
          </div>

          {draft.trainFilter.mode !== 'all' && (
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={customTrainsInput}
                onChange={(e) => setCustomTrainsInput(e.target.value)}
                placeholder="Б10, Б12, А04"
                className="w-44 rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              />
              <button
                type="button"
                onClick={addCustomTrains}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Додати</span>
              </button>
            </div>
          )}
        </div>

        {draft.trainFilter.mode !== 'all' ? (
          <div className="mt-4">
            <div className="mb-2 flex items-center justify-between text-xs text-slate-500">
              <span>
                {draft.trainFilter.mode === 'whitelist'
                  ? `Обрано до пересилання (${activeTrainList.length}):`
                  : `Заблоковані рейси (${activeTrainList.length}):`}
              </span>
              <span className="font-mono">
                {activeTrainList.length > 0 ? activeTrainList.join(', ') : 'Нічого не обрано'}
              </span>
            </div>

            <div className="grid grid-cols-6 gap-1.5 sm:grid-cols-13">
              {KYIV_CITY_EXPRESS_TRAINS.map((train) => {
                const selected = activeTrainList.includes(train);
                return (
                  <button
                    key={train}
                    type="button"
                    onClick={() => toggleTrainSelection(train)}
                    className={`rounded-md border py-1.5 text-center font-mono text-xs font-medium tabular-nums transition-colors ${
                      selected
                        ? draft.trainFilter.mode === 'whitelist'
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-red-600 bg-red-600 text-white'
                        : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    {train}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="mt-4 text-sm text-slate-600">
            У режимі «Усі рейси» система автоматично розпізнає будь-який номер електрички формату{' '}
            <span className="font-mono text-slate-900">Б01–Б26</span> або{' '}
            <span className="font-mono text-slate-900">А01–А26</span> згідно з обраними напрямками кільця.
          </p>
        )}
      </section>
    </form>
  );
}
