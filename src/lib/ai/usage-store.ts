import 'server-only';
import { readConfigKey, writeConfigKey } from '@/lib/config';
import { bookFrom, withUsages, type AiUsage, type UsageBook } from '@/lib/ai/usage';

/* ===========================================================================
   The last allowance each AI provider reported, kept so the app can show it
   and so a provider at its limit is skipped without spending a request.

   In app_config beside the other small JSON the app keeps: one reading per
   provider (keyed by its label), each replaced by the next. It is a gauge,
   not a history. Before chains it held a single provider's reading, which
   bookFrom still reads. A failure to store it never fails the read it came
   from — the photo's rows matter more than the gauge.
   =========================================================================== */

const KEY = 'ai_usage';

export async function readAiUsage(): Promise<UsageBook> {
  try {
    return bookFrom(await readConfigKey<unknown>(KEY));
  } catch {
    return {};
  }
}

export async function recordAiUsage(usages: AiUsage | readonly (AiUsage | undefined)[] | undefined): Promise<void> {
  const list = Array.isArray(usages) ? usages : [usages as AiUsage | undefined];
  if (!list.some(Boolean)) return;
  try {
    await writeConfigKey(KEY, withUsages(await readAiUsage(), list));
  } catch (err) {
    console.error('[ai-usage]', err instanceof Error ? err.message : err);
  }
}
