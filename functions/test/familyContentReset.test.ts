import { describe, expect, it } from 'vitest';
import {
  decideResetStart,
  isResetConfirmation,
  RESETTABLE_FAMILY_COLLECTIONS,
} from '../src/familyContentReset';
import {
  assertContentDocumentGeneration,
  assertFamilyContentWriteAllowed,
  contentDocumentMatchesCurrentFamilyGeneration,
  contentWriteBlockReason,
  normalizeContentGeneration,
} from '../src/familyContentBarrier';

describe('family content reset contract', () => {
  it('requires the explicit case-sensitive RESET sentinel', () => {
    expect(isResetConfirmation(' RESET ')).toBe(true);
    expect(isResetConfirmation('reset')).toBe(false);
    expect(isResetConfirmation('')).toBe(false);
  });

  it('removes content and history while retaining identity collections', () => {
    expect(RESETTABLE_FAMILY_COLLECTIONS).toEqual([
      'videos', 'videoNotes', 'wishes', 'subscriptions', 'playback', 'usage',
    ]);
    expect(RESETTABLE_FAMILY_COLLECTIONS).not.toContain('members');
    expect(RESETTABLE_FAMILY_COLLECTIONS).not.toContain('privateCredentials');
  });

  it('increments once, resumes an expired same-request reset, and deduplicates completion', () => {
    expect(decideResetStart({
      contentGeneration: 0,
      resetInProgress: false,
      hasCompletedAt: false,
    }, 'request-1')).toEqual({ kind: 'start', contentGeneration: 1 });

    expect(decideResetStart({
      contentGeneration: 1,
      resetInProgress: true,
      activeRequestId: 'request-1',
      hasCompletedAt: false,
      workerLeaseActive: false,
    }, 'request-1')).toEqual({ kind: 'resume', contentGeneration: 1 });

    expect(decideResetStart({
      contentGeneration: 1,
      resetInProgress: false,
      completedRequestId: 'request-1',
      hasCompletedAt: true,
    }, 'request-1')).toEqual({ kind: 'complete', contentGeneration: 1 });
  });

  it('does not let a concurrent worker join or replace an active reset lease', () => {
    expect(decideResetStart({
      contentGeneration: 2,
      resetInProgress: true,
      activeRequestId: 'request-2',
      hasCompletedAt: false,
      workerLeaseActive: true,
    }, 'request-2')).toEqual({ kind: 'conflict', contentGeneration: 2 });

    expect(decideResetStart({
      contentGeneration: 2,
      resetInProgress: true,
      activeRequestId: 'request-2',
      hasCompletedAt: false,
      workerLeaseActive: false,
    }, 'request-3')).toEqual({ kind: 'conflict', contentGeneration: 2 });
  });

  it('starts a new generation only for a genuinely new reset request', () => {
    expect(decideResetStart({
      contentGeneration: 3,
      resetInProgress: false,
      completedRequestId: 'old-request',
      hasCompletedAt: true,
    }, 'new-request')).toEqual({ kind: 'start', contentGeneration: 4 });
  });
});

describe('family content write barrier', () => {
  it('treats absent or malformed legacy generations as generation zero', () => {
    expect(normalizeContentGeneration(undefined)).toBe(0);
    expect(normalizeContentGeneration(-1)).toBe(0);
    expect(normalizeContentGeneration(1.5)).toBe(0);
    expect(normalizeContentGeneration(6)).toBe(6);
  });

  it('blocks an in-progress reset before evaluating the generation', () => {
    expect(contentWriteBlockReason(4, true, 4)).toBe('content_reset_in_progress');
    expect(contentWriteBlockReason(4, false, 3)).toBe('content_generation_changed');
    expect(contentWriteBlockReason(4, false, 4)).toBeNull();
  });

  it('rejects queued playback from the pre-reset generation with a stable code', () => {
    const family = {
      get: (field: string) => ({ contentGeneration: 8, contentResetInProgress: false } as Record<string, unknown>)[field],
    };
    expect(() => assertFamilyContentWriteAllowed(family, 7, 'stale_playback_event'))
      .toThrow(expect.objectContaining({ status: 409, code: 'stale_playback_event' }));
  });

  it('fails closed for present malformed generation markers while allowing legacy absence', () => {
    const family = (contentGeneration: unknown) => ({
      get: (field: string) => ({ contentGeneration, contentResetInProgress: false } as Record<string, unknown>)[field],
    });
    expect(() => assertFamilyContentWriteAllowed(family(undefined), 0)).not.toThrow();
    expect(() => assertFamilyContentWriteAllowed(family(-1), 0))
      .toThrow(expect.objectContaining({ status: 503, code: 'invalid_content_generation' }));
    expect(() => assertFamilyContentWriteAllowed(family('0'), 0))
      .toThrow(expect.objectContaining({ status: 503, code: 'invalid_content_generation' }));
    expect(() => assertFamilyContentWriteAllowed(family(Number.MAX_SAFE_INTEGER + 1), 0))
      .toThrow(expect.objectContaining({ status: 503, code: 'invalid_content_generation' }));
    expect(() => assertContentDocumentGeneration(family('0'), 0))
      .toThrow(expect.objectContaining({ status: 409, code: 'invalid_content_generation' }));
  });

  it('suppresses delayed trigger events during reset, deletion, or after a generation change', () => {
    const family = (generation: number, overrides: Record<string, unknown> = {}) => ({
      get: (field: string) => ({
        contentGeneration: generation,
        contentResetInProgress: false,
        deletionPending: false,
        ...overrides,
      } as Record<string, unknown>)[field],
    });

    expect(contentDocumentMatchesCurrentFamilyGeneration(family(5), { contentGeneration: 5 })).toBe(true);
    expect(contentDocumentMatchesCurrentFamilyGeneration(family(5), { contentGeneration: 4 })).toBe(false);
    expect(contentDocumentMatchesCurrentFamilyGeneration(
      family(5, { contentResetInProgress: true }),
      { contentGeneration: 5 }
    )).toBe(false);
    expect(contentDocumentMatchesCurrentFamilyGeneration(
      family(5, { deletionPending: true }),
      { contentGeneration: 5 }
    )).toBe(false);
  });
});
