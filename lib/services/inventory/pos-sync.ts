import 'server-only';

import { createHash } from 'crypto';
import type { CartItem } from '@/lib/types';
import { getPosSyncConfig } from './pos-sync-config';

/**
 * Server-only POS central inventory sync client.
 * Configuration comes from the admin Settings panel (pos_sync_config table) or env fallback.
 * Disabled by default so e-store can deploy independently and keep existing stock behavior.
 */

export type PosStockAction = 'deduct' | 'restore';

type PosItemInput = {
  store_product_id: string;
  store_variant_id: string | null;
  quantity: number;
};

type LooseItem = CartItem & {
  product_id?: string | null;
  variant_id?: string | null;
  product?: { id?: string | null; is_service?: boolean | null } | null;
  selected_variant?: { id?: string | null } | null;
};

export async function isPosSyncEnabled(): Promise<boolean> {
  const cfg = await getPosSyncConfig();
  if (cfg.source === 'db') {
    return Boolean(cfg.enabled && cfg.pos_sync_url && cfg.pos_sync_secret);
  }
  return (
    cfg.enabled &&
    Boolean(process.env.POS_SUPABASE_URL) &&
    Boolean(process.env.POS_SERVICE_ROLE_KEY)
  );
}

function deterministicUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function mapItems(items: CartItem[]): PosItemInput[] {
  const out: PosItemInput[] = [];
  for (const raw of items || []) {
    const i = raw as LooseItem;
    if (i.product?.is_service) continue;
    const productId = i.product?.id ?? i.product_id ?? null;
    const variantId = i.selected_variant?.id ?? i.variant_id ?? null;
    const quantity = Number(i.quantity ?? 0);
    if (!productId || !Number.isFinite(quantity) || quantity <= 0) continue;
    out.push({
      store_product_id: String(productId),
      store_variant_id: variantId ? String(variantId) : null,
      quantity,
    });
  }
  return out;
}

export async function syncOrderStockToPos(params: {
  orderId: string;
  action: PosStockAction;
  items: CartItem[];
  /** Optional discriminator for edit deltas so retries stay idempotent per edit. */
  operationSuffix?: string;
}): Promise<number> {
  const cfg = await getPosSyncConfig();
  const enabled = await isPosSyncEnabled();
  if (!enabled) return 0;

  const itemsPayload = mapItems(params.items);
  if (itemsPayload.length === 0) return 0;

  const operationId = deterministicUuid(
    `${params.orderId}:${params.action}:${params.operationSuffix ?? 'v1'}`
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    let url: string;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;

    if (cfg.pos_sync_url && cfg.pos_sync_secret) {
      // Edge Function `store-sync` mode (settings pairing; no POS service key on store).
      url = cfg.pos_sync_url;
      headers = {
        'Content-Type': 'application/json',
        'x-sync-secret': cfg.pos_sync_secret,
      };
      body = {
        order_id: params.orderId,
        action: params.action,
        items: itemsPayload,
        operation_id: operationId,
      };
    } else {
      // Legacy env fallback: direct POS RPC with service_role key (server-only).
      url = `${process.env.POS_SUPABASE_URL!.replace(/\/$/, '')}/rest/v1/rpc/online_order_stock_event`;
      headers = {
        apikey: process.env.POS_SERVICE_ROLE_KEY!,
        Authorization: `Bearer ${process.env.POS_SERVICE_ROLE_KEY!}`,
        'Content-Type': 'application/json',
      };
      body = {
        p_order_id: params.orderId,
        p_action: params.action,
        p_items: itemsPayload,
        p_operation_id: operationId,
      };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`POS stock sync failed (${res.status}): ${text.slice(0, 300)}`);
    }
    let rows = itemsPayload.length;
    try {
      const parsed = JSON.parse(text) as { rows?: number };
      if (typeof parsed?.rows === 'number') rows = parsed.rows;
    } catch {
      /* non-JSON response is still a success */
    }
    return rows;
  } finally {
    clearTimeout(timer);
  }
}

export async function syncStockSetToPos(params: {
  productId: string;
  variantId: string | null;
  stock: number;
}): Promise<void> {
  const cfg = await getPosSyncConfig();
  if (!(await isPosSyncEnabled())) return;
  if (!Number.isFinite(params.stock) || params.stock < 0) return;
  const operationId = createHash('sha256')
    .update(`set:${params.productId}:${params.variantId ?? ''}:${params.stock}:${Date.now()}:${Math.random()}`)
    .digest('hex');
  const opUuid = `${operationId.slice(0, 8)}-${operationId.slice(8, 12)}-4${operationId.slice(13, 16)}-a${operationId.slice(17, 20)}-${operationId.slice(20, 32)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    let url: string;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;
    if (cfg.pos_sync_url && cfg.pos_sync_secret) {
      url = cfg.pos_sync_url;
      headers = { 'Content-Type': 'application/json', 'x-sync-secret': cfg.pos_sync_secret };
      body = {
        action: 'set',
        store_product_id: params.productId,
        store_variant_id: params.variantId,
        stock: params.stock,
        operation_id: opUuid,
      };
    } else {
      url = `${process.env.POS_SUPABASE_URL!.replace(/\/$/, '')}/rest/v1/rpc/store_variant_stock_set`;
      headers = {
        apikey: process.env.POS_SERVICE_ROLE_KEY!,
        Authorization: `Bearer ${process.env.POS_SERVICE_ROLE_KEY!}`,
        'Content-Type': 'application/json',
      };
      body = {
        p_store_product_id: params.productId,
        p_store_variant_id: params.variantId,
        p_stock: params.stock,
        p_operation_id: opUuid,
      };
    }
    const res = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(body), cache: 'no-store', signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      console.error('[pos-sync] stock set sync failed:', res.status, text.slice(0, 200));
    }
  } catch (err) {
    console.error('[pos-sync] stock set sync threw:', err);
  } finally {
    clearTimeout(timer);
  }
}
