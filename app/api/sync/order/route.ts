import 'server-only';
import { syncRateLimit } from '@/lib/services/inventory/sync-rate-limit';
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

type Ev = Record<string, unknown>;
type Body = { events?: Ev[] };

function auth(req: NextRequest, secret: string): boolean {
  const got = req.headers.get('x-sync-secret') || '';
  if (!secret || !got) return false;
  const a = Buffer.from(secret); const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}
function str(v: unknown, max = 2000): string { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
function num(v: unknown): number | undefined { const n = Number(v); return Number.isFinite(n) ? n : undefined; }

function mapStatus(e: Ev): string {
  const raw = str(e.status).toLowerCase();
  const deleted = Boolean(e.deleted_at) || raw === 'deleted';
  if (deleted || raw === 'void' || raw === 'cancelled' || raw === 'canceled') return 'cancelled';
  if (raw === 'refunded') return 'refunded';
  return raw || 'completed';
}
function mapPaymentStatus(e: Ev): string {
  const raw = str(e.payment_status).toLowerCase();
  if (raw) return raw;
  const due = num(e.due_amount) || 0;
  const refunded = num(e.refunded_amount) || 0;
  if (refunded > 0) return 'refunded';
  if (due > 0) return 'partial';
  return 'paid';
}

type ItemRow = {
  id?: string; product_id?: string | null; variant_id?: string | null; name?: string | null; sku?: string | null;
  variant_label?: string | null; image_url?: string | null; quantity?: number | null; unit_price?: number | null;
  unit_cost?: number | null; discount?: number | null; tax_amount?: number | null; line_total?: number | null;
  notes?: string | null; modifiers?: unknown;
};

async function handleOrder(e: Ev): Promise<{ ok: boolean; type: string; error?: string }> {
  const type = str(e.type) || 'order_upsert';
  const posSaleId = str(e.pos_sale_id);
  const sid = str(e.store_order_id) || posSaleId;
  if (!sid) return { ok: false, type, error: 'store_order_id/pos_sale_id required' };

  if (type === 'order_delete') {
    const { error } = await supabaseAdmin.from('orders')
      .update({ status: 'cancelled', deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', sid);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }

  const items = Array.isArray(e.items) ? (e.items as ItemRow[]) : [];
  const snapshotItems = items.map((it) => ({
    product_id: it.product_id || null,
    variant_id: it.variant_id || null,
    name: it.name || 'Item',
    sku: it.sku || null,
    variant_label: it.variant_label || null,
    image_url: it.image_url || null,
    quantity: num(it.quantity) || 0,
    unit_price: num(it.unit_price) || 0,
    line_total: num(it.line_total) ?? ((num(it.quantity) || 0) * (num(it.unit_price) || 0)),
  }));

  const status = mapStatus(e);
  const shipping = (e.shipping_address && typeof e.shipping_address === 'object') ? e.shipping_address as Record<string, unknown> : null;
  const billing = (e.billing_address && typeof e.billing_address === 'object') ? e.billing_address as Record<string, unknown> : null;

  const { data: existing } = await supabaseAdmin.from('orders').select('id, order_number').eq('id', sid).maybeSingle();

  let orderNumber = str(e.order_number) || str(e.invoice_number) || `POS-${sid.slice(0, 8)}`;
  if (!existing) {
    const { data: numRow } = await supabaseAdmin.from('orders').select('id').eq('order_number', orderNumber).maybeSingle();
    if (numRow) orderNumber = `${orderNumber}-${sid.slice(0, 6)}`;
  }

  const payload: Record<string, unknown> = {
    order_number: existing ? (existing.order_number || orderNumber) : orderNumber,
    customer_name: str(e.customer_name) || null,
    customer_phone: str(e.customer_phone) || null,
    customer_email: str(e.customer_email) || null,
    items: snapshotItems,
    subtotal: num(e.subtotal) ?? 0,
    total: num(e.total) ?? 0,
    discount_amount: num(e.discount_amount) ?? 0,
    shipping_amount: num(e.shipping_amount) ?? 0,
    discount_code: str(e.discount_code) || null,
    status,
    payment_status: mapPaymentStatus(e),
    fulfillment_status: str(e.fulfillment_status) || 'unfulfilled',
    notes: str(e.notes) || null,
    staff_notes: str(e.staff_notes) || null,
    tracking_number: str(e.tracking_number) || null,
    courier_name: str(e.courier_name) || null,
    tracking_url: str(e.tracking_url) || null,
    delivered_at: str(e.delivered_at) || null,
    cancel_reason: str(e.cancel_reason) || null,
    refund_amount: num(e.refunded_amount) ?? null,
    channel: 'pos',
    pos_sale_id: posSaleId || null,
    pos_invoice_number: str(e.invoice_number) || null,
    stock_deducted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  if (existing) {
    const { error } = await supabaseAdmin.from('orders').update(payload).eq('id', sid);
    if (error) return { ok: false, type, error: error.message };
  } else {
    const { error } = await supabaseAdmin.from('orders').insert({ id: sid, ...payload, created_at: str(e.sold_at) || new Date().toISOString() });
    if (error) return { ok: false, type, error: error.message };
  }

  // Refresh structured order_items + order_addresses (orders.items JSONB remains the snapshot fallback).
  await supabaseAdmin.from('order_items').delete().eq('order_id', sid);
  if (items.length > 0) {
    const { error } = await supabaseAdmin.from('order_items').insert(items.map((it) => ({
      order_id: sid,
      product_id: it.product_id || null,
      variant_id: it.variant_id || null,
      name: it.name || 'Item',
      sku: it.sku || null,
      image_url: it.image_url || null,
      variant_label: it.variant_label || null,
      unit_price: num(it.unit_price) || 0,
      quantity: Math.max(1, Math.round(num(it.quantity) || 1)),
      item_discount: num(it.discount) || 0,
      line_total: num(it.line_total) ?? ((num(it.quantity) || 0) * (num(it.unit_price) || 0)),
    })));
    if (error) return { ok: false, type, error: error.message };
  }
  await supabaseAdmin.from('order_addresses').delete().eq('order_id', sid);
  const addressRows: Array<Record<string, unknown>> = [];
  for (const [kind, addr] of [['shipping', shipping], ['billing', billing]] as const) {
    if (!addr) continue;
    addressRows.push({
      order_id: sid, type: kind,
      name: str(addr.full_name) || str(addr.name) || str(e.customer_name) || null,
      phone: str(addr.phone) || str(e.customer_phone) || null,
      email: str(addr.email) || str(e.customer_email) || null,
      address1: str(addr.address_line1) || str(addr.address1) || str(addr.address) || null,
      address2: str(addr.address_line2) || str(addr.address2) || null,
      city: str(addr.city) || null,
      postal_code: str(addr.postal_code) || null,
      country: str(addr.country) || 'Pakistan',
      latitude: num(addr.latitude) ?? null,
      longitude: num(addr.longitude) ?? null,
      payment_method: str(e.payment_method) || null,
    });
  }
  if (addressRows.length > 0) {
    const { error } = await supabaseAdmin.from('order_addresses').insert(addressRows);
    if (error) return { ok: false, type, error: error.message };
  }
  return { ok: true, type };
}

export async function POST(req: NextRequest) {
  const cfg = await getPosSyncConfig();
  const secret = cfg.estore_secret || process.env.POS_SYNC_SECRET || '';
  if (!secret) return NextResponse.json({ error: 'Sync not configured' }, { status: 503 });
  if (!auth(req, secret)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = syncRateLimit(req, 'order');
  if (limited) return limited;
  let body: Body;
  try { body = (await req.json()) as Body; } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!Array.isArray(body.events)) return NextResponse.json({ error: 'events array required' }, { status: 400 });
  const results = [];
  for (const e of body.events) results.push(await handleOrder(e || {}));
  return NextResponse.json({ ok: results.every((r) => r.ok), results }, { status: results.every((r) => r.ok) ? 200 : 409 });
}
