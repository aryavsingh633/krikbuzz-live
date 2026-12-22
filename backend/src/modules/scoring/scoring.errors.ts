import type { ScoringErrorCode } from './scoring.types.js';

/**
 * Pure domain error thrown by the scoring engine for invalid states or delivery inputs.
 * Intentionally carries no HTTP status or database metadata.
 */
export class ScoringError extends Error {
  readonly code: ScoringErrorCode;

  constructor(code: ScoringErrorCode, message: string) {
    super(message);
    this.name = 'ScoringError';
    this.code = code;
  }
}
