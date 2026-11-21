/* ===========================================================================
   A statement PDF, as text — in the browser, through /api/import/pdf.

   The server reads the file in memory and returns its text; nothing is stored,
   and a password, when one is needed, is used for that one file and sent
   nowhere else. A locked PDF comes back as `locked` rather than an error, so
   the page can ask once and try again — bank statements are usually locked,
   and usually all with the same password.
   =========================================================================== */

export type PdfText =
  | { ok: true; text: string; pages: number }
  | { ok: false; locked: boolean; error: string };

export async function pdfText(file: File, password?: string): Promise<PdfText> {
  const body = new FormData();
  body.set('file', file);
  if (password) body.set('password', password);
  try {
    const res = await fetch('/api/import/pdf', { method: 'POST', body });
    const json = (await res.json()) as { ok: boolean; text?: string; error?: string; pages?: number; needsPassword?: boolean };
    if (json.ok && json.text) return { ok: true, text: json.text, pages: json.pages ?? 1 };
    return { ok: false, locked: Boolean(json.needsPassword), error: json.error ?? 'Could not read that PDF.' };
  } catch {
    return { ok: false, locked: false, error: 'Could not reach the server to read that PDF.' };
  }
}

/** Where the "check all" page hands one statement to the full checker. */
export const RECONCILE_HANDOFF_KEY = 'pfm:reconcile-handoff';

export type ReconcileHandoff = { card: string; cycle: string; text: string };
