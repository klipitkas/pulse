import type { AppInfo } from '../../registry.js';
import { Button, EmptyState, Shell, type ShellContext } from '../components/index.js';
import { middleTruncate } from '../format.js';
import { listUrl } from '../query.js';

/** Generic status page (404, 400, 500). Its way out names the app it leads to. */
export function MessagePage(props: { shell: ShellContext; app?: AppInfo; status: number; title: string; text: string; /** Where "Back" goes; Overview when the section is unknown. */ backTo?: 'workflows' | 'overview' }) {
  const target = props.app ?? props.shell.apps[0];
  return (
    <Shell title={props.title} ctx={props.shell} app={props.app} nav={props.backTo === 'workflows' ? 'workflows' : undefined} section={String(props.status)}>
      <EmptyState
        mark={props.status < 500}
        title={props.title}
        text={props.text}
        action={
          target && (
            <Button variant="quiet" href={`/apps/${target.id}/${props.backTo ?? 'overview'}`}>
              {`Back to ${target.name} ${props.backTo ?? 'overview'}`}
            </Button>
          )
        }
      />
    </Shell>
  );
}

/**
 * A workflow ID that isn't in this app: keeps its place (Workflows active, crumbs App / Workflows / id)
 * and offers a prefix search, since a truncated or mistyped ID is the usual cause.
 */
export function WorkflowNotFoundPage(props: { shell: ShellContext; app: AppInfo; id: string }) {
  const { app, id } = props;
  const list = listUrl(app);
  return (
    <Shell title="Workflow not found" ctx={props.shell} app={app} nav="workflows" crumbs={[{ label: 'Workflows', href: list }, { label: id, id: true }]}>
      <EmptyState
        title="Workflow not found"
        text={`No workflow with this ID in ${app.name}. DBOS may have removed it (retention), or it belongs to another app.`}
        action={
          <div class="empty-actions">
            <Button variant="quiet" href={`${list}?range=all&id=${encodeURIComponent(id)}`}>
              {`Search IDs starting with ${middleTruncate(id, 32)}`}
            </Button>
            <Button variant="ghost" href={list}>
              Back to workflows
            </Button>
          </div>
        }
      />
    </Shell>
  );
}
