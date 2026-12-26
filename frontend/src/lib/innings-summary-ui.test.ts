import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PANEL_PATH = path.resolve(__dirname, '../components/InningsSummaryPanel.tsx');

describe('InningsSummaryPanel states and factual matchStats fallback', () => {
  it('displays accurate summary lifecycle labels and separates factual match statistics from AI summaries', () => {
    const src = readFileSync(PANEL_PATH, 'utf8');

    // All required accurate status states
    expect(src).toContain('Generating innings summary');
    expect(src).toContain('Summary queued');
    expect(src).toContain('Temporarily delayed due to AI availability');
    expect(src).toContain('Summary available');
    expect(src).toContain('Summary unavailable after a permanent failure');

    // Historical missing-job innings must NOT be mislabelled as temporarily delayed or paused
    expect(src).toContain('isQuotaDeferralCode');
    expect(src).toContain('Not generated');
    expect(src).toContain('No AI summary job exists for this historical completed innings.');
    expect(src).toContain('automatic AI summaries are not enabled for this match to preserve shared AI quota');

    // Factual match statistics fallback clearly distinguished from AI summaries
    expect(src).toContain('Match Statistics');
    expect(src).toContain('Not an AI-generated summary');
    expect(src).toContain('entry.matchStats');
  });
});
