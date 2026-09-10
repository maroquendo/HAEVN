import React, { useEffect, useState } from 'react';

/** Make the distinction between a durable device save and a completed sync visible. */
export default function SaveStatus() {
  const [status, setStatus] = useState<{ pending?: number; error?: string }>({});
  useEffect(() => {
    const update = (event: Event) => setStatus(previous => ({ ...previous, ...(event as CustomEvent).detail }));
    window.addEventListener('haevn-save-status', update);
    return () => window.removeEventListener('haevn-save-status', update);
  }, []);
  if (!status.pending && !status.error) return null;
  return <div role={status.error ? 'alert' : 'status'} aria-live="polite"
    className="fixed bottom-4 left-4 right-4 z-[100] mx-auto flex max-w-lg items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-950 px-4 py-3 text-sm text-amber-50 shadow-lg">
    <span className="flex-1">{status.error || `Saved on this device. ${status.pending} ${status.pending === 1 ? 'change is' : 'changes are'} waiting to sync.`}</span>
    {status.error && <button type="button" aria-label="Dismiss save message" className="rounded px-2 py-1 hover:bg-white/10" onClick={() => setStatus(current => ({ pending: current.pending }))}>×</button>}
  </div>;
}
