'use client';

import { useState, type FormEvent } from 'react';
import { Loader2, Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { ThemeToggle } from '@/components/spa/ThemeToggle';
import { LanguageSelector } from '@/components/spa/LanguageSelector';
import { useLanguageStore } from '@/store/language-store';
import { useAuthStore, type User } from '@/store/auth-store';
import { saveRegistrationDraft, clearRegistrationDraft } from '@/lib/registration-draft';
import { translateApiError } from '@/i18n/errors';

export function LoginPage() {
  const t = useLanguageStore((s) => s.t);
  const { login, setCurrentView, passwordChangeNotice } = useAuthStore();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const [recoveryLoading, setRecoveryLoading] = useState(false);

  /**
   * Ask for a recovery link. The server answers the same way whether or not the
   * address belongs to the installation owner, so the panel only ever shows
   * whatever message it returns.
   */
  async function handleRecoveryRequest(e: FormEvent) {
    e.preventDefault();
    setRecoveryMessage('');
    setRecoveryLoading(true);
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: recoveryEmail || email }),
      });
      const data = await res.json().catch(() => ({}));
      setRecoveryMessage(data.message || data.error || t('common.error'));
    } catch {
      setRecoveryMessage(t('common.error'));
    } finally {
      setRecoveryLoading(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password }),
      });

      const data = await res.json();

      if (!res.ok) {
        if (res.status === 403 && data.code === 'EMAIL_VERIFICATION_REQUIRED') {
          saveRegistrationDraft({ kind: 'existing', email: data.details?.email || email.trim().toLowerCase() });
          setPassword('');
          setCurrentView('register');
          return;
        }
        setError(translateApiError(data, t, t('auth.invalidCredentials')));
        return;
      }

      const user: User = data.user;
      const companies = data.companies || [];

      clearRegistrationDraft();
      login(user);

      useAuthStore.getState().setActiveCompany(null);
      setCurrentView('select-company');
    } catch {
      setError(t('common.error'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      {/* Top bar */}
      <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
          <button
            onClick={() => setCurrentView('landing')}
            className="flex items-center gap-2 hover:opacity-80 transition-opacity"
          >
            <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground font-bold text-sm">
              AE
            </div>
            <span className="text-lg font-semibold tracking-tight">{t('common.appName')}</span>
          </button>
          <div className="flex items-center gap-1">
            <LanguageSelector />
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Login form */}
      <main className="flex flex-1 items-center justify-center px-4 py-12">
        <Card className="w-full max-w-md">
          <CardHeader className="text-center">
            <CardTitle className="text-2xl">{t('auth.welcomeBack')}</CardTitle>
            <CardDescription>{t('landing.loginSubtitle')}</CardDescription>
          </CardHeader>
          <form onSubmit={handleSubmit}>
            <CardContent className="space-y-4">
              {passwordChangeNotice && (
                <div role="status" className="rounded-md border border-primary/30 bg-primary/10 px-4 py-3 text-sm">
                  <p className="font-semibold">{t('adminUsers.passwordUpdatedTitle')}</p>
                  <p>{t('adminUsers.passwordUpdatedLoginNotice')}</p>
                </div>
              )}
              {error && (
                <div className="rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive">
                  {error}
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="email">{t('auth.email')}</Label>
                <Input
                  id="email"
                  type="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  autoComplete="email"
                  autoFocus
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="password">{t('auth.password')}</Label>
                  <button
                    type="button"
                    className="text-xs text-primary hover:underline"
                    onClick={() => {
                      setRecoveryOpen((open) => !open);
                      setRecoveryMessage('');
                      setRecoveryEmail(email);
                    }}
                  >
                    {t('auth.forgotPassword')}
                  </button>
                </div>
                <div className="relative">
                  <Input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoComplete="current-password"
                    className="pr-10"
                  />
                  <button
                    type="button"
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    onClick={() => setShowPassword(!showPassword)}
                  >
                    {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </div>
              {recoveryOpen && (
                <div className="rounded-lg border bg-muted/30 p-3 space-y-2">
                  <p className="text-sm font-medium">{t('auth.forgotTitle')}</p>
                  <p className="text-xs text-muted-foreground">{t('auth.forgotHelp')}</p>
                  <div className="flex gap-2">
                    <Input
                      type="email"
                      value={recoveryEmail}
                      onChange={(e) => setRecoveryEmail(e.target.value)}
                      placeholder="correo@ejemplo.com"
                      className="h-9"
                    />
                    <Button
                      type="button"
                      className="h-9 shrink-0"
                      disabled={recoveryLoading}
                      onClick={handleRecoveryRequest}
                    >
                      {recoveryLoading && <Loader2 className="size-4 animate-spin" />}
                      {t('auth.forgotSend')}
                    </Button>
                  </div>
                  {recoveryMessage && (
                    <p className="text-xs text-muted-foreground">{recoveryMessage}</p>
                  )}
                  <a href="/reset-password" className="text-xs text-primary underline">{t('auth.resetHaveCode')}</a>
                </div>
              )}
            </CardContent>
            <CardFooter className="flex flex-col gap-4">
              <Button type="submit" className="w-full" disabled={loading}>
                {loading && <Loader2 className="size-4 animate-spin" />}
                {t('auth.login')}
              </Button>
              <p className="text-sm text-muted-foreground">
                {t('auth.noAccount')}{' '}
                <button
                  type="button"
                  className="font-medium text-primary hover:underline"
                  onClick={() => setCurrentView('register')}
                >
                  {t('auth.register')}
                </button>
              </p>
            </CardFooter>
          </form>
        </Card>
      </main>

      {/* Footer */}
      <footer className="border-t">
        <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8 text-center">
          <p className="text-xs text-muted-foreground">
            &copy; {new Date().getFullYear()} {t('common.appName')}. {t('landing.copyright')}
          </p>
        </div>
      </footer>
    </div>
  );
}
