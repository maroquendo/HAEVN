// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ParentPinModal from '../components/ParentPinModal';

afterEach(cleanup);

describe('parent PIN verification and setup', () => {
  it('allows a six-digit migrated PIN without submitting its four-digit prefix', async () => {
    const verify = vi.fn().mockResolvedValue(true);
    render(<ParentPinModal mode="verify" onSuccess={verify} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Parent PIN'), { target: { value: '1234' } });
    expect(verify).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Parent PIN'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock Parent View' }));
    await waitFor(() => expect(verify).toHaveBeenCalledWith('123456'));
  });

  it('requires matching confirmation before creating a PIN and allows correcting a mismatch', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<ParentPinModal mode="setup" onSuccess={save} onCancel={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Parent PIN'), { target: { value: '246810' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Confirm parent PIN'), { target: { value: '246800' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save PIN' }));
    expect(screen.getByRole('alert').textContent).toContain('do not match');
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Confirm parent PIN')).toHaveProperty('value', '');
    fireEvent.change(screen.getByLabelText('Confirm parent PIN'), { target: { value: '246810' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save PIN' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('246810'));
  });

  it('keeps a rejected request retryable and prevents duplicate submits while waiting', async () => {
    let reject!: (reason: Error) => void;
    const verify = vi.fn().mockReturnValueOnce(new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce(false);
    render(<ParentPinModal mode="verify" onSuccess={verify} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Parent PIN'), { target: { value: '4321' } });
    const form = screen.getByRole('dialog');
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveProperty('disabled', true);
    await act(async () => reject(new Error('Network unavailable.')));
    expect(screen.getByRole('alert').textContent).toContain('Network unavailable');
    expect(screen.getByLabelText('Parent PIN')).toHaveProperty('value', '4321');
    fireEvent.click(screen.getByRole('button', { name: 'Unlock Parent View' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Incorrect PIN'));
    expect(screen.getByLabelText('Parent PIN')).toHaveProperty('value', '');
    expect(verify).toHaveBeenCalledTimes(2);
  });
});
