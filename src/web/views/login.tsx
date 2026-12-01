import { Button, Document, Mark, ThemeToggle, type ThemeMode } from '../components/index.js';

const EYE = 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z';
const EYE_OFF = 'M3 3l18 18M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6A17.4 17.4 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2';

/** A generic key: no provider logos (licensing), the provider's name is on the button. */
const KEY =
  'M2.6 17.4A2 2 0 0 0 2 18.8V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4zM16.5 7.5h.01';

/** ?error= codes the login page explains. Messages say what happened, never the provider's details. */
export const LOGIN_ERRORS = {
  org: "Your account isn't a member of an organization that may use Pulse.",
  domain: "Your email address isn't in a domain that may use Pulse.",
  group: "Your account isn't in a group that may use Pulse.",
  disabled: 'Your Pulse account is disabled. Ask a Pulse administrator to enable it.',
  provider: "Sign-in didn't complete: the identity provider returned an error or couldn't be reached. Try again.",
  expired: 'That sign-in attempt expired or was already used. Try again.',
  cancelled: 'Sign-in was cancelled.',
} as const;
export type LoginErrorCode = keyof typeof LOGIN_ERRORS;

export interface LoginProviderButton {
  id: string;
  name: string;
  type: 'oidc' | 'github';
}

const glyph = (d: string, cls: string) => (
  <svg class={`icon ${cls}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d={d} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

/**
 * Sign-in page (AUTH_MODE=password / oidc): no Shell, a centered card with the logo, then one
 * "Continue with <provider>" button per login provider (each a tiny POST form with the CSRF token, so
 * it works without JS), an "or" divider, and the password form when it's enabled: two plain
 * full-width inputs (placeholders inside, visually hidden labels for screen readers) and a primary
 * button. `error` never says which field was wrong. The show/hide password button is pulse.js
 * `password-toggle`; without JS it stays hidden.
 */
export function LoginPage(props: {
  csrf: string;
  next: string;
  theme?: ThemeMode;
  error?: string;
  user?: string;
  lockedFor?: number;
  /** Login providers (AUTH_MODE=oidc). */
  providers?: LoginProviderButton[];
  /** Show the user/password form (password mode, or oidc with AUTH_PASSWORD_LOGIN). Default true. */
  passwordForm?: boolean;
}) {
  const locked = props.lockedFor !== undefined && props.lockedFor > 0;
  const message = locked ? `Too many failed attempts. Try again in ${Math.ceil(props.lockedFor! / 60_000)} min.` : props.error;
  const providers = props.providers ?? [];
  const passwordForm = props.passwordForm ?? true;
  const errorEl = message && (
    <p class="login-error" role="alert" id="login-error">
      {message}
    </p>
  );
  return (
    <Document title="Sign in" mode={props.theme}>
      <main class="login" id="main">
        <div class="login-card">
          <div class="login-brand">
            <span class="brand-tile login-tile">
              <Mark class="brand-mark" />
            </span>
            <h1 class="login-title">Sign in to Pulse</h1>
            <p class="login-sub">DBOS workflows</p>
          </div>
          {providers.length > 0 && errorEl}
          {providers.length > 0 && (
            <div class="login-providers">
              {providers.map((p) => (
                <form method="post" action={`/auth/${p.id}/login`}>
                  <input type="hidden" name="csrf" value={props.csrf} />
                  <input type="hidden" name="next" value={props.next} />
                  <Button variant="quiet" type="submit" class="login-provider">
                    {glyph(KEY, 'login-provider-icon')}
                    <span>Continue with {p.name}</span>
                  </Button>
                </form>
              ))}
            </div>
          )}
          {providers.length > 0 && passwordForm && (
            <div class="login-or" role="separator">
              <span>or</span>
            </div>
          )}
          {passwordForm && (
          <form class="login-form" method="post" action="/login">
            <input type="hidden" name="csrf" value={props.csrf} />
            <input type="hidden" name="next" value={props.next} />
            <label class="sr-only" for="login-user">
              Username
            </label>
            <input
              class="login-input"
              id="login-user"
              name="user"
              type="text"
              value={props.user ?? ''}
              placeholder="Username"
              autocomplete="username"
              autocapitalize="none"
              spellcheck={false}
              maxlength={64}
              required
              autofocus={!providers.length && !props.user}
              aria-describedby={message ? 'login-error' : undefined}
            />
            <label class="sr-only" for="login-password">
              Password
            </label>
            <div class="login-password" data-component="password-toggle">
              <input
                class="login-input"
                id="login-password"
                name="password"
                type="password"
                placeholder="Password"
                autocomplete="current-password"
                maxlength={1024}
                required
                autofocus={!providers.length && !!props.user}
                aria-describedby={message ? 'login-error' : undefined}
              />
              <button type="button" class="login-reveal" aria-controls="login-password" aria-pressed="false" aria-label="Show password" title="Show password">
                {glyph(EYE, 'reveal-show')}
                {glyph(EYE_OFF, 'reveal-hide')}
              </button>
            </div>
            {providers.length === 0 && errorEl}
            <Button variant={providers.length ? 'quiet' : 'primary'} type="submit" class="login-submit">
              Sign in
            </Button>
          </form>
          )}
        </div>
        <div class="login-foot">
          <ThemeToggle mode={props.theme} />
        </div>
      </main>
    </Document>
  );
}
