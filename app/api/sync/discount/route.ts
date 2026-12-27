import 'server-only';
import { syncRateLimit } from '@/lib/services/inventory/sync-rate-limit';
import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';
import { revalidateStorefrontEdge, revalidateTagSafe } from '@/lib/revalidate';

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
function str(v: unknown, max = 200): string { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
function num(v: unknown): number { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function bool(v: unknown): boolean { return !(v === false || v === 0 || v === '0' || v === 'false'); }

async function handleDiscount(e: Ev): Promise<{ ok: boolean; type: string; error?: string }> {
  const type = str(e.type) || 'discount_upsert';
  const sid = str(e.store_coupon_id);
  if (!sid) return { ok: false, type, error: 'store_coupon_id required' };

  const { data: existing } = await supabaseAdmin.from('coupons').select('id, code').eq('id', sid).maybeSingle();
  if (type === 'discount_delete') {
    if (!existing) return { ok: true, type };
    const { error } = await supabaseAdmin.from('coupons').update({ active: false, updated_at: new Date().toISOString() }).eq('id', sid);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }
  const code = str(e.code, 60).toUpperCase();
  if (!code) return { ok: false, type, error: 'code required' };
  const { data: dup } = await supabaseAdmin.from('coupons').select('id').eq('code', code).maybeSingle();
  if (dup?.id && dup.id !== sid) return { ok: false, type, error: `coupon_code_conflict: ${code} belongs to another coupon` };

  const discountType = str(e.discount_type) === 'fixed' ? 'fixed' : 'percentage';
  const payload = {
    code,
    discount_type: discountType as 'fixed' | 'percentage',
    value: num(e.value),
    min_cart_amount: num(e.min_cart_amount),
    active: bool(e.active),
    updated_at: new Date().toISOString(),
  };
  const { error } = existing
    ? await supabaseAdmin.from('coupons').update(payload).eq('id', sid)
    : await supabaseAdmin.from('coupons').insert({ id: sid, ...payload });
  if (error) return { ok: false, type, error: error.message };
  return { ok: true, type };
}

export async function POST(req: NextRequest) {
  const cfg = await getPosSyncConfig();
  const secret = cfg.estore_secret || process.env.POS_SYNC_SECRET || '';
  if (!secret) return NextResponse.json({ error: 'Sync not configured' }, { status: 503 });
  if (!auth(req, secret)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = syncRateLimit(req, 'discount');
  if (limited) return limited;
  let body: Body;
  try { body = (await req.json()) as Body; } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!Array.isArray(body.events)) return NextResponse.json({ error: 'events array required' }, { status: 400 });
  const results = [];
  for (const e of body.events) results.push(await handleDiscount((e || {}) as Ev));
  if (results.some((r) => r.ok)) {
    try {
      revalidateTagSafe('coupons');
      void revalidateStorefrontEdge('coupons').catch(() => {});
    } catch (revalErr) {
      console.error('[sync/discount] storefront revalidate failed:', revalErr);
    }
  }
  const ok = results.every((r) => r.ok);
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 409 });
}
