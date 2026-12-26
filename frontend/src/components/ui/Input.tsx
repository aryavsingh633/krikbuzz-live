import type { InputHTMLAttributes, TextareaHTMLAttributes } from 'react';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label?: string;
  hint?: string;
  error?: string | null;
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  id: string;
  label?: string;
  hint?: string;
  error?: string | null;
}

function buildDescribedBy(id: string, hint?: string, error?: string | null): string | undefined {
  const ids: string[] = [];
  if (hint) ids.push(`${id}-hint`);
  if (error) ids.push(`${id}-error`);
  return ids.length > 0 ? ids.join(' ') : undefined;
}

const CONTROL_BASE_CLASS =
  'kb-focus w-full rounded-[var(--radius-control)] border bg-white px-3 text-sm text-[#222222] placeholder:text-[#767676] disabled:cursor-not-allowed disabled:bg-[#F5F5F5] disabled:opacity-70';

/** Pure presentational form input preserving native semantics and ARIA validation wiring. */
export function Input({
  id,
  label,
  hint,
  error,
  className = '',
  ...rest
}: InputProps) {
  const describedBy = buildDescribedBy(id, hint, error);
  return (
    <div className="space-y-1">
      {label && (
        <label htmlFor={id} className="block text-xs font-bold text-[#222222]">
          {label}
        </label>
      )}
      <input
        {...rest}
        id={id}
        aria-invalid={error ? true : rest['aria-invalid']}
        aria-describedby={describedBy ?? rest['aria-describedby']}
        className={`${CONTROL_BASE_CLASS} min-h-10 py-2 ${
          error ? 'border-[#D32F2F]' : 'border-[#CCCCCC] hover:border-[#999999]'
        } ${className}`}
      />
      {hint && !error && (
        <p id={`${id}-hint`} className="text-xs text-[#666666]">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs font-semibold text-[#B71C1C]">
          {error}
        </p>
      )}
    </div>
  );
}

/** Pure presentational textarea preserving native semantics and ARIA validation wiring. */
export function Textarea({
  id,
  label,
  hint,
  error,
  className = '',
  ...rest
}: TextareaProps) {
  const describedBy = buildDescribedBy(id, hint, error);
  return (
    <div className="space-y-1">
      {label && (
        <label htmlFor={id} className="block text-xs font-bold text-[#222222]">
          {label}
        </label>
      )}
      <textarea
        {...rest}
        id={id}
        aria-invalid={error ? true : rest['aria-invalid']}
        aria-describedby={describedBy ?? rest['aria-describedby']}
        className={`${CONTROL_BASE_CLASS} py-2 ${
          error ? 'border-[#D32F2F]' : 'border-[#CCCCCC] hover:border-[#999999]'
        } ${className}`}
      />
      {hint && !error && (
        <p id={`${id}-hint`} className="text-xs text-[#666666]">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs font-semibold text-[#B71C1C]">
          {error}
        </p>
      )}
    </div>
  );
}
