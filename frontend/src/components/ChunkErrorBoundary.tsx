import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button, Card } from './ui';

export interface ChunkErrorBoundaryProps {
  children: ReactNode;
  /** Optional label for the section that failed to load. */
  sectionLabel?: string;
}

interface ChunkErrorBoundaryState {
  hasError: boolean;
  isChunkError: boolean;
  message: string;
}

/**
 * Identifies dynamic import / lazy chunk loading failures across browsers
 * (e.g., offline navigation to an uncached route or stale deployment manifest).
 */
export function isDynamicImportError(error: unknown): boolean {
  if (!error) return false;
  const text =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'string'
        ? error
        : '';
  return /dynamically imported module|loading chunk|chunkloaderror|importing a module script failed|failed to fetch/i.test(
    text,
  );
}

/**
 * React error boundary for lazy-loaded routes and match centre panels.
 * Provides safe manual recovery ("Try again" / "Reload page") without automatic reload loops.
 */
export class ChunkErrorBoundary extends Component<
  ChunkErrorBoundaryProps,
  ChunkErrorBoundaryState
> {
  override state: ChunkErrorBoundaryState = {
    hasError: false,
    isChunkError: false,
    message: '',
  };

  static getDerivedStateFromError(error: unknown): ChunkErrorBoundaryState {
    const chunkErr = isDynamicImportError(error);
    return {
      hasError: true,
      isChunkError: chunkErr,
      message: chunkErr
        ? 'This section could not be downloaded. Check your connection or reload to fetch the latest version.'
        : 'An unexpected error prevented this section from displaying.',
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Intentionally silent in production UI; avoid leaking stack traces or triggering reload loops.
  }

  private handleRetry = () => {
    this.setState({ hasError: false, isChunkError: false, message: '' });
  };

  private handleReload = () => {
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  };

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const heading = this.props.sectionLabel
      ? `Unable to load ${this.props.sectionLabel}`
      : this.state.isChunkError
        ? 'Unable to load this page'
        : 'Something went wrong';

    return (
      <div className="mx-auto my-6 max-w-lg px-2">
        <Card className="border-[var(--color-accent-live)]/35 bg-[var(--color-bg-card)]">
          <div role="alert" className="space-y-3">
            <h2 className="font-display text-lg font-semibold text-[var(--color-text-primary)]">
              {heading}
            </h2>
            <p className="text-sm text-[var(--color-text-secondary)]">{this.state.message}</p>
            <div className="flex flex-wrap gap-2 pt-1">
              {!this.state.isChunkError && (
                <Button variant="primary" size="sm" onClick={this.handleRetry}>
                  Try again
                </Button>
              )}
              <Button
                variant={this.state.isChunkError ? 'primary' : 'secondary'}
                size="sm"
                onClick={this.handleReload}
              >
                Reload page
              </Button>
            </div>
          </div>
        </Card>
      </div>
    );
  }
}
