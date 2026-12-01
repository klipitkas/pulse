import { Button, EmptyState, KeyValueList, Shell, type ShellContext } from '../components/index.js';

/**
 * `/` for a signed-in principal with no visible app: who they are (so an admin knows what to grant)
 * and a way out. The sidebar is empty apart from the user card.
 */
export function NoAccessPage(props: { shell: ShellContext; name: string; email?: string; groups: readonly string[] }) {
  const csrf = props.shell.user?.csrf;
  return (
    <Shell title="No access yet" ctx={props.shell} section="No access">
      <EmptyState
        title="No access yet"
        text="Ask an admin to give you access to an app. Tell them the name and groups below."
        action={
          <div class="no-access">
            <KeyValueList
              items={[
                { label: 'Signed in as', value: props.email ? `${props.name} (${props.email})` : props.name, wide: true },
                {
                  label: 'Groups',
                  wide: true,
                  value:
                    props.groups.length > 0 ? (
                      <span class="chip-list">
                        {props.groups.map((g) => (
                          <span class="chip mono">{g}</span>
                        ))}
                      </span>
                    ) : (
                      <span class="muted">None</span>
                    ),
                },
              ]}
            />
            {csrf && (
              <form method="post" action="/logout" class="no-access-out">
                <input type="hidden" name="csrf" value={csrf} />
                <Button variant="quiet" type="submit">
                  Sign out
                </Button>
              </form>
            )}
            {!csrf && <p class="no-access-note">Sign out through your identity provider.</p>}
          </div>
        }
      />
    </Shell>
  );
}
