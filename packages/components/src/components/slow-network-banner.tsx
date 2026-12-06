import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { dataSaverAtom, lodyConnectionProbeEffectAtom } from '@/atoms/control-connection';

export function SlowNetworkBanner() {
  const { t } = useTranslation();
  useAtomValue(lodyConnectionProbeEffectAtom);
  const dataSaver = useAtomValue(dataSaverAtom);
  if (!dataSaver) return null;

  return (
    <div
      data-slow-network-banner
      className="pointer-events-none flex shrink-0 justify-center px-3 pt-[max(0.25rem,env(safe-area-inset-top))] pb-1"
    >
      <div
        role="status"
        className="rounded-full border border-border bg-card px-3 py-1 text-sm font-medium text-foreground shadow-sm"
      >
        {t('connection.dataSaver', 'Slow network · Data saver on')}
      </div>
    </div>
  );
}
