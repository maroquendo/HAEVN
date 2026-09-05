import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetchMock } = vi.hoisted(() => ({ apiFetchMock: vi.fn() }));

vi.mock('../services/apiClient', () => ({
  apiFetch: apiFetchMock,
}));

import {
  AI_UNSURE_RESPONSE,
  generateVideoDescriptionFromTitle,
  getRecommendedVideosForWish,
  getVideoChatResponse,
  summarizeVideoContent,
} from '../services/geminiService';

describe('backend AI service', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('summarizes through the authenticated backend instead of a browser API key', async () => {
    apiFetchMock.mockResolvedValue({
      summary: 'This is a fun video about puppies learning to play!',
    });

    const summary = await summarizeVideoContent(' Puppies playing together. ');

    expect(summary).toContain('puppies');
    expect(apiFetchMock).toHaveBeenCalledWith('/api/ai/summarize', {
      method: 'POST',
      body: JSON.stringify({ content: 'Puppies playing together.' }),
    }, { auth: true });
  });

  it('requests a description through the backend', async () => {
    apiFetchMock.mockResolvedValue({ description: 'A friendly tour of safe science experiments.' });

    await expect(generateVideoDescriptionFromTitle('Science Experiments'))
      .resolves.toBe('A friendly tour of safe science experiments.');

    expect(apiFetchMock).toHaveBeenCalledWith('/api/ai/description', expect.any(Object), { auth: true });
  });

  it('accepts only valid recommendations and limits the result to three', async () => {
    apiFetchMock.mockResolvedValue({
      recommendations: [
        { videoId: 'one', title: 'One' },
        { videoId: '', title: 'Invalid' },
        { videoId: 'two', title: 'Two' },
        { videoId: 'three', title: 'Three' },
        { videoId: 'four', title: 'Four' },
      ],
    });

    const recommendations = await getRecommendedVideosForWish('videos about cats');

    expect(recommendations.map(item => item.videoId)).toEqual(['one', 'two', 'three']);
    expect(apiFetchMock).toHaveBeenCalledWith('/api/ai/recommendations', {
      method: 'POST',
      body: JSON.stringify({ wishText: 'videos about cats', limit: 3 }),
    }, { auth: true });
  });

  it('trims chat history and sends no loading placeholders', async () => {
    apiFetchMock.mockResolvedValue({ answer: 'Dogs sniff because their noses gather lots of clues!' });
    const history = [
      { id: '1', author: 'user' as const, text: ' First question ' },
      { id: '2', author: 'ai' as const, text: 'thinking', isLoading: true },
    ];

    const answer = await getVideoChatResponse('How Dogs Smell', 'A video about smell.', history, ' Why? ');

    expect(answer).toContain('noses');
    const request = apiFetchMock.mock.calls[0][1];
    expect(JSON.parse(request.body)).toMatchObject({
      chatHistory: [{ author: 'user', text: 'First question' }],
      userQuestion: 'Why?',
    });
  });

  it('uses safe fallbacks when backend output is missing or unavailable', async () => {
    apiFetchMock.mockRejectedValue(new Error('offline'));

    await expect(getRecommendedVideosForWish('cats')).resolves.toEqual([]);
    await expect(getVideoChatResponse('Title', 'Summary', [], '   ')).resolves.toBe(AI_UNSURE_RESPONSE);
  });
});
