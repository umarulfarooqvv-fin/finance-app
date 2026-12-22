import 'server-only';
import { readConfigKey } from '@/lib/config';
import { insert, update } from '@/lib/supabase';
import { EMPTY_STATE, type OAuthState } from './oauth';

/* ===========================================================================
   The connected assistants, in app_config under `ai_connections`.

   Unlike the other lists there, this one is written by several callers at
   once — two devices renewing their tokens in the same second — and a lost
   write signs an assistant out. So each save names the revision it was read
   at and only lands if that is still the one stored; otherwise it is worked
   out again from what is there now.
   =========================================================================== */

const KEY = 'ai_connections';

export async function readConnections(): Promise<OAuthState> {
  return (await readConfigKey<OAuthState>(KEY)) ?? EMPTY_STATE;
}

/** False when somebody else saved first. */
async function save(was: OAuthState, now: OAuthState): Promise<boolean> {
  const value = JSON.stringify(now);
  if (was.rev === 0) {
    try {
      await insert('app_config', [{ key: KEY, value }]);
      return true;
    } catch (err) {
      if (/23505|duplicate key/i.test(err instanceof Error ? err.message : '')) return false;
      throw err;
    }
  }
  const rows = await update('app_config', { key: `eq.${KEY}`, value: `like.{"rev":${was.rev},*` }, { value });
  return rows.length > 0;
}

/** `work` returns the state to save, or null to leave it as it is. */
export async function changeConnections<T>(
  work: (s: OAuthState) => Promise<{ state: OAuthState | null; result: T }>,
): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const was = await readConnections();
    const { state, result } = await work(was);
    if (state === null || (await save(was, state))) return result;
  }
  throw new Error('Too many changes to the connected assistants at once.');
}
