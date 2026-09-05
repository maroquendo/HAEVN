import { HttpError } from './http';

export interface FamilyContentFieldReader {
  get(field: string): unknown;
}

const storedContentGeneration = (value: unknown): number | null => {
  if (value === undefined || value === null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

/** For non-authorizing display/candidate selection only. */
export const normalizeContentGeneration = (value: unknown): number =>
  storedContentGeneration(value) ?? 0;

export const contentGenerationValuesMatch = (left: unknown, right: unknown): boolean => {
  const parsedLeft = storedContentGeneration(left);
  const parsedRight = storedContentGeneration(right);
  return parsedLeft !== null && parsedRight !== null && parsedLeft === parsedRight;
};

export const familyContentGeneration = (family: FamilyContentFieldReader): number => {
  const generation = storedContentGeneration(family.get('contentGeneration'));
  if (generation === null) {
    throw new HttpError(
      503,
      'This family has an invalid content-generation marker and cannot accept content changes.',
      'invalid_content_generation'
    );
  }
  return generation;
};

export const familyContentResetIsInProgress = (family: FamilyContentFieldReader): boolean =>
  family.get('contentResetInProgress') === true;

export const contentDocumentMatchesCurrentFamilyGeneration = (
  family: FamilyContentFieldReader,
  content: FamilyContentFieldReader | Record<string, unknown>
): boolean => {
  if (family.get('deletionPending') === true || familyContentResetIsInProgress(family)) return false;
  const getter = (content as Partial<FamilyContentFieldReader>).get;
  const contentValue = typeof getter === 'function'
    ? getter.call(content, 'contentGeneration')
    : (content as Record<string, unknown>).contentGeneration;
  const familyGeneration = storedContentGeneration(family.get('contentGeneration'));
  const contentGeneration = storedContentGeneration(contentValue);
  return familyGeneration !== null
    && contentGeneration !== null
    && contentGeneration === familyGeneration;
};

export type ContentWriteBlockReason = 'content_reset_in_progress' | 'content_generation_changed' | null;

export const contentWriteBlockReason = (
  currentGeneration: number,
  resetInProgress: boolean,
  expectedGeneration: number
): ContentWriteBlockReason => {
  if (resetInProgress) return 'content_reset_in_progress';
  return currentGeneration === expectedGeneration ? null : 'content_generation_changed';
};

/**
 * Must be called from the transaction that commits a content write. Reading the
 * family document in that same transaction makes a concurrently starting reset
 * conflict and retry against the new generation before content can be written.
 */
export const assertFamilyContentWriteAllowed = (
  family: FamilyContentFieldReader,
  expectedGeneration: number,
  staleCode = 'content_generation_changed'
): number => {
  const currentGeneration = familyContentGeneration(family);
  const reason = contentWriteBlockReason(
    currentGeneration,
    familyContentResetIsInProgress(family),
    expectedGeneration
  );
  if (reason === 'content_reset_in_progress') {
    throw new HttpError(
      409,
      'Family content is being reset. Try again after the reset finishes.',
      reason,
      { contentGeneration: currentGeneration }
    );
  }
  if (reason === 'content_generation_changed') {
    throw new HttpError(
      409,
      'This content action belongs to an earlier family data generation and was not applied.',
      staleCode,
      { expectedContentGeneration: expectedGeneration, contentGeneration: currentGeneration }
    );
  }
  return currentGeneration;
};

export const assertContentDocumentGeneration = (
  document: FamilyContentFieldReader,
  expectedGeneration: number
): void => {
  const documentGeneration = storedContentGeneration(document.get('contentGeneration'));
  if (documentGeneration === null) {
    throw new HttpError(
      409,
      'This content record has an invalid generation marker.',
      'invalid_content_generation'
    );
  }
  if (documentGeneration !== expectedGeneration) {
    throw new HttpError(
      409,
      'This content record belongs to a different family data generation.',
      'content_generation_changed',
      { expectedContentGeneration: expectedGeneration, documentContentGeneration: documentGeneration }
    );
  }
};
