# `@lody/components` source guidelines

Parent `AGENTS.md` files also apply.

## Workspace transitions

- Authenticated workspace switches keep `MainLayout` mounted: the sidebar and
  workspace identity are stable chrome, while the content pane shows a scoped
  placeholder until route, runtime, and doc-meta ownership agree. Pending scope
  still fails closed — never retain the previous workspace's rows or `<Outlet />`
  content — and passes `workspaceReady={false}` so workspace-owned background work
  and the mobile workspace stack do not start early. The workspace identity's
  syncing state follows that same scoped readiness, not the coarser connection
  state; an online transport does not imply that workspace data is ready.

## WF card counts

The mobile home glance and supervisor list both use `latestWfCards` to pick
one current row per `of` chain before counting status. The supervisor's project
collapse and age folding only affect presentation.

## Brain task owner navigation

Resolve a task's ledger `sessionId` against visible session rows by exact ID.
Carry the task provenance on the navigation history entry so the session can
show its task strip and return to the source. Normal session navigation uses
the same composer and does not inherit the task provenance. On the supervisor
board, a missing match opens task details and uses the existing steering
capability. In the sidebar, questions, coordinator-owned tasks and missing
matches open the resolved main brain with a focused draft for the task.
