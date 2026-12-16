-- Gives every submission its own on-chain fingerprint.
--
-- The proof hash recorded on-chain was keccak256(proof_url), which is identical for
-- every submission that carries no proof URL — i.e. every referral, since the seeded
-- referral engagement is proof_kind = 'referral_code' and asks for no file. Both
-- chain-recovery paths look a submission up by (org_id, advocate, proof_hash), so the
-- second referral by one person found the first one's log, sent no transaction, and
-- reported the first transaction's hash as its own.
--
-- proof_salt is a random 16-byte hex value minted by the client before it signs. It
-- is stored here so the server can recompute the same hash when it verifies the
-- submission receipt and, later, the approval receipt. Rows written before this
-- column existed keep a null salt and still verify against the old unsalted hash.
alter table submissions add column if not exists proof_salt text;

-- One transaction, one submission. Nothing enforced this, so a receipt that had
-- already been spent closing one row could be replayed to close another.
--
-- Guarded, because the collision this migration fixes has been live since launch and
-- may already have written duplicate submit_tx values. A pre-existing duplicate must
-- not take the whole migration down with it: the index is the belt, the salted hash
-- is the braces, and the braces work without it. Clean the duplicates up and re-run
-- this file to get the index.
do $$
begin
  create unique index if not exists submissions_submit_tx_key
    on submissions (submit_tx) where submit_tx is not null;
exception when unique_violation then
  raise warning 'submissions.submit_tx has duplicates from the pre-salt proof-hash collision; unique index not created. Resolve with: select submit_tx, count(*) from submissions where submit_tx is not null group by 1 having count(*) > 1;';
end $$;

do $$
begin
  create unique index if not exists submissions_tx_hash_key
    on submissions (tx_hash) where tx_hash is not null;
exception when unique_violation then
  raise warning 'submissions.tx_hash has duplicates — one approval receipt was reused to close several submissions. Unique index not created; see submissions_submit_tx_key note.';
end $$;
