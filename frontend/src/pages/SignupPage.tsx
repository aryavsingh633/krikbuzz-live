import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AuthApiError } from '../api/auth';
import { AppShell } from '../components/AppShell';
import { EyeIcon, EyeOffIcon } from '../components/Icons';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function SignupPage() {
  const navigate = useNavigate();
  const { signup } = useAuth();
  const isOnline = useOnlineStatus();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    email?: string;
    password?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting || !isOnline) return;

    const nextFieldErrors: { name?: string; email?: string; password?: string } = {};
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    const passwordBytes = new TextEncoder().encode(password).length;

    if (trimmedName.length < 2) {
      nextFieldErrors.name = 'Name must be at least 2 characters.';
    }
    if (!EMAIL_PATTERN.test(trimmedEmail)) {
      nextFieldErrors.email = 'Please enter a valid email address.';
    }
    if (password.length < 8) {
      nextFieldErrors.password = 'Password must be at least 8 characters.';
    } else if (passwordBytes > 72) {
      nextFieldErrors.password = 'Password must not exceed 72 UTF-8 bytes.';
    }

    setFieldErrors(nextFieldErrors);
    if (Object.keys(nextFieldErrors).length > 0) return;

    setError(null);
    setIsSubmitting(true);
    try {
      await signup({ name: trimmedName, email: trimmedEmail, password });
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof AuthApiError) {
        setError(err.message);
      } else if (err instanceof DOMException && err.name === 'TimeoutError') {
        setError('Signup request timed out. Please try again.');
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
        <div className="mb-6 space-y-1">
          <h1 className="text-2xl font-bold tracking-tight text-white">Create account</h1>
          <p className="text-sm text-slate-400">
            All public signups are created with the <span className="font-semibold text-emerald-300">FAN</span> role.
          </p>
        </div>

        {!isOnline && (
          <div
            role="status"
            aria-live="polite"
            className="mb-4 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200"
          >
            You are offline. Reconnect to the internet to create an account.
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-red-500/40 bg-red-950/40 px-3.5 py-2.5 text-sm text-red-200"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-1">
            <label htmlFor="signup-name" className="block text-sm font-medium text-slate-200">
              Display name
            </label>
            <input
              id="signup-name"
              name="name"
              type="text"
              autoComplete="name"
              required
              maxLength={100}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (fieldErrors.name) setFieldErrors((p) => ({ ...p, name: undefined }));
              }}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.name)}
              aria-describedby={fieldErrors.name ? 'signup-name-error' : undefined}
              className="kb-focus w-full rounded-lg border border-pitch-700 bg-pitch-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 disabled:opacity-60"
              placeholder="Cricket Fan"
            />
            {fieldErrors.name && (
              <p id="signup-name-error" className="text-xs text-red-300">
                {fieldErrors.name}
              </p>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="signup-email" className="block text-sm font-medium text-slate-200">
              Email
            </label>
            <input
              id="signup-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              maxLength={255}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
              }}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? 'signup-email-error' : undefined}
              className="kb-focus w-full rounded-lg border border-pitch-700 bg-pitch-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 disabled:opacity-60"
              placeholder="fan@example.com"
            />
            {fieldErrors.email && (
              <p id="signup-email-error" className="text-xs text-red-300">
                {fieldErrors.email}
              </p>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="signup-password" className="block text-sm font-medium text-slate-200">
              Password
            </label>
            <div className="relative">
              <input
                id="signup-password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                required
                minLength={8}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                }}
                disabled={isSubmitting}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={
                  fieldErrors.password
                    ? 'signup-password-error signup-password-help'
                    : 'signup-password-help'
                }
                className="kb-focus w-full rounded-lg border border-pitch-700 bg-pitch-950 py-2.5 pl-3.5 pr-11 text-sm text-white placeholder-slate-500 disabled:opacity-60"
                placeholder="At least 8 characters"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                className="kb-focus absolute inset-y-0 right-0 inline-flex w-10 items-center justify-center rounded-r-lg text-slate-400 hover:text-slate-200"
              >
                {showPassword ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
            <p id="signup-password-help" className="text-xs text-slate-400">
              Minimum 8 characters, maximum 72 UTF-8 bytes.
            </p>
            {fieldErrors.password && (
              <p id="signup-password-error" className="text-xs text-red-300">
                {fieldErrors.password}
              </p>
            )}
          </div>

          <button
            type="submit"
            disabled={isSubmitting || !isOnline}
            className="kb-focus w-full rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {!isOnline
              ? 'Offline — Reconnect to sign up'
              : isSubmitting
                ? 'Creating account…'
                : 'Create account'}
          </button>
        </form>

        <p className="mt-5 text-center text-sm text-slate-400">
          Already have an account?{' '}
          <Link to="/login" className="kb-focus font-semibold text-emerald-400 hover:text-emerald-300">
            Sign in
          </Link>
        </p>
      </section>
    </AppShell>
  );
}
