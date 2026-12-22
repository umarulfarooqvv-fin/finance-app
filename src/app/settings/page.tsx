import { cookies } from 'next/headers';
import { getSnapshot } from '@/lib/snapshot';
import { cardColor } from '@/lib/statement';
import { Page, PageHeader } from '@/components/layout/page-header';
import { Panel, SectionTitle } from '@/components/ui/primitives';
import { AccountSettings, CardSettings } from './settings-client';
import { BankMethodSettings } from './bank-methods-client';
import { ReturnSenderSettings } from './return-senders-client';
import { sendersFrom } from '@/lib/return-senders';
import { creditLedger } from '@/lib/credit';
import { CategoryRuleSettings } from './category-rules-client';
import { rulesFrom } from '@/lib/category-rules';
import { PICKABLE_CATEGORIES } from '@/lib/payee-hint';
import { bankMethodsFrom } from '@/lib/bank-methods';
import { ALL_METHODS } from '@/lib/types';
import { TABS_COOKIE, TABS_MODE_COOKIE } from '@/lib/nav-sections';
import { TabBarSettings } from './tab-bar-client';
import { headers } from 'next/headers';
import { PasskeySettings } from './passkeys-client';
import { readPasskeys, relyingParty } from '@/lib/passkeys';
import { relockMinutes } from '@/lib/unlock';
import { AssistantSettings } from './assistants-client';
import { mcpUrl } from '@/lib/mcp/oauth';
import { readConnections } from '@/lib/mcp/store';
import { dayOf, formatDay, nowIST } from '@/lib/time';

export const dynamic = 'force-dynamic';

/* ===========================================================================
   The configuration every other figure is computed from — now editable.

   It was read-only, which made the Money page a dead end: it told you to set
   an opening balance, linked here, and here showed you a number you could not
   change. Writes go through guardedAction like every other mutation, so the
   session check, validation, audit line and cache invalidation are the same
   ones the transaction forms get.
   =========================================================================== */

export default async function SettingsPage() {
  const snap = await getSnapshot();
  const jar = await cookies();
  const tabs = jar.get(TABS_COOKIE)?.value ?? null;
  const tabsMode = jar.get(TABS_MODE_COOKIE)?.value === 'auto' ? 'auto' : 'fixed';
  const needsReview = snap.transactions.filter((t) => t.needsReview).length;
  const cards = snap.cards.map((c) => ({ ...c, color: cardColor(c.slot) }));
  const { rpId, origin } = relyingParty(await headers());
  const passkeys = (await readPasskeys()).map((p) => ({
    id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt ?? null, here: p.rpId === rpId,
  }));

  /* Null when it cannot be read: an empty list would say nothing is connected.
     One waiting on its first token has not finished signing in. */
  const assistants = await readConnections().then(
    (s) => s.list.filter((c) => c.refresh.length > 0).map((c) => ({
      id: c.id, name: c.name, host: c.host,
      added: formatDay(dayOf(c.createdAt)), lastUsed: formatDay(dayOf(nowIST(new Date(c.lastUsed * 1000)))),
    })),
    () => null,
  );

  return (
    <Page>
      <PageHeader title="Settings" subtitle="The configuration every figure is computed from" />

      <Panel>
        <SectionTitle>Cards</SectionTitle>
        <CardSettings cards={cards} />
        <p className="mt-3 text-[11px] text-[var(--color-ink-3)]">
          The opening balance stands in for debt carried before tracking began. Rows older than the
          tracked-from date are skipped so that history is not counted twice.
        </p>
      </Panel>

      <Panel className="mt-4">
        <SectionTitle>Accounts</SectionTitle>
        <AccountSettings accounts={snap.accounts} />
        <p className="mt-3 text-[11px] text-[var(--color-ink-3)]">
          There is no bank connection. A balance is reconstructed as the opening figure plus income
          recorded since, minus everything paid out of the account since — so it is only as accurate
          as the logging. Setting a recent date and the balance on that date is what makes the Money
          page meaningful.
        </p>
      </Panel>

      <Panel className="mt-4">
        <SectionTitle>What each bank calls your accounts</SectionTitle>
        <p className="mb-3 text-xs text-[var(--color-ink-2)]">
          A UPI or bank statement names an account the way the BANK does &mdash; &ldquo;Federal
          2788&rdquo; &mdash; while this app calls it Fi. Map them once and a pasted batch fills in
          its own payment method instead of arriving with none.
        </p>
        <BankMethodSettings mapping={bankMethodsFrom(snap.config)} methods={[...ALL_METHODS]} />
        <p className="mt-3 text-[11px] text-[var(--color-ink-3)]">
          Include the account digits exactly as the statement prints them. Several accounts at one
          bank is the normal case here, and a label that could mean two of them is reported as
          unknown rather than guessed &mdash; a wrong method moves money onto the wrong card, and
          nothing afterwards looks wrong.
        </p>
      </Panel>

      <Panel className="mt-4 scroll-mt-4" as="section">
        <span id="category-rules" />
        <SectionTitle>Categories by name</SectionTitle>
        <p className="mb-3 text-xs text-[var(--color-ink-2)]">
          A photo of a payment to a person or a UPI id cannot say what it was for, so it arrives with
          no category. Say it once here: when the name contains these words, use this category.
        </p>
        <CategoryRuleSettings rules={rulesFrom(snap.config)} categories={PICKABLE_CATEGORIES} />
        <p className="mt-3 text-[11px] text-[var(--color-ink-3)]">
          Whole words, capitals ignored: &ldquo;bakery&rdquo; covers &ldquo;K K Bakery Coolbar&rdquo;.
          When two rules match, the one with more words wins. A rule only fills a BLANK category on an
          entry from a photo &mdash; it never changes one the photo showed or you chose. &ldquo;Call
          it&rdquo; goes in front of the name: &ldquo;Tea shop (NIBRASIL HAQ P)&rdquo;.
        </p>
      </Panel>

      <Panel className="mt-4 scroll-mt-4" as="section">
        <span id="return-senders" />
        <SectionTitle>Who pays you back</SectionTitle>
        <p className="mb-3 text-xs text-[var(--color-ink-2)]">
          When a bank SMS or a statement shows money from one of these names, it is recorded as a
          Credit Return from that person, and settles their oldest lending first.
        </p>
        <ReturnSenderSettings
          senders={sendersFrom(snap.config)}
          people={creditLedger(snap).people.map((p) => p.person)}
        />
        <p className="mt-3 text-[11px] text-[var(--color-ink-3)]">
          Write the name or UPI id as the bank prints it. Leave the person empty for money that should
          never be recorded, such as your own other account. Anyone not listed is asked about first.
        </p>
      </Panel>

      <Panel className="mt-4 scroll-mt-4" as="section">
        <span id="tabs" />
        <SectionTitle>Phone tab bar</SectionTitle>
        <p className="mb-3 text-xs text-[var(--color-ink-2)]">
          Choose which pages get a tab at the bottom of the screen, and their order &mdash; or let
          the pages you use most come first. Today is always the first tab. The rest stay one tap
          away under More. Saved on this device.
        </p>
        <TabBarSettings current={tabs} mode={tabsMode} />
      </Panel>

      <Panel className="mt-4 scroll-mt-4" as="section">
        <span id="face-id" />
        <SectionTitle>Face ID &amp; fingerprint</SectionTitle>
        <p className="mb-3 text-xs text-[var(--color-ink-2)]">
          Unlock with a passkey instead of typing the PIN. The phone checks your face or finger itself &mdash;
          nothing biometric ever reaches the app, only a one-time signature.
        </p>
        <PasskeySettings rows={passkeys} locked={Boolean(process.env.APP_ACCESS_KEY)} minutes={relockMinutes()} />
      </Panel>

      <Panel className="mt-4 scroll-mt-4" as="section">
        <span id="assistants" />
        <SectionTitle>AI assistants</SectionTitle>
        <p className="mb-3 text-xs text-[var(--color-ink-2)]">
          Ask about your money from Claude or another assistant, or tell it what you spent. It can read, and leave
          drafts in your Inbox; it cannot save, change or delete an entry.
        </p>
        <AssistantSettings rows={assistants} url={mcpUrl(origin)} locked={Boolean(process.env.APP_ACCESS_KEY)} />
      </Panel>

      <Panel className="mt-4">
        <SectionTitle>Data</SectionTitle>
        <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-[11px] uppercase tracking-wide text-[var(--color-ink-3)]">Transactions</dt>
            <dd className="num mt-0.5 font-semibold">{snap.transactions.length.toLocaleString('en-IN')}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wide text-[var(--color-ink-3)]">Income rows</dt>
            <dd className="num mt-0.5 font-semibold">{snap.income.length.toLocaleString('en-IN')}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wide text-[var(--color-ink-3)]">Store version</dt>
            <dd className="num mt-0.5 font-semibold">{snap.version}</dd>
          </div>
          <div>
            <dt className="text-[11px] uppercase tracking-wide text-[var(--color-ink-3)]">Loaded at</dt>
            <dd className="num mt-0.5 text-xs">{snap.loadedAt.replace('T', ' ')}</dd>
          </div>
        </dl>
        <p className="mt-3 text-[11px] text-[var(--color-ink-3)]">
          {needsReview} {needsReview === 1 ? 'row' : 'rows'} could not be fully classified — usually a
          blank amount or an unrecognised category.
        </p>
      </Panel>
    </Page>
  );
}
