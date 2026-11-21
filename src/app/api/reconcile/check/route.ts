import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth';
import { getSnapshot } from '@/lib/snapshot';
import { checkStatement, type StatementCheck } from '@/lib/statement-check';

export const dynamic = 'force-dynamic';

/* ===========================================================================
   Check one or many card statements against the app (lib/statement-check).

   Read-only: it compares and explains, and writes nothing. The text comes
   from the page, which reads each PDF through /api/import/pdf first — so a
   statement is never stored here either.
   =========================================================================== */

const MAX_STATEMENTS = 24;
const MAX_TEXT = 400_000;

type Body = { card?: unknown; statements?: unknown };

export async function POST(req: Request): Promise<Response> {
  const auth = await requireSession();
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: 401 });

  const body = (await req.json().catch(() => null)) as Body | null;
  const card = typeof body?.card === 'string' ? body.card : '';
  const list = Array.isArray(body?.statements) ? body.statements : [];
  if (!card) return NextResponse.json({ ok: false, error: 'Choose a card.' }, { status: 400 });
  if (list.length === 0) return NextResponse.json({ ok: false, error: 'Add at least one statement.' }, { status: 400 });
  if (list.length > MAX_STATEMENTS) {
    return NextResponse.json({ ok: false, error: `At most ${MAX_STATEMENTS} statements at a time.` }, { status: 400 });
  }

  const snap = await getSnapshot();
  const results: StatementCheck[] = [];
  for (const s of list as { name?: unknown; text?: unknown }[]) {
    const text = typeof s?.text === 'string' ? s.text.slice(0, MAX_TEXT) : '';
    if (!text.trim()) continue;
    const r = checkStatement(snap, card, text, typeof s.name === 'string' ? s.name : 'Statement');
    if (!r) return NextResponse.json({ ok: false, error: 'No such card.' }, { status: 400 });
    results.push(r);
  }
  // Oldest first: a difference inherited from an earlier bill shows up there first.
  results.sort((a, b) => ((a.cycle?.statementEnd ?? '') < (b.cycle?.statementEnd ?? '') ? -1 : 1));
  return NextResponse.json({ ok: true, results });
}
