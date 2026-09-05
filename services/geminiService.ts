import { ChatMessage, RecommendedVideo } from '../types';
import { apiFetch } from './apiClient';

export const AI_UNSURE_RESPONSE = "That's a great question! I'm not sure about that one. Maybe you can ask a grown-up or make a wish for a new video about it!";

interface SummaryResponse {
  summary: string;
}

interface DescriptionResponse {
  description: string;
}

interface RecommendationResponse {
  recommendations: RecommendedVideo[];
}

interface ChatResponse {
  answer: string;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const normalizeRecommendations = (value: unknown): RecommendedVideo[] => {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is RecommendedVideo => {
      if (!item || typeof item !== 'object') return false;
      const candidate = item as Partial<RecommendedVideo>;
      return isNonEmptyString(candidate.videoId) && isNonEmptyString(candidate.title);
    })
    .slice(0, 3)
    .map(item => ({ videoId: item.videoId.trim(), title: item.title.trim() }));
};

/**
 * AI prompts and provider credentials live on the backend. These client
 * helpers send only the minimum task input under the caller's Firebase ID
 * token, preventing a Gemini key from being bundled into the application.
 */
export const summarizeVideoContent = async (content: string): Promise<string> => {
  if (!content.trim()) return 'No video content was available to summarize.';

  try {
    const response = await apiFetch<SummaryResponse>('/api/ai/summarize', {
      method: 'POST',
      body: JSON.stringify({ content: content.trim() }),
    }, { auth: true });
    return isNonEmptyString(response.summary)
      ? response.summary.trim()
      : 'Could not generate a summary for this video.';
  } catch (error) {
    console.error('Error summarizing video content:', error);
    return 'Could not generate a summary for this video.';
  }
};

export const generateVideoDescriptionFromTitle = async (title: string): Promise<string> => {
  const normalizedTitle = title.trim();
  if (!normalizedTitle) return 'Please provide a video title or write a description manually.';

  try {
    const response = await apiFetch<DescriptionResponse>('/api/ai/description', {
      method: 'POST',
      body: JSON.stringify({ title: normalizedTitle }),
    }, { auth: true });
    return isNonEmptyString(response.description)
      ? response.description.trim()
      : `Could not generate a description for the video titled "${normalizedTitle}". Please write one manually.`;
  } catch (error) {
    console.error('Error generating video description:', error);
    return `Could not generate a description for the video titled "${normalizedTitle}". Please write one manually.`;
  }
};

export const getRecommendedVideosForWish = async (wishText: string): Promise<RecommendedVideo[]> => {
  const normalizedWish = wishText.trim();
  if (!normalizedWish) return [];

  try {
    const response = await apiFetch<RecommendationResponse>('/api/ai/recommendations', {
      method: 'POST',
      body: JSON.stringify({ wishText: normalizedWish, limit: 3 }),
    }, { auth: true });
    return normalizeRecommendations(response.recommendations);
  } catch (error) {
    console.error('Error getting video recommendations:', error);
    return [];
  }
};

export const getVideoChatResponse = async (
  videoTitle: string,
  videoSummary: string,
  chatHistory: ChatMessage[],
  userQuestion: string
): Promise<string> => {
  const normalizedQuestion = userQuestion.trim();
  if (!normalizedQuestion) return AI_UNSURE_RESPONSE;

  const safeHistory = (chatHistory || [])
    .filter(message => !message.isLoading && isNonEmptyString(message.text))
    .slice(-12)
    .map(message => ({ author: message.author, text: message.text.trim() }));

  try {
    const response = await apiFetch<ChatResponse>('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({
        videoTitle: videoTitle.trim(),
        videoSummary: videoSummary.trim(),
        chatHistory: safeHistory,
        userQuestion: normalizedQuestion,
      }),
    }, { auth: true });
    return isNonEmptyString(response.answer)
      ? response.answer.trim()
      : AI_UNSURE_RESPONSE;
  } catch (error) {
    console.error('Error getting video chat response:', error);
    return "Oops! I'm having a little trouble thinking right now. Let's try again in a moment.";
  }
};
