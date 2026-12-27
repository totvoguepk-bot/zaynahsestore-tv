import 'server-only';
import { syncRateLimit } from '@/lib/services/inventory/sync-rate-limit';
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';
import { revalidateStorefrontEdge, revalidateTagSafe } from '@/lib/revalidate';
import { isR2UploadEnabled, uploadObjectToR2 } from '@/lib/platform/r2';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

type Body = { events?: Array<Record<string, unknown>> };
type Ev = Record<string, unknown>;

function auth(req: NextRequest, secret: string): boolean {
  const got = req.headers.get('x-sync-secret') || '';
  if (!secret || !got) return false;
  const a = Buffer.from(secret); const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

function str(v: unknown, max = 2000): string { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
function num(v: unknown): number | undefined { const n = Number(v); return Number.isFinite(n) ? n : undefined; }
function bool(v: unknown): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return !['0', 'false', ''].includes(v.toLowerCase());
  return Boolean(v);
}
function slugify(v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 80);
}
function tagArray(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.map((x) => str(x, 60)).filter(Boolean);
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); if (Array.isArray(p)) return p.map((x) => str(x, 60)).filter(Boolean); } catch { /* ignore */ }
  }
  return undefined;
}

async function handleEvent(e: Ev): Promise<{ ok: boolean; type: string; error?: string }> {
  const type = str(e.type);
  if (type === 'product_upsert') {
    const sid = str(e.store_product_id) || str(e.pos_product_id);
    if (!sid) return { ok: false, type, error: 'store_product_id required' };
    const payload: Record<string, unknown> = {};
    const name = str(e.name);
    const slug = slugify(str(e.store_slug) || str(e.slug) || name);
    const { data: existing } = await supabaseAdmin.from('products').select('id, slug').eq('id', sid).maybeSingle();
    if (name) payload.name = name;
    if (slug) payload.slug = slug;
    for (const k of ['description', 'short_description', 'sku', 'barcode'] as const) {
      if (e[k] !== undefined) payload[k] = str(e[k]) || null;
    }
    for (const k of ['price', 'compare_price', 'cost'] as const) {
      const n = num(e[k]);
      if (n !== undefined) {
        if (k === 'price' && n <= 0) {
          // Never clobber a priced variable product with 0 from a stale parent row.
          const rawVariants = e.variant_data_json;
          let variantMin = 0;
          try {
            const parsed = typeof rawVariants === 'string' ? JSON.parse(rawVariants) : rawVariants;
            if (Array.isArray(parsed)) {
              const prices = parsed
                .map((v) => num((v as Record<string, unknown>)?.priceOverride ?? (v as Record<string, unknown>)?.price))
                .filter((x): x is number => x !== undefined && x > 0);
              if (prices.length > 0) variantMin = Math.min(...prices);
            }
          } catch { /* ignore malformed legacy JSON */ }
          if (variantMin > 0) payload[k] = variantMin;
          else if (!existing) payload[k] = 0;
          // existing product: keep current price until a positive min/variant price arrives
        } else {
          payload[k] = n;
        }
      }
    }
    const active = bool(e.active ?? e.is_active);
    if (active !== undefined) payload.is_active = active;
    const isService = bool(e.is_service);
    if (isService !== undefined) payload.is_service = isService;
    const isFeatured = bool(e.is_featured);
    if (isFeatured !== undefined) payload.is_featured = isFeatured;
    const enableSwatches = bool(e.enable_swatches);
    if (enableSwatches !== undefined) payload.enable_swatches = enableSwatches;
    const showArchive = bool(e.show_swatches_on_archive);
    if (showArchive !== undefined) payload.show_swatches_on_archive = showArchive;
    const tags = tagArray(e.tags_json ?? e.tags);
    if (tags !== undefined) payload.tags = tags;
    const threshold = num(e.inventory_threshold ?? e.min_stock_alert);
    if (threshold !== undefined) payload.inventory_threshold = Math.round(threshold);

    if (existing) {
      // Never overwrite store-only fields (SEO, flash sale, badges, search, etc.)
      const { error } = await supabaseAdmin.from('products').update(payload).eq('id', sid);
      if (error) return { ok: false, type, error: error.message };
    } else {
      let insertSlug = slug || `product-${sid.slice(0, 8)}`;
      const { data: slugRow } = await supabaseAdmin.from('products').select('id').eq('slug', insertSlug).maybeSingle();
      if (slugRow) insertSlug = `${insertSlug}-${sid.slice(0, 8)}`;
      const { error } = await supabaseAdmin.from('products').insert({
        id: sid, name: name || 'Product', slug: insertSlug, price: 0, is_active: true, ...payload,
      });
      if (error) return { ok: false, type, error: error.message };
    }

    // Categories (mapped store category ids sent by POS); preserve store-only collections.
    const cats = Array.isArray(e.category_ids) ? (e.category_ids as unknown[]).map((x) => str(x)).filter(Boolean) : [];
    const primary = str(e.primary_category_id);
    if (cats.length > 0 || primary) {
      const allCats = [...new Set([...(primary ? [primary] : []), ...cats])];
      if (primary) {
        const { error } = await supabaseAdmin.from('products').update({ category_id: primary }).eq('id', sid);
        if (error) return { ok: false, type, error: error.message };
      }
      const { data: existingCatRows } = await supabaseAdmin.from('categories').select('id').in('id', allCats);
      const validCats = ((existingCatRows || []) as Array<{ id: string }>).map((r) => r.id);
      if (validCats.length > 0) {
        await supabaseAdmin.from('product_categories').delete().eq('product_id', sid);
        const { error } = await supabaseAdmin.from('product_categories').insert(
          validCats.map((category_id) => ({ product_id: sid, category_id }))
        );
        if (error) return { ok: false, type, error: error.message };
      }
    }
    return { ok: true, type };
  }
  if (type === 'product_delete') {
    const sid = str(e.store_product_id) || str(e.pos_product_id);
    if (!sid) return { ok: false, type, error: 'store_product_id required' };
    const { error } = await supabaseAdmin.from('products')
      .update({ deleted_at: new Date().toISOString(), is_active: false })
      .eq('id', sid);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }
  if (type === 'variant_upsert' || type === 'variant_delete') {
    const vid = str(e.store_variant_id) || str(e.variant_id);
    const sid = str(e.store_product_id);
    if (!vid || !sid) return { ok: false, type, error: 'store_product_id/variant_id required' };
    if (type === 'variant_delete') {
      const { error } = await supabaseAdmin.from('product_variants').update({ active: false }).eq('id', vid);
      if (error) return { ok: false, type, error: error.message };
      return { ok: true, type };
    }
    const payload: Record<string, unknown> = {};
    const name = str(e.name);
    for (const k of ['size', 'color', 'color_hex', 'material', 'custom_option', 'custom_value', 'sku', 'image_url'] as const) {
      if (e[k] !== undefined) payload[k] = str(e[k]) || null;
    }
    for (const k of ['price', 'compare_price'] as const) { const n = num(e[k]); if (n !== undefined) payload[k] = n; }
    for (const k of ['sort_order', 'inventory_threshold'] as const) {
      const n = num(e[k] !== undefined ? e[k] : e[k === 'sort_order' ? 'sort_order' : 'inventory_threshold']);
      if (n !== undefined) payload[k] = Math.round(n);
    }
    const active = bool(e.active);
    if (active !== undefined) payload.active = active;
    const showSwatch = bool(e.show_image_swatch);
    if (showSwatch !== undefined) payload.show_image_swatch = Boolean(showSwatch && str(e.image_url));
    const { data: existing } = await supabaseAdmin.from('product_variants').select('id, product_id').eq('id', vid).maybeSingle();
    if (existing && existing.product_id !== sid) {
      return { ok: false, type, error: 'variant_conflict: variant belongs to another product' };
    }
    const { error } = existing
      ? await supabaseAdmin.from('product_variants').update(payload).eq('id', vid)
      : await supabaseAdmin.from('product_variants').insert({ id: vid, product_id: sid, name: name || 'Default', ...payload });
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }
  if (type === 'category_upsert' || type === 'category_delete') {
    const cid = str(e.store_category_id);
    if (!cid) return { ok: false, type, error: 'store_category_id required' };
    if (type === 'category_delete') {
      const { error } = await supabaseAdmin.from('categories')
        .update({ deleted_at: new Date().toISOString(), active: false })
        .eq('id', cid);
      if (error) return { ok: false, type, error: error.message };
      return { ok: true, type };
    }
    const payload: Record<string, unknown> = {};
    const name = str(e.name);
    const slug = slugify(str(e.slug) || name);
    if (name) payload.name = name;
    if (slug) payload.slug = slug;
    for (const k of ['description', 'image_url'] as const) if (e[k] !== undefined) payload[k] = str(e[k]) || null;
    const n = num(e.sort_order); if (n !== undefined) payload.sort_order = Math.round(n);
    const parent = str(e.store_parent_id);
    if (e.store_parent_id !== undefined) payload.parent_id = parent || null;
    const active = bool(e.active); if (active !== undefined) payload.active = active;

    const { data: existing } = await supabaseAdmin.from('categories').select('id, slug').eq('id', cid).maybeSingle();
    if (existing) {
      if (parent && parent === cid) return { ok: false, type, error: 'category_cycle: parent cannot be self' };
      const { error } = await supabaseAdmin.from('categories').update(payload).eq('id', cid);
      if (error) return { ok: false, type, error: error.message };
    } else {
      let insertSlug = slug || `category-${cid.slice(0, 8)}`;
      const { data: row } = await supabaseAdmin.from('categories').select('id').eq('slug', insertSlug).maybeSingle();
      if (row) insertSlug = `${insertSlug}-${cid.slice(0, 8)}`;
      // parent must exist locally and not be self
      if (parent && parent === cid) payload.parent_id = null;
      if (parent) {
        const { data: pRow } = await supabaseAdmin.from('categories').select('id').eq('id', parent).maybeSingle();
        if (!pRow) payload.parent_id = null;
      }
      const { error } = await supabaseAdmin.from('categories').insert({
        id: cid, name: name || 'Category', slug: insertSlug, ...payload,
      });
      if (error) return { ok: false, type, error: error.message };
    }
    return { ok: true, type };
  }
  if (type === 'preset_upsert' || type === 'preset_delete') {
    const pid = str(e.preset_id) || str(e.id);
    if (!pid) return { ok: false, type, error: 'preset_id required' };
    if (type === 'preset_delete') {
      const { error } = await supabaseAdmin.from('variant_presets').update({ deleted_at: new Date().toISOString() }).eq('id', pid);
      return error ? { ok: false, type, error: error.message } : { ok: true, type };
    }
    let attribute = str(e.attribute);
    let values: unknown = Array.isArray(e.values) ? e.values : null;
    if ((!attribute || !values) && Array.isArray(e.options_json)) {
      const opts = e.options_json as Array<Record<string, unknown>>;
      const first = opts[0] || {};
      attribute = attribute || str(first.attribute) || 'custom';
      values = values || first.values || first.options || opts;
    }
    if (!attribute) attribute = 'custom';
    if (!Array.isArray(values)) values = [];
    const { data: existing } = await supabaseAdmin.from('variant_presets').select('id').eq('id', pid).maybeSingle();
    const payload = { id: pid, name: str(e.name) || 'Preset', attribute, values, deleted_at: null };
    const { error } = existing
      ? await supabaseAdmin.from('variant_presets').update({ name: payload.name, attribute, values, deleted_at: null }).eq('id', pid)
      : await supabaseAdmin.from('variant_presets').insert(payload);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }
  if (type === 'image_upsert' || type === 'image_delete') {
    const sid = str(e.store_product_id);
    const url = str(e.image_url, 2000);
    const hash = str(e.image_hash, 128);
    let altMarker = hash ? `pos:${hash}` : '';
    if (!sid || (!url && type === 'image_upsert')) return { ok: false, type, error: 'store_product_id/image_url required' };
    if (type === 'image_delete') {
      if (altMarker) {
        const { error } = await supabaseAdmin.from('product_images').delete().eq('product_id', sid).eq('alt', altMarker);
        if (!error) return { ok: true, type };
      }
      const { error } = await supabaseAdmin.from('product_images').delete().eq('product_id', sid).eq('url', url);
      if (error) return { ok: false, type, error: error.message };
      return { ok: true, type };
    }
    let mime = str(e.mime_type, 100) || 'image/webp';
    let size = num(e.file_size);
    let finalUrl = url;
    if (isR2UploadEnabled()) {
      const dl = await fetch(url, { cache: 'no-store' });
      if (!dl.ok) return { ok: false, type, error: `image fetch failed (${dl.status})` };
      const buf = new Uint8Array(await dl.arrayBuffer());
      const rawMime = (dl.headers.get('content-type') || mime).split(';')[0].trim().toLowerCase();
      mime = rawMime || mime;
      size = buf.byteLength;
      const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : mime === 'image/avif' ? 'avif' : 'webp';
      const keyHash = hash || (await import('crypto')).createHash('sha256').update(buf).digest('hex');
      if (!altMarker) altMarker = `pos:${keyHash}`;
      const r2 = await uploadObjectToR2({
        key: `product-images/pos-${keyHash}.${ext}`,
        body: buf,
        contentType: mime,
        cacheControl: 'public, max-age=31536000, immutable',
      });
      if (!r2.ok) return { ok: false, type, error: `R2 upload failed: ${r2.error || 'unknown'}` };
      finalUrl = r2.url;
    }
    const isPrimary = bool(e.is_primary) ?? false;
    const { data: existing } = await supabaseAdmin.from('product_images').select('id')
      .eq('product_id', sid)
      .eq(altMarker ? 'alt' : 'url', altMarker || finalUrl)
      .maybeSingle();
    if (existing) {
      const { error } = await supabaseAdmin.from('product_images')
        .update({ url: finalUrl, alt: altMarker || null, mime_type: mime, ...(size !== undefined ? { size: Math.round(size) } : {}), ...(isPrimary ? { is_primary: true } : {}) })
        .eq('id', existing.id);
      if (error) return { ok: false, type, error: error.message };
    } else {
      if (isPrimary) await supabaseAdmin.from('product_images').update({ is_primary: false }).eq('product_id', sid);
      const { error } = await supabaseAdmin.from('product_images').insert({
        product_id: sid, url: finalUrl, alt: altMarker || null, mime_type: mime, size: size !== undefined ? Math.round(size) : null, is_primary: isPrimary,
      });
      if (error) return { ok: false, type, error: error.message };
    }
    return { ok: true, type };
  }
  return { ok: false, type, error: 'unknown event type' };
}

export async function POST(req: NextRequest) {
  const cfg = await getPosSyncConfig();
  const secret = cfg.estore_secret || process.env.POS_SYNC_SECRET || '';
  if (!secret) return NextResponse.json({ error: 'Sync not configured' }, { status: 503 });
  if (!auth(req, secret)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = syncRateLimit(req, 'catalog');
  if (limited) return limited;
  let body: Body;
  try { body = (await req.json()) as Body; } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!Array.isArray(body.events)) return NextResponse.json({ error: 'events array required' }, { status: 400 });
  const results = [];
  for (const e of body.events) results.push(await handleEvent((e || {}) as Ev));
  if (results.some((r) => r.ok)) {
    try {
      revalidateTagSafe('products');
      revalidateTagSafe('categories');
      revalidateTagSafe('homepage');
      // Fire-and-forget edge purge so large sync batches never hit request timeout.
      void revalidateStorefrontEdge('products', 'categories', 'homepage').catch(() => {});
    } catch (revalErr) {
      console.error('[sync/catalog] storefront revalidate failed:', revalErr);
    }
  }
  return NextResponse.json({ ok: results.every((r) => r.ok), results });
}
