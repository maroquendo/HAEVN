import React, { useEffect, useRef, useState } from 'react';
import { signInWithEmail, sendPasswordReset, signInWithGoogle, getAuthAvailability, completePasswordReset, validatePassword } from '../services/firebase';
import { HaevnLogo, GoogleIcon } from './icons';
import ChildLoginView, { ChildLoginCredentials } from './ChildLoginView';
import { User } from '../types';

interface LoginViewProps {
  onLoginSuccess: () => void;
  onRegister: () => void;
  onChildLogin: (childUser: User, familyId: string) => void;
  verifyCredentials: (credentials: ChildLoginCredentials) => Promise<{ user: User; familyId: string } | null>;
}

const LoginView: React.FC<LoginViewProps> = ({ onLoginSuccess, onRegister, onChildLogin, verifyCredentials }) => {
  const [activeTab, setActiveTab] = useState<'parent' | 'child'>('parent');

  // Parent Auth State
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const pendingRef = useRef(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [googleAvailable, setGoogleAvailable] = useState(false);
  const [resetToken, setResetToken] = useState(() => {
    const url = new URL(window.location.href);
    return url.searchParams.get('reset_password') === '1' ? url.searchParams.get('token') || '' : '';
  });
  const [confirmPassword, setConfirmPassword] = useState('');
  useEffect(() => {
    let active = true;
    void getAuthAvailability().then(value => { if (active) setGoogleAvailable(value.google); }).catch(() => undefined);
    if (resetToken) {
      const url = new URL(window.location.href);
      url.searchParams.delete('token'); url.searchParams.delete('reset_password');
      window.history.replaceState(null, '', url.href);
    }
    return () => { active = false; };
  }, []);

  const handleResetPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pendingRef.current) return;
    const validation = validatePassword(password);
    if (!validation.valid) { setError(validation.error || 'Choose a stronger password.'); return; }
    if (password !== confirmPassword) { setError('Passwords do not match.'); return; }
    pendingRef.current = true; setIsLoading(true); setError('');
    try {
      await completePasswordReset(resetToken, password);
      setResetToken(''); setPassword(''); setConfirmPassword('');
      setSuccessMessage('Your password has been changed. Sign in with your new password.');
    } catch (error: any) { setError(error.message || 'The password could not be changed.'); }
    finally { pendingRef.current = false; setIsLoading(false); }
  };

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pendingRef.current) return;
    setError('');
    setSuccessMessage('');

    if (!email.trim() || !password.trim()) {
      setError('Please enter both email and password.');
      return;
    }

    pendingRef.current = true;
    setIsLoading(true);
    try {
      await signInWithEmail(email.trim().toLowerCase(), password);
      onLoginSuccess();
    } catch (err: any) {
      setError(err.message || 'Login failed. Please try again.');
    } finally {
      pendingRef.current = false;
      setIsLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setError('');
    setSuccessMessage('');
    setIsLoading(true);
    try {
      await signInWithGoogle();
      onLoginSuccess();
    } catch (err: any) {
      setError(err.message || 'Google login failed. Please try again.');
    } finally {
      pendingRef.current = false;
      setIsLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pendingRef.current) return;
    setError('');
    setSuccessMessage('');

    if (!email.trim()) {
      setError('Please enter your email address.');
      return;
    }

    pendingRef.current = true;
    setIsLoading(true);
    try {
      await sendPasswordReset(email.trim().toLowerCase());
      setSuccessMessage('If this email has an account, a password reset link has been sent. Check your inbox.');
      setShowForgotPassword(false);
    } catch (err: any) {
      setError(err.message || 'Failed to send reset email.');
    } finally {
      pendingRef.current = false;
      setIsLoading(false);
    }
  };

  if (resetToken) return (
    <div className="flex min-h-screen items-center justify-center login-background p-4">
      <form onSubmit={handleResetPassword} className="w-full max-w-sm rounded-3xl bg-white dark:bg-gray-900 p-8 space-y-4 shadow-xl">
        <h1 className="text-xl font-bold text-gray-900 dark:text-white">Choose a new password</h1>
        <input type="password" aria-label="New password" autoComplete="new-password" required minLength={8} maxLength={128} disabled={isLoading} value={password} onChange={event => setPassword(event.target.value)} placeholder="New password" className="w-full rounded-xl bg-gray-100 dark:bg-gray-800 p-3" />
        <input type="password" aria-label="Confirm new password" autoComplete="new-password" required minLength={8} maxLength={128} disabled={isLoading} value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} placeholder="Confirm new password" className="w-full rounded-xl bg-gray-100 dark:bg-gray-800 p-3" />
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={isLoading} className="w-full rounded-xl bg-indigo-600 p-3 font-bold text-white disabled:opacity-50">{isLoading ? 'Saving…' : 'Save new password'}</button>
        <button type="button" disabled={isLoading} onClick={() => { setResetToken(''); setPassword(''); }} className="w-full text-sm text-indigo-600">Back to sign in</button>
      </form>
    </div>
  );

  if (activeTab === 'child') {
    return (
      <div className="relative">
        <ChildLoginView
          onLoginSuccess={onChildLogin}
          onBackToParentLogin={() => setActiveTab('parent')}
          verifyCredentials={verifyCredentials}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-screen min-h-[100dvh] login-background overflow-y-auto relative">

      {/* Tab Switcher */}
      <div className="absolute top-4 left-0 right-0 z-10 flex justify-center px-4">
        <div className="bg-white/20 backdrop-blur-md p-1 rounded-full flex space-x-1 shadow-lg border border-white/20">
          <button
            onClick={() => setActiveTab('parent')}
            disabled={isLoading}
            className={`px-6 py-2 rounded-full font-bold text-sm transition-all ${(activeTab as string) === 'parent' ? 'bg-white text-indigo-600 shadow-sm' : 'text-white hover:bg-white/10'}`}
          >
            Parent
          </button>
          <button
            onClick={() => setActiveTab('child')}
            disabled={isLoading}
            className={`px-6 py-2 rounded-full font-bold text-sm transition-all ${(activeTab as string) === 'child' ? 'bg-white text-indigo-600 shadow-sm' : 'text-white hover:bg-white/10'}`}
          >
            Child
          </button>
        </div>
      </div>

      <main className="flex-1 flex flex-col items-center justify-center px-4 pt-24 pb-8">
        <div className="w-full max-w-sm bg-white/90 dark:bg-gray-900/90 backdrop-blur-lg rounded-3xl border border-white/20 shadow-2xl p-8 pt-10">
          <div className="flex items-center justify-center mb-4">
            <HaevnLogo className="w-40 h-auto" />
          </div>

          <p className="text-center text-gray-500 dark:text-gray-400 mb-6 text-sm">
            Parent Access
          </p>

          {!showForgotPassword ? (
            <>
              <form onSubmit={handleEmailLogin} className="space-y-4">
                <div>
                  <input
                    type="email"
                    aria-label="Parent email"
                    autoComplete="email"
                    autoCapitalize="none"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="Parent Email"
                    className="w-full p-3 bg-gray-100 dark:bg-gray-700 rounded-xl border-2 border-transparent focus:border-indigo-500 focus:outline-none transition text-gray-800 dark:text-gray-200"
                    disabled={isLoading}
                  />
                </div>

                <div>
                  <input
                    type="password"
                    aria-label="Password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Password"
                    className="w-full p-3 bg-gray-100 dark:bg-gray-700 rounded-xl border-2 border-transparent focus:border-indigo-500 focus:outline-none transition text-gray-800 dark:text-gray-200"
                    disabled={isLoading}
                  />
                </div>

                {error && (
                  <div role="alert" className="p-3 bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 rounded-xl text-sm">
                    {error}
                  </div>
                )}

                {successMessage && (
                  <div role="status" className="p-3 bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400 rounded-xl text-sm">
                    {successMessage}
                  </div>
                )}

                <button
                  type="submit"
                  aria-label={isLoading ? 'Signing in…' : 'Sign In'}
                  disabled={isLoading}
                  className="w-full p-3 bg-indigo-600 text-white font-bold rounded-xl hover:bg-indigo-700 disabled:bg-indigo-400 disabled:cursor-not-allowed transition-all shadow-lg hover:shadow-indigo-500/30 flex items-center justify-center"
                >
                  {isLoading ? (
                    <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                  ) : (
                    'Sign In'
                  )}
                </button>
              </form>

              <div className="mt-4 text-center">
                <button
                  onClick={() => setShowForgotPassword(true)}
                  disabled={isLoading}
                  className="text-sm text-gray-500 dark:text-gray-400 hover:text-indigo-600 dark:hover:text-indigo-400"
                >
                  Forgot password?
                </button>
              </div>

              {googleAvailable && <><div className="relative my-6">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-gray-300 dark:border-gray-600"></div>
                </div>
                <div className="relative flex justify-center text-sm">
                  <span className="bg-white dark:bg-gray-900 px-2 text-gray-500">or</span>
                </div>
              </div>

              <button
                onClick={handleGoogleLogin}
                disabled={isLoading}
                className="w-full flex items-center justify-center p-3 bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 font-semibold rounded-xl shadow-md hover:shadow-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-all border border-gray-200 dark:border-gray-600"
              >
                <GoogleIcon className="w-5 h-5 mr-3" />
                Continue with Google
              </button></>}

              <div className="mt-6 text-center space-y-2">
                <button
                  onClick={onRegister}
                  disabled={isLoading}
                  className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium text-sm"
                >
                  Create a new account
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={handleForgotPassword} className="space-y-4">
              <p className="text-center text-gray-600 dark:text-gray-300 text-sm mb-4">
                Enter your email and we'll send you a link to reset your password.
              </p>

              <div>
                <input
                  type="email"
                  aria-label="Reset email address"
                  autoComplete="email"
                  autoCapitalize="none"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Email address"
                  className="w-full p-3 bg-gray-100 dark:bg-gray-700 rounded-xl border-2 border-transparent focus:border-indigo-500 focus:outline-none transition text-gray-800 dark:text-gray-200"
                  disabled={isLoading}
                />
              </div>

              {error && (
                <div role="alert" className="p-3 bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 rounded-xl text-sm">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={isLoading}
                className="w-full p-3 bg-indigo-600 text-white font-bold rounded-xl hover:bg-indigo-700 disabled:bg-indigo-400 disabled:cursor-not-allowed transition-all"
              >
                {isLoading ? 'Sending...' : 'Send Reset Link'}
              </button>

              <button
                type="button"
                disabled={isLoading}
                onClick={() => { setShowForgotPassword(false); setError(''); }}
                className="w-full text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 text-sm"
              >
                ← Back to login
              </button>
            </form>
          )}
        </div>

      </main>
    </div>
  );
};

export default LoginView;
