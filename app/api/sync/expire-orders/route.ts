import 'server-only';
import { syncRateLimit } from '@/lib/services/inventory/sync-rate-limit';
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { requireAdmin } from '@/lib/auth/requireAdmin';
import { restoreStockOnCancel } from '@/lib/services/inventory/stock-sync';
import type { CartItem } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function hasCronSecret(req: NextRequest): boolean {
  const expected = process.env.REVALIDATE_SECRET || '';
  const got = req.headers.get('x-revalidate-secret') || '';
  if (!expected || !got) return false;
  const a = Buffer.from(expected); const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Phase 5A: auto-cancel unpaid/unconfirmed online orders after TTL and release reserved stock. */
export async function POST(req: NextRequest) {
  const limited = syncRateLimit(req, 'expire-orders', 60);
  if (limited) return limited;
  if (!hasCronSecret(req)) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
  }
  let ttlHours = Number(process.env.ORDER_RESERVATION_TTL_HOURS || 24);
  try {
    const body = (await req.json()) as { ttl_hours?: number };
    if (typeof body?.ttl_hours === 'number' && Number.isFinite(body.ttl_hours)) ttlHours = body.ttl_hours;
  } catch { /* empty body */ }
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) ttlHours = 24;
  const cutoff = new Date(Date.now() - ttlHours * 3600_000).toISOString();

  const { data } = await supabaseAdmin.from('orders')
    .select('id, status, payment_status, items, status_logs')
    .in('status', ['pending', 'placed'])
    .in('payment_status', ['unpaid'])
    .is('deleted_at', null)
    .lt('created_at', cutoff)
    .limit(50);
  const rows = (data || []) as Array<{ id: string; items?: CartItem[] | null; status_logs?: unknown }>;
  let expired = 0;
  const errors: string[] = [];
  for (const o of rows) {
    try {
      const logs = Array.isArray(o.status_logs) ? o.status_logs : [];
      const nextLogs = [...logs, { id: `ttl-${o.id}`, type: 'status_change', message: `Auto-cancelled after ${ttlHours}h reservation TTL`, status: 'cancelled', created_at: new Date().toISOString() }];
      const { error } = await supabaseAdmin.from('orders').update({
        status: 'cancelled', cancel_reason: `Reservation TTL expired (${ttlHours}h)`, status_logs: nextLogs, updated_at: new Date().toISOString(),
      }).eq('id', o.id);
      if (error) throw error;
      if (o.items && o.items.length > 0) {
        try { await restoreStockOnCancel(o.id, o.items); } catch (invErr) { console.error('[expire-orders] stock restore failed:', invErr); }
      }
      try {
        const { syncStoreOrderToPos } = await import('@/lib/services/inventory/order-sync');
        await syncStoreOrderToPos(o.id, 'upsert');
        const { releaseStoreCouponOnPos } = await import('@/lib/services/inventory/coupon-usage-sync');
        await releaseStoreCouponOnPos(o.id);
      } catch (syncErr) { console.error('[expire-orders] POS mirror failed:', syncErr); }
      expired += 1;
    } catch (err) {
      errors.push(`${o.id}: ${err instanceof Error ? err.message : 'failed'}`);
    }
  }
  return NextResponse.json({ ok: errors.length === 0, ttl_hours: ttlHours, expired, errors });
}
