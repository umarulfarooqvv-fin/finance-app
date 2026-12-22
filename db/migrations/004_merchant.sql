-- ===========================================================================
-- 004 — Merchant: who was paid, apart from what it was for.
--
-- Idempotent: safe to run more than once. Additive only: one nullable column,
-- so every existing row and every existing write is untouched.
--
-- Until now the name on a payment screen lived inside the remarks, as
-- "Tea shop (THE NAME)". Its own column means it can be filtered, totalled
-- and corrected without touching the description.
--
-- None of this is money: no balance, bill or total reads it. The app works
-- before this is run — the merchant field simply stays hidden.
-- ===========================================================================

begin;

alter table transactions add column if not exists merchant text;

alter table transactions drop constraint if exists tx_merchant_len;
alter table transactions add constraint tx_merchant_len
  check (merchant is null or length(merchant) <= 120);

commit;

-- Tell PostgREST about the new column now rather than on its next reload.
notify pgrst, 'reload schema';
