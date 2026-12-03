-- A business logo, shown on its campaign pages and in the business portal.
-- Off-chain, like the campaign cover. Null means no logo: those pages stay as they are.
-- Idempotent. The app also adds the column on first use (lib/store.ts).

alter table orgs add column if not exists logo_url text;
