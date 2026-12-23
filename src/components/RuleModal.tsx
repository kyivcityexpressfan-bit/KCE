import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import type {
  FilterRule,
  KeywordMatchMode,
  RuleType,
  StoppageAction,
} from '../shared/filterEngine';

interface RuleModalProps {
  initialRule: FilterRule | null;
  nextPriority: number;
  onClose: () => void;
  onSave: (ruleData: Omit<FilterRule, 'id'>, existingId?: string) => Promise<void>;
}

export function RuleModal({ initialRule, nextPriority, onClose, onSave }: RuleModalProps) {
  const [name, setName] = useState(initialRule?.name ?? '');
  const [description, setDescription] = useState(initialRule?.description ?? '');
  const [type, setType] = useState<RuleType>(initialRule?.type ?? 'keyword_replace');
  const [matchMode, setMatchMode] = useState<KeywordMatchMode>(initialRule?.matchMode ?? 'all');
  const [keywordsText, setKeywordsText] = useState(initialRule?.keywords.join(', ') ?? '');
  const [template, setTemplate] = useState(
    initialRule?.template ?? '⭕️{train} +{minutes} {minutes_word}.'
  );
  const [variantsText, setVariantsText] = useState(
    initialRule?.templateVariants?.join('\n---\n') ?? ''
  );
  const [priority, setPriority] = useState(initialRule?.priority ?? nextPriority);
  const [caseSensitive, setCaseSensitive] = useState(initialRule?.caseSensitive ?? false);
  const [respectTrainFilter, setRespectTrainFilter] = useState(
    initialRule?.respectTrainFilter ?? false
  );
  const [stoppageAction, setStoppageAction] = useState<StoppageAction>(
    initialRule?.stoppageAction ?? 'none'
  );
  const [enabled, setEnabled] = useState(initialRule?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Вкажіть назву правила');
      return;
    }

    const keywords = keywordsText
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);

    if (type !== 'forward_raw' && type !== 'train_delay' && keywords.length === 0) {
      setError('Додайте хоча б одне ключове слово через кому');
      return;
    }

    const templateVariants =
      type === 'ignore' || type === 'forward_raw'
        ? undefined
        : variantsText
            .split(/\n\s*---\s*\n/)
            .map((v) => v.trim())
            .filter(Boolean);

    setSaving(true);
    try {
      await onSave(
        {
          name: name.trim(),
          description: description.trim(),
          type,
          matchMode,
          keywords,
          template: type === 'ignore' ? '' : template,
          ...(templateVariants && templateVariants.length > 0 ? { templateVariants } : {}),
          priority: Number(priority) || 1,
          caseSensitive,
          respectTrainFilter,
          stoppageAction,
          enabled,
        },
        initialRule?.id
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не вдалося зберегти правило');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rule-modal-title"
    >
      <div className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <h2 id="rule-modal-title" className="text-lg font-semibold text-slate-900">
            {initialRule ? 'Редагувати правило' : 'Нове правило фільтрації'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
            aria-label="Закрити вікно"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Назва правила
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Наприклад: Затримка через обстріл"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Пріоритет
              </label>
              <input
                type="number"
                min={1}
                max={999}
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Тип обробки
              </label>
              <select
                value={type}
                onChange={(e) => setType(e.target.value as RuleType)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                <option value="keyword_replace">Ключові слова → Шаблон</option>
                <option value="train_delay">Затримка поїзда (рейс + хв)</option>
                <option value="ignore">Стоп-слова (ігнорувати)</option>
                <option value="forward_raw">Переслати без змін</option>
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Умова збігу слів
              </label>
              <select
                value={matchMode}
                onChange={(e) => setMatchMode(e.target.value as KeywordMatchMode)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                <option value="all">Усі вказані слова (І)</option>
                <option value="any">Будь-яке зі слів (АБО)</option>
                <option value="regex">Регулярний вираз (Regex)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-700">
              Ключові слова (через кому)
            </label>
            <input
              type="text"
              value={keywordsText}
              onChange={(e) => setKeywordsText(e.target.value)}
              placeholder="підвищену загрозу, поїзди не курсують"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <p className="mt-1 text-xs text-slate-500">
              Для правила затримки залиште слова на кшталт «затримується, затримка» або очистіть поле, щоб ловити будь-який формат часу.
            </p>
          </div>

          {type !== 'ignore' && type !== 'forward_raw' && (
            <div className="space-y-3">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-700">
                  Основний шаблон вихідного повідомлення
                </label>
                <textarea
                  rows={2}
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                  placeholder="🚨 Евакуація з поїздів! Переходьте в укриття."
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
                <p className="mt-1 text-xs text-slate-500">
                  Змінні: <code className="text-slate-700">{'{train}'}</code>,{' '}
                  <code className="text-slate-700">{'{minutes}'}</code>,{' '}
                  <code className="text-slate-700">{'{minutes_word}'}</code>,{' '}
                  <code className="text-slate-700">{'{delay_min}'}</code>,{' '}
                  <code className="text-slate-700">{'{delay_max}'}</code>,{' '}
                  <code className="text-slate-700">{'{original}'}</code>
                </p>
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-700">
                  Варіанти повідомлень для чергування (розділяйте рядком <code className="font-mono text-slate-800">---</code>)
                </label>
                <textarea
                  rows={4}
                  value={variantsText}
                  onChange={(e) => setVariantsText(e.target.value)}
                  placeholder={'Варіант 1\n---\nВаріант 2'}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Таймер безпекової зупинки
              </label>
              <select
                value={stoppageAction}
                onChange={(e) => setStoppageAction(e.target.value as StoppageAction)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                <option value="none">Не впливає на таймер</option>
                <option value="start">Запустити відлік зупинки</option>
                <option value="resume">Розрахувати затримку і скинути</option>
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Пояснення (необов’язково)
              </label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Короткий опис призначення правила"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-1 text-sm text-slate-700">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={respectTrainFilter}
                onChange={(e) => setRespectTrainFilter(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Перевіряти білий/чорний список рейсів</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={caseSensitive}
                onChange={(e) => setCaseSensitive(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Враховувати регістр</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>Увімкнено</span>
            </label>
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="whitespace-nowrap rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              Скасувати
            </button>
            <button
              type="submit"
              disabled={saving}
              className="whitespace-nowrap rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
            >
              {saving ? 'Збереження...' : 'Зберегти правило'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
