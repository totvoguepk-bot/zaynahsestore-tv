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
function str(v: unknown, max = 300): string { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

async function handleCustomer(e: Ev): Promise<{ ok: boolean; type: string; error?: string }> {
  const type = str(e.type) || 'customer_upsert';
  const sid = str(e.store_customer_id);
  if (!sid) return { ok: false, type, error: 'store_customer_id required' };

  const { data: byId } = await supabaseAdmin.from('customers').select('id').eq('id', sid).maybeSingle();

  if (type === 'customer_delete') {
    if (!byId) return { ok: true, type };
    const { error } = await supabaseAdmin.from('customers').update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', sid);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }

  const name = str(e.name) || 'Customer';
  const phone = str(e.phone, 60) || null;
  const email = str(e.email, 200).toLowerCase() || null;

  if (byId) {
    // Profile fields only — never touch password_hash/reset tokens.
    const { error } = await supabaseAdmin.from('customers').update({ name, phone, email, deleted_at: null, updated_at: new Date().toISOString() }).eq('id', sid);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }

  // Match existing guest/registered customer by phone or email; never overwrite password_hash.
  let matchedId: string | null = null;
  if (phone) {
    const { data: byPhone } = await supabaseAdmin.from('customers').select('id').eq('phone', phone).maybeSingle();
    if (byPhone?.id) matchedId = String(byPhone.id);
  }
  if (!matchedId && email) {
    const { data: byEmail } = await supabaseAdmin.from('customers').select('id').eq('email', email).maybeSingle();
    if (byEmail?.id) matchedId = String(byEmail.id);
  }
  if (matchedId) {
    const { error } = await supabaseAdmin.from('customers').update({ name, updated_at: new Date().toISOString() }).eq('id', matchedId);
    if (error) return { ok: false, type, error: error.message };
    return { ok: true, type };
  }
  const { error } = await supabaseAdmin.from('customers').insert({ id: sid, name, phone, email });
  if (error) return { ok: false, type, error: error.message };
  return { ok: true, type };
}

export async function POST(req: NextRequest) {
  const cfg = await getPosSyncConfig();
  const secret = cfg.estore_secret || process.env.POS_SYNC_SECRET || '';
  if (!secret) return NextResponse.json({ error: 'Sync not configured' }, { status: 503 });
  if (!auth(req, secret)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const limited = syncRateLimit(req, 'customer');
  if (limited) return limited;
  let body: Body;
  try { body = (await req.json()) as Body; } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (!Array.isArray(body.events)) return NextResponse.json({ error: 'events array required' }, { status: 400 });
  const results = [];
  for (const e of body.events) results.push(await handleCustomer((e || {}) as Ev));
  const ok = results.every((r) => r.ok);
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 409 });
}
