-- Budget allocations updated_at (2026-11-08): optimistic concurrency for the RPDU Line-Item
-- Budget editor. The controller sets updated_at explicitly on every write (no trigger) and
-- filters its update on the value the editor loaded. Idempotent.
alter table public.budget_allocations add column if not exists updated_at timestamptz not null default now();
update public.budget_allocations set updated_at = created_at where updated_at is null;
notify pgrst, 'reload schema';
