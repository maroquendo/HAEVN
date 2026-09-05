import React, { useState, useEffect, useRef } from 'react';
import { User } from '../types';
import { motion, AnimatePresence } from 'framer-motion';
import { ApiError } from '../services/apiClient';

export interface ChildLoginCredentials {
    firstName: string;
    pin: string;
}

interface ChildLoginViewProps {
    onLoginSuccess: (childUser: User, familyId: string) => void;
    onBackToParentLogin: () => void;
    verifyCredentials: (creds: ChildLoginCredentials) => Promise<{ user: User; familyId: string } | null>;
}

const ChildLoginView: React.FC<ChildLoginViewProps> = ({
    onLoginSuccess,
    onBackToParentLogin,
    verifyCredentials
}) => {
    // Saved profile on this device
    const [savedProfile, setSavedProfile] = useState<{ firstName: string; avatarUrl?: string } | null>(() => {
        try {
            const saved = JSON.parse(localStorage.getItem('haevn_saved_child_profile') || 'null') as unknown;
            if (!saved || typeof saved !== 'object' || typeof (saved as { firstName?: unknown }).firstName !== 'string') return null;
            const profile = saved as { firstName: string; avatarUrl?: unknown };
            return {
                firstName: profile.firstName,
                avatarUrl: typeof profile.avatarUrl === 'string' ? profile.avatarUrl : undefined,
            };
        } catch {
            localStorage.removeItem('haevn_saved_child_profile');
            return null;
        }
    });

    const [firstName, setFirstName] = useState(savedProfile?.firstName || '');
    const [pin, setPin] = useState('');
    const [rememberDevice, setRememberDevice] = useState(true);
    const [showFullForm, setShowFullForm] = useState(!savedProfile);

    const [error, setError] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const loginPending = useRef(false);
    const [shake, setShake] = useState(false);

    // Rate limiting state
    const [isLocked, setIsLocked] = useState(false);
    const [lockoutTimer, setLockoutTimer] = useState(0);

    useEffect(() => {
        const lockoutEnd = localStorage.getItem('haevn_lockout_end');
        if (lockoutEnd) {
            const timeLeft = Math.ceil((parseInt(lockoutEnd) - Date.now()) / 1000);
            if (timeLeft > 0) {
                setIsLocked(true);
                setLockoutTimer(timeLeft);
            } else {
                localStorage.removeItem('haevn_lockout_end');
                localStorage.removeItem('haevn_failed_attempts');
            }
        }
    }, []);

    useEffect(() => {
        let interval: NodeJS.Timeout;
        if (isLocked && lockoutTimer > 0) {
            interval = setInterval(() => {
                setLockoutTimer((prev) => {
                    if (prev <= 1) {
                        setIsLocked(false);
                        localStorage.removeItem('haevn_lockout_end');
                        localStorage.removeItem('haevn_failed_attempts');
                        return 0;
                    }
                    return prev - 1;
                });
            }, 1000);
        }
        return () => clearInterval(interval);
    }, [isLocked, lockoutTimer]);

    const handleDigitClick = (digit: string) => {
        if (pin.length < 6 && !isLoading && !isLocked) {
            setPin(prev => prev + digit);
            setError('');
        }
    };

    const handleBackspace = () => {
        if (!isLoading && !isLocked) {
            setPin(prev => prev.slice(0, -1));
            setError('');
        }
    };

    const handleClear = () => {
        if (!isLoading && !isLocked) {
            setPin('');
            setError('');
        }
    };

    const startLockout = (durationSeconds: number, message?: string) => {
        const duration = Math.max(1, Math.ceil(durationSeconds));
        localStorage.setItem('haevn_lockout_end', String(Date.now() + duration * 1000));
        setIsLocked(true);
        setLockoutTimer(duration);
        setError(message || `Too many failed attempts. Try again in ${Math.ceil(duration / 60)} minute(s).`);
    };

    const recordFailedCredentialAttempt = () => {
        const current = Number.parseInt(localStorage.getItem('haevn_failed_attempts') || '0', 10);
        const attempts = (Number.isFinite(current) ? current : 0) + 1;
        localStorage.setItem('haevn_failed_attempts', attempts.toString());
        if (attempts >= 5) {
            startLockout(5 * 60, 'Too many failed attempts. Try again in 5 minutes.');
        } else {
            setError(`Could not find a match for this name and PIN. (${5 - attempts} tries left)`);
        }
    };

    const handleVerify = async () => {
        if (isLocked || loginPending.current) return;

        if (!firstName.trim()) {
            setError('Enter the name your parent used when creating your account');
            return;
        }

        if (pin.length < 4) {
            setError('Please enter your secret PIN (4-6 digits)');
            return;
        }

        loginPending.current = true;
        setIsLoading(true);
        setError('');

        try {
            const result = await verifyCredentials({
                firstName: firstName.trim(),
                pin: pin.trim()
            });

            if (result) {
                // Success: Clear failed attempts
                localStorage.removeItem('haevn_failed_attempts');
                localStorage.removeItem('haevn_lockout_end');

                // Save device persistence profile if requested
                if (rememberDevice) {
                    localStorage.setItem('haevn_saved_child_profile', JSON.stringify({
                        firstName: result.user.name,
                        avatarUrl: result.user.avatarUrl
                    }));
                }

                onLoginSuccess(result.user, result.familyId);
            } else {
                setShake(true);
                setTimeout(() => setShake(false), 500);
                recordFailedCredentialAttempt();
                setPin('');
            }
        } catch (err) {
            setShake(true);
            setTimeout(() => setShake(false), 500);
            if (err instanceof ApiError && err.status === 429) {
                const details = err.details as { retryAfterSeconds?: unknown } | undefined;
                const retryAfter = typeof details?.retryAfterSeconds === 'number' ? details.retryAfterSeconds : 5 * 60;
                startLockout(retryAfter, err.message);
            } else if (err instanceof ApiError && (err.code === 'invalid_credentials' || err.status === 401)) {
                recordFailedCredentialAttempt();
            } else {
                setError('HAEVN could not reach the login service. Check the connection and try again.');
            }
            setPin('');
        } finally {
            loginPending.current = false;
            setIsLoading(false);
        }
    };

    const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', ''];

    return (
        <div className="flex flex-col min-h-screen bg-gradient-to-br from-indigo-600 via-purple-600 to-pink-500 overflow-y-auto p-4 flex items-center justify-center">
            <motion.div
                initial={{ opacity: 0, scale: 0.92, y: 15 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ type: "spring", stiffness: 350, damping: 25 }}
                className={`w-full max-w-sm bg-white/95 dark:bg-gray-900/95 backdrop-blur-xl rounded-3xl shadow-2xl p-6 sm:p-7 border border-white/20 relative ${shake ? 'animate-shake' : ''}`}
            >
                {/* Header */}
                <div className="text-center mb-5">
                    <div className="text-4xl sm:text-5xl mb-1.5 select-none animate-bounce">🌟</div>
                    <h2 className="text-2xl font-extrabold text-gray-800 dark:text-white tracking-tight">
                        {savedProfile && !showFullForm ? `Hi, ${savedProfile.firstName}!` : "Kid's Video Portal"}
                    </h2>
                    <p className="text-gray-500 dark:text-gray-400 text-xs mt-1">
                        {savedProfile && !showFullForm
                            ? "Enter your secret PIN to unlock your videos!"
                            : "Enter your name and PIN to get your videos!"}
                    </p>
                </div>

                {/* Parent-created child name when on a new device */}
                {showFullForm ? (
                    <div className="space-y-2.5 mb-4">
                        <div>
                            <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                                Name Your Parent Entered
                            </label>
                            <input
                                type="text"
                                value={firstName}
                                onChange={(e) => setFirstName(e.target.value)}
                                placeholder="e.g. Annabella"
                                className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 text-sm font-semibold text-gray-800 dark:text-white focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-200 shadow-inner"
                            />
                        </div>
                    </div>
                ) : (
                    <div className="flex items-center justify-between p-2.5 bg-brand-50 dark:bg-brand-950/40 rounded-2xl mb-4 border border-brand-100 dark:border-brand-900/50">
                        <div className="flex items-center gap-2.5">
                            <img
                                src={savedProfile?.avatarUrl || '/apple-touch-icon.png'}
                                alt="Kid Avatar"
                                className="w-9 h-9 rounded-full border border-white dark:border-gray-700 object-cover"
                            />
                            <div>
                                <p className="text-xs font-bold text-gray-800 dark:text-white">{savedProfile?.firstName}</p>
                                <p className="text-[10px] text-gray-500 dark:text-gray-400">Remembered on this device</p>
                            </div>
                        </div>
                        <button
                            onClick={() => {
                                setShowFullForm(true);
                                setFirstName('');
                                setPin('');
                            }}
                            className="text-[11px] font-bold text-brand-600 dark:text-brand-300 hover:underline"
                        >
                            Switch
                        </button>
                    </div>
                )}

                {/* PIN Display Dots */}
                <div className="relative flex justify-center space-x-2 mb-4">
                    <input aria-label="Child PIN" type="password" inputMode="numeric" autoComplete="off" maxLength={6}
                        value={pin} disabled={isLoading || isLocked}
                        onChange={event => setPin(event.target.value.replace(/\D/g, '').slice(0, 6))}
                        onKeyDown={event => { if (event.key === 'Enter') void handleVerify(); }}
                        className="absolute inset-0 z-10 w-full h-full opacity-0 cursor-text" />
                    {[0, 1, 2, 3, 4, 5].map((i) => (
                        <motion.div
                            key={i}
                            animate={pin.length > i ? { scale: [1, 1.25, 1] } : { scale: 1 }}
                            className={`w-8 h-10 sm:w-9 sm:h-11 flex items-center justify-center rounded-xl text-lg font-bold transition-all shadow-inner
                                ${pin.length > i
                                    ? 'bg-gradient-to-br from-brand-500 to-indigo-600 text-white shadow-brand-500/30'
                                    : 'bg-gray-100 dark:bg-gray-800 text-gray-300 dark:text-gray-600 border border-gray-200 dark:border-gray-700'
                                }`}
                        >
                            {pin.length > i ? '●' : ''}
                        </motion.div>
                    ))}
                </div>
                <span role="status" aria-label="PIN length" className="sr-only">{pin.length} of 6 digits entered</span>

                {/* Error Message */}
                <AnimatePresence>
                    {error && (
                        <motion.div
                            initial={{ opacity: 0, y: -5 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -5 }}
                            className="mb-3 p-2.5 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 rounded-xl text-xs text-center font-bold border border-rose-200 dark:border-rose-900/50"
                        >
                            {error}
                            {isLocked && (
                                <div className="text-sm font-extrabold mt-1 font-mono">
                                    {Math.floor(lockoutTimer / 60)}:{(lockoutTimer % 60).toString().padStart(2, '0')}
                                </div>
                            )}
                        </motion.div>
                    )}
                </AnimatePresence>

                {/* Loading Spinner */}
                {isLoading && (
                    <div className="mb-3 flex justify-center">
                        <div className="animate-spin rounded-full h-6 w-6 border-t-2 border-b-2 border-brand-500"></div>
                    </div>
                )}

                {/* Keypad */}
                <div className={`grid grid-cols-3 gap-2 mb-3.5 ${isLocked ? 'opacity-40 pointer-events-none' : ''}`}>
                    {digits.map((digit, index) => (
                        digit !== '' ? (
                            <button
                                key={index}
                                onClick={() => handleDigitClick(digit)}
                                disabled={isLoading || isLocked}
                                className="h-12 sm:h-14 text-2xl font-extrabold bg-gray-50 hover:bg-brand-50 dark:bg-gray-800 dark:hover:bg-gray-750 text-gray-800 dark:text-white rounded-2xl shadow-sm hover:shadow active:bg-brand-100 transition-colors duration-150 border border-gray-200/60 dark:border-gray-700/60"
                            >
                                {digit}
                            </button>
                        ) : (
                            <div key={index}></div>
                        )
                    ))}
                </div>

                {/* Clear / Back Controls & Remember Me Toggle */}
                <div className="flex space-x-2 mb-3">
                    <button
                        onClick={handleClear}
                        disabled={isLoading || isLocked || pin.length === 0}
                        className="flex-1 py-2.5 text-xs font-bold bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 rounded-xl hover:bg-gray-200 dark:hover:bg-gray-700 transition-all disabled:opacity-40"
                    >
                        Clear
                    </button>
                    <button
                        onClick={handleBackspace}
                        disabled={isLoading || isLocked || pin.length === 0}
                        className="flex-1 py-2.5 text-xs font-bold bg-orange-50 dark:bg-orange-950/40 text-orange-600 dark:text-orange-400 rounded-xl hover:bg-orange-100 dark:hover:bg-orange-900/40 transition-all disabled:opacity-40"
                    >
                        ← Delete
                    </button>
                </div>

                <button
                    onClick={handleVerify}
                    disabled={isLoading || isLocked || !firstName.trim() || pin.length < 4}
                    className="w-full py-3 mb-3 rounded-xl bg-gradient-to-r from-brand-500 to-indigo-600 text-white text-sm font-extrabold shadow-lg shadow-brand-500/20 hover:from-brand-600 hover:to-indigo-700 transition disabled:opacity-40 disabled:cursor-not-allowed"
                >
                    Unlock My Account
                </button>

                {/* Remember Device Checkbox */}
                <label className="flex items-center justify-center gap-2 text-xs text-gray-600 dark:text-gray-400 cursor-pointer select-none">
                    <input
                        type="checkbox"
                        checked={rememberDevice}
                        onChange={(e) => setRememberDevice(e.target.checked)}
                        className="rounded border-gray-300 text-brand-500 focus:ring-brand-400"
                    />
                    <span>Remember me on this iPad / device</span>
                </label>
            </motion.div>

            {/* Back to Parent Login */}
            <button
                onClick={onBackToParentLogin}
                className="mt-4 px-5 py-2 text-white/90 font-semibold text-xs sm:text-sm hover:text-white transition-all flex items-center gap-1.5 hover:underline"
            >
                <span>🔒</span>
                <span>Switch to Parent Login</span>
            </button>

            <style>{`
                @keyframes shake {
                    0%, 100% { transform: translateX(0); }
                    10%, 30%, 50%, 70%, 90% { transform: translateX(-6px); }
                    20%, 40%, 60%, 80% { transform: translateX(6px); }
                }
                .animate-shake {
                    animation: shake 0.45s cubic-bezier(.36,.07,.19,.97) both;
                }
            `}</style>
        </div>
    );
};

export default ChildLoginView;
