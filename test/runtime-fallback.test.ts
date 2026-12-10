import { describe, expect, it } from 'vitest';
import { otherRuntimeFor, type Detected } from '../src/models.ts';

const det = (runtimes: { runtime: string; available: boolean }[], known: boolean): Detected => ({
  known,
  reported: true,
  checked_at: new Date(),
  runtimes: runtimes.map((r) => ({ ...r, label: r.runtime, version: null, models: [] })),
});

describe('the other CLI an agent starts on when its own does not start', () => {
  it('gives Codex when Claude Code fails, and Claude Code when Codex fails, with that CLI own choice for the role', () => {
    const both = det([{ runtime: 'codex', available: true }, { runtime: 'claude-code', available: true }], true);
    expect(otherRuntimeFor(both, 'claude-code', 'senior')).toEqual({ runtime: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    expect(otherRuntimeFor(both, 'codex', 'senior')).toEqual({ runtime: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' });
  });

  it('gives nothing when a fresh report says the other CLI is missing', () => {
    expect(otherRuntimeFor(det([{ runtime: 'codex', available: false }, { runtime: 'claude-code', available: true }], true), 'claude-code', 'senior')).toBeNull();
    expect(otherRuntimeFor(det([{ runtime: 'claude-code', available: true }], true), 'codex', 'senior')).toEqual({ runtime: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' });
  });

  it('still gives the other CLI on a stale or missing report: the agent tries it', () => {
    expect(otherRuntimeFor(det([{ runtime: 'codex', available: false }], false), 'claude-code', 'staff')).toEqual({ runtime: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    expect(otherRuntimeFor(det([], false), 'codex', 'senior')).toEqual({ runtime: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high' });
  });

  it('gives nothing for a runtime it does not know', () => {
    expect(otherRuntimeFor(det([], false), 'gemini', 'senior')).toBeNull();
  });
});
