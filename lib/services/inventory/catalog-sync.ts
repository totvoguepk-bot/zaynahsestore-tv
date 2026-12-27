import 'server-only';

import { createHash } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from './pos-sync-config';
import { isPosSyncEnabled } from './pos-sync';

export type CatalogEvent = Record<string, unknown> & { type: string; operation_id?: string };
type LooseRow = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const numOrNull = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function opUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function uuidFromKey(eventType: string, key: string): string {
  return opUuid(`${eventType}:${key}`);
}

async function queueOutbox(events: CatalogEvent[]): Promise<void> {
  for (const ev of events) {
    if (!ev.operation_id) continue;
    const existing = await supabaseAdmin
      .from('pos_sync_outbox')
      .select('attempts')
      .eq('operation_id', ev.operation_id)
      .maybeSingle();
    if (existing.data) {
      await supabaseAdmin
        .from('pos_sync_outbox')
        .update({ attempts: Number(existing.data.attempts || 0) + 1, status: 'pending', last_error: 'queued retry' })
        .eq('operation_id', ev.operation_id);
    } else {
      await supabaseAdmin.from('pos_sync_outbox').insert({
        event_type: ev.type,
        operation_id: ev.operation_id,
        payload: ev,
        status: 'pending',
        attempts: 1,
        last_error: 'queued after sync failure',
      });
    }
  }
}

async function postEvents(cfg: Awaited<ReturnType<typeof getPosSyncConfig>>, events: CatalogEvent[]): Promise<{ ok: boolean; error?: string }> {
  if (!cfg.pos_sync_url || !cfg.pos_sync_secret) return { ok: false, error: 'POS sync not configured' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  try {
    const res = await fetch(cfg.pos_sync_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sync-secret': cfg.pos_sync_secret },
      body: JSON.stringify({ action: 'catalog', events }),
      cache: 'no-store',
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: text.slice(0, 300) };
    try {
      const parsed = JSON.parse(text) as { ok?: boolean; results?: Array<{ ok?: boolean; error?: string }> };
      if (parsed.ok === false) {
        const firstErr = (parsed.results || []).find((r) => !r?.ok)?.error;
        return { ok: false, error: firstErr || 'POS rejected catalog event' };
      }
    } catch { /* non-JSON success is still ok */ }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message.slice(0, 300) : 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

/** Send catalog events to POS (best effort; failures go to pos_sync_outbox for retry). */
export async function sendCatalogEvents(events: CatalogEvent[], seed: string): Promise<void> {
  if (events.length === 0) return;
  try {
    if (!(await isPosSyncEnabled())) return;
    const stamp = `${seed}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const prepared: CatalogEvent[] = events.map((ev, idx) => ({
      ...ev,
      operation_id: ev.operation_id || opUuid(`${stamp}:${idx}:${ev.type}`),
    }));
    const cfg = await getPosSyncConfig();
    const result = await postEvents(cfg, prepared);
    if (!result.ok) {
      console.error('[catalog-sync] POS push failed, queueing:', result.error);
      await queueOutbox(prepared);
    }
  } catch (err) {
    console.error('[catalog-sync] unexpected failure:', err);
  }
}

/** Retry pending e-store -> POS catalog events. */
export async function flushPosCatalogOutbox(limit = 50): Promise<{ ok: boolean; processed: number; failed: number }> {
  const cfg = await getPosSyncConfig();
  if (!(await isPosSyncEnabled())) return { ok: true, processed: 0, failed: 0 };
  const { data } = await supabaseAdmin
    .from('pos_sync_outbox')
    .select('id, event_type, operation_id, payload, attempts')
    .eq('status', 'pending')
    .neq('event_type', 'order_mirror')
    .order('created_at', { ascending: true })
    .limit(limit);
  const rows = (data || []) as LooseRow[];
  if (rows.length === 0) return { ok: true, processed: 0, failed: 0 };
  const events: CatalogEvent[] = rows.map((r) => ({
    ...((r.payload as LooseRow) || {}),
    type: str(r.event_type) || str((r.payload as LooseRow)?.type) || 'product_upsert',
    operation_id: str(r.operation_id) || undefined,
  }));
  const result = await postEvents(cfg, events);
  if (result.ok) {
    await supabaseAdmin.from('pos_sync_outbox')
      .update({ status: 'sent', processed_at: new Date().toISOString(), last_error: null })
      .in('id', rows.map((r) => str(r.id)).filter((x): x is string => Boolean(x)));
    return { ok: true, processed: rows.length, failed: 0 };
  }
  for (const r of rows) {
    const attempts = Number(r.attempts || 0) + 1;
    await supabaseAdmin.from('pos_sync_outbox').update({
      attempts,
      last_error: result.error || 'push failed',
      status: attempts >= 10 ? 'failed' : 'pending',
    }).eq('id', str(r.id));
  }
  return { ok: false, processed: 0, failed: rows.length };
}

function productPayload(prod: LooseRow): Record<string, unknown> {
  return {
    store_product_id: str(prod.id),
    name: prod.name,
    sku: prod.sku,
    barcode: prod.barcode,
    retail_price: numOrNull(prod.price),
    compare_price: numOrNull(prod.compare_price),
    cost_price: numOrNull(prod.cost),
    description: prod.description,
    short_description: prod.short_description,
    store_slug: prod.slug,
    tags_json: Array.isArray(prod.tags) ? prod.tags : [],
    active: prod.is_active === false ? 0 : 1,
    is_service: prod.is_service ? 1 : 0,
    is_featured: Boolean(prod.is_featured),
    enable_swatches: Boolean(prod.enable_swatches),
    show_swatches_on_archive: Boolean(prod.show_swatches_on_archive),
    min_stock_alert: numOrNull(prod.inventory_threshold) ?? 5,
    image_hash: prod.image_hash ?? null,
    store_category_id: str(prod.category_id),
  };
}

function variantPayload(v: LooseRow, productId: string): Record<string, unknown> {
  const vid = str(v.id);
  return {
    store_product_id: productId,
    store_variant_id: vid,
    variant_id: vid,
    name: v.name || 'Default',
    sku: v.sku,
    retail_price: numOrNull(v.price),
    compare_price: numOrNull(v.compare_price),
    color: v.color,
    color_hex: v.color_hex,
    size: v.size,
    material: v.material,
    custom_option: v.custom_option,
    custom_value: v.custom_value,
    sort_order: numOrNull(v.sort_order) ?? 0,
    image_url: v.image_url,
    show_image_swatch: Boolean(v.show_image_swatch),
    inventory_threshold: numOrNull(v.inventory_threshold) ?? 0,
    active: v.active === false ? 0 : 1,
  };
}

/** Push an e-store product (full shared fields + its variants) to POS. */
export async function syncStoreProductToPos(productId: string, action: 'upsert' | 'delete' = 'upsert'): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    if (action === 'delete') {
      const event: CatalogEvent = { type: 'product_delete', operation_id: uuidFromKey('product_delete', productId), store_product_id: productId };
      await sendCatalogEvents([event], `product-delete:${productId}`);
      return;
    }
    const { data: prod } = await supabaseAdmin.from('products').select('*').eq('id', productId).maybeSingle();
    if (!prod) return;
    const row = prod as LooseRow;
    const { data: variants } = await supabaseAdmin.from('product_variants').select('*').eq('product_id', productId);
    const { data: pcs } = await supabaseAdmin.from('product_categories').select('category_id').eq('product_id', productId);
    const { data: imgs } = await supabaseAdmin.from('product_images').select('url, is_primary, sort_order, mime_type, size').eq('product_id', productId).order('sort_order', { ascending: true });
    const payload = productPayload(row);
    const positiveVariantPrices = ((variants || []) as LooseRow[])
      .filter((v) => v.active !== false)
      .map((v) => numOrNull(v.price))
      .filter((n): n is number => n !== null && n > 0);
    if ((numOrNull(payload.retail_price) ?? 0) <= 0 && positiveVariantPrices.length > 0) {
      payload.retail_price = Math.min(...positiveVariantPrices);
    }
    const positiveVariantCompare = ((variants || []) as LooseRow[])
      .filter((v) => v.active !== false)
      .map((v) => numOrNull(v.compare_price))
      .filter((n): n is number => n !== null && n > 0);
    if ((numOrNull(payload.compare_price) ?? 0) <= 0 && positiveVariantCompare.length > 0) {
      payload.compare_price = Math.min(...positiveVariantCompare);
    }
    const catIds = ((pcs || []) as Array<{ category_id?: string }>).map((r) => str(r.category_id)).filter((x): x is string => Boolean(x));
    if (catIds.length > 0) payload.category_ids = catIds;
    const events: CatalogEvent[] = [{ type: 'product_upsert', ...payload }];
    for (const v of ((variants || []) as LooseRow[])) {
      const vid = str(v.id);
      if (!vid) continue;
      events.push(v.active === false
        ? { type: 'variant_delete', store_product_id: productId, store_variant_id: vid, variant_id: vid }
        : { type: 'variant_upsert', ...variantPayload(v, productId) });
    }
    for (const img of ((imgs || []) as LooseRow[])) {
      const imageUrl = str(img.url);
      if (!imageUrl) continue;
      events.push({
        type: 'image_register',
        store_product_id: productId,
        image_url: imageUrl,
        is_primary: Boolean(img.is_primary),
        mime_type: str(img.mime_type) || undefined,
        file_size: numOrNull(img.size) ?? undefined,
      });
    }
    await sendCatalogEvents(events, `product:${productId}`);
  } catch (err) {
    console.error('[catalog-sync] syncStoreProductToPos failed:', err);
  }
}

export async function syncStoreVariantToPos(variantId: string, action: 'upsert' | 'delete' = 'upsert'): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    const { data: v } = await supabaseAdmin.from('product_variants').select('*').eq('id', variantId).maybeSingle();
    if (!v) return;
    const row = v as LooseRow;
    const productId = str(row.product_id);
    if (!productId) return;
    const event: CatalogEvent = action === 'delete'
      ? { type: 'variant_delete', store_product_id: productId, store_variant_id: variantId, variant_id: variantId }
      : { type: 'variant_upsert', ...variantPayload(row, productId) };
    await sendCatalogEvents([event], `variant:${variantId}`);
  } catch (err) {
    console.error('[catalog-sync] syncStoreVariantToPos failed:', err);
  }
}

export async function syncStoreCategoryToPos(categoryId: string, action: 'upsert' | 'delete' = 'upsert'): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    if (action === 'delete') {
      await sendCatalogEvents([{ type: 'category_delete', store_category_id: categoryId }], `category-delete:${categoryId}`);
      return;
    }
    const { data: c } = await supabaseAdmin.from('categories').select('*').eq('id', categoryId).maybeSingle();
    if (!c) return;
    const row = c as LooseRow;
    const event: CatalogEvent = {
      type: 'category_upsert',
      store_category_id: categoryId,
      name: row.name,
      slug: row.slug,
      description: row.description,
      image_url: row.image_url,
      sort_order: numOrNull(row.sort_order) ?? 0,
      active: row.active === false || row.deleted_at ? 0 : 1,
      store_parent_id: str(row.parent_id),
    };
    await sendCatalogEvents([event], `category:${categoryId}`);
  } catch (err) {
    console.error('[catalog-sync] syncStoreCategoryToPos failed:', err);
  }
}

export async function syncStorePresetToPos(presetId: string, action: 'upsert' | 'delete' = 'upsert'): Promise<void> {
  try {
    if (!(await isPosSyncEnabled())) return;
    if (action === 'delete') {
      await sendCatalogEvents([{ type: 'preset_delete', preset_id: presetId }], `preset-delete:${presetId}`);
      return;
    }
    const { data: p } = await supabaseAdmin.from('variant_presets').select('*').eq('id', presetId).maybeSingle();
    if (!p) return;
    const row = p as LooseRow;
    const event: CatalogEvent = {
      type: 'preset_upsert',
      preset_id: presetId,
      name: row.name,
      attribute: row.attribute,
      values: Array.isArray(row.values) ? row.values : [],
    };
    await sendCatalogEvents([event], `preset:${presetId}`);
  } catch (err) {
    console.error('[catalog-sync] syncStorePresetToPos failed:', err);
  }
}
