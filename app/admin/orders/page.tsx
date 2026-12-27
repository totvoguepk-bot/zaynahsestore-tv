import React from 'react';
import OrderLog from '@/components/admin/OrderLog';
import { getOrdersForLog, getFailedOrderAttempts } from '@/lib/services/orders';
import { getSettings } from '@/lib/services/settings';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';

export const revalidate = 0; // Dynamic server rendering

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ timeRange?: string; tab?: string }>;
}) {
  const sp = await searchParams;
  const posSync = await getPosSyncConfig();
  const posConnected = Boolean(posSync.enabled);
  const initialTab = sp?.tab === 'pos' && posConnected ? 'pos' : 'all';
  const [{ orders, totalCount, timeRange }, settings, failedAttempts] = await Promise.all([
    getOrdersForLog({ timeRange: sp?.timeRange, limit: 50, tab: initialTab }),
    getSettings(),
    getFailedOrderAttempts(),
  ]);

  return (
    <React.Suspense fallback={null}>
      <OrderLog
        initialOrders={orders}
        initialTotalRows={totalCount}
        initialDateFilter={timeRange}
        initialTab={initialTab}
        posConnected={posConnected}
        settings={settings}
        initialFailedAttempts={failedAttempts}
      />
    </React.Suspense>
  );
}
