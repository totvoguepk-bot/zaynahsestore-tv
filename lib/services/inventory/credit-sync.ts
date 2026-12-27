import 'server-only';

import { supabaseAdmin } from '@/lib/supabase/admin';
import { isPosSyncEnabled } from './pos-sync';
import { sendCatalogEvents } from './catalog-sync';

type LooseRow = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/**
 * Mirror an e-store order's credit impact into central POS customer_ledger.
 * charge  -> +total (unpaid/COD order creates receivable)
 * reverse -> -total (paid / refunded / cancelled clears receivable)
 */
export async function syncStoreOrderCreditToPos(orderId: string, action: 'charge' | 'reverse'): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    const { data } = await supabaseAdmin.from('orders')
      .select('id, order_number, customer_id, total, payment_status, status').eq('id', orderId).maybeSingle();
    if (!data) return;
    const row = data as LooseRow;
    const customerId = str(row.customer_id);
    const total = num(row.total);
    if (!customerId || total <= 0) return;
    const amount = action === 'charge' ? total : -total;
    await sendCatalogEvents([{
      type: 'credit_event',
      store_customer_id: customerId,
      store_order_id: orderId,
      amount,
      ledger_type: action === 'charge' ? 'sale' : 'payment',
      payment_mode: str(row.payment_status) === 'paid' ? 'online' : 'credit',
      notes: `${action === 'charge' ? 'Credit sale' : 'Payment/reversal'}: ${str(row.order_number) || orderId}`,
    }], `credit:${orderId}:${action}`);
  } catch (err) {
    console.error('[credit-sync] syncStoreOrderCreditToPos failed:', err);
  }
}
