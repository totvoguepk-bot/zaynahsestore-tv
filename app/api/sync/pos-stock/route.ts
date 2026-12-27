import 'server-only';

import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';
import { revalidateProduct, revalidateTagSafe, revalidateStorefrontEdge } from '@/lib/revalidate';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

type StockUpdate = {
  store_product_id: string;
  store_variant_id?: string | null;
  stock: number;
};

function authorized(req: NextRequest, expected: string): boolean {
  const got = req.headers.get('x-sync-secret');
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Server-to-server endpoint for POS -> e-store stock cache updates.
 * Absolute stock values make retries idempotent. Disabled unless POS_SYNC_SECRET is set.
 */
export async function POST(req: NextRequest) {
  const cfg = await getPosSyncConfig();
  const expectedSecret = cfg.estore_secret || process.env.POS_SYNC_SECRET || '';
  if (!expectedSecret) {
    return NextResponse.json({ error: 'Sync not configured' }, { status: 503 });
  }
  if (!authorized(req, expectedSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { updates?: unknown };
  try {
    body = (await req.json()) as { updates?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!Array.isArray(body.updates)) {
    return NextResponse.json({ error: 'updates array required' }, { status: 400 });
  }

  const updates = (body.updates as StockUpdate[]).filter(
    (u) =>
      u &&
      typeof u.store_product_id === 'string' &&
      typeof u.stock === 'number' &&
      Number.isFinite(u.stock) &&
      u.stock >= 0
  );

  let applied = 0;
  const touchedProducts = new Set<string>();

  for (const u of updates) {
    const stock = Math.floor(u.stock);
    if (u.store_variant_id) {
      const { error } = await supabaseAdmin
        .from('product_variants')
        .update({ stock })
        .eq('id', u.store_variant_id)
        .eq('product_id', u.store_product_id);
      if (error) {
        console.error('[sync/pos-stock] variant update failed:', error.message);
        continue;
      }
    } else {
      const { error } = await supabaseAdmin
        .from('products')
        .update({ stock })
        .eq('id', u.store_product_id);
      if (error) {
        console.error('[sync/pos-stock] product update failed:', error.message);
        continue;
      }
      applied++;
      continue;
    }
    touchedProducts.add(u.store_product_id);
    applied++;
  }

  // Recompute product-level stock cache as sum of variant stocks for variable products.
  const touchedSlugs: string[] = [];
  for (const productId of touchedProducts) {
    const { data: variants, error } = await supabaseAdmin
      .from('product_variants')
      .select('stock')
      .eq('product_id', productId);
    if (error || !variants) continue;
    const total = variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);
    const { data: prod } = await supabaseAdmin.from('products').update({ stock: total }).eq('id', productId).select('slug').maybeSingle();
    if (prod?.slug) touchedSlugs.push(String(prod.slug));
  }

  // Storefront cache invalidation so variant availability/stock reflects immediately.
  try {
    revalidateTagSafe('products');
    if (touchedSlugs.length > 0) {
      await Promise.all(touchedSlugs.map((slug) => revalidateProduct(slug, 'UPDATED')));
    } else {
      await revalidateStorefrontEdge('products');
    }
  } catch (revalErr) {
    console.error('[sync/pos-stock] revalidate failed:', revalErr);
  }

  return NextResponse.json({ ok: true, applied });
}
