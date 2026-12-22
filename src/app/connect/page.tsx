import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { readAuthorize } from '@/lib/mcp/oauth';
import { relyingParty } from '@/lib/passkeys';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  pin: 'That PIN did not work.',
  save: 'Could not save the connection. Try again.',
  nopin: 'This app has no PIN set (APP_ACCESS_KEY), so assistants cannot be connected to it.',
};

/**
 * "Let Claude in?" — where an assistant sends the owner to sign in. Outside the
 * PIN lock because it asks for the PIN itself, so, like the lock screen, it
 * shows nothing from the app.
 */
export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) if (typeof v === 'string') params.set(k, v);
  const error = ERRORS[params.get('e') ?? ''] ?? null;
  params.delete('e');

  const { origin } = relyingParty(await headers());
  const asked = readAuthorize(params, origin, process.env.MCP_REDIRECT_HOSTS);
  if (!asked.ok && 'redirect' in asked) redirect(asked.redirect);

  return (
    <div className="grid min-h-dvh place-items-center px-6">
      <div className="w-full max-w-sm rounded-[var(--radius-card)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6 shadow-[var(--shadow-card)]">
        <span className="mx-auto mb-4 grid h-11 w-11 place-items-center rounded-xl bg-[var(--color-accent)] text-lg font-bold text-[var(--color-accent-ink)]">
          ₹
        </span>
        {!asked.ok ? (
          <>
            <h1 className="text-center text-base font-semibold tracking-tight">Cannot connect</h1>
            <p className="mt-2 text-sm text-[var(--color-ink-2)]">{'message' in asked ? asked.message : ''}</p>
          </>
        ) : (
          <form action="/api/oauth/approve" method="post">
            <h1 className="text-center text-base font-semibold tracking-tight">Connect {asked.request.name}?</h1>
            <p className="mt-1 text-center text-xs text-[var(--color-ink-3)]">Access goes to {asked.request.host}</p>
            <ul className="my-5 flex list-disc flex-col gap-1.5 pl-5 text-sm text-[var(--color-ink-2)]">
              <li>It can read your entries, card bills, income and money lent.</li>
              <li>It can leave drafts in your Inbox for you to check.</li>
              <li>It cannot save, change or delete an entry.</li>
            </ul>

            <input type="hidden" name="request" value={params.toString()} />
            <label htmlFor="pin" className="mb-1.5 block text-xs text-[var(--color-ink-3)]">Enter your PIN to allow it</label>
            {/* Not `required`: Cancel must work without one. */}
            <input
              id="pin"
              name="pin"
              type="password"
              inputMode="numeric"
              autoComplete="current-password"
              autoFocus
              aria-describedby={error ? 'pin-error' : undefined}
              className="num w-full rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2.5 text-center text-lg tracking-[0.3em] outline-none focus:border-[var(--color-accent)]"
            />
            {error ? <p id="pin-error" role="alert" className="mt-2 text-center text-xs text-[var(--color-neg)]">{error}</p> : null}

            {/* Allow is first, so Enter in the PIN field presses it. */}
            <button
              type="submit" name="decision" value="allow"
              className="mt-4 w-full rounded-[var(--radius-field)] bg-[var(--color-accent)] px-4 py-2.5 text-sm font-semibold text-[var(--color-accent-ink)] transition-opacity hover:opacity-90"
            >
              Allow
            </button>
            <button
              type="submit" name="decision" value="cancel"
              className="mt-2 w-full rounded-[var(--radius-field)] px-4 py-2.5 text-sm text-[var(--color-ink-2)] hover:bg-[var(--color-raised)]"
            >
              Cancel
            </button>
            <p className="mt-3 text-center text-[11px] text-[var(--color-ink-3)]">
              You can disconnect it in Settings. If you did not start this, cancel.
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
