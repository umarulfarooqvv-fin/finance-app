'use server';

import { guardedAction } from '@/lib/actions';
import { disconnect } from '@/lib/mcp/oauth';
import { changeConnections } from '@/lib/mcp/store';
import { logEvent } from '@/lib/supabase';

/* NOTE — a 'use server' module may export ASYNC FUNCTIONS ONLY. */

/** End an assistant's access. Its next request is refused. */
export const disconnectAssistantAction = guardedAction(
  {
    name: 'mcp.disconnect',
    revalidate: ['/settings'],
    validate: (i: { id: string }) => (i.id?.trim() ? null : { id: 'Which assistant?' }),
  },
  async (input) => {
    await changeConnections(async (s) => ({ state: disconnect(s, input.id), result: null }));
    await logEvent('mcp.disconnect', { id: input.id });
    return { id: input.id };
  },
);
