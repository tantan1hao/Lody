import { useTranslation } from 'react-i18next';
import { isNativeAppShell } from '@/lib/native-platform';
import { APP_VERSION } from './about-build-info';

export function AboutVersionButton({ onClick }: { onClick?: () => void }) {
  const { t } = useTranslation();
  if (!onClick || !APP_VERSION || isNativeAppShell()) return null;

  const version = `v${APP_VERSION}`;
  return (
    <button
      type="button"
      className="min-h-8 shrink-0 rounded-md px-1.5 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      aria-label={`${t('settings.about.title')} · ${version}`}
      onClick={onClick}
    >
      {version}
    </button>
  );
}
