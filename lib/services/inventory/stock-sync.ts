'use server';

/**
 * lib/services/inventory/stock-sync.ts
 *
 * SSOT for all inventory adjustments triggered by order lifecycle events.
 *
 * Rules enforced:
 *   D1  — variant stock is mandatory
 *   D15 — atomic writes: calls DB RPCs that run in a single transaction
 *   D13 — snake_case throughout
 *   SSOT1 — this is THE only place that adjusts stock from order events
 *
 * Called from:
 *   • lib/services/orders/mutate.ts  → updateOrderStatus (cancel/refund)
 *   • lib/services/orders/mutate.ts  → updateOrderDetails (item edit)
 *   • lib/services/orders/mutate.ts  → deleteOrder (trash → treat as cancel)
 *
 * NEVER called from the client. NEVER called from a component.
 * Import only in server actions / API routes using supabaseAdmin.
 */

import { supabaseAdmin } from '@/lib/supabase/admin';
import { CartItem } from '@/lib/types';
import { isPosSyncEnabled, syncOrderStockToPos } from './pos-sync';

/** Deduct (or re-deduct) stock for an order — POS central when enabled, else local RPC. */
export async function deductStockOnOrder(
  order_id: string,
  items: CartItem[],
  operationSuffix?: string
): Promise<number> {
  if (!items || items.length === 0) return 0;
  let posRows = 0;
  if (await isPosSyncEnabled()) {
    posRows = await syncOrderStockToPos({ orderId: order_id, action: 'deduct', items, operationSuffix });
  }
  const items_payload = items.map((i) => ({
    product_id: i.product?.id ?? null,
    variant_id: i.selected_variant?.id ?? null,
    quantity: -(i.quantity ?? 1),
  }));
  const { data, error } = await supabaseAdmin.rpc('restore_stock_on_cancel', {
    p_order_id: order_id,
    p_items: items_payload,
  });
  if (error) {
    console.error('[inventory] deductStockOnOrder RPC failed:', error);
    throw error;
  }
  return posRows || ((data as number) ?? 0);
}


/**
 * Restore stock for every item in an order when it is cancelled or refunded.
 * Idempotent if called twice: clamped at 0 so double-restore won't over-inflate.
 *
 * @param order_id  - UUID of the order (for timeline log)
 * @param items     - The order's items array (CartItem[])
 * @returns number of stock lines adjusted, or 0 on no-op / service items only
 */
export async function restoreStockOnCancel(
  order_id: string,
  items: CartItem[]
): Promise<number> {
  if (!items || items.length === 0) return 0;
  let posRows = 0;
  if (await isPosSyncEnabled()) {
    posRows = await syncOrderStockToPos({ orderId: order_id, action: 'restore', items });
  }

  // Convert CartItem[] → JSONB array that the RPC understands
  const items_payload = items.map((i) => ({
    product_id:  i.product?.id ?? null,
    variant_id:  i.selected_variant?.id ?? null,
    quantity:    i.quantity,
  }));

  const { data, error } = await supabaseAdmin.rpc('restore_stock_on_cancel', {
    p_order_id: order_id,
    p_items:    items_payload,
  });

  if (error) {
    console.error('[inventory] restoreStockOnCancel RPC failed:', error);
    throw error; // surface to caller — D15: caller must handle rollback
  }

  return posRows || ((data as number) ?? 0);
}

/**
 * Adjust stock when an admin edits order items (add, remove, change qty).
 * Computes delta per product/variant between old and new items and applies it atomically.
 *
 * @param order_id  - UUID of the order (for timeline log)
 * @param old_items - Items before the edit
 * @param new_items - Items after the edit
 * @returns number of stock lines adjusted
 */
export async function adjustStockOnOrderEdit(
  order_id: string,
  old_items: CartItem[],
  new_items: CartItem[]
): Promise<number> {
  if (!old_items && !new_items) return 0;
  if (await isPosSyncEnabled()) {
    // Net effect = restore old lines + deduct new lines, idempotent per edit fingerprint.
    const fingerprint = JSON.stringify({
      old: (old_items || []).map((i) => [i.product?.id ?? null, i.selected_variant?.id ?? null, i.quantity]),
      next: (new_items || []).map((i) => [i.product?.id ?? null, i.selected_variant?.id ?? null, i.quantity]),
    });
    let count = 0;
    if (old_items?.length) {
      count += await syncOrderStockToPos({
        orderId: order_id,
        action: 'restore',
        items: old_items,
        operationSuffix: `edit-old:${fingerprint}`,
      });
    }
    if (new_items?.length) {
      count += await syncOrderStockToPos({
        orderId: order_id,
        action: 'deduct',
        items: new_items,
        operationSuffix: `edit-new:${fingerprint}`,
      });
    }
    // Continue below to keep the e-store local cache in step with POS.
    void count;
  }

  const mapItems = (items: CartItem[]) =>
    (items || []).map((i) => ({
      product_id: i.product?.id ?? null,
      variant_id: i.selected_variant?.id ?? null,
      quantity:   i.quantity,
    }));

  const { data, error } = await supabaseAdmin.rpc('adjust_stock_on_order_edit', {
    p_order_id:  order_id,
    p_old_items: mapItems(old_items),
    p_new_items: mapItems(new_items),
  });

  if (error) {
    console.error('[inventory] adjustStockOnOrderEdit RPC failed:', error);
    throw error; // surface to caller — D15
  }

  return (data as number) ?? 0;
}

