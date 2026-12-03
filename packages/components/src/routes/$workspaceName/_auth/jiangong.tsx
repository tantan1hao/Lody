import { createFileRoute } from '@tanstack/react-router';
import { lazy } from 'react';
import { RouteSuspense } from '@/components/route-suspense';

const LazyJiangongView = lazy(async () => {
  const module = await import('@/components/jiangong/project-board');
  return { default: module.JiangongView };
});

export const Route = createFileRoute('/$workspaceName/_auth/jiangong')({
  validateSearch: (search: Record<string, unknown>) => {
    const glance = search.glance;
    return glance === 'decide' || glance === 'run' || glance === 'miss' ? { glance } : {};
  },
  component: JiangongRoute,
});

function JiangongRoute() {
  return (
    <RouteSuspense>
      <LazyJiangongView />
    </RouteSuspense>
  );
}
