// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const auth = vi.hoisted(() => ({ login: vi.fn(), google: vi.fn(), reset: vi.fn(), register: vi.fn(), completeReset: vi.fn() }));
vi.mock('../services/firebase', () => ({
  signInWithEmail: auth.login, signInWithGoogle: auth.google, sendPasswordReset: auth.reset,
  registerWithEmail: auth.register, validatePassword: () => ({ valid: true }),
  getAuthAvailability: async () => ({ google: true, passwordReset: true, emailVerification: true }),
  completePasswordReset: auth.completeReset,
}));
import LoginView from '../components/LoginView';
import RegisterView from '../components/RegisterView';
const loginProps = { onLoginSuccess: vi.fn(), onRegister: vi.fn(), onChildLogin: vi.fn(), verifyCredentials: vi.fn() };
beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('parent authentication controls', () => {
  it('completes a reset link and removes the secret token from the browser address', async () => {
    window.history.replaceState(null, '', '/?reset_password=1&token=synthetic-reset-token');
    auth.completeReset.mockResolvedValue(undefined);
    render(<LoginView {...loginProps} />);
    expect(window.location.search).not.toContain('token=');
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'new-password-123' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'new-password-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save new password' }));
    await waitFor(() => expect(auth.completeReset).toHaveBeenCalledWith('synthetic-reset-token', 'new-password-123'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('password has been changed'));
    expect(screen.getByLabelText('Password')).toHaveProperty('value', '');
  }, 15000);

  it('prevents concurrent login requests and switching to child login during authentication', async () => {
    let reject!: (reason: Error) => void;
    auth.login.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    render(<LoginView {...loginProps} />);
    fireEvent.change(screen.getByLabelText('Parent email'), { target: { value: 'OWNER@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    const form = screen.getByRole('button', { name: 'Sign In' }).closest('form')!;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(auth.login).toHaveBeenCalledOnce();
    expect(auth.login).toHaveBeenCalledWith('owner@example.com', 'password123');
    expect(screen.getByRole('button', { name: 'Child' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Create a new account' })).toHaveProperty('disabled', true);
    await act(async () => reject(new Error('Incorrect password.')));
    expect(screen.getByRole('alert').textContent).toContain('Incorrect password');
    expect(screen.getByRole('button', { name: 'Sign In' })).toHaveProperty('disabled', false);
  });

  it('does not create an account on mismatched passwords and prevents duplicate registration requests', async () => {
    let resolve!: () => void;
    auth.register.mockReturnValue(new Promise<void>(done => { resolve = done; }));
    const success = vi.fn();
    render(<RegisterView onSuccess={success} onBackToLogin={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: ' Owner ' } });
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'OWNER@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'wrongpass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Account' }));
    expect(screen.getByRole('alert').textContent).toContain('Passwords do not match');
    expect(auth.register).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'password123' } });
    const form = screen.getByRole('button', { name: 'Create Account' }).closest('form')!;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(auth.register).toHaveBeenCalledOnce();
    expect(auth.register).toHaveBeenCalledWith('owner@example.com', 'password123', 'Owner');
    expect(screen.getByRole('button', { name: 'Already have an account? Sign in' })).toHaveProperty('disabled', true);
    await act(async () => resolve());
    await waitFor(() => expect(success).toHaveBeenCalledOnce());
  });
});
