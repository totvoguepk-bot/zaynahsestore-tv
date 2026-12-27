import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/requireAdmin';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(req: NextRequest) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const cfg = await getPosSyncConfig();
  const countBy = async (status: string) => {
    const { count } = await supabaseAdmin.from('pos_sync_outbox').select('id', { count: 'exact', head: true }).eq('status', status);
    return count || 0;
  };
  const [pending, failed, sent] = await Promise.all([countBy('pending'), countBy('failed'), countBy('sent')]);
  const { data: lastFailed } = await supabaseAdmin.from('pos_sync_outbox')
    .select('id, event_type, operation_id, attempts, last_error, created_at')
    .eq('status', 'failed').order('created_at', { ascending: false }).limit(10);
  return NextResponse.json({
    ok: true,
    pairing: { enabled: cfg.enabled, source: cfg.source, updated_at: cfg.updated_at },
    outbox: { pending, failed, sent },
    failed_events: lastFailed || [],
  });
}

export async function POST(req: NextRequest) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { data } = await supabaseAdmin.from('pos_sync_outbox')
    .update({ status: 'pending', attempts: 0, last_error: null }).eq('status', 'failed').select('id');
  return NextResponse.json({ ok: true, replayed: (data || []).length });
}
