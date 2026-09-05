import { Router } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { adminDb } from '../admin';
import {
  assertContentDocumentGeneration,
  assertFamilyContentWriteAllowed,
  familyContentGeneration,
} from '../familyContentBarrier';
import { asyncRoute, HttpError, requireAuth, requireFamilyMember } from '../http';

const router = Router();

const datePartsInZone = (date: Date, timeZone: string): Record<string, string> => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
};

const scheduleState = (
  controls: Record<string, unknown>,
  childId: string,
  totalSeconds: number,
  timeZone: string
): { locked: boolean; reason: 'timeLimit' | 'schedule' | null; date: string } => {
  const parts = datePartsInZone(new Date(), timeZone);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  if (controls.isEnabled !== true) return { locked: false, reason: null, date };
  const overrides = (controls.childOverrides || {}) as Record<string, Record<string, unknown>>;
  const override = overrides[childId] || {};
  const baseLimit = Number(override.dailyTimeLimit ?? controls.dailyTimeLimit ?? 60);
  const weekend = parts.weekday === 'Sat' || parts.weekday === 'Sun';
  const bonus = weekend
    ? Number(override.weekendBonusMinutes ?? controls.weekendExtraMinutes ?? 0)
    : 0;
  if (totalSeconds >= (baseLimit + bonus) * 60) return { locked: true, reason: 'timeLimit', date };

  const schedule = (override.schedule || controls.schedule || { start: '00:00', end: '23:59' }) as { start: string; end: string };
  const currentMinutes = Number(parts.hour) * 60 + Number(parts.minute);
  const toMinutes = (value: string): number => {
    const [hour, minute] = String(value).split(':').map(Number);
    return hour * 60 + minute;
  };
  const start = toMinutes(schedule.start);
  const end = toMinutes(schedule.end);
  const within = start <= end
    ? currentMinutes >= start && currentMinutes <= end
    : currentMinutes >= start || currentMinutes <= end;
  return within
    ? { locked: false, reason: null, date }
    : { locked: true, reason: 'schedule', date };
};

router.get('/api/families/:familyId/playback/status', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const authToken = await requireFamilyMember(request, familyId);
  if (authToken.role !== 'child' || !authToken.childId) {
    throw new HttpError(403, 'Only an active child session has child playback status.', 'child_required');
  }
  const childId = String(authToken.childId);
  const familyRef = adminDb.doc(`families/${familyId}`);
  const [familySnap, controlsSnap] = await Promise.all([
    familyRef.get(),
    familyRef.collection('settings').doc('controls').get(),
  ]);
  if (!familySnap.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
  const contentGeneration = familyContentGeneration(familySnap);
  assertFamilyContentWriteAllowed(familySnap, contentGeneration);
  const controls = (controlsSnap.data() || {}) as Record<string, unknown>;
  const timeZone = String(familySnap.get('timezone') || 'America/Chicago');
  const preliminary = scheduleState(controls, childId, 0, timeZone);
  const usageSnap = await familyRef.collection('usage').doc(`${childId}_${preliminary.date}`).get();
  const totalUsageSeconds = Number(usageSnap.get('seconds') || 0);
  response.json({
    contentGeneration,
    totalUsageSeconds,
    ...scheduleState(controls, childId, totalUsageSeconds, timeZone),
  });
}));

router.post('/api/families/:familyId/playback/progress', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const authToken = await requireFamilyMember(request, familyId);
  if (authToken.role !== 'child' || !authToken.childId) {
    throw new HttpError(403, 'Only an active child session records child playback.', 'child_required');
  }
  const childId = String(authToken.childId);
  const parsed = z.object({
    contentGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    eventId: z.string().uuid().optional(),
    videoId: z.string().min(1).max(200),
    childId: z.string().max(200).optional(),
    watchedSecondsDelta: z.number().int().min(0).max(30),
    positionSeconds: z.number().min(0).max(24 * 60 * 60),
    totalDuration: z.number().min(0).max(24 * 60 * 60),
    status: z.enum(['unseen', 'in_progress', 'seen']).default('seen'),
    occurredAt: z.string().datetime(),
  }).safeParse(request.body || {});
  if (!parsed.success || (parsed.data.childId && parsed.data.childId !== childId)) {
    throw new HttpError(400, 'Invalid playback progress.', 'invalid_request');
  }

  const familyRef = adminDb.doc(`families/${familyId}`);
  const videoRef = familyRef.collection('videos').doc(parsed.data.videoId);
  const playbackRef = familyRef.collection('playback').doc(`${childId}_${parsed.data.videoId}`);
  const controlsRef = familyRef.collection('settings').doc('controls');
  let result = { totalUsageSeconds: 0, locked: false, reason: null as 'timeLimit' | 'schedule' | null, date: '' };

  await adminDb.runTransaction(async transaction => {
    const [familySnap, videoSnap, controlsSnap, currentPlayback] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(videoRef),
      transaction.get(controlsRef),
      transaction.get(playbackRef),
    ]);
    if (!familySnap.exists || !videoSnap.exists) throw new HttpError(404, 'Video not found.', 'video_not_found');
    assertFamilyContentWriteAllowed(familySnap, parsed.data.contentGeneration, 'stale_playback_event');
    assertContentDocumentGeneration(videoSnap, parsed.data.contentGeneration);
    const recipients = (videoSnap.get('recipientIds') || []) as string[];
    if (!recipients.includes(childId)) throw new HttpError(403, 'This video was not shared with this child.', 'video_not_shared');

    const controls = (controlsSnap.data() || {}) as Record<string, unknown>;
    const timeZone = String(familySnap.get('timezone') || 'America/Chicago');
    const preliminary = scheduleState(controls, childId, 0, timeZone);
    const usageRef = familyRef.collection('usage').doc(`${childId}_${preliminary.date}`);
    const usageSnap = await transaction.get(usageRef);
    const currentSeconds = Number(usageSnap.get('seconds') || 0);
    const recentEventIds = ((usageSnap.get('recentEventIds') || []) as unknown[])
      .filter((value): value is string => typeof value === 'string')
      .slice(-99);
    const duplicateEvent = Boolean(parsed.data.eventId && recentEventIds.includes(parsed.data.eventId));
    const beforeState = scheduleState(controls, childId, currentSeconds, timeZone);
    const allowedDelta = beforeState.locked || duplicateEvent ? 0 : parsed.data.watchedSecondsDelta;
    const nextSeconds = currentSeconds + allowedDelta;
    const afterState = scheduleState(controls, childId, nextSeconds, timeZone);

    transaction.set(usageRef, {
      contentGeneration: parsed.data.contentGeneration,
      childId,
      date: preliminary.date,
      seconds: nextSeconds,
      ...(parsed.data.eventId && !duplicateEvent
        ? { recentEventIds: [...recentEventIds, parsed.data.eventId] }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    if (!duplicateEvent) {
      transaction.set(playbackRef, {
        contentGeneration: parsed.data.contentGeneration,
        childId,
        videoId: parsed.data.videoId,
        status: parsed.data.status,
        watchDuration: Number(currentPlayback.get('watchDuration') || 0) + allowedDelta,
        positionSeconds: parsed.data.positionSeconds,
        totalDuration: parsed.data.totalDuration,
        lastWatchedAt: Timestamp.now(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }
    result = {
      totalUsageSeconds: nextSeconds,
      locked: afterState.locked,
      reason: afterState.reason,
      date: preliminary.date,
    };
  });

  response.json(result);
}));

export const interactionSchema = z.object({
  contentGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  userReaction: z.enum(['love', 'dislike']).nullable().optional(),
  chatHistory: z.array(z.object({
    id: z.string().min(1).max(200),
    author: z.enum(['user', 'ai']),
    text: z.string().max(2_000),
    isLoading: z.boolean().optional(),
  })).max(40).optional(),
}).strict();

router.put('/api/families/:familyId/videos/:videoId/interaction', requireAuth, asyncRoute(async (request, response) => {
  const familyId = String(request.params.familyId);
  const videoId = String(request.params.videoId);
  const authToken = await requireFamilyMember(request, familyId);
  if (authToken.role !== 'child' || !authToken.childId) {
    throw new HttpError(403, 'Only a child session uses this interaction endpoint.', 'child_required');
  }
  const childId = String(authToken.childId);
  if (Object.prototype.hasOwnProperty.call(request.body || {}, 'comments')) {
    throw new HttpError(403, 'Child accounts cannot add or change comments.', 'child_comments_disabled');
  }
  const parsed = interactionSchema.safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Invalid video interaction.', 'invalid_request');

  const familyRef = adminDb.doc(`families/${familyId}`);
  const videoRef = familyRef.collection('videos').doc(videoId);
  const playbackRef = familyRef.collection('playback').doc(`${childId}_${videoId}`);
  await adminDb.runTransaction(async transaction => {
    const [familySnap, videoSnap, playbackSnap] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(videoRef),
      transaction.get(playbackRef),
    ]);
    if (!familySnap.exists) throw new HttpError(404, 'Family not found.', 'family_not_found');
    assertFamilyContentWriteAllowed(familySnap, parsed.data.contentGeneration);
    if (!videoSnap.exists) throw new HttpError(404, 'Video not found.', 'video_not_found');
    assertContentDocumentGeneration(videoSnap, parsed.data.contentGeneration);
    const recipients = (videoSnap.get('recipientIds') || []) as string[];
    if (!recipients.includes(childId)) {
      throw new HttpError(403, 'This video was not shared with this child.', 'video_not_shared');
    }

    const playbackUpdates: Record<string, unknown> = {
      contentGeneration: parsed.data.contentGeneration,
      childId,
      videoId,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (parsed.data.chatHistory) playbackUpdates.chatHistory = parsed.data.chatHistory;

    if (parsed.data.userReaction !== undefined) {
      const previousReaction = playbackSnap.get('userReaction') as 'love' | 'dislike' | null | undefined;
      const nextReaction = parsed.data.userReaction;
      playbackUpdates.userReaction = nextReaction;
      if (previousReaction !== nextReaction) {
        const reactions = { love: 0, dislike: 0, ...(videoSnap.get('reactions') || {}) } as Record<'love' | 'dislike', number>;
        if (previousReaction) reactions[previousReaction] = Math.max(0, Number(reactions[previousReaction] || 0) - 1);
        if (nextReaction) reactions[nextReaction] = Number(reactions[nextReaction] || 0) + 1;
        transaction.update(videoRef, { reactions, updatedAt: FieldValue.serverTimestamp() });
      }
    }

    transaction.set(playbackRef, playbackUpdates, { merge: true });
  });

  response.json({ updated: true });
}));

export default router;
