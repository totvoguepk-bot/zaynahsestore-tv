import 'server-only';

import { createHash } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from './pos-sync-config';
import { isPosSyncEnabled } from './pos-sync';

type LooseRow = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function opUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function queueEvent(ev: Record<string, unknown> & { operation_id: string; type: string }): Promise<void> {
  const existing = await supabaseAdmin.from('pos_sync_outbox').select('attempts').eq('operation_id', ev.operation_id).maybeSingle();
  if (existing.data) {
    await supabaseAdmin.from('pos_sync_outbox').update({ status: 'pending', attempts: Number(existing.data.attempts || 0) + 1, last_error: 'queued retry' }).eq('operation_id', ev.operation_id);
  } else {
    await supabaseAdmin.from('pos_sync_outbox').insert({ event_type: ev.type, operation_id: ev.operation_id, payload: ev, status: 'pending', attempts: 1, last_error: 'queued after sync failure' });
  }
}

/** Push an e-store customer profile (name/phone/email/address only; never password/session) to POS. */
export async function syncStoreCustomerToPos(customerId: string, action: 'upsert' | 'delete' = 'upsert', address?: string | null, addresses?: Array<Record<string, unknown>>): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    let event: Record<string, unknown> & { operation_id: string; type: string };
    if (action === 'delete') {
      event = { type: 'customer_delete', operation_id: opUuid(`customer-delete:${customerId}:${Date.now()}`), store_customer_id: customerId };
    } else {
      const { data } = await supabaseAdmin.from('customers').select('id, name, phone, email').eq('id', customerId).maybeSingle();
      if (!data) return;
      const row = data as LooseRow;
      event = {
        type: 'customer_upsert',
        operation_id: opUuid(`customer:${customerId}:${Date.now()}:${Math.random().toString(36).slice(2)}`),
        store_customer_id: customerId,
        name: str(row.name) || 'Customer',
        phone: str(row.phone),
        email: str(row.email),
        address: str(address),
        addresses: addresses || [],
      };
    }
    const cfg = await getPosSyncConfig();
    if (!cfg.pos_sync_url || !cfg.pos_sync_secret) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let ok = false; let errText = '';
    try {
      const res = await fetch(cfg.pos_sync_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sync-secret': cfg.pos_sync_secret },
        body: JSON.stringify({ action: 'catalog', events: [event] }),
        cache: 'no-store',
        signal: controller.signal,
      });
      if (res.ok) ok = true;
      else errText = (await res.text()).slice(0, 300);
    } catch (err) {
      errText = err instanceof Error ? err.message.slice(0, 300) : 'network error';
    } finally {
      clearTimeout(timer);
    }
    if (!ok) {
      console.error('[customer-sync] POS push failed, queueing:', errText);
      await queueEvent(event);
    }
  } catch (err) {
    console.error('[customer-sync] syncStoreCustomerToPos failed:', err);
  }
}
