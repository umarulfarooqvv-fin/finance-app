import { after, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { receiveSms, smsWaitMinutes, sweepSms } from '@/lib/sms-inbox';

export const dynamic = 'force-dynamic';

/* ===========================================================================
   A bank's SMS alert, forwarded by an iPhone Shortcut automation
   ("When I get a message containing debited → Get Contents of URL"; another for credited).

   Body: JSON {"text": "<the message>", "from": "<sender>"}, or the message
   itself as plain text. Only a completed payment, out or in, is kept
   (lib/bank-sms); the reply says why anything else was not. Money in becomes
   a Credit Return when the sender is known, and a question when not.

   It is NOT an entry yet: lib/sms-inbox waits SMS_WAIT_MINUTES (30) for the
   same payment to be logged by hand or from a photo, then adds it, drops it
   as already recorded, or holds it for a person. Each SMS that arrives also
   settles the ones before it whose wait is over — after the reply, so the
   Shortcut is not held up.

   Guarded by INGEST_TOKEN in the x-token header, exempt from the PIN
   (src/proxy.ts), like /api/entry. The same SMS sent twice is one.
   =========================================================================== */

function allowed(req: Request): boolean {
  const expected = process.env.INGEST_TOKEN;
  if (!expected) return process.env.NODE_ENV !== 'production';
  return req.headers.get('x-token') === expected;
}

async function readBody(req: Request): Promise<{ text: string; from: string }> {
  const type = req.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    const j = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    return { text: String(j['text'] ?? j['message'] ?? j['body'] ?? ''), from: String(j['from'] ?? j['sender'] ?? '') };
  }
  if (type.includes('form')) {
    const f = await req.formData().catch(() => null);
    return { text: String(f?.get('text') ?? f?.get('message') ?? ''), from: String(f?.get('from') ?? f?.get('sender') ?? '') };
  }
  return { text: await req.text().catch(() => ''), from: req.headers.get('x-sender') ?? '' };
}

export async function POST(req: Request): Promise<Response> {
  if (!allowed(req)) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  try {
    const { text, from } = await readBody(req);
    const got = await receiveSms(text, from);
    // Whatever arrived, the ones whose wait is over are settled now.
    after(async () => {
      try {
        const r = await sweepSms({ actor: 'sms-auto', via: 'ingest-token' });
        if (r.added || r.held || r.matched) { revalidatePath('/'); revalidatePath('/transactions'); revalidatePath('/income'); }
      } catch (err) {
        console.error('[sms] sweep', err instanceof Error ? err.message : err);
      }
    });
    if (!got.ok) return NextResponse.json({ ok: true, kept: false, message: got.reason });
    const wait = smsWaitMinutes();
    return NextResponse.json({
      ok: true,
      kept: true,
      message: got.fresh && got.incoming
        ? `Got it. Money in: recorded in ${wait} min if you named the sender, or listed for you to answer.`
        : got.fresh
        ? `Got it. Added in ${wait} min unless you log it yourself first.`
        : 'Already received.',
    });
  } catch (err) {
    console.error('[sms]', err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, error: 'Could not take that message. Try again.' }, { status: 500 });
  }
}
