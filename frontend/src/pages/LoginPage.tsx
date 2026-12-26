import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AuthApiError } from '../api/auth';
import { AppShell } from '../components/AppShell';
import { BrandLogo } from '../components/BrandLogo';
import { EyeIcon, EyeOffIcon } from '../components/Icons';
import { Button } from '../components/ui';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getSafeRedirectPath } from '../lib/match-ui';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { login } = useAuth();
  const isOnline = useOnlineStatus();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting || !isOnline) return;

    const nextFieldErrors: { email?: string; password?: string } = {};
    const trimmedEmail = email.trim();
    if (!EMAIL_PATTERN.test(trimmedEmail)) {
      nextFieldErrors.email = 'Please enter a valid email address.';
    }
    if (password.length === 0) {
      nextFieldErrors.password = 'Password is required.';
    }
    setFieldErrors(nextFieldErrors);
    if (Object.keys(nextFieldErrors).length > 0) return;

    setError(null);
    setIsSubmitting(true);
    try {
      await login({ email: trimmedEmail, password });
      navigate(getSafeRedirectPath(location.state), { replace: true });
    } catch (err) {
      if (err instanceof AuthApiError) {
        setError(err.message);
      } else if (err instanceof DOMException && err.name === 'TimeoutError') {
        setError('Login request timed out. Please try again.');
      } else {
        setError('Unable to reach server. Please check your connection and try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <AppShell maxWidth="md">
      <section className="kb-card my-6 p-6 sm:my-10 sm:p-7">
        <div className="mb-6 space-y-3">
          <BrandLogo compact variant="light" />
          <div>
            <h1 className="kb-heading-page text-2xl">Sign in</h1>
            <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
              Access predictions, live fan chat, and your profile. Your session persists across
              refreshes until it expires or you sign out.
            </p>
          </div>
        </div>

        {!isOnline && (
          <div
            role="status"
            aria-live="polite"
            className="mb-4 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3.5 py-2.5 text-xs text-[var(--color-status-warning-text)]"
          >
            You are offline. Reconnect to the internet to sign in.
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-[var(--radius-control)] border border-[#D32F2F]/40 bg-[#FDECEC] px-3.5 py-2.5 text-sm font-medium text-[#B71C1C]"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <label htmlFor="login-email" className="block text-xs font-semibold text-[var(--color-text-primary)]">
              Email
            </label>
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
              }}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? 'login-email-error' : undefined}
              className="kb-focus min-h-11 w-full rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-3.5 py-2.5 text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)]/70 disabled:opacity-60"
              placeholder="fan@example.com"
            />
            {fieldErrors.email && (
              <p id="login-email-error" role="alert" className="text-xs font-semibold text-[#B71C1C]">
                {fieldErrors.email}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="block text-xs font-semibold text-[var(--color-text-primary)]">
              Password
            </label>
            <div className="relative">
              <input
                id="login-password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                }}
                disabled={isSubmitting}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? 'login-password-error' : undefined}
                className="kb-focus min-h-11 w-full rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] py-2.5 pl-3.5 pr-11 text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)]/70 disabled:opacity-60"
                placeholder="Enter your password"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                className="kb-focus absolute inset-y-0 right-0 inline-flex w-11 items-center justify-center rounded-r-[var(--radius-control)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
              >
                {showPassword ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
            {fieldErrors.password && (
              <p id="login-password-error" role="alert" className="text-xs font-semibold text-[#B71C1C]">
                {fieldErrors.password}
              </p>
            )}
          </div>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={isSubmitting}
            disabled={!isOnline}
            className="w-full"
          >
            {!isOnline ? 'Offline — Reconnect to sign in' : isSubmitting ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>

        <p className="mt-5 text-center text-sm text-[var(--color-text-secondary)]">
          New to Krikbuzz Live?{' '}
          <Link to="/signup" className="kb-focus font-semibold text-[var(--color-accent-primary-text)] hover:text-[var(--color-accent-primary)]">
            Create an account
          </Link>
        </p>
      </section>
    </AppShell>
  );
}
