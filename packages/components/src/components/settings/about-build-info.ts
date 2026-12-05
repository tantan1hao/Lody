import { toIntlLocale } from '@/lib/intl-locale';

export const APP_VERSION =
  typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__.length > 0 ? __APP_VERSION__ : null;

export const GIT_COMMIT = typeof __GIT_COMMIT__ !== 'undefined' ? __GIT_COMMIT__ : 'unknown';

export function formatAboutBuildDate(locale: string | undefined): string {
  if (typeof __BUILD_DATE__ === 'undefined') return 'development';
  const date = new Date(__BUILD_DATE__);
  if (Number.isNaN(date.getTime())) return __BUILD_DATE__;
  return date.toLocaleString(toIntlLocale(locale), {
    timeZone: 'Asia/Shanghai',
    timeZoneName: 'shortOffset',
  });
}
