/** Owner policy applies to both individual shares and unattended imports. */
export const permittedRecipientIds = (
  family: Record<string, unknown>,
  senderId: string,
  candidateIds: readonly string[]
): string[] => {
  const unique = [...new Set(candidateIds)];
  if (family.ownerId === senderId) return unique;
  const rules = family.sharingRules;
  if (rules === undefined || rules === null) return unique;
  if (typeof rules !== 'object' || Array.isArray(rules)) return [];
  if (!Object.prototype.hasOwnProperty.call(rules, senderId)) return unique;
  const allowed = (rules as Record<string, unknown>)[senderId];
  if (!Array.isArray(allowed)) return [];
  return unique.filter(id => allowed.includes(id));
};
