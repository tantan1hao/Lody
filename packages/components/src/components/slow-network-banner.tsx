import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { dataSaverAtom, lodyConnectionProbeEffectAtom } from '@/atoms/control-connection';

export function SlowNetworkBanner() {
  const { t } = useTranslation();
  useAtomValue(lodyConnectionProbeEffectAtom);
  const dataSaver = useAtomValue(dataSaverAtom);
  if (!dataSaver) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.75rem)] z-50 flex justify-center">
      <div
        role="status"
        className="rounded-full border border-border bg-card px-3 py-1 text-sm font-medium text-foreground shadow-sm"
      >
        {t('connection.dataSaver', 'Slow network · Data saver on')}
      </div>
    </div>
  );
}
