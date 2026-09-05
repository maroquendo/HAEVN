import { describe, expect, it } from 'vitest';
import {
  removeChildFromSharingRules,
  sanitizeSubscriptionForDeletedChild,
  sanitizeVideoForDeletedChild,
  subscriptionReferencesChild,
  videoReferencesChild,
} from '../src/childCleanup';

describe('child reference cleanup', () => {
  it('removes every embedded video reference and child-authored comment', () => {
    const video = {
      senderId: 'parent_1',
      recipientIds: ['child_1', 'child_2'],
      recipients: [{ id: 'child_1' }, { id: 'child_2' }],
      comments: [{ id: 'a', author: { id: 'child_1' } }, { id: 'b', author: { id: 'parent_1' } }],
      childPlayback: { child_1: { status: 'seen' }, child_2: { status: 'unseen' } },
      reactions: { love: 2, dislike: 1 },
    };
    expect(videoReferencesChild(video, 'child_1')).toBe(true);
    expect(sanitizeVideoForDeletedChild(video, 'child_1', 'love')).toEqual({
      recipientIds: ['child_2'],
      recipients: [{ id: 'child_2' }],
      comments: [{ id: 'b', author: { id: 'parent_1' } }],
      childPlayback: { child_2: { status: 'unseen' } },
      reactions: { love: 1, dislike: 1 },
    });
  });

  it('deletes a video owned by the child', () => {
    expect(sanitizeVideoForDeletedChild({ senderId: 'child_1' }, 'child_1')).toBeNull();
  });

  it('cleans subscription recipients and both sides of sharing rules', () => {
    const subscription = { recipientIds: ['child_1', 'child_2'], recipients: [{ id: 'child_1' }, { id: 'child_2' }] };
    expect(subscriptionReferencesChild(subscription, 'child_1')).toBe(true);
    expect(sanitizeSubscriptionForDeletedChild(subscription, 'child_1')).toEqual({
      recipientIds: ['child_2'],
      recipients: [{ id: 'child_2' }],
    });
    expect(removeChildFromSharingRules({ child_1: ['child_2'], parent_1: ['child_1', 'child_2'] }, 'child_1'))
      .toEqual({ parent_1: ['child_2'] });
  });
});
