-- Rode isso no SQL Editor do Supabase (uma vez só).

create table if not exists public.qr_links (
  slug        text primary key,
  url         text not null,
  name        text not null default '',
  clicks      bigint not null default 0,
  created_at  timestamptz not null default now(),
  last_access timestamptz
);

-- RLS ligado e sem policies: só a service_role (usada pelo servidor) acessa.
alter table public.qr_links enable row level security;

-- Conta o acesso e devolve o destino numa ida só ao banco (atômico).
create or replace function public.qr_hit(p_slug text)
returns text
language sql
as $$
  update public.qr_links
     set clicks = clicks + 1, last_access = now()
   where slug = p_slug
  returning url;
$$;

revoke execute on function public.qr_hit(text) from public, anon, authenticated;
