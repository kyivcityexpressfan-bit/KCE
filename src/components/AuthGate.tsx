import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import { ALLOWED_PANEL_USERNAMES } from '../shared/filterEngine';

interface TelegramWebAppGlobal {
  Telegram?: {
    WebApp?: {
      initData?: string;
      ready?: () => void;
      expand?: () => void;
    };
  };
}

interface AuthGateProps {
  onAuthenticated: (token: string, username: string) => void;
}

interface ChallengeInfo {
  challengeId: string;
  code: string;
  botUsername: string | null;
  botTokenConfigured: boolean;
  expiresAt: number;
}

export function AuthGate({ onAuthenticated }: AuthGateProps) {
  const [checkingMiniApp, setCheckingMiniApp] = useState(true);
  const [botTokenConfigured, setBotTokenConfigured] = useState(true);
  const [botUsername, setBotUsername] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<ChallengeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creatingChallenge, setCreatingChallenge] = useState(false);

  const createChallenge = useCallback(async () => {
    setCreatingChallenge(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/challenge', { method: 'POST' });
      if (!res.ok) throw new Error('Не вдалося створити код підтвердження');
      const data = (await res.json()) as ChallengeInfo;
      setChallenge(data);
      setBotTokenConfigured(data.botTokenConfigured);
      setBotUsername(data.botUsername);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Помилка ініціалізації входу');
    } finally {
      setCreatingChallenge(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function tryAuth() {
      const tg = (window as unknown as TelegramWebAppGlobal).Telegram?.WebApp;
      if (tg) {
        tg.ready?.();
        tg.expand?.();
      }

      const initData = tg?.initData?.trim() || '';
      if (initData) {
        try {
          const res = await fetch('/api/auth/telegram-webapp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ initData }),
          });
          const data = (await res.json()) as {
            token?: string;
            username?: string;
            error?: string;
          };
          if (!cancelled) {
            if (res.ok && data.token && data.username) {
              onAuthenticated(data.token, data.username);
              return;
            }
            setError(data.error || 'Доступ заборонено');
          }
        } catch {
          if (!cancelled) {
            setError('Не вдалося перевірити підпис Telegram Mini App');
          }
        } finally {
          if (!cancelled) setCheckingMiniApp(false);
        }
        return;
      }

      try {
        const sessionRes = await fetch('/api/auth/session');
        const sessionData = (await sessionRes.json()) as {
          botUsername: string | null;
          botTokenConfigured: boolean;
        };
        if (!cancelled) {
          setBotTokenConfigured(sessionData.botTokenConfigured);
          setBotUsername(sessionData.botUsername);
          if (sessionData.botTokenConfigured) {
            await createChallenge();
          }
        }
      } catch {
        if (!cancelled) {
          setError('Сервер авторизації недоступний');
        }
      } finally {
        if (!cancelled) setCheckingMiniApp(false);
      }
    }

    void tryAuth();
    return () => {
      cancelled = true;
    };
  }, [createChallenge, onAuthenticated]);

  useEffect(() => {
    if (!challenge) return;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(`/api/auth/challenge/${challenge.challengeId}`);
          if (res.status === 404) {
            setChallenge(null);
            setError('Термін дії коду минув. Згенеруйте новий код.');
            return;
          }
          const data = (await res.json()) as {
            status: 'pending' | 'approved' | 'rejected' | 'expired';
            token?: string;
            username?: string;
            error?: string;
          };
          if (data.status === 'approved' && data.token && data.username) {
            onAuthenticated(data.token, data.username);
          } else if (data.status === 'rejected') {
            setChallenge(null);
            setError(data.error || 'Доступ заборонено.');
          }
        } catch {
          // Ignore transient network errors during polling
        }
      })();
    }, 2000);

    return () => clearInterval(timer);
  }, [challenge, onAuthenticated]);

  const cleanBotHandle = botUsername?.replace(/^@/, '') || null;
  const deepLink =
    cleanBotHandle && challenge
      ? `https://t.me/${cleanBotHandle}?start=auth_${challenge.challengeId}`
      : null;

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-12">
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-7">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white">
            <Lock className="h-5 w-5" />
          </div>
          <div>
            <h1 className="font-display text-lg font-bold text-slate-900">
              Kyiv City Express Relay
            </h1>
            <p className="text-xs text-slate-500">
              Закритий доступ до панелі керування
            </p>
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-slate-600">
          Доступ дозволено виключно для користувачів Telegram:{' '}
          <span className="font-mono font-semibold text-slate-900">
            {ALLOWED_PANEL_USERNAMES.map((u) => `@${u}`).join(', ')}
          </span>
          .
        </p>

        {checkingMiniApp ? (
          <div className="mt-6 flex items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
            <RefreshCw className="h-4 w-4 animate-spin text-slate-500" />
            <span>Перевірка авторизації Telegram...</span>
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            {error && (
              <div className="flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-3 text-xs text-red-800">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                <span>{error}</span>
              </div>
            )}

            {!botTokenConfigured ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-900">
                Щоб перевіряти обліковий запис Telegram через Mini App або бота, додайте{' '}
                <code className="rounded bg-white px-1.5 py-0.5 font-mono">
                  TELEGRAM_BOT_TOKEN
                </code>{' '}
                у панель Secrets.
              </div>
            ) : challenge ? (
              <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
                <div>
                  <p className="text-xs font-medium text-slate-500">
                    Одноразовий код підтвердження у боті
                  </p>
                  <p className="mt-1 font-mono text-2xl font-bold tracking-widest tabular-nums text-slate-900">
                    {challenge.code}
                  </p>
                </div>

                {deepLink && (
                  <a
                    href={deepLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800"
                  >
                    <span>Підтвердити через @{cleanBotHandle}</span>
                    <ExternalLink className="h-4 w-4" />
                  </a>
                )}

                <p className="text-xs leading-relaxed text-slate-600">
                  Натисніть кнопку вище або надішліть боту в особистий чат команду{' '}
                  <code className="rounded bg-white px-1.5 py-0.5 font-mono text-slate-900">
                    /login {challenge.code}
                  </code>{' '}
                  з акаунта <span className="font-mono">@kdzshnik_1</span> або{' '}
                  <span className="font-mono">@bohdankrasavtsev</span>.
                </p>

                <div className="flex items-center justify-between border-t border-slate-200 pt-3 text-xs text-slate-500">
                  <span>Очікується підтвердження...</span>
                  <button
                    type="button"
                    disabled={creatingChallenge}
                    onClick={() => void createChallenge()}
                    className="font-medium text-slate-700 hover:text-slate-900"
                  >
                    Оновити код
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                disabled={creatingChallenge}
                onClick={() => void createChallenge()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${creatingChallenge ? 'animate-spin' : ''}`} />
                <span>Увійти через Telegram-бота</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
