'use client';

import React, { useState } from 'react';
import { Button } from '@/components/common/Button';
import ToggleSwitch from '@/components/common/ToggleSwitch';
import { savePosSyncConfig } from '@/lib/services/inventory/pos-sync-actions';

interface Props {
  initial: {
    pos_sync_url: string | null;
    pos_sync_secret: string | null;
    estore_secret: string | null;
    enabled: boolean;
  };
  storeSyncUrl: string;
}

function randomSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default function PosSyncConfigCard({ initial, storeSyncUrl }: Props) {
  const [posUrl, setPosUrl] = useState(initial.pos_sync_url || '');
  const [posSecret, setPosSecret] = useState(initial.pos_sync_secret || '');
  const [estoreSecret, setEstoreSecret] = useState(initial.estore_secret || '');
  const [enabled, setEnabled] = useState(Boolean(initial.enabled));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const copy = async (label: string, value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setMessage({ type: 'error', text: 'Copy failed — select the field and copy manually.' });
    }
  };

  const persist = async (nextEnabled: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await savePosSyncConfig({
        posSyncUrl: posUrl,
        posSyncSecret: posSecret,
        estoreSecret,
        enabled: nextEnabled,
      });
      if (!res.ok) {
        setEnabled(!nextEnabled);
        setMessage({ type: 'error', text: res.error || 'Save failed' });
        return;
      }
      setEnabled(Boolean(res.config?.enabled));
      setMessage({ type: 'ok', text: nextEnabled ? 'POS sync enabled.' : 'POS sync disabled.' });
    } catch (err) {
      setEnabled(!nextEnabled);
      setMessage({ type: 'error', text: err instanceof Error ? err.message : 'Save failed' });
    } finally {
      setBusy(false);
    }
  };

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await persist(enabled);
  };

  const onToggleEnabled = () => {
    if (busy) return;
    const next = !enabled;
    setEnabled(next);
    void persist(next);
  };

  return (
    <form
      onSubmit={onSave}
      className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 space-y-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-gray-900 dark:text-white">POS Inventory Sync</h2>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Pair this store with the POS. Off = existing local stock behavior (no sync).
          </p>
        </div>
        <ToggleSwitch checked={enabled} onChange={onToggleEnabled} isLoading={busy} disabled={busy} ariaLabel="Enable POS sync" />
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 p-3 text-[11px] leading-relaxed text-gray-600 dark:text-gray-300 space-y-1">
        <div className="text-xs font-semibold text-gray-800 dark:text-gray-100">Guide — kya kahan se copy karke kahan paste karna hai</div>
        <div>1) POS Settings → Cloud Sync → Store Inventory Sync ke section 1 se <b>POS Sync URL</b> aur <b>POS Sync Secret</b> copy karke neeche section 1 mein paste karein.</div>
        <div>2) Neeche section 2 se <b>Store Sync URL</b> aur <b>Store Sync Secret</b> copy karein → POS Settings → Cloud Sync ke section 2 mein paste karein.</div>
        <div>3) Dono jagah <b>Enabled</b> ON karke Save karein.</div>
      </div>

      {/* Paste from POS Settings */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-800 p-3 space-y-2">
        <div className="text-xs font-semibold text-gray-700 dark:text-gray-200">1. Paste POS connection (copied from POS → Settings → Cloud Sync)</div>
        <label className="block text-[11px] text-gray-500">
          POS Sync URL
          <input
            value={posUrl}
            onChange={(e) => setPosUrl(e.target.value)}
            placeholder="https://<pos-ref>.supabase.co/functions/v1/store-sync"
            className="mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-transparent px-3 py-2 text-xs text-gray-900 dark:text-white"
            autoComplete="off"
          />
        </label>
        <label className="block text-[11px] text-gray-500">
          POS Sync Secret
          <input
            value={posSecret}
            onChange={(e) => setPosSecret(e.target.value)}
            placeholder="Paste POS sync secret"
            className="mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-transparent px-3 py-2 text-xs font-mono text-gray-900 dark:text-white"
            autoComplete="off"
          />
        </label>
      </div>

      {/* Copy to POS Settings */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-800 p-3 space-y-2">
        <div className="text-xs font-semibold text-gray-700 dark:text-gray-200">2. Copy store connection into POS → Settings → Cloud Sync</div>
        <div className="flex items-end gap-2">
          <label className="block flex-1 text-[11px] text-gray-500">
            Store Sync URL (for POS)
            <input
              readOnly
              value={storeSyncUrl}
              className="mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 px-3 py-2 text-xs text-gray-700 dark:text-gray-200"
            />
          </label>
          <Button type="button" variant="outline" size="sm" onClick={() => void copy('url', storeSyncUrl)}>
            {copied === 'url' ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <div className="flex items-end gap-2">
          <label className="block flex-1 text-[11px] text-gray-500">
            Store Sync Secret (generate or paste)
            <input
              value={estoreSecret}
              onChange={(e) => setEstoreSecret(e.target.value)}
              placeholder="Generate a secret"
              className="mt-1 w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-transparent px-3 py-2 text-xs font-mono text-gray-900 dark:text-white"
              autoComplete="off"
            />
          </label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setEstoreSecret(randomSecret())}
          >
            Generate
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void copy('secret', estoreSecret)}>
            {copied === 'secret' ? 'Copied' : 'Copy'}
          </Button>
        </div>
      </div>

      {message && (
        <div className={`rounded-lg px-3 py-2 text-xs ${message.type === 'ok' ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300' : 'bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300'}`}>
          {message.text}
        </div>
      )}

      <div className="flex justify-end">
        <Button type="submit" variant="primary" size="md" isLoading={busy} disabled={busy}>
          {busy ? 'Saving…' : 'Save POS Sync'}
        </Button>
      </div>
    </form>
  );
}
