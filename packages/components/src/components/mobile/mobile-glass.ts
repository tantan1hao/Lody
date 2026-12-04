export type MobileGlassMode = 'on' | 'off';

export type MobileGlassConditions = {
  powerSaveEnabled: boolean;
  supportsBackdropFilter: boolean;
  prefersReducedTransparency: boolean;
};

export type MobileGlassMediaQuery = Pick<
  MediaQueryList,
  'matches' | 'addEventListener' | 'removeEventListener'
> & {
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
};

export function resolveMobileGlassMode({
  powerSaveEnabled,
  supportsBackdropFilter,
  prefersReducedTransparency,
}: MobileGlassConditions): MobileGlassMode {
  return powerSaveEnabled || !supportsBackdropFilter || prefersReducedTransparency ? 'off' : 'on';
}

export function watchMobileGlassMode({
  root,
  powerSaveEnabled,
  matchMedia = window.matchMedia.bind(window),
  supportsBackdropFilter = () =>
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    (CSS.supports('backdrop-filter', 'blur(1px)') ||
      CSS.supports('-webkit-backdrop-filter', 'blur(1px)')),
}: {
  root: HTMLElement;
  powerSaveEnabled: boolean;
  matchMedia?: (query: string) => MobileGlassMediaQuery;
  supportsBackdropFilter?: () => boolean;
}): () => void {
  const transparencyQuery = matchMedia('(prefers-reduced-transparency: reduce)');
  const update = () => {
    root.dataset.glass = resolveMobileGlassMode({
      powerSaveEnabled,
      supportsBackdropFilter: supportsBackdropFilter(),
      prefersReducedTransparency: transparencyQuery.matches,
    });
  };

  update();
  if (typeof transparencyQuery.addEventListener === 'function') {
    transparencyQuery.addEventListener('change', update);
  } else {
    transparencyQuery.addListener?.(update);
  }

  return () => {
    if (typeof transparencyQuery.removeEventListener === 'function') {
      transparencyQuery.removeEventListener('change', update);
    } else {
      transparencyQuery.removeListener?.(update);
    }
    root.dataset.glass = 'off';
  };
}
