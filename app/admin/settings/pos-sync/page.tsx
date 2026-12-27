import React from 'react';
import PosSyncConfigCard from '@/components/admin/settings/PosSyncConfigCard';
import PosSyncHealthCard from '@/components/admin/settings/PosSyncHealthCard';
import { SettingsTabBar } from '@/components/admin/settings-form/SettingsTabBar';
import { getPosSyncConfig } from '@/lib/services/inventory/pos-sync-config';

export const revalidate = 0;

export default async function PosSyncSettingsPage() {
  const posSync = await getPosSyncConfig();
  const siteBase = (process.env.NEXT_PUBLIC_SITE_URL || '').replace(/\/$/, '');
  const storeSyncUrl = siteBase ? `${siteBase}/api/sync/pos-stock` : '';

  return (
    <div className="space-y-6">
      <SettingsTabBar activeTab="pos-sync" />
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl font-bold text-gray-900 dark:text-white">POS Inventory Sync</h1>
        <p className="text-xs text-gray-500 dark:text-gray-400 font-semibold">Pair with POS, health &amp; replay</p>
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <PosSyncConfigCard
          initial={{
            pos_sync_url: posSync.pos_sync_url,
            pos_sync_secret: posSync.pos_sync_secret,
            estore_secret: posSync.estore_secret,
            enabled: posSync.enabled,
          }}
          storeSyncUrl={storeSyncUrl}
        />
        <PosSyncHealthCard />
      </div>
    </div>
  );
}
