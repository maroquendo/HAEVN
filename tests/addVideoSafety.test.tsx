// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AddVideoForm from '../components/AddVideoForm';
import { fetchVideoMetadata, type VideoMetadata } from '../utils/videoUrlParser';
import { summarizeVideoContent, generateVideoDescriptionFromTitle } from '../services/geminiService';
import { downloadCleanMedia } from '../services/mediaApi';
import type { User, Video } from '../types';

vi.mock('../utils/videoUrlParser', async importOriginal => ({
    ...await importOriginal<typeof import('../utils/videoUrlParser')>(),
    fetchVideoMetadata: vi.fn(),
}));
vi.mock('../services/geminiService', () => ({
    summarizeVideoContent: vi.fn(),
    generateVideoDescriptionFromTitle: vi.fn(),
}));
vi.mock('../services/mediaApi', () => ({
    downloadCleanMedia: vi.fn(),
    extractMediaMetadata: vi.fn(),
}));

const parent: User = { id: 'parent', name: 'Parent', role: 'parent', status: 'active', avatarUrl: '/parent.png' };
const avery: User = { id: 'avery', name: 'Avery', role: 'child', status: 'active', avatarUrl: '/avery.png' };
const blake: User = { id: 'blake', name: 'Blake', role: 'child', status: 'active', avatarUrl: '/blake.png' };
const firstUrl = 'https://www.youtube.com/watch?v=gBq2H2a5_5k';
const secondUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const props = () => ({
    currentUser: parent,
    familyMembers: [parent, avery, blake],
    ownerId: parent.id,
    familyId: 'family',
    contentGeneration: 3,
    onAddVideo: vi.fn<(video: Video) => Promise<void>>().mockResolvedValue(undefined),
    onClose: vi.fn(),
});
const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
};
const setUrl = (url: string) => fireEvent.change(screen.getByPlaceholderText(/Paste YouTube/), { target: { value: url } });
const fillDraft = () => {
    setUrl(firstUrl);
    fireEvent.change(screen.getByPlaceholderText('Video Title'), { target: { value: 'A science lesson' } });
    fireEvent.change(screen.getByPlaceholderText(/Provide a brief context/), { target: { value: 'Explore the solar system.' } });
};
const shareForm = () => screen.getByTitle('Generate AI summary and share video').closest('form')!;

describe('video sharing permissions, metadata races, and repeat submissions', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        vi.mocked(fetchVideoMetadata).mockResolvedValue({});
        vi.mocked(summarizeVideoContent).mockResolvedValue('A concise learning summary.');
        vi.mocked(generateVideoDescriptionFromTitle).mockResolvedValue('Generated description.');
        vi.mocked(downloadCleanMedia).mockResolvedValue({
            success: true, videoId: 'gBq2H2a5_5k', filename: 'lesson.mp4',
            videoUrl: 'https://media.example.test/lesson.mp4', localVideoUrl: '',
            storage: 'firebase', mediaReference: 'family/lesson.mp4',
            videoUrlExpiresAt: '2026-09-06T00:00:00Z', familyId: 'family',
            fileSize: 100, duration: 120, cached: false, contentGeneration: 3,
        });
    });
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('keeps an intentionally empty recipient selection and prevents submission', async () => {
        const callbacks = props();
        render(<AddVideoForm {...callbacks} />);
        fillDraft();
        fireEvent.click(screen.getByRole('button', { name: 'Send to Avery' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send to Blake' }));
        await act(async () => {});
        expect(screen.getByRole('button', { name: 'Send to Avery' }).getAttribute('aria-pressed')).toBe('false');
        expect(screen.getByRole('button', { name: 'Send to Blake' }).getAttribute('aria-pressed')).toBe('false');
        await act(async () => { fireEvent.submit(shareForm()); });
        expect(screen.getByRole('alert').textContent).toContain('at least one recipient');
        expect(callbacks.onAddVideo).not.toHaveBeenCalled();
        expect(summarizeVideoContent).not.toHaveBeenCalled();
    });

    it('submits only active permitted children, excluding suspended and forbidden members', async () => {
        const callbacks = props();
        render(<AddVideoForm {...callbacks}
            ownerId="owner"
            familyMembers={[parent, avery, blake, { ...avery, id: 'suspended', name: 'Suspended', suspended: true }, { ...avery, id: 'pending', name: 'Pending', status: 'pending' }]}
            sharingRules={{ [parent.id]: [avery.id, 'suspended', 'pending'] }}
        />);
        fillDraft();
        expect(screen.queryByRole('button', { name: 'Send to Blake' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Send to Suspended' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Send to Pending' })).toBeNull();
        await act(async () => { fireEvent.submit(shareForm()); });
        expect(callbacks.onAddVideo).toHaveBeenCalledOnce();
        expect(callbacks.onAddVideo.mock.calls[0][0].recipients.map(child => child.id)).toEqual([avery.id]);
    });

    it('shares only the stable media reference without persisting the preparing parent playback URL', async () => {
        const callbacks = props();
        render(<AddVideoForm {...callbacks} />);
        fillDraft();
        await act(async () => { fireEvent.submit(shareForm()); });
        expect(callbacks.onAddVideo).toHaveBeenCalledOnce();
        const savedVideo = callbacks.onAddVideo.mock.calls[0][0];
        expect(savedVideo).toMatchObject({ mediaReference: 'family/lesson.mp4', playbackMode: 'local' });
        expect(savedVideo).not.toHaveProperty('localVideoUrl');
        expect(savedVideo).not.toHaveProperty('mediaUrlExpiresAt');
    });

    it('removes a selected child if their access is revoked while the form is open', async () => {
        const callbacks = props();
        const { rerender } = render(<AddVideoForm {...callbacks} ownerId="owner" sharingRules={{ [parent.id]: [avery.id] }} />);
        fillDraft();
        rerender(<AddVideoForm {...callbacks} ownerId="owner" sharingRules={{ [parent.id]: [] }} />);
        await act(async () => { fireEvent.submit(shareForm()); });
        expect(callbacks.onAddVideo).not.toHaveBeenCalled();
        expect(screen.getByRole('alert').textContent).toContain('at least one recipient');
    });

    it('does not let an old URL response overwrite the current title, source ID, or duration', async () => {
        const oldMetadata = deferred<VideoMetadata>();
        const newMetadata = deferred<VideoMetadata>();
        vi.mocked(fetchVideoMetadata).mockImplementation(url => url === firstUrl ? oldMetadata.promise : newMetadata.promise);
        const callbacks = props();
        render(<AddVideoForm {...callbacks} />);
        setUrl(firstUrl);
        await act(async () => { await vi.advanceTimersByTimeAsync(600); });
        setUrl(secondUrl);
        await act(async () => { await vi.advanceTimersByTimeAsync(600); });
        await act(async () => { newMetadata.resolve({ title: 'Current lesson', description: 'Current description', realVideoId: 'dQw4w9WgXcQ', duration: 240 }); });
        await act(async () => { oldMetadata.resolve({ title: 'Obsolete lesson', description: 'Obsolete description', realVideoId: 'gBq2H2a5_5k', duration: 999 }); });
        expect((screen.getByPlaceholderText('Video Title') as HTMLInputElement).value).toBe('Current lesson');
        expect((screen.getByPlaceholderText(/Provide a brief context/) as HTMLTextAreaElement).value).toBe('Current description');
        await act(async () => { fireEvent.submit(shareForm()); });
        expect(callbacks.onAddVideo.mock.calls[0][0]).toMatchObject({
            id: 'dQw4w9WgXcQ', title: 'Current lesson', totalDuration: 240, url: secondUrl,
        });
    });

    it('guards duplicate submissions before React updates the disabled button', async () => {
        const summary = deferred<string>();
        vi.mocked(summarizeVideoContent).mockReturnValue(summary.promise);
        const callbacks = props();
        render(<AddVideoForm {...callbacks} />);
        fillDraft();
        const form = shareForm();
        act(() => {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(summarizeVideoContent).toHaveBeenCalledOnce();
        expect(screen.getByTitle('Generate AI summary and share video')).toHaveProperty('disabled', true);
        expect(screen.getByLabelText('Close form')).toHaveProperty('disabled', true);
        await act(async () => { summary.resolve('Shared summary'); });
        expect(downloadCleanMedia).toHaveBeenCalledOnce();
        expect(callbacks.onAddVideo).toHaveBeenCalledOnce();
        expect(callbacks.onClose).toHaveBeenCalledOnce();
    });

    it('rechecks recipient access after asynchronous media preparation finishes', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const media = deferred<Awaited<ReturnType<typeof downloadCleanMedia>>>();
        const prepared = await downloadCleanMedia(firstUrl, 'family', 3);
        vi.mocked(downloadCleanMedia).mockReturnValue(media.promise);
        const callbacks = props();
        const { rerender } = render(<AddVideoForm {...callbacks} familyMembers={[parent, avery]} />);
        fillDraft();
        await act(async () => { fireEvent.submit(shareForm()); });
        rerender(<AddVideoForm {...callbacks} familyMembers={[parent, { ...avery, suspended: true }]} />);
        await act(async () => { media.resolve(prepared); });
        expect(callbacks.onAddVideo).not.toHaveBeenCalled();
        expect(callbacks.onClose).not.toHaveBeenCalled();
        expect(screen.getByRole('alert').textContent).toContain('no longer available for sharing');
        expect(screen.getByTitle('Generate AI summary and share video')).toHaveProperty('disabled', false);
    });
});
