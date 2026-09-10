import { adminDb, adminMessaging } from './admin';
import { config } from './config';

interface NotificationAudience {
  roles?: Array<'parent' | 'child'>;
  memberIds?: string[];
}

export const sendFamilyNotification = async (
  familyId: string,
  audience: NotificationAudience,
  notification: { title: string; body: string },
  data: Record<string, string> = {}
): Promise<void> => {
  // Remote push was never configured for this deployment. Local device
  // notifications remain available without starting a Google client.
  if (process.env.NOTIFICATION_BACKEND !== 'firebase') return;
  const snapshot = await adminDb.collection(`families/${familyId}/notificationTokens`).get();
  const memberSnapshots = await Promise.all(snapshot.docs.map(doc =>
    adminDb.doc(`families/${familyId}/members/${String(doc.get('memberId') || '')}`).get()
  ));
  const parentMappings = await Promise.all(snapshot.docs.map(doc =>
    doc.get('role') === 'parent'
      ? adminDb.doc(`users/${String(doc.get('authUid') || '')}`).get()
      : Promise.resolve(null)
  ));
  const staleDocs = snapshot.docs.filter((doc, index) => {
    const member = memberSnapshots[index];
    const role = doc.get('role') as 'parent' | 'child';
    const memberId = String(doc.get('memberId') || '');
    const authUid = String(doc.get('authUid') || '');
    if (!doc.get('token') || !member.exists || member.get('status') !== 'active' || member.get('role') !== role) return true;
    if (role === 'child') {
      return member.get('suspended') === true || String(member.get('authUid') || '') !== authUid;
    }
    const mapping = parentMappings[index];
    return !mapping?.exists || mapping.get('familyId') !== familyId || memberId !== authUid;
  });
  const stalePaths = new Set(staleDocs.map(doc => doc.ref.path));
  const docs = snapshot.docs.filter((doc, index) => {
    if (stalePaths.has(doc.ref.path)) return false;
    const role = doc.get('role') as 'parent' | 'child';
    const memberId = String(doc.get('memberId') || '');
    if (audience.roles && !audience.roles.includes(role)) return false;
    if (audience.memberIds && !audience.memberIds.includes(memberId)) return false;
    return true;
  });
  if (staleDocs.length > 0) {
    const staleBatch = adminDb.batch();
    staleDocs.forEach(doc => staleBatch.delete(doc.ref));
    await staleBatch.commit();
  }
  if (docs.length === 0) return;

  const invalidCodes = new Set([
    'messaging/invalid-registration-token',
    'messaging/registration-token-not-registered',
  ]);
  let absoluteLink: string | undefined;
  try {
    const candidate = new URL(data.link || '/', `${config.appBaseUrl}/`);
    if (candidate.protocol === 'https:') absoluteLink = candidate.toString();
  } catch {
    absoluteLink = undefined;
  }
  const icon = `${config.appBaseUrl}/apple-touch-icon.png`;
  const invalidDocs: typeof docs = [];
  for (let start = 0; start < docs.length; start += 500) {
    const chunk = docs.slice(start, start + 500);
    const result = await adminMessaging.sendEachForMulticast({
      tokens: chunk.map(doc => String(doc.get('token'))),
      notification,
      data,
      webpush: {
        ...(absoluteLink ? { fcmOptions: { link: absoluteLink } } : {}),
        notification: { icon, badge: icon },
      },
    });
    result.responses.forEach((item, index) => {
      if (item.error?.code && invalidCodes.has(item.error.code)) invalidDocs.push(chunk[index]);
    });
  }
  if (invalidDocs.length > 0) {
    const invalidBatch = adminDb.batch();
    invalidDocs.forEach(doc => {
      invalidBatch.delete(doc.ref);
      invalidBatch.delete(adminDb.doc(`notificationTokenOwners/${doc.id}`));
    });
    await invalidBatch.commit();
  }
};
