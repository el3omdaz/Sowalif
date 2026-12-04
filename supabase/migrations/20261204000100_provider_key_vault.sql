-- Provider secrets are kept separate from chat, memory, exports and attachments.
-- Only the authenticated edge handler may decrypt them; clients have no direct
-- table access, even to another account's ciphertext.
create table if not exists public.nawa_provider_keys (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in ('kie', 'openrouter', 'piapi', 'openai', 'anthropic', 'google')),
  ciphertext text,
  nonce text,
  key_version integer not null default 1 check (key_version = 1),
  revision bigint not null check (revision > 0 and revision <= 9007199254740991),
  deleted boolean not null default false,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (user_id, provider),
  constraint nawa_provider_key_cipher_state check (
    (deleted and ciphertext is null and nonce is null) or
    (not deleted and ciphertext is not null and nonce is not null and length(ciphertext) between 24 and 5484 and length(nonce) = 16)
  )
);
alter table public.nawa_provider_keys enable row level security;
revoke all on public.nawa_provider_keys from public, anon, authenticated;
grant select, insert, update on public.nawa_provider_keys to service_role;

create or replace function public.nawa_write_provider_key(
  p_user_id uuid,
  p_provider text,
  p_expected_revision bigint,
  p_ciphertext text,
  p_nonce text,
  p_key_version integer,
  p_deleted boolean
) returns setof public.nawa_provider_keys
language plpgsql security invoker set search_path = '' as $$
declare
  saved public.nawa_provider_keys;
begin
  if p_expected_revision is null or p_expected_revision < 0 or p_expected_revision >= 9007199254740991
     or p_user_id is null or p_provider not in ('kie', 'openrouter', 'piapi', 'openai', 'anthropic', 'google') then
    raise exception using errcode = '22023', message = 'invalid_vault_write';
  end if;
  if p_expected_revision = 0 then
    insert into public.nawa_provider_keys (user_id, provider, ciphertext, nonce, key_version, revision, deleted)
    values (p_user_id, p_provider, p_ciphertext, p_nonce, p_key_version, 1, p_deleted)
    on conflict (user_id, provider) do nothing
    returning * into saved;
  else
    update public.nawa_provider_keys set ciphertext = p_ciphertext, nonce = p_nonce,
      key_version = p_key_version, deleted = p_deleted, revision = revision + 1, updated_at = clock_timestamp()
    where user_id = p_user_id and provider = p_provider and revision = p_expected_revision
    returning * into saved;
  end if;
  if not found then
    raise exception using errcode = '40001', message = 'nawa_vault_revision_conflict';
  end if;
  return next saved;
end;
$$;
revoke all on function public.nawa_write_provider_key(uuid, text, bigint, text, text, integer, boolean) from public, anon, authenticated;
grant execute on function public.nawa_write_provider_key(uuid, text, bigint, text, text, integer, boolean) to service_role;
