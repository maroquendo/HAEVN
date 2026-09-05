import { Router } from 'express';
import { z } from 'zod';
import { adminDb } from '../admin';
import { config } from '../config';
import { asyncRoute, type AuthenticatedRequest, HttpError, requireAuth, requireFamilyMember } from '../http';
import { consumeFixedWindowQuotas } from '../security';

const router = Router();

const requireAiAccess = async (request: AuthenticatedRequest): Promise<void> => {
  const token = request.authToken!;
  const userMembership = token.familyId
    ? null
    : await adminDb.doc(`users/${token.uid}`).get();
  const familyId = String(token.familyId || userMembership?.get('familyId') || '');
  if (!familyId) throw new HttpError(403, 'An active family membership is required.', 'family_membership_required');
  await requireFamilyMember(request, familyId);
  const memberId = String(token.childId || token.uid);
  await consumeFixedWindowQuotas([
    { scope: `ai:user:${familyId}:${memberId}`, limit: 20, windowMs: 10 * 60 * 1000 },
    { scope: `ai:family:${familyId}`, limit: 200, windowMs: 60 * 60 * 1000 },
  ]);
};

interface GeminiCandidateResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
}

const generate = async (
  contents: Array<Record<string, unknown>>,
  options: {
    systemInstruction?: string;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
    temperature?: number;
  } = {}
): Promise<string> => {
  const apiKey = config.geminiApiKey();
  if (!apiKey) throw new HttpError(503, 'AI features are not configured.', 'ai_not_configured');
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({
      contents,
      ...(options.systemInstruction ? {
        systemInstruction: { parts: [{ text: options.systemInstruction }] },
      } : {}),
      generationConfig: {
        temperature: options.temperature ?? 0.4,
        maxOutputTokens: 1200,
        ...(options.responseMimeType ? { responseMimeType: options.responseMimeType } : {}),
        ...(options.responseSchema ? { responseSchema: options.responseSchema } : {}),
      },
      safetySettings: [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_LOW_AND_ABOVE' },
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_LOW_AND_ABOVE' },
        { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_LOW_AND_ABOVE' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_LOW_AND_ABOVE' },
      ],
    }),
  });
  if (!response.ok) {
    const body = await response.text();
    console.error('Gemini request failed', response.status, body.slice(0, 300));
    throw new HttpError(502, 'The AI service is temporarily unavailable.', 'ai_upstream_error');
  }
  const body = await response.json() as GeminiCandidateResponse;
  const text = body.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('').trim();
  if (!text) throw new HttpError(422, 'The AI service could not produce a safe response.', 'ai_empty_response');
  return text;
};

router.post('/api/ai/summarize', requireAuth, asyncRoute(async (request, response) => {
  await requireAiAccess(request);
  const parsed = z.object({ content: z.string().trim().min(1).max(20_000) }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'Video content is required.', 'invalid_request');
  const summary = await generate([{ role: 'user', parts: [{ text: parsed.data.content }] }], {
    systemInstruction: 'Summarize the supplied video transcript or description for a child in two or three friendly, factual sentences. Do not invent facts. Do not include mature, dangerous, sexual, hateful, or violent details. If the content is unsafe or cannot be understood, reply exactly: Parent review required.',
    temperature: 0.2,
  });
  response.json({ summary });
}));

router.post('/api/ai/description', requireAuth, asyncRoute(async (request, response) => {
  await requireAiAccess(request);
  const parsed = z.object({ title: z.string().trim().min(1).max(300) }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A video title is required.', 'invalid_request');
  const description = await generate([{ role: 'user', parts: [{ text: parsed.data.title }] }], {
    systemInstruction: 'Write a concise, hypothetical description of the supplied video title for a parent review screen. Clearly avoid claiming you watched the video. Use two sentences and no introductory label.',
    temperature: 0.3,
  });
  response.json({ description });
}));

const recommendationSchema = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      videoId: { type: 'STRING' },
      title: { type: 'STRING' },
    },
    required: ['videoId', 'title'],
  },
};

const validateYouTubeRecommendation = async (item: { videoId: string; title: string }): Promise<boolean> => {
  if (!/^[A-Za-z0-9_-]{11}$/.test(item.videoId)) return false;
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${item.videoId}`)}&format=json`;
    const response = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    return response.ok;
  } catch {
    return false;
  }
};

router.post('/api/ai/recommendations', requireAuth, asyncRoute(async (request, response) => {
  await requireAiAccess(request);
  const parsed = z.object({
    wishText: z.string().trim().min(1).max(300),
    limit: z.number().int().min(1).max(5).default(3),
  }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A wish is required.', 'invalid_request');
  const text = await generate([{
    role: 'user',
    parts: [{ text: `Topic: ${parsed.data.wishText}\nMaximum results: ${parsed.data.limit}` }],
  }], {
    systemInstruction: 'Suggest well-known, broadly child-appropriate YouTube videos for a parent to review. Return only the requested structured data. Never claim a result is guaranteed safe; the parent makes the decision.',
    responseMimeType: 'application/json',
    responseSchema: recommendationSchema,
    temperature: 0.2,
  });

  let candidates: Array<{ videoId: string; title: string }> = [];
  try {
    candidates = z.array(z.object({
      videoId: z.string(),
      title: z.string().trim().min(1).max(300),
    })).max(10).parse(JSON.parse(text));
  } catch {
    throw new HttpError(502, 'Recommendations could not be validated.', 'ai_invalid_response');
  }
  const validity = await Promise.all(candidates.map(validateYouTubeRecommendation));
  const recommendations = candidates.filter((_item, index) => validity[index]).slice(0, parsed.data.limit);
  response.json({ recommendations });
}));

router.post('/api/ai/chat', requireAuth, asyncRoute(async (request, response) => {
  await requireAiAccess(request);
  const parsed = z.object({
    videoTitle: z.string().trim().min(1).max(300),
    videoSummary: z.string().trim().max(5000),
    chatHistory: z.array(z.object({
      author: z.enum(['user', 'ai']),
      text: z.string().max(1000),
    })).max(20).default([]),
    userQuestion: z.string().trim().min(1).max(500),
  }).safeParse(request.body || {});
  if (!parsed.success) throw new HttpError(400, 'A valid question is required.', 'invalid_request');

  const context = parsed.data.chatHistory
    .map(message => `${message.author === 'user' ? 'Child' : 'Sparky'}: ${message.text}`)
    .join('\n');
  const answer = await generate([{
    role: 'user',
    parts: [{
      text: `Video title: ${parsed.data.videoTitle}\nVideo summary: ${parsed.data.videoSummary}\n${context}\nChild: ${parsed.data.userQuestion}`,
    }],
  }], {
    systemInstruction: 'You are Sparky, a warm child-facing learning companion. Answer only from the supplied video context using simple language. Do not request personal information. Do not give medical, legal, financial, sexual, violent, dangerous, or secret-keeping guidance. If the question is unrelated, unsafe, or unsupported, reply exactly: That is a great question for a grown-up. Let us ask them together!',
    temperature: 0.3,
  });
  response.json({ answer });
}));

export default router;
