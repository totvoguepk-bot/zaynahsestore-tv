import 'server-only';

import { createHash } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from './pos-sync-config';
import { isPosSyncEnabled } from './pos-sync';

type LooseRow = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function opUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function mapAddress(a: LooseRow | undefined): Record<string, unknown> | null {
  if (!a) return null;
  return {
    full_name: str(a.name), phone: str(a.phone), email: str(a.email),
    address_line1: str(a.address1), address_line2: str(a.address2), city: str(a.city),
    postal_code: str(a.postal_code), country: str(a.country) || 'Pakistan',
    latitude: a.latitude ?? null, longitude: a.longitude ?? null,
  };
}

async function buildPayload(orderId: string): Promise<Record<string, unknown> | null> {
  const { data: order } = await supabaseAdmin.from('orders').select('*').eq('id', orderId).maybeSingle();
  if (!order) return null;
  const o = order as LooseRow;
  const { data: itemRows } = await supabaseAdmin.from('order_items').select('*').eq('order_id', orderId).order('created_at', { ascending: true });
  const { data: addrRows } = await supabaseAdmin.from('order_addresses').select('*').eq('order_id', orderId);
  const items = ((itemRows || []) as LooseRow[]).map((it) => ({
    product_id: str(it.product_id),
    variant_id: str(it.variant_id),
    name: str(it.name) || 'Item',
    sku: str(it.sku),
    variant_label: str(it.variant_label),
    image_url: str(it.image_url),
    quantity: num(it.quantity) || 1,
    unit_price: num(it.unit_price),
    discount: num(it.item_discount),
    line_total: num(it.line_total),
  }));
  // Fallback to orders.items JSONB snapshot when structured rows are absent.
  const sourceItems = items.length > 0 ? items : (Array.isArray(o.items) ? (o.items as LooseRow[]).map((it) => ({
    product_id: str(it.product_id) || str((it.product as LooseRow | undefined)?.id),
    variant_id: str(it.variant_id) || str((it.selected_variant as LooseRow | undefined)?.id),
    name: str(it.name) || str((it.product as LooseRow | undefined)?.name) || 'Item',
    sku: str(it.sku),
    variant_label: str(it.variant_label),
    image_url: str(it.image_url) || str((it.product as LooseRow | undefined)?.image_url),
    quantity: num(it.quantity) || 1,
    unit_price: num(it.unit_price) || num(it.price),
    discount: num(it.discount),
    line_total: num(it.line_total) || (num(it.unit_price) || num(it.price)) * (num(it.quantity) || 1),
  })) : []);

  const addrs = (addrRows || []) as LooseRow[];
  const shipping = mapAddress(addrs.find((a) => str(a.type) === 'shipping') || addrs[0]);
  const billing = mapAddress(addrs.find((a) => str(a.type) === 'billing'));

  return {
    store_order_id: orderId,
    order_number: str(o.order_number),
    invoice_number: str(o.order_number),
    channel: 'online',
    status: str(o.status) || 'pending',
    fulfillment_status: str(o.fulfillment_status) || 'unfulfilled',
    payment_status: str(o.payment_status) || 'unpaid',
    payment_method: str(addrs[0]?.payment_method) || null,
    customer_id: str(o.customer_id),
    customer_name: str(o.customer_name),
    customer_phone: str(o.customer_phone),
    customer_email: str(o.customer_email),
    subtotal: num(o.subtotal),
    discount_amount: num(o.discount_amount),
    coupon_discount: num(o.coupon_discount_amount),
    volume_discount: num(o.volume_discount_amount),
    discount_code: str(o.discount_code),
    shipping_amount: num(o.shipping_amount),
    tax_amount: 0,
    extra_charges: 0,
    total: num(o.total),
    paid_amount: (str(o.payment_status) === 'paid') ? num(o.total) : 0,
    tendered_amount: (str(o.payment_status) === 'paid') ? num(o.total) : 0,
    due_amount: (str(o.payment_status) === 'paid' || str(o.payment_status) === 'refunded') ? 0 : num(o.total),
    refunded_amount: num(o.refund_amount),
    notes: str(o.notes),
    staff_notes: str(o.staff_notes),
    courier_name: str(o.courier_name),
    tracking_number: str(o.tracking_number),
    tracking_url: str(o.tracking_url),
    delivered_at: str(o.delivered_at),
    cancel_reason: str(o.cancel_reason),
    shipping_address: shipping,
    billing_address: billing,
    sold_at: str(o.created_at),
    updated_at: str(o.updated_at),
    items: sourceItems,
  };
}

async function postOrder(order: Record<string, unknown>, operationId: string, actionEvent: 'upsert' | 'delete'): Promise<{ ok: boolean; error?: string }> {
  const cfg = await getPosSyncConfig();
  if (!cfg.pos_sync_url || !cfg.pos_sync_secret) return { ok: false, error: 'POS sync not configured' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(cfg.pos_sync_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sync-secret': cfg.pos_sync_secret },
      body: JSON.stringify({ action: 'order_mirror', operation_id: operationId, action_event: actionEvent, order }),
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: text.slice(0, 300) };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message.slice(0, 300) : 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

async function queueOrder(order: Record<string, unknown>, operationId: string, actionEvent: 'upsert' | 'delete', errorText: string): Promise<void> {
  const existing = await supabaseAdmin.from('pos_sync_outbox').select('attempts').eq('operation_id', operationId).maybeSingle();
  if (existing.data) {
    await supabaseAdmin.from('pos_sync_outbox').update({
      attempts: Number(existing.data.attempts || 0) + 1, status: 'pending', last_error: errorText,
    }).eq('operation_id', operationId);
  } else {
    await supabaseAdmin.from('pos_sync_outbox').insert({
      event_type: 'order_mirror', operation_id: operationId, payload: { order, action_event: actionEvent },
      status: 'pending', attempts: 1, last_error: errorText,
    });
  }
}

/** Mirror an e-store order into POS (channel='online'; POS stock ledger is not touched here). */
export async function syncStoreOrderToPos(orderId: string, action: 'upsert' | 'delete' = 'upsert'): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    const operationId = opUuid(`order:${orderId}:${action}:${Date.now()}:${Math.random().toString(36).slice(2)}`);
    const order = action === 'delete'
      ? { store_order_id: orderId, action: 'delete' }
      : await buildPayload(orderId);
    if (!order) return;
    const result = await postOrder(order, operationId, action);
    if (!result.ok) {
      console.error('[order-sync] POS mirror failed, queueing:', result.error);
      await queueOrder(order, operationId, action, result.error || 'push failed');
    }
  } catch (err) {
    console.error('[order-sync] syncStoreOrderToPos failed:', err);
  }
}

export async function flushPosOrderOutbox(limit = 50): Promise<{ ok: boolean; processed: number; failed: number }> {
  if (!(await isPosSyncEnabled())) return { ok: true, processed: 0, failed: 0 };
  const { data } = await supabaseAdmin.from('pos_sync_outbox')
    .select('id, operation_id, payload, attempts')
    .eq('status', 'pending').eq('event_type', 'order_mirror')
    .order('created_at', { ascending: true }).limit(limit);
  const rows = (data || []) as LooseRow[];
  if (rows.length === 0) return { ok: true, processed: 0, failed: 0 };
  let processed = 0; let failed = 0;
  for (const r of rows) {
    const payload = (r.payload as LooseRow) || {};
    const order = (payload.order as Record<string, unknown>) || {};
    const actionEvent = (str(payload.action_event) === 'delete' ? 'delete' : 'upsert');
    const opId = str(r.operation_id) || opUuid(`order-retry:${String(r.id)}`);
    const res = await postOrder(order, opId, actionEvent);
    if (res.ok) {
      await supabaseAdmin.from('pos_sync_outbox').update({ status: 'sent', processed_at: new Date().toISOString(), last_error: null }).eq('id', str(r.id));
      processed += 1;
    } else {
      const attempts = Number(r.attempts || 0) + 1;
      await supabaseAdmin.from('pos_sync_outbox').update({ attempts, last_error: res.error || 'push failed', status: attempts >= 10 ? 'failed' : 'pending' }).eq('id', str(r.id));
      failed += 1;
    }
  }
  return { ok: failed === 0, processed, failed };
}
