import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { getUserInitials } from '../lib/match-ui';
import type { PublicUser } from '../types/auth';
import { ChevronDownIcon, LogOutIcon, ShieldIcon, UserIcon } from './Icons';

/**
 * Keyboard-accessible authenticated account menu for the desktop header.
 * Supports ArrowUp/ArrowDown/Home/End focus movement, Escape-to-close with focus return,
 * outside-click dismissal, and explicit Sign out inside the menu to avoid accidental logout.
 */
export function UserAccountMenu({
  user,
  onLogout,
  onGreenHeader = false,
}: {
  user: PublicUser;
  onLogout: () => void;
  onGreenHeader?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const isAdmin = user.role === 'ADMIN';
  const initials = getUserInitials(user.name);

  useEffect(() => {
    setOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const focusItem = (index: number) => {
    const items = itemRefs.current.filter((el): el is HTMLElement => el !== null);
    if (items.length === 0) return;
    const next = ((index % items.length) + items.length) % items.length;
    items[next]?.focus();
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => {
        focusItem(event.key === 'ArrowUp' ? -1 : 0);
      });
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = itemRefs.current.filter((el): el is HTMLElement => el !== null);
    const currentIndex = items.findIndex((el) => el === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusItem(currentIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusItem(currentIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusItem(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusItem(items.length - 1);
    }
  };

  // Keep itemRefs compact regardless of whether Admin item is rendered.
  itemRefs.current = [];
  const registerItem = (el: HTMLElement | null) => {
    if (el) itemRefs.current.push(el);
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        className={
          onGreenHeader
            ? 'kb-focus inline-flex min-h-9 items-center gap-2 rounded-[var(--radius-control)] border border-white/40 bg-white/15 px-2.5 py-1 text-sm text-white hover:bg-white/25'
            : 'kb-focus inline-flex min-h-9 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-white px-2.5 py-1 text-sm text-[var(--color-text-primary)] hover:bg-[var(--color-bg-surface)]'
        }
      >
        <span
          aria-hidden="true"
          className={
            onGreenHeader
              ? 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white text-[10px] font-bold text-[#006B52]'
              : 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#E6F4F1] text-[10px] font-bold text-[#006B52]'
          }
        >
          {initials}
        </span>
        <span className="max-w-28 truncate text-xs font-bold">{user.name}</span>
        <ChevronDownIcon
          className={`h-3.5 w-3.5 transition-transform ${
            onGreenHeader ? 'text-white/90' : 'text-[var(--color-text-secondary)]'
          } ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Account menu"
          onKeyDown={handleMenuKeyDown}
          className="kb-card kb-anim-drawer absolute right-0 z-40 mt-2 w-60 overflow-hidden bg-white p-1.5 text-[#222222] shadow-lg"
        >
          <div className="border-b border-[var(--color-border-subtle)] px-3 py-2.5">
            <p className="truncate text-xs font-semibold text-[var(--color-text-primary)]">
              {user.name}
            </p>
            <div className="mt-1 flex items-center justify-between gap-2">
              <p className="truncate text-[11px] text-[var(--color-text-secondary)]">{user.email}</p>
              <span className="shrink-0 rounded border border-[var(--color-accent-primary)]/35 bg-[var(--color-accent-primary)]/12 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-[var(--color-accent-primary-text)]">
                {user.role}
              </span>
            </div>
          </div>

          <div className="mt-1 space-y-0.5">
            <Link
              ref={registerItem}
              role="menuitem"
              to="/profile"
              onClick={() => setOpen(false)}
              className="kb-focus flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-surface)]"
            >
              <UserIcon className="h-4 w-4 text-[var(--color-text-secondary)]" />
              <span>Profile</span>
            </Link>

            {isAdmin && (
              <Link
                ref={registerItem}
                role="menuitem"
                to="/admin"
                onClick={() => setOpen(false)}
                className="kb-focus flex items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-surface)]"
              >
                <ShieldIcon className="h-4 w-4 text-[var(--color-accent-primary)]" />
                <span>Admin Console</span>
              </Link>
            )}

            <div className="my-1 border-t border-[var(--color-border-subtle)]" />

            <button
              ref={registerItem}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onLogout();
              }}
              className="kb-focus flex w-full items-center gap-2.5 rounded-[var(--radius-control)] px-3 py-2 text-left text-xs font-medium text-[var(--color-accent-live-text)] hover:bg-[var(--color-accent-live)]/12"
            >
              <LogOutIcon className="h-4 w-4" />
              <span>Sign out</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
