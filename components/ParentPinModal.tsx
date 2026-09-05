import React, { useRef, useState } from 'react';
import { CloseIcon } from './icons';

interface ParentPinModalProps {
  mode: 'setup' | 'verify' | 'change';
  onSuccess: (pin: string) => Promise<boolean | void> | boolean | void;
  onCancel: () => void;
  title?: string;
}

const ParentPinModal: React.FC<ParentPinModalProps> = ({ mode, onSuccess, onCancel, title }) => {
  const [pin, setPin] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const value = confirming ? confirmation : pin;
  const update = (next: string) => {
    if (pendingRef.current) return;
    const digits = next.replace(/\D/g, '').slice(0, 6);
    if (confirming) setConfirmation(digits);
    else setPin(digits);
    setError('');
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pendingRef.current || value.length < 4) return;
    if (mode !== 'verify' && !confirming) {
      setConfirming(true);
      return;
    }
    if (confirming && confirmation !== pin) {
      setError('PINs do not match. Try again.');
      setConfirmation('');
      return;
    }
    pendingRef.current = true;
    setPending(true);
    setError('');
    try {
      const accepted = await onSuccess(pin);
      if (accepted === false) {
        setError('Incorrect PIN. Please try again.');
        setPin('');
        setConfirmation('');
        setConfirming(false);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'The PIN could not be saved or verified. Try again.');
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex justify-center items-center p-4">
      <form onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="parent-pin-title"
        className="bg-white dark:bg-gray-900 rounded-3xl shadow-2xl w-full max-w-sm p-6 relative max-h-[90dvh] overflow-y-auto">
        {mode !== 'setup' && <button type="button" onClick={onCancel} disabled={pending} aria-label="Close"
          className="absolute top-3 right-3 p-3 text-gray-500"><CloseIcon /></button>}
        <h2 id="parent-pin-title" className="text-xl font-bold text-center mb-2">{title || (mode === 'verify' ? 'Enter Parent PIN' : 'Set Your Parent PIN')}</h2>
        <p className="text-center text-sm text-gray-500 mb-4">{confirming ? 'Confirm your new PIN' : 'Enter a 4–6 digit parent PIN'}</p>
        <label htmlFor="parent-pin" className="sr-only">{confirming ? 'Confirm parent PIN' : 'Parent PIN'}</label>
        <input id="parent-pin" type="password" inputMode="numeric" autoComplete="off" maxLength={6}
          value={value} onChange={event => update(event.target.value)} disabled={pending}
          className="w-full rounded-xl bg-gray-100 dark:bg-gray-800 p-3 mb-4 text-center text-2xl tracking-[.4em]" />
        {error && <p role="alert" className="mb-4 rounded-xl bg-red-100 p-3 text-sm text-red-700">{error}</p>}
        <div className="grid grid-cols-3 gap-2 mb-3">
          {['1','2','3','4','5','6','7','8','9'].map(digit => <button key={digit} type="button" disabled={pending}
            onClick={() => update(value + digit)} className="min-h-12 text-2xl rounded-xl bg-gray-100 dark:bg-gray-800">{digit}</button>)}
          <button type="button" disabled={pending || !value} onClick={() => update('')} className="min-h-12 rounded-xl bg-gray-100 dark:bg-gray-800">Clear</button>
          <button type="button" disabled={pending} onClick={() => update(value + '0')} className="min-h-12 text-2xl rounded-xl bg-gray-100 dark:bg-gray-800">0</button>
          <button type="button" disabled={pending || !value} onClick={() => update(value.slice(0, -1))} className="min-h-12 rounded-xl bg-gray-100 dark:bg-gray-800">Back</button>
        </div>
        {confirming && <button type="button" disabled={pending} onClick={() => { setConfirming(false); setConfirmation(''); setError(''); }} className="w-full py-2 text-sm underline">Choose a different PIN</button>}
        <button type="submit" disabled={pending || value.length < 4} className="w-full min-h-12 rounded-xl bg-indigo-600 text-white font-bold disabled:opacity-50">
          {pending ? 'Please wait…' : mode === 'verify' ? 'Unlock Parent View' : confirming ? 'Save PIN' : 'Continue'}
        </button>
      </form>
    </div>
  );
};

export default ParentPinModal;
