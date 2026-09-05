import React, { useState, useEffect, useRef } from 'react';
import { summarizeVideoContent, generateVideoDescriptionFromTitle } from '../services/geminiService';
import { Video, ReactionType, User, VideoPlatform } from '../types';
import { CloseIcon, VideoIcon } from './icons';
import { parseVideoUrl, fetchVideoMetadata, isValidVideoUrl, getPlatformDisplayName, extractCleanUrl } from '../utils/videoUrlParser';
import { downloadCleanMedia } from '../services/mediaApi';

interface AddVideoFormProps {
  onAddVideo: (video: Video) => void | Promise<void>;
  onClose: () => void;
  initialData?: { url: string; title: string };
  currentUser: User;
  familyMembers: User[];
  sharingRules?: { [senderId: string]: string[] };
  ownerId?: string;
  strictPrivacy?: boolean;
  familyId?: string;
  contentGeneration?: number;
}

const AddVideoForm: React.FC<AddVideoFormProps> = ({
  onAddVideo,
  onClose,
  initialData,
  currentUser,
  familyMembers,
  sharingRules,
  ownerId,
  strictPrivacy = false,
  familyId,
  contentGeneration = 0,
}) => {
  const [rawUrlInput, setRawUrlInput] = useState(initialData?.url || '');
  const [url, setUrl] = useState(extractCleanUrl(initialData?.url || ''));
  const [description, setDescription] = useState('');
  const [title, setTitle] = useState(initialData?.title || '');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [thumbnailUrl, setThumbnailUrl] = useState('');
  const [selectedRecipients, setSelectedRecipients] = useState<string[]>([]);
  const [detectedPlatform, setDetectedPlatform] = useState<VideoPlatform | null>(null);
  const [downloadLocally, setDownloadLocally] = useState(true);
  const [loadingMessage, setLoadingMessage] = useState('Generating AI summary...');
  const [resolvedDuration, setResolvedDuration] = useState<number | null>(null);

  const [isAutoFilling, setIsAutoFilling] = useState(false);
  const debounceTimeoutRef = useRef<number | null>(null);
  const metadataVersion = useRef(0);
  const submissionPending = useRef(false);
  const recipientsInitialized = useRef(false);

  const titleRef = useRef(title);
  const descriptionRef = useRef(description);
  useEffect(() => { titleRef.current = title; }, [title]);
  useEffect(() => { descriptionRef.current = description; }, [description]);

  const allowedRecipientIds = currentUser.id === ownerId ? undefined : sharingRules?.[currentUser.id];
  const childMembers = familyMembers.filter(m => {
    const isChild = m.role === 'child' && m.status === 'active' && !m.suspended;
    if (!isChild) return false;
    if (allowedRecipientIds) {
      return allowedRecipientIds.includes(m.id);
    }
    return true;
  });
  const latestPermittedRecipients = useRef(childMembers);
  latestPermittedRecipients.current = childMembers;

  const permittedRecipientKey = JSON.stringify(childMembers.map(child => child.id));
  // Initialize once, then only remove unavailable recipients. Deliberately
  // deselecting the last child must not reselect the entire family.
  useEffect(() => {
    if (!recipientsInitialized.current && childMembers.length > 0) {
      recipientsInitialized.current = true;
      setSelectedRecipients(childMembers.map(c => c.id));
    } else {
      setSelectedRecipients(current => {
        const next = current.filter(id => childMembers.some(child => child.id === id));
        return next.length === current.length ? current : next;
      });
    }
  }, [permittedRecipientKey]);

  useEffect(() => { if (strictPrivacy) setDownloadLocally(true); }, [strictPrivacy]);

  const [resolvedVideoId, setResolvedVideoId] = useState('');

  const handleRecipientToggle = (userId: string) => {
    setSelectedRecipients(prev =>
      prev.includes(userId)
        ? prev.filter(id => id !== userId)
        : [...prev, userId]
    );
  };

  const handleUrlChange = (value: string) => {
    setRawUrlInput(value);
    const clean = extractCleanUrl(value);
    if (clean !== url) {
      metadataVersion.current += 1;
      setTitle('');
      setDescription('');
      titleRef.current = '';
      descriptionRef.current = '';
      setResolvedDuration(null);
      setIsAutoFilling(false);
    }
    setUrl(clean);
  };

  // Update thumbnail and platform detection when URL changes
  useEffect(() => {
    const parsed = parseVideoUrl(url);
    if (parsed.platform !== 'unknown') {
      setDetectedPlatform(parsed.platform);
      if (parsed.platform !== 'youtube') setDownloadLocally(true);
      setResolvedVideoId(parsed.videoId);
      if (parsed.thumbnailUrl) {
        setThumbnailUrl(parsed.thumbnailUrl);
      }
    } else {
      setDetectedPlatform(null);
      setResolvedVideoId('');
      setThumbnailUrl('');
    }
  }, [url]);

  useEffect(() => {
    const version = ++metadataVersion.current;
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    if (!url || !url.startsWith('http')) return;

    debounceTimeoutRef.current = window.setTimeout(async () => {
      const parsed = parseVideoUrl(url);
      if (parsed.platform !== 'unknown') {
        setIsAutoFilling(true);
        setError('');
        try {
          // Unified metadata fetcher (queries yt-dlp backend if live, or oEmbed fallback)
          const metadata = await fetchVideoMetadata(url, familyId, contentGeneration);
          if (version !== metadataVersion.current) return;

          if (metadata.realVideoId) {
            setResolvedVideoId(metadata.realVideoId);
          }

          if (metadata.title && titleRef.current.trim() === '') {
            setTitle(metadata.title);
          }

          if (metadata.thumbnailUrl) {
            setThumbnailUrl(metadata.thumbnailUrl);
          }

          if (metadata.duration) {
            setResolvedDuration(metadata.duration);
          }

          if (metadata.description && descriptionRef.current.trim() === '') {
            setDescription(metadata.description);
          } else {
            // Generate description from title if no description available
            const videoTitle = metadata.title || titleRef.current;
            if (descriptionRef.current.trim() === '' && videoTitle) {
              const generatedDescription = await generateVideoDescriptionFromTitle(videoTitle);
              if (version !== metadataVersion.current) return;
              if (descriptionRef.current.trim() === '') {
                setDescription(generatedDescription);
              }
            }
          }

        } catch (err) {
          console.error("Auto-fill error:", err);
        } finally {
          if (version === metadataVersion.current) setIsAutoFilling(false);
        }
      }
    }, 600);

    return () => {
      if (version === metadataVersion.current) metadataVersion.current += 1;
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
      }
    };
  }, [url, familyId, contentGeneration]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submissionPending.current) return;
    setError('');

    const cleanUrl = extractCleanUrl(url);
    const parsed = parseVideoUrl(cleanUrl);

    if (!isValidVideoUrl(cleanUrl)) {
      setError('Please enter a valid video URL from YouTube, Instagram, TikTok, Twitter/X, or Facebook.');
      return;
    }
    if (parsed.platform !== 'youtube' && !downloadLocally) {
      setError('Instagram, TikTok, X, and Facebook videos require Clean Isolated Playback so screen-time controls can be enforced.');
      return;
    }
    if (!description.trim() || !title.trim()) {
      setError('Please provide a title and a description for summarization.');
      return;
    }
    const recipients = childMembers.filter(member => selectedRecipients.includes(member.id));
    if (recipients.length === 0) {
      setError('Please select at least one recipient.');
      return;
    }
    const revalidateRecipients = () => {
      const current = recipients.map(recipient => latestPermittedRecipients.current.find(member => member.id === recipient.id));
      if (current.some(recipient => !recipient)) {
        throw new Error('A selected child is no longer available for sharing. Review the recipients and try again.');
      }
      return current as User[];
    };

    submissionPending.current = true;
    metadataVersion.current += 1;
    setIsAutoFilling(false);
    setIsLoading(true);
    setLoadingMessage('Generating AI summary...');
    try {
      const summary = await summarizeVideoContent(description);
      revalidateRecipients();
      let localVideoUrl: string | undefined = undefined;
      let mediaReference: string | undefined = undefined;
      let mediaUrlExpiresAt: string | undefined = undefined;
      let playbackMode: 'embed' | 'local' = 'embed';

      if (downloadLocally || strictPrivacy) {
        setLoadingMessage('Creating a clean video and saving it securely...');
        try {
          const result = await downloadCleanMedia(cleanUrl, familyId, contentGeneration);
          const playbackUrl = result.videoUrl || result.localVideoUrl;
          if (result.success && playbackUrl) {
            localVideoUrl = playbackUrl;
            mediaReference = result.mediaReference;
            mediaUrlExpiresAt = result.videoUrlExpiresAt;
            playbackMode = 'local';
          } else {
            throw new Error('The clean media service did not return a playable stream.');
          }
        } catch (downloadErr) {
          console.warn('Clean media processing was unavailable.', downloadErr);
          throw new Error('Clean isolated playback is unavailable right now. Try again later.');
        }
      }

      const finalVideoId = resolvedVideoId || parsed.videoId;
      
      let embedUrl = parsed.embedUrl;
      if (parsed.platform === 'tiktok' && finalVideoId) {
        embedUrl = `https://www.tiktok.com/embed/v2/${finalVideoId}`;
      }

      const newVideo: Video = {
        id: finalVideoId,
        url: cleanUrl,
        title,
        summary,
        sender: currentUser,
        // Processing may take minutes. Apply the latest suspension and sharing
        // policy before sending, even if it changed after the original click.
        recipients: revalidateRecipients(),
        status: 'unseen',
        watchDuration: 0,
        totalDuration: resolvedDuration || 0,
        platform: parsed.platform,
        embedUrl: embedUrl || undefined,
        thumbnailUrl: thumbnailUrl || parsed.thumbnailUrl || undefined,
        localVideoUrl,
        mediaReference,
        mediaUrlExpiresAt,
        playbackMode,
        contentGeneration,
        reactions: {
          [ReactionType.LOVE]: 0,
          [ReactionType.DISLIKE]: 0,
        },
        userReaction: null,
        comments: [
          {
            id: Date.now().toString(),
            author: currentUser,
            text: 'Here is a new video for you!',
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          }
        ],
      };
      await onAddVideo(newVideo);
      onClose();
    } catch (err) {
      console.error("Failed to add video:", err);
      setError(err instanceof Error ? err.message : 'Failed to add video. Please try again.');
    } finally {
      submissionPending.current = false;
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-40 flex justify-center items-center p-4 animate-fade-in">
      <div className="bg-white/90 dark:bg-gray-900/90 backdrop-blur-lg ring-1 ring-black/10 dark:ring-white/10 p-6 rounded-3xl shadow-2xl w-full max-w-lg relative max-h-[90vh] overflow-y-auto custom-scrollbar">
        <button onClick={onClose} disabled={isLoading} className="absolute top-4 right-4 text-gray-500 hover:text-gray-900 dark:hover:text-white transition-colors rounded-full p-1.5 bg-white/50 dark:bg-black/50 disabled:opacity-50" aria-label="Close form" title="Close form">
          <CloseIcon className="w-5 h-5" />
        </button>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-6">Share a New Video</h2>

        <div className="w-full aspect-video bg-gray-200 dark:bg-gray-800 rounded-2xl mb-6 flex items-center justify-center overflow-hidden transition-all shadow-inner">
          {thumbnailUrl ? (
            <img src={thumbnailUrl} alt="Video thumbnail" className="w-full h-full object-cover" />
          ) : (
            <div className="text-center text-gray-400 dark:text-gray-500">
              <VideoIcon className="w-16 h-16 mx-auto opacity-40" />
              <p className="mt-2 text-sm font-medium">Video preview will appear here</p>
            </div>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">Video Link</label>
            <input
              type="text"
              placeholder="Paste YouTube, Instagram Reel, TikTok, or X link..."
              value={rawUrlInput}
              onChange={(e) => handleUrlChange(e.target.value)}
              className="w-full p-3.5 bg-gray-100 dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 focus:border-brand-500 focus:outline-none transition text-gray-800 dark:text-gray-200 text-sm"
              disabled={isLoading}
            />
            {detectedPlatform && (
              <p className="text-xs text-green-600 dark:text-green-400 mt-1.5 font-medium flex items-center gap-1">
                <span>✓</span> Detected: <strong>{getPlatformDisplayName(detectedPlatform)}</strong>
              </p>
            )}
          </div>

          {isAutoFilling && (
            <div className="flex items-center justify-center text-xs text-brand-600 dark:text-brand-400 font-medium py-1">
              <svg className="animate-spin -ml-1 mr-2 h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
              </svg>
              <span>Auto-detecting title & generating educational notes...</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">Title</label>
            <input
              type="text"
              placeholder="Video Title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full p-3 bg-gray-100 dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 focus:border-brand-500 focus:outline-none transition text-gray-800 dark:text-gray-200 text-sm font-medium"
              disabled={isLoading}
            />
          </div>

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">Topic / Description for AI Sparky</label>
            <textarea
              placeholder="Provide a brief context or description for the AI summary..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full p-3 bg-gray-100 dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 focus:border-brand-500 focus:outline-none transition h-20 resize-none text-gray-800 dark:text-gray-200 text-sm"
              disabled={isLoading}
            />
          </div>

          {childMembers.length > 0 && (
            <div className="space-y-2 pt-1">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">Send To:</label>
              <div className="flex flex-wrap gap-2.5">
                {childMembers.map(child => {
                  const isSelected = selectedRecipients.includes(child.id);
                  return (
                    <button
                      type="button"
                      key={child.id}
                      onClick={() => handleRecipientToggle(child.id)}
                      disabled={isLoading}
                      aria-pressed={isSelected}
                      aria-label={`Send to ${child.name}`}
                      className={`flex items-center space-x-2 px-3 py-2 rounded-xl transition-all border-2 ${
                        isSelected
                          ? 'bg-brand-50 dark:bg-brand-900/40 border-brand-500 shadow-sm'
                          : 'bg-gray-100 dark:bg-gray-800 border-transparent opacity-60 hover:opacity-100'
                      }`}
                    >
                      <img src={child.avatarUrl} alt={child.name} className="w-7 h-7 rounded-full border border-white/20" />
                      <span className="font-semibold text-xs text-gray-800 dark:text-gray-200">{child.name}</span>
                      {isSelected && <span className="text-brand-600 dark:text-brand-400 text-xs font-bold">✓</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Clean Ad-Free Playback Option */}
          <div className="flex items-center space-x-3 p-3 bg-brand-50/50 dark:bg-brand-950/30 rounded-xl border border-brand-200/50 dark:border-brand-800/30">
            <input
              type="checkbox"
              id="downloadLocally"
              checked={downloadLocally}
              onChange={(e) => setDownloadLocally(e.target.checked)}
              className="w-4 h-4 text-brand-600 rounded focus:ring-brand-500 cursor-pointer"
              disabled={isLoading || strictPrivacy || Boolean(detectedPlatform && detectedPlatform !== 'youtube')}
            />
            <label htmlFor="downloadLocally" className="text-xs font-medium text-gray-700 dark:text-gray-300 cursor-pointer">
              <span className="font-bold text-gray-900 dark:text-white">Clean Isolated Playback</span> (Create a private MP4 and remove recognized sponsor segments{detectedPlatform && detectedPlatform !== 'youtube' ? '; required for this provider' : ''})
            </label>
          </div>

          {childMembers.length === 0 && <p role="status" className="text-sm text-amber-600">Create an active child profile or ask the family owner for sharing access before adding a video.</p>}
          {strictPrivacy && <p className="text-xs text-gray-500">Strict Privacy requires clean playback so children cannot open provider comments or links.</p>}
          {error && <p role="alert" className="text-red-500 text-xs font-medium">{error}</p>}

          <button
            type="submit"
            className="w-full py-3.5 px-4 bg-brand-500 text-white font-bold rounded-xl hover:bg-brand-600 disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200 flex items-center justify-center shadow-lg shadow-brand-500/25"
            disabled={isLoading}
            title="Generate AI summary and share video"
          >
            {isLoading ? (
              <span className="flex items-center gap-2 text-sm font-medium">
                <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
                {loadingMessage}
              </span>
            ) : (
              'Send to Haven'
            )}
          </button>
        </form>
      </div>
    </div>
  );
};

export default AddVideoForm;
