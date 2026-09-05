#!/usr/bin/env node

/**
 * Safely migrates HAEVN's legacy embedded Firestore arrays to the v2
 * subcollection model. The script is intentionally dry-run by default.
 *
 * Prerequisites:
 *   npm --prefix functions install
 *   gcloud auth application-default login
 *
 * Usage:
 *   npm run migrate:firestore -- --project gen-lang-client-0636949609
 *   CHILD_LOGIN_PEPPER=... npm run migrate:firestore -- --project ... --apply
 */

import { createHash, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const requireFromFunctions = createRequire(new URL('../functions/package.json', import.meta.url));
const { applicationDefault, getApps, initializeApp } = requireFromFunctions('firebase-admin/app');
const { getAuth } = requireFromFunctions('firebase-admin/auth');
const { FieldValue, getFirestore } = requireFromFunctions('firebase-admin/firestore');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const checkVideoNotes = args.includes('--check-video-notes');
const requestedFamily = valueFor('--family');
const explicitProject = valueFor('--project');

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: node scripts/migrate-firestore.mjs [options]

Options:
  --project <id>   Firebase/GCP project ID (defaults to .firebaserc)
  --family <id>    Migrate only one family
  --apply          Commit writes (without this flag, the script is read-only)
  --check-video-notes
                   Read-only release gate: fail on public video notes or
                   unmigrated legacy data/credentials; never commits writes
  --help           Show this help

Environment:
  GOOGLE_APPLICATION_CREDENTIALS  Service-account JSON path, or use ADC
  CHILD_LOGIN_PEPPER              Same 32+ character Functions secret; required
                                  with --apply when legacy child PINs are present
  FIRESTORE_EMULATOR_HOST         Optional; routes the run to the emulator`);
  process.exit(0);
}

if (checkVideoNotes && apply) {
  throw new Error('--check-video-notes is read-only and cannot be combined with --apply.');
}

function valueFor(flag) {
  const equals = args.find(arg => arg.startsWith(`${flag}=`));
  if (equals) return equals.slice(flag.length + 1).trim();
  const index = args.indexOf(flag);
  return index >= 0 ? String(args[index + 1] || '').trim() : '';
}

const projectFromFirebaseRc = async () => {
  try {
    const path = new URL('../.firebaserc', import.meta.url);
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return String(parsed?.projects?.default || '');
  } catch {
    return '';
  }
};

const projectId = explicitProject
  || process.env.GOOGLE_CLOUD_PROJECT
  || process.env.GCLOUD_PROJECT
  || await projectFromFirebaseRc();

if (!projectId) {
  throw new Error('No project ID found. Pass --project <id> or configure .firebaserc.');
}

if (!getApps().length) {
  initializeApp({ credential: applicationDefault(), projectId });
}

const db = getFirestore();
const auth = getAuth();
const pepper = String(process.env.CHILD_LOGIN_PEPPER || '');
const now = () => FieldValue.serverTimestamp();
const MAX_BATCH_WRITES = 400;

const counts = {
  familiesScanned: 0,
  familiesEligible: 0,
  familiesMigrated: 0,
  familiesAlreadyMigrated: 0,
  familiesFailed: 0,
  members: 0,
  userMappings: 0,
  childCredentials: 0,
  videos: 0,
  videoNotes: 0,
  playback: 0,
  wishes: 0,
  subscriptions: 0,
  settings: 0,
  usage: 0,
  existingDocumentsPreserved: 0,
  documentWritesCommitted: 0,
};

const plainObject = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
};

const asArray = value => Array.isArray(value) ? value : [];
const asString = (value, fallback = '') => typeof value === 'string' ? value : fallback;
const normalizeEmail = value => asString(value).trim().toLocaleLowerCase('en-US');
const normalizeName = value => asString(value).trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
const finiteNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const withoutUndefined = value => {
  if (Array.isArray(value)) return value.map(withoutUndefined).filter(item => item !== undefined);
  if (!value || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, withoutUndefined(item)])
  );
};

const stableDocId = (kind, familyId, originalId, value, index) => {
  const candidate = asString(originalId).trim();
  if (candidate && !candidate.includes('/') && candidate !== '.' && candidate !== '..' && candidate.length <= 1_500) {
    return candidate;
  }
  const fingerprint = JSON.stringify([familyId, candidate, value?.url, value?.text, value?.name, index]);
  return `legacy_${kind}_${createHash('sha256').update(fingerprint).digest('hex').slice(0, 32)}`;
};

const stableVideoDocId = (familyId, value, index) => {
  // A legacy video id was often the platform content id, so two separate shares
  // of the same clip could collide. Include the array position to preserve every
  // saved share while keeping reruns deterministic as the legacy array is retained.
  const fingerprint = JSON.stringify([
    familyId,
    value?.id,
    value?.sourceVideoId,
    value?.url,
    value?.timestamp,
    index,
  ]);
  return `legacy_video_${createHash('sha256').update(fingerprint).digest('hex').slice(0, 32)}`;
};

const assertMemberId = (familyId, member, index) => {
  const memberId = asString(member?.id).trim();
  if (!memberId || memberId.includes('/') || memberId === '.' || memberId === '..' || memberId.length > 128) {
    throw new Error(`Family ${familyId} has an invalid member id at members[${index}]; refusing to remap identity.`);
  }
  return memberId;
};

const privacySafeAvatarUrl = value => {
  const url = asString(value).trim();
  // Older defaults embedded a person's name in a third-party request URL.
  // Replace those during migration while retaining explicit provider photos.
  return /^https:\/\/ui-avatars\.com\//i.test(url) || !url
    ? '/apple-touch-icon.png'
    : url;
};

const cleanMember = (familyId, member, index) => {
  const memberId = assertMemberId(familyId, member, index);
  const role = member.role === 'child' ? 'child' : 'parent';
  return withoutUndefined({
    id: memberId,
    name: asString(member.name, 'Family member').trim() || 'Family member',
    avatarUrl: privacySafeAvatarUrl(member.avatarUrl),
    role,
    status: member.status === 'pending' ? 'pending' : 'active',
    email: normalizeEmail(member.email) || undefined,
    relationship: asString(member.relationship).trim() || undefined,
    suspended: member.suspended === true,
    authUid: asString(member.authUid).trim()
      || (role === 'child' ? `child_${memberId}`.slice(0, 128) : undefined),
    credentialVersion: role === 'child' ? Number(member.credentialVersion || 1) : undefined,
    migratedFromLegacy: true,
    updatedAt: now(),
  });
};

const publicEmbeddedMember = member => {
  const value = plainObject(member);
  return withoutUndefined({
    id: asString(value.id),
    name: asString(value.name, 'Family member'),
    avatarUrl: privacySafeAvatarUrl(value.avatarUrl),
    role: value.role === 'child' ? 'child' : 'parent',
    status: value.status === 'pending' ? 'pending' : 'active',
    email: normalizeEmail(value.email) || undefined,
    relationship: asString(value.relationship).trim() || undefined,
    suspended: value.suspended === true || undefined,
  });
};

const trustedParentUid = async member => {
  if (member.role !== 'parent' || member.status !== 'active' || !member.email) return '';
  const candidate = asString(member.authUid || member.id).trim();
  // sessionForToken reads members/{token.uid}; do not create a mapping to a
  // legacy member id that differs from the verified Firebase Auth UID.
  if (!candidate || candidate !== member.id) return '';
  try {
    const record = await auth.getUser(candidate);
    return normalizeEmail(record.email) === normalizeEmail(member.email) ? record.uid : '';
  } catch (error) {
    if (error?.code === 'auth/user-not-found') return '';
    throw error;
  }
};

const credentialLookup = (name, pin) => createHmac('sha256', pepper)
  .update(`${normalizeName(name)}\0${pin}`, 'utf8')
  .digest('hex');

const parentPinDigest = (familyId, parentId, pin) => createHmac('sha256', pepper)
  .update(`parent\0${familyId}\0${parentId}\0${pin}`, 'utf8')
  .digest('hex');

const operation = (ref, data) => ({ ref, data: withoutUndefined(data) });

const onlyMissingOperations = async operations => {
  const unique = [...new Map(operations.map(item => [item.ref.path, item])).values()];
  const missing = [];
  for (let start = 0; start < unique.length; start += MAX_BATCH_WRITES) {
    const chunk = unique.slice(start, start + MAX_BATCH_WRITES);
    const snapshots = await db.getAll(...chunk.map(item => item.ref));
    snapshots.forEach((snapshot, index) => {
      if (snapshot.exists) counts.existingDocumentsPreserved += 1;
      else missing.push(chunk[index]);
    });
  }
  return missing;
};

const commitOperations = async operations => {
  if (!apply) return;
  for (let start = 0; start < operations.length; start += MAX_BATCH_WRITES) {
    const chunk = operations.slice(start, start + MAX_BATCH_WRITES);
    const batch = db.batch();
    // create() prevents a concurrent application write from being overwritten
    // between the preflight read and this commit.
    for (const item of chunk) batch.create(item.ref, item.data);
    await batch.commit();
    counts.documentWritesCommitted += chunk.length;
  }
};

const migrateVideoNotes = async familyRef => {
  const videos = await familyRef.collection('videos').get();
  for (const video of videos.docs) {
    const legacyComments = asArray(video.get('comments'));
    if (legacyComments.length === 0) continue;
    counts.videoNotes += 1;
    if (!apply) continue;
    await db.runTransaction(async transaction => {
      const notesRef = familyRef.collection('videoNotes').doc(video.id);
      const [latestVideo, notes, family] = await Promise.all([
        transaction.get(video.ref), transaction.get(notesRef), transaction.get(familyRef),
      ]);
      if (!family.exists || family.get('deletionPending') === true || family.get('contentResetInProgress') === true) {
        throw new Error(`Family ${familyRef.id} is being reset or removed; retry migration when it is available.`);
      }
      if (!latestVideo.exists) return;
      const current = asArray(notes.get('comments'));
      const commentKey = comment => comment?.id || JSON.stringify(comment);
      const ids = new Set(current.map(commentKey));
      const moved = asArray(latestVideo.get('comments')).filter(comment => !ids.has(commentKey(comment)));
      transaction.set(notesRef, {
        comments: [...current, ...moved],
        contentGeneration: latestVideo.get('contentGeneration') ?? 0,
        updatedAt: now(),
      }, { merge: true });
      transaction.update(video.ref, { comments: FieldValue.delete(), updatedAt: now() });
    });
    counts.documentWritesCommitted += 2;
  }
};

const migrateFamily = async familySnap => {
  counts.familiesScanned += 1;
  const familyId = familySnap.id;
  const family = familySnap.data() || {};
  // Notes privacy is a separate migration and must also run on families whose
  // original v2 data migration completed previously.
  await migrateVideoNotes(familySnap.ref);
  if (
    family?.migrations?.v1ToV2?.completed === true
    && family?.migrations?.v1ToV2?.credentialsScrubbed === true
  ) {
    counts.familiesAlreadyMigrated += 1;
    console.log(`SKIP ${familyId}: v1-to-v2 marker already present`);
    return;
  }

  counts.familiesEligible += 1;
  const operations = [];
  const members = asArray(family.members).map((member, index) => cleanMember(familyId, plainObject(member), index));
  const memberById = new Map(members.map(member => [member.id, member]));
  const familyRef = familySnap.ref;
  const appDataSnap = await familyRef.collection('data').doc('appData').get();
  const appData = appDataSnap.exists ? appDataSnap.data() || {} : {};
  const legacySecretsRef = familyRef.collection('private').doc('secrets');
  const legacySecretsSnap = await legacySecretsRef.get();
  const legacySecrets = legacySecretsSnap.exists ? legacySecretsSnap.data() || {} : {};
  const legacyChildPins = plainObject(legacySecrets.childPins);
  const legacyParentPins = plainObject(legacySecrets.parentPins);
  const childPins = [];
  const parentPinDigests = {};

  for (let index = 0; index < members.length; index += 1) {
    const member = members[index];
    const legacyMember = plainObject(family.members[index]);
    operations.push(operation(familyRef.collection('members').doc(member.id), member));
    counts.members += 1;

    const parentUid = await trustedParentUid(member);
    if (parentUid) {
      const userRef = db.doc(`users/${parentUid}`);
      const userSnap = await userRef.get();
      if (userSnap.exists && asString(userSnap.get('familyId')) && asString(userSnap.get('familyId')) !== familyId) {
        throw new Error(`Trusted parent ${parentUid} is already mapped to another family; refusing to overwrite it.`);
      }
      operations.push(operation(userRef, {
        familyId,
        memberId: member.id,
        role: 'parent',
        email: member.email,
        migratedFromLegacy: true,
        updatedAt: now(),
      }));
      counts.userMappings += 1;
    }

    const pin = asString(legacyMember.joinPin || legacyChildPins[member.id]).trim();
    if (member.role === 'child' && /^\d{4,6}$/.test(pin)) childPins.push({ member, pin });
    if (member.role === 'child' && pin && !/^\d{4,6}$/.test(pin) && apply) {
      throw new Error(`Child ${member.id} in ${familyId} has an unsupported legacy PIN; refusing to scrub it.`);
    }

    const legacyParentPin = asString(
      legacyMember.parentPin
      || legacyParentPins[member.id]
      || (member.id === asString(family.ownerId) ? family.pin : '')
    ).trim();
    if (member.role === 'parent' && /^\d{4,6}$/.test(legacyParentPin)) {
      if (pepper.length < 32) {
        if (apply) throw new Error(`Family ${familyId} has a legacy parent PIN, but CHILD_LOGIN_PEPPER is not configured.`);
      } else {
        parentPinDigests[member.id] = parentPinDigest(familyId, member.id, legacyParentPin);
      }
    }
    if (member.role === 'parent' && legacyParentPin && !/^\d{4,6}$/.test(legacyParentPin) && apply) {
      throw new Error(`Parent ${member.id} in ${familyId} has an unsupported legacy PIN; refusing to scrub it.`);
    }
  }

  if (childPins.length > 0 && pepper.length < 32) {
    const message = `Family ${familyId} has ${childPins.length} legacy child PIN(s), but CHILD_LOGIN_PEPPER is not set to the same 32+ character Functions secret.`;
    if (apply) throw new Error(message);
    console.warn(`WARN ${message} Credentials would not be planned until it is set.`);
  } else {
    for (const { member, pin } of childPins) {
      const lookup = credentialLookup(member.name, pin);
      const credentialRef = db.doc(`childCredentials/${lookup}`);
      const existing = await credentialRef.get();
      if (existing.exists && (
        asString(existing.get('familyId')) !== familyId
        || asString(existing.get('childId')) !== member.id
      )) {
        throw new Error(`Credential collision for child ${member.id} in ${familyId}; no writes were made for this family.`);
      }
      operations.push(operation(credentialRef, {
        familyId,
        childId: member.id,
        credentialVersion: member.credentialVersion || 1,
        migratedFromLegacy: true,
        updatedAt: now(),
      }));
      operations.push(operation(familyRef.collection('privateCredentials').doc(member.id), {
        lookup,
        credentialVersion: member.credentialVersion || 1,
        migratedFromLegacy: true,
        updatedAt: now(),
      }));
      counts.childCredentials += 1;
    }
  }

  const videos = asArray(appData.videos);
  for (let index = 0; index < videos.length; index += 1) {
    const legacyVideo = plainObject(videos[index]);
    const videoId = stableVideoDocId(familyId, legacyVideo, index);
    const sender = plainObject(legacyVideo.sender);
    const recipients = asArray(legacyVideo.recipients).map(plainObject);
    const recipientIds = asArray(legacyVideo.recipientIds).map(String)
      .concat(recipients.map(recipient => asString(recipient.id)))
      .filter(Boolean)
      .filter((value, position, array) => array.indexOf(value) === position);
    const senderId = asString(legacyVideo.senderId || sender.id);
    const sourceVideoId = asString(legacyVideo.sourceVideoId || legacyVideo.id) || undefined;
    const {
      childPlayback: _legacyChildPlayback,
      chatHistory: _legacyChatHistory,
      userReaction: _legacyUserReaction,
      sender: _legacySender,
      recipients: _legacyRecipients,
      comments: legacyComments,
      ...sharedVideo
    } = legacyVideo;

    operations.push(operation(familyRef.collection('videos').doc(videoId), {
      ...sharedVideo,
      id: videoId,
      sourceVideoId,
      senderId,
      recipientIds,
      sender: publicEmbeddedMember(sender),
      recipients: recipients.map(publicEmbeddedMember),
      comments: [],
      migratedFromLegacy: true,
      updatedAt: now(),
    }));
    counts.videos += 1;
    if (asArray(legacyComments).length > 0) {
      operations.push(operation(familyRef.collection('videoNotes').doc(videoId), {
        contentGeneration: legacyVideo.contentGeneration ?? 0,
        comments: asArray(legacyComments).map(commentValue => {
          const comment = plainObject(commentValue);
          return { ...comment, author: publicEmbeddedMember(comment.author) };
        }),
        updatedAt: now(),
      }));
      counts.videoNotes += 1;
    }

    for (const childId of recipientIds.filter(id => memberById.get(id)?.role === 'child')) {
      const perChild = plainObject(plainObject(legacyVideo.childPlayback)[childId]);
      const hasPerChild = Object.keys(perChild).length > 0;
      const watchDuration = finiteNumber(hasPerChild ? perChild.watchDuration : legacyVideo.watchDuration, 0);
      const status = hasPerChild
        ? asString(perChild.status, 'unseen')
        : (legacyVideo.status === 'seen' ? 'seen' : watchDuration > 0 ? 'in_progress' : 'unseen');
      operations.push(operation(familyRef.collection('playback').doc(`${childId}_${videoId}`), {
        childId,
        videoId,
        status: ['unseen', 'in_progress', 'seen'].includes(status) ? status : 'unseen',
        watchDuration: Math.max(0, watchDuration || 0),
        positionSeconds: Math.max(0, finiteNumber(perChild.positionSeconds ?? watchDuration, 0)),
        totalDuration: Math.max(0, finiteNumber(perChild.totalDuration ?? legacyVideo.totalDuration, 0)),
        userReaction: perChild.userReaction ?? legacyVideo.userReaction ?? null,
        chatHistory: asArray(perChild.chatHistory ?? legacyVideo.chatHistory),
        migratedFromLegacy: true,
        updatedAt: now(),
      }));
      counts.playback += 1;
    }
  }

  const wishes = asArray(appData.wishes);
  for (let index = 0; index < wishes.length; index += 1) {
    const wish = plainObject(wishes[index]);
    const wishId = stableDocId('wish', familyId, wish.id, wish, index);
    const author = plainObject(wish.author);
    operations.push(operation(familyRef.collection('wishes').doc(wishId), {
      ...wish,
      id: wishId,
      authorId: asString(wish.authorId || author.id),
      authorName: asString(author.name),
      author: publicEmbeddedMember(author),
      migratedFromLegacy: true,
      updatedAt: now(),
    }));
    counts.wishes += 1;
  }

  const subscriptions = asArray(appData.subscriptions);
  for (let index = 0; index < subscriptions.length; index += 1) {
    const subscription = plainObject(subscriptions[index]);
    const subscriptionId = stableDocId('subscription', familyId, subscription.id, subscription, index);
    operations.push(operation(familyRef.collection('subscriptions').doc(subscriptionId), {
      ...subscription,
      id: subscriptionId,
      migratedFromLegacy: true,
      updatedAt: now(),
    }));
    counts.subscriptions += 1;
  }

  const legacyControls = plainObject(appData.parentalControls);
  const legacySchedule = plainObject(legacyControls.schedule);
  const validSchedule = /^([01]\d|2[0-3]):[0-5]\d$/.test(asString(legacySchedule.start))
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(asString(legacySchedule.end));
  operations.push(operation(familyRef.collection('settings').doc('controls'), {
    dailyTimeLimit: Math.max(0, finiteNumber(legacyControls.dailyTimeLimit, 60)),
    schedule: validSchedule ? { start: legacySchedule.start, end: legacySchedule.end } : { start: '09:00', end: '18:00' },
    isEnabled: legacyControls.isEnabled === true,
    strictPrivacy: legacyControls.strictPrivacy !== false,
    childOverrides: plainObject(legacyControls.childOverrides),
    weekendExtraMinutes: Math.max(0, finiteNumber(legacyControls.weekendExtraMinutes, 0)),
    migratedFromLegacy: true,
    updatedAt: now(),
  }));
  counts.settings += 1;

  const dailyByChild = plainObject(appData.dailyWatchTimeByChild);
  for (const [childId, stateValue] of Object.entries(dailyByChild)) {
    if (memberById.get(childId)?.role !== 'child') continue;
    const state = plainObject(stateValue);
    const date = asString(state.date || appData.lastResetDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    operations.push(operation(familyRef.collection('usage').doc(`${childId}_${date}`), {
      childId,
      date,
      seconds: Math.max(0, finiteNumber(state.seconds, 0)),
      migratedFromLegacy: true,
      updatedAt: now(),
    }));
    counts.usage += 1;
  }

  const missingOperations = await onlyMissingOperations(operations);
  console.log(
    `${apply ? 'APPLY' : 'PLAN '} ${familyId}: ${missingOperations.length} new document write(s), `
    + `${operations.length - missingOperations.length} existing document(s) preserved`
  );
  await commitOperations(missingOperations);

  // Parent PINs share one private document, so merge the deterministic HMAC
  // fields after all create-only normalized writes succeed.
  if (apply && Object.keys(parentPinDigests).length > 0) {
    await familyRef.collection('private').doc('parentPins').set({
      ...parentPinDigests,
      updatedAt: now(),
    }, { merge: true });
    counts.documentWritesCommitted += 1;
  }

  // This marker is deliberately committed after every normalized write succeeds.
  // A failure before this point leaves the legacy source intact and the migration
  // eligible for a safe, idempotent retry.
  if (apply) {
    const completion = db.batch();
    completion.set(familyRef, {
      members: members.map(publicEmbeddedMember),
      pin: FieldValue.delete(),
      parentPin: FieldValue.delete(),
      schemaVersion: 2,
      migrations: {
        ...plainObject(family.migrations),
        v1ToV2: {
          completed: true,
          credentialsScrubbed: true,
          completedAt: now(),
          sourceAppDataFound: appDataSnap.exists,
          tool: 'scripts/migrate-firestore.mjs',
        },
      },
      updatedAt: now(),
    }, { merge: true });
    if (legacySecretsSnap.exists) completion.delete(legacySecretsRef);
    await completion.commit();
    counts.documentWritesCommitted += legacySecretsSnap.exists ? 2 : 1;
    counts.familiesMigrated += 1;
  }
};

console.log(`${checkVideoNotes ? 'READ-ONLY NOTES RELEASE CHECK' : apply ? 'APPLY MODE' : 'DRY RUN'} — project ${projectId}${requestedFamily ? `, family ${requestedFamily}` : ''}`);
if (!apply) console.log('No writes will be made. Add --apply only after reviewing this output and taking a backup.');

const familySnapshots = requestedFamily
  ? [await db.doc(`families/${requestedFamily}`).get()]
  : (await db.collection('families').get()).docs;

if (checkVideoNotes) {
  let blockers = 0;
  let sealedRollbackDocuments = 0;
  for (const family of familySnapshots) {
    if (!family.exists) throw new Error(`Family ${requestedFamily} was not found.`);
    const familyData = family.data() || {};
    const migrationComplete = familyData.migrations?.v1ToV2?.completed === true
      && familyData.migrations?.v1ToV2?.credentialsScrubbed === true;
    // Project only the fields needed for the gate. Never print names, PINs,
    // comments, or private values into a deployment log.
    const [videos, legacyData, legacyPrivate] = await Promise.all([
      family.ref.collection('videos').select('comments').get(),
      family.ref.collection('data').select('videos').get(),
      family.ref.collection('private').select('videos').get(),
    ]);
    const containsNotes = value => value != null && (!Array.isArray(value) || value.length > 0);
    for (const video of videos.docs) {
      if (containsNotes(video.get('comments'))) {
        blockers += 1;
        console.error(`BLOCK public video notes: ${video.ref.path}`);
      }
    }
    const embeddedCredentials = familyData.pin != null || familyData.parentPin != null
      || asArray(familyData.members).some(member => member?.joinPin != null || member?.parentPin != null);
    const legacySecrets = legacyPrivate.docs.some(document => document.id === 'secrets');
    if (embeddedCredentials || legacySecrets || (!migrationComplete && !legacyData.empty)) {
      blockers += 1;
      console.error(`BLOCK unmigrated legacy data or credentials: ${family.ref.path}`);
    }
    for (const document of [...legacyData.docs, ...legacyPrivate.docs]) {
      if (asArray(document.get('videos')).some(video => containsNotes(video?.comments))) {
        // The new rules seal data/* to parents and private/* to the server.
        // Retaining these originals is intentional for migration rollback.
        sealedRollbackDocuments += 1;
      }
    }
  }
  console.log(`Checked ${familySnapshots.length} families; ${blockers} blocking findings; ${sealedRollbackDocuments} sealed rollback documents with retained notes.`);
  console.log('Sealed data/* (parent-only) and private/* (server-only) rollback notes are not public-video leaks under the checked-in rules.');
  console.log('Read-only check complete: 0 writes committed.');
  if (blockers > 0) {
    console.error('Release check failed. Back up Firestore, review the migration dry run, and apply the migration with an authorized operator before retrying.');
    process.exit(1);
  }
  console.log('Notes release check passed.');
  process.exit(0);
}

for (const snapshot of familySnapshots) {
  try {
    if (!snapshot.exists) throw new Error(`Family ${requestedFamily} was not found.`);
    await migrateFamily(snapshot);
  } catch (error) {
    counts.familiesFailed += 1;
    console.error(`FAIL ${snapshot.id || requestedFamily || 'unknown'}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    if (apply) break;
  }
}

console.log('\nMigration counts');
console.table(counts);
if (!apply) console.log('Dry run complete: 0 writes committed.');
