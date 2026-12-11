'use client';

import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useLanguageStore } from '@/store/language-store';

/**
 * Reset form reached from the email link. The token is read from the URL and
 * checked once so the user sees "this link expired" before typing a password,
 * instead of failing afterwards.
 */
export function ResetPasswordPage() {
  const t = useLanguageStore((s) => s.t);
  const [token, setToken] = useState('');
  const [checking, setChecking] = useState(false);
  const [valid, setValid] = useState(false);
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function validateCode(e: FormEvent) {
    e.preventDefault();
    setError('');
    setChecking(true);
    try {
      const res = await fetch('/api/auth/reset-password/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data?.valid) setError(t('auth.resetInvalid'));
      else { setToken(token.trim()); setValid(true); }
    } catch {
      setError(t('common.error'));
    } finally {
      setChecking(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setMessage('');
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || t('auth.resetInvalid'));
        return;
      }
      setMessage(data.message || t('auth.resetDone'));
      setPassword('');
      setValid(false);
    } catch {
      setError(t('common.error'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{t('auth.resetTitle')}</CardTitle>
          <CardDescription>{t('auth.resetSubtitle')}</CardDescription>
        </CardHeader>
        <CardContent>
          {checking ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {t('auth.resetChecking')}
            </p>
          ) : message ? (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">{message}</p>
              <a href="/" className="text-sm text-primary underline">{t('auth.resetBackToLogin')}</a>
            </div>
          ) : !valid ? (
            <form onSubmit={validateCode} className="space-y-4">
              <Label htmlFor="recovery-code">{t('auth.resetCode')}</Label>
              <Input id="recovery-code" value={token} onChange={(e) => setToken(e.target.value)} required autoComplete="off" />
              <Button type="submit" className="w-full">{t('auth.resetValidate')}</Button>
            </form>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="new-password">{t('auth.resetNewPassword')}</Label>
                <Input
                  id="new-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  minLength={8}
                  required
                  autoComplete="new-password"
                />
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
              <Button type="submit" className="w-full" disabled={submitting}>
                {submitting && <Loader2 className="size-4 animate-spin" />}
                {t('auth.resetSubmit')}
              </Button>
            </form>
          )}
          {error && !valid && <p className="mt-2 text-sm text-destructive">{error}</p>}
          {!message && (
            <a href="/" className="mt-4 block text-center text-sm text-muted-foreground underline">
              {t('common.cancel')}
            </a>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
