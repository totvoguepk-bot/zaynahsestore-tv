'use client';

import React, { useCallback, useEffect, useState } from 'react';

type Health = {
  pairing: { enabled: boolean; source: string; updated_at: string | null };
  outbox: { pending: number; failed: number; sent: number };
  failed_events: Array<{ id: string; event_type: string; attempts: number; last_error: string | null; created_at: string }>;
};

export default function PosSyncHealthCard() {
  const [health, setHealth] = useState<Health | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/sync/health', { cache: 'no-store' });
      if (!res.ok) throw new Error('Health fetch failed');
      setHealth((await res.json()) as Health);
    } catch (e) {
      setMsg({ type: 'error', text: e instanceof Error ? e.message : 'Health fetch failed' });
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/sync/health', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error('Health fetch failed');
        const data = (await res.json()) as Health;
        if (active) setHealth(data);
      })
      .catch((e) => { if (active) setMsg({ type: 'error', text: e instanceof Error ? e.message : 'Health fetch failed' }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const replay = async () => {
    setBusy('replay'); setMsg(null);
    try {
      const res = await fetch('/api/sync/health', { method: 'POST' });
      const data = (await res.json()) as { ok?: boolean; replayed?: number; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || 'Replay failed');
      setMsg({ type: 'ok', text: `Replayed ${data.replayed || 0} events` });
      await load();
    } catch (e) { setMsg({ type: 'error', text: e instanceof Error ? e.message : 'Replay failed' }); }
    finally { setBusy(null); }
  };

  const flush = async () => {
    setBusy('flush'); setMsg(null);
    try {
      const res = await fetch('/api/sync/catalog-outbox', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error || 'Sync flush failed');
      setMsg({ type: 'ok', text: 'Pending events pushed to POS' });
      await load();
    } catch (e) { setMsg({ type: 'error', text: e instanceof Error ? e.message : 'Sync flush failed' }); }
    finally { setBusy(null); }
  };

  return (
    <div className="bg-white dark:bg-[#16162a] rounded-xl border border-gray-200 dark:border-gray-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-gray-900 dark:text-white">POS Sync Health</h3>
        <button type="button" onClick={() => void load()} disabled={loading || !!busy}
          className="rounded border border-gray-200 dark:border-gray-700 px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50">
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      {health && (
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded-lg bg-gray-50 dark:bg-white/5 p-2">
            <div className="text-[10px] uppercase text-gray-500">Pending</div>
            <div className="text-lg font-bold text-gray-900 dark:text-white">{health.outbox.pending}</div>
          </div>
          <div className="rounded-lg bg-gray-50 dark:bg-white/5 p-2">
            <div className="text-[10px] uppercase text-gray-500">Failed</div>
            <div className="text-lg font-bold text-rose-600">{health.outbox.failed}</div>
          </div>
          <div className="rounded-lg bg-gray-50 dark:bg-white/5 p-2">
            <div className="text-[10px] uppercase text-gray-500">Sent</div>
            <div className="text-lg font-bold text-emerald-600">{health.outbox.sent}</div>
          </div>
        </div>
      )}
      {health && health.failed_events.length > 0 && (
        <div className="space-y-1 max-h-32 overflow-y-auto">
          {health.failed_events.map((ev) => (
            <div key={ev.id} className="text-[11px] text-gray-600 dark:text-gray-300 rounded bg-rose-50 dark:bg-rose-950/30 px-2 py-1">
              <span className="font-semibold">{ev.event_type}</span> · attempts {ev.attempts} · {ev.last_error || 'failed'}
            </div>
          ))}
        </div>
      )}
      {msg && (
        <div className={`rounded px-2 py-1.5 text-[11px] ${msg.type === 'ok' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
          {msg.text}
        </div>
      )}
      <div className="flex gap-2">
        <button type="button" onClick={() => void flush()} disabled={!!busy}
          className="flex-1 rounded bg-blue-600 text-white px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-50">
          {busy === 'flush' ? 'Syncing…' : 'Run sync now'}
        </button>
        <button type="button" onClick={() => void replay()} disabled={!!busy || !health?.outbox.failed}
          className="flex-1 rounded border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-50">
          {busy === 'replay' ? 'Replaying…' : 'Replay failed'}
        </button>
      </div>
    </div>
  );
}
