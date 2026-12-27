import 'server-only';

import { supabaseAdmin } from '@/lib/supabase/admin';
import { isPosSyncEnabled } from './pos-sync';
import { sendCatalogEvents } from './catalog-sync';

type LooseRow = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

async function loadOrderCoupon(orderId: string): Promise<{ couponId: string | null; code: string | null; subtotal: number } | null> {
  const { data } = await supabaseAdmin.from('orders')
    .select('id, coupon_id, discount_code, subtotal').eq('id', orderId).maybeSingle();
  if (!data) return null;
  const row = data as LooseRow;
  const couponId = str(row.coupon_id);
  const code = str(row.discount_code);
  if (!couponId && !code) return null;
  return { couponId, code, subtotal: num(row.subtotal) };
}

/** Consume a coupon usage on central POS when an e-store order is placed with a coupon. */
export async function consumeStoreCouponOnPos(orderId: string): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    const info = await loadOrderCoupon(orderId);
    if (!info) return;
    await sendCatalogEvents([{
      type: 'discount_consume', store_coupon_id: info.couponId, code: info.code,
      store_order_id: orderId, subtotal: info.subtotal, channel: 'online',
    }], `coupon-consume:${orderId}`);
  } catch (err) {
    console.error('[coupon-usage-sync] consume failed:', err);
  }
}

/** Release coupon usage on central POS when an order is cancelled/refunded/deleted. */
export async function releaseStoreCouponOnPos(orderId: string): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    const info = await loadOrderCoupon(orderId);
    if (!info) return;
    await sendCatalogEvents([{
      type: 'discount_release', store_coupon_id: info.couponId, code: info.code,
      store_order_id: orderId, channel: 'online',
    }], `coupon-release:${orderId}:${Date.now()}`);
  } catch (err) {
    console.error('[coupon-usage-sync] release failed:', err);
  }
}
