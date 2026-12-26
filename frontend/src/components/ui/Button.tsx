import type { ButtonHTMLAttributes, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  /** Required for accessibility whenever rendering an icon-only button without visible text. */
  ariaLabel?: string;
  children: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  // #009270 Cricbuzz green with white text; #00795C hover (5.3:1 WCAG AA).
  primary:
    'border border-transparent bg-[var(--color-accent-primary)] text-white hover:bg-[var(--color-accent-primary-hover)] active:bg-[#006B52]',
  secondary:
    'border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] hover:bg-[var(--color-surface-hover)] active:bg-[#E5E5E5]',
  outline:
    'border border-[var(--color-border-strong)] bg-white text-[var(--color-text-primary)] hover:border-[var(--color-accent-primary)] hover:text-[var(--color-accent-primary-text)]',
  ghost:
    'border border-transparent bg-transparent text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-surface)] hover:text-[var(--color-text-primary)]',
  // #D32F2F with #FFFFFF text gives 4.98:1 WCAG AA contrast.
  danger:
    'border border-transparent bg-[#D32F2F] text-white hover:bg-[#B71C1C] active:bg-[#991B1B]',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'min-h-8 px-3 py-1.5 text-xs rounded-[var(--radius-control)] gap-1.5',
  md: 'min-h-9 px-3.5 py-2 text-sm rounded-[var(--radius-control)] gap-2',
  lg: 'min-h-11 px-5 py-2.5 text-sm rounded-[var(--radius-control)] gap-2',
  // 44x44px hit target supports reliable mobile touch interaction.
  icon: 'h-11 w-11 shrink-0 p-0 rounded-[var(--radius-control)] justify-center',
};

/**
 * Shared accessible button primitive preserving native <button> semantics and form behavior.
 * Defaults `type="button"` unless explicitly passed `type="submit"` or `type="reset"`.
 */
export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  disabled = false,
  type = 'button',
  ariaLabel,
  className = '',
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;
  return (
    <button
      {...rest}
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      aria-label={ariaLabel ?? rest['aria-label']}
      className={`kb-focus inline-flex items-center justify-center font-semibold disabled:cursor-not-allowed disabled:opacity-55 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
    >
      {loading && (
        <span
          aria-hidden="true"
          className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent"
        />
      )}
      {children}
    </button>
  );
}
