'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Bot, Copy, Unplug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { disconnectAssistantAction } from './assistant-actions';

type Row = { id: string; name: string; host: string; added: string; lastUsed: string };

export function AssistantSettings({ rows, url, locked }: { rows: Row[] | null; url: string; locked: boolean }) {
  const router = useRouter();
  const { notify } = useToast();
  const [pending, startTransition] = useTransition();

  if (!locked) {
    return (
      <p className="text-xs text-[var(--color-ink-2)]">
        The app has no PIN set here (APP_ACCESS_KEY), and an assistant is only let in with the PIN. It works on the
        deployed app, where the PIN is set.
      </p>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      notify('success', 'Address copied.');
    } catch {
      notify('error', 'Could not copy. Select the address instead.');
    }
  };

  const remove = (row: Row) => {
    if (!window.confirm(`Disconnect ${row.name}? It will need your PIN to connect again.`)) return;
    startTransition(async () => {
      const r = await disconnectAssistantAction({ id: row.id });
      if (!r.ok) { notify('error', r.error); return; }
      notify('success', `${row.name} is disconnected.`);
      router.refresh();
    });
  };

  return (
    <div>
      {rows === null ? (
        <p className="mb-3 text-xs text-[var(--color-warn)]">Could not load what is connected. Reload to try again.</p>
      ) : rows.length ? (
        <ul className="mb-3 divide-y divide-[var(--color-line)] rounded-[var(--radius-field)] border border-[var(--color-line)]">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-3 py-2.5 text-sm">
              <Bot className="h-4 w-4 shrink-0 text-[var(--color-ink-3)]" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{r.name} <span className="text-[11px] font-normal text-[var(--color-ink-3)]">· {r.host}</span></div>
                <div className="text-[11px] text-[var(--color-ink-3)]">Connected {r.added} · last used {r.lastUsed}</div>
              </div>
              <Button variant="secondary" size="sm" disabled={pending} onClick={() => remove(r)}>
                <Unplug className="h-3.5 w-3.5" aria-hidden="true" /> Disconnect
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 break-all rounded bg-[var(--color-raised)] px-2 py-1.5 text-[11px]">{url}</code>
        <Button variant="secondary" size="sm" onClick={() => void copy()}>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" /> Copy
        </Button>
      </div>
      <p className="mt-2 text-[11px] text-[var(--color-ink-3)]">
        In Claude on the web: Settings, Connectors, Add custom connector, and paste this address. It then works in the
        Claude phone app too. The assistant&rsquo;s company sees the figures it asks for.
      </p>
    </div>
  );
}
