const PENDING_REGISTRATION_KEY = 'haevn_pending_parent_registration';
const MAX_PENDING_AGE_MS = 60 * 60 * 1_000;

interface PendingRegistration {
  email: string;
  displayName: string;
  createdAt: number;
}

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export const rememberPendingRegistration = (email: string, displayName: string): void => {
  try {
    sessionStorage.setItem(PENDING_REGISTRATION_KEY, JSON.stringify({
      email: normalizeEmail(email),
      displayName: displayName.trim(),
      createdAt: Date.now(),
    } satisfies PendingRegistration));
  } catch {
    // Registration still works without browser storage; Firebase displayName
    // is used once updateProfile completes.
  }
};

export const pendingRegistrationNameFor = (email?: string | null): string | undefined => {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(PENDING_REGISTRATION_KEY) || 'null') as PendingRegistration | null;
    if (!parsed
      || parsed.email !== normalizeEmail(email || '')
      || typeof parsed.displayName !== 'string'
      || !parsed.displayName.trim()
      || !Number.isFinite(parsed.createdAt)
      || Date.now() - parsed.createdAt > MAX_PENDING_AGE_MS) {
      return undefined;
    }
    return parsed.displayName.trim();
  } catch {
    return undefined;
  }
};

export const clearPendingRegistration = (email?: string | null): void => {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(PENDING_REGISTRATION_KEY) || 'null') as PendingRegistration | null;
    if (!email || parsed?.email === normalizeEmail(email)) {
      sessionStorage.removeItem(PENDING_REGISTRATION_KEY);
    }
  } catch {
    // Nothing else needs cleanup when session storage is unavailable.
  }
};
