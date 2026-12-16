-- =====================================================================
-- Clientes criados automaticamente a partir dos pedidos do Multipedidos
--
--  A cada pedido recebido o cliente é procurado e, se não existir, criado:
--   1º pelo código do cliente no Multipedidos (client_id) — a chave mais segura
--   2º pelo celular real (11 dígitos, DDD + 9), só em pedido que NÃO é de
--      marketplace: iFood/99/Keeta/aiqfome mandam número virtual (4020…, 0800…),
--      igual para vários clientes, que nunca é usado para identificar ninguém
--   3º nome + endereço iguais: não junta sozinho — marca "possível duplicado"
--      para alguém confirmar na tela de Clientes (botão Juntar)
--  O pedido só COMPLETA campos vazios. O endereço é atualizado pelo pedido
--  (cliente mudou) só se ninguém tiver editado o endereço à mão; ao mudar, a
--  posição no mapa é limpa para o botão "Localizar" buscar de novo.
--  Cliente de marketplace fica com contato_restrito = true (as plataformas
--  proíbem usar esses dados para marketing fora delas).
--  Pedido conciliado: a comanda recebe o cliente (se estava em branco), e a
--  "última compra" do cliente conta também os pedidos ainda não conciliados.
--  Depois de rodar: Sistema → Integrações → Reprocessar (cria os clientes dos
--  pedidos que já chegaram).
-- =====================================================================

alter table public.clientes
  add column if not exists id_multipedidos        text,
  add column if not exists origem                 text,            -- de onde veio o cadastro: "Multipedidos · 99Food"…
  add column if not exists contato_restrito       boolean not null default false,
  add column if not exists endereco_manual        boolean not null default false,
  add column if not exists possivel_duplicado_de  bigint references public.clientes (id) on delete set null;
create unique index if not exists clientes_id_multipedidos_uk on public.clientes (id_multipedidos) where id_multipedidos is not null;

alter table public.pedidos_externos
  add column if not exists cliente_id bigint references public.clientes (id) on delete set null;
create index if not exists pedidos_externos_cliente_idx on public.pedidos_externos (cliente_id);

-- quem edita o endereço pela tela "trava" o endereço contra atualização automática
create or replace function public.tg_cliente_endereco_manual()
returns trigger
language plpgsql
as $$
begin
  if coalesce(current_setting('topburguer.integracao', true), '') <> 'on'
     and (new.endereco, new.bairro, new.cidade, new.uf, new.cep, new.complemento)
         is distinct from (old.endereco, old.bairro, old.cidade, old.uf, old.cep, old.complemento) then
    new.endereco_manual := true;
  end if;
  return new;
end;
$$;
drop trigger if exists cliente_endereco_manual on public.clientes;
create trigger cliente_endereco_manual before update on public.clientes
  for each row execute function public.tg_cliente_endereco_manual();

-- ---------------------------------------------------------------------
-- Normalizações
-- ---------------------------------------------------------------------
-- celular real brasileiro (DDD + 9 + 8 dígitos) ou null
create or replace function public.celular_real(p text)
returns text
language sql immutable
as $$
  select case
    when d ~ '^[1-9][1-9]9\d{8}$' then d
    else null end
  from (select regexp_replace(regexp_replace(coalesce(p, ''), '\D', '', 'g'), '^55(\d{10,11})$', '\1') d) x
$$;

-- texto para comparar: minúsculo, sem acento, só letras e números
create or replace function public.texto_chave(p text)
returns text
language sql immutable
as $$
  select nullif(regexp_replace(translate(lower(coalesce(p, '')),
           'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'), '[^a-z0-9]', '', 'g'), '')
$$;

create or replace function public.origem_rotulo(p text)
returns text
language sql immutable
as $$
  select case
    when p is null or btrim(p) = '' then null
    when lower(p) like '%ifood%' then 'iFood'
    when lower(p) like '%99%' then '99Food'
    when lower(p) like '%keeta%' then 'Keeta'
    when lower(p) like '%aiq%' then 'aiqfome'
    when lower(p) like '%whats%' then 'WhatsApp'
    when lower(p) like '%card%' then 'Cardápio digital'
    else initcap(p) end
$$;

create or replace function public.origem_marketplace(p text)
returns boolean
language sql immutable
as $$
  select coalesce(lower(p), '') ~ '(ifood|99|keeta|aiq|rappi|uber)'
$$;

-- ---------------------------------------------------------------------
-- Cliente do pedido: acha ou cria (e completa)
-- ---------------------------------------------------------------------
create or replace function public.pedido_externo_cliente(p_pedido bigint)
returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  p public.pedidos_externos;
  d jsonb;
  cl public.clientes;
  v_cid text; v_nome text; v_cel text; v_market boolean;
  v_end text; v_num text; v_bairro text; v_cidade text; v_uf text; v_cep text; v_compl text; v_ref text; v_endereco_txt text;
  v_lat numeric; v_lng numeric; v_lat_t text; v_lng_t text;
  v_tem_end boolean; v_mudou_end boolean;
  v_dup bigint;
begin
  select * into p from public.pedidos_externos where id = p_pedido;
  if not found or p.teste then return null; end if;
  d := public.json_pedido_raiz(p.dados);
  v_nome := nullif(btrim(coalesce(p.cliente_nome, '')), '');
  if v_nome is null then return p.cliente_id; end if;

  v_cid := public.json_texto(d, array['client_id', 'cliente_id', 'cliente.id', 'customer.id', 'customer_id', 'client.id']);
  v_market := public.origem_marketplace(p.origem);
  v_cel := case when v_market then null else public.celular_real(p.cliente_telefone) end;

  -- endereço (Multipedidos: address "Rua X, 47 - Bairro, Cidade - UF", bairro, city, street_number, complemento, address_ref)
  v_endereco_txt := case when jsonb_typeof(d -> 'address') = 'string' then d ->> 'address'
                         when jsonb_typeof(d -> 'endereco') = 'string' then d ->> 'endereco' end;
  v_end := coalesce(public.json_texto(d, array['address.street', 'endereco.logradouro', 'endereco.rua', 'street', 'logradouro', 'rua']),
                    nullif(btrim(split_part(coalesce(v_endereco_txt, ''), ' - ', 1)), ''));
  v_num := public.json_texto(d, array['street_number', 'numero_endereco', 'endereco.numero', 'address.number']);
  if v_end is not null and v_num is not null and v_end !~ ('(^|\D)' || regexp_replace(v_num, '\W', '', 'g') || '(\D|$)') then
    v_end := v_end || ', ' || v_num;
  end if;
  v_bairro := public.json_texto(d, array['bairro', 'neighborhood', 'endereco.bairro', 'address.neighborhood', 'address.district']);
  v_cidade := public.json_texto(d, array['city', 'cidade', 'endereco.cidade', 'address.city']);
  v_uf := upper(coalesce(public.json_texto(d, array['state', 'uf', 'endereco.uf', 'endereco.estado', 'address.state']),
                         substring(coalesce(v_endereco_txt, '') from '\m([A-Za-z]{2})\s*$')));
  if v_uf !~ '^[A-Z]{2}$' then v_uf := null; end if;
  v_cep := public.json_texto(d, array['cep', 'zip_code', 'zipcode', 'postal_code', 'endereco.cep', 'address.zip', 'address.zipCode']);
  v_cep := case when regexp_replace(coalesce(v_cep, ''), '\D', '', 'g') ~ '^\d{8}$'
                then regexp_replace(regexp_replace(v_cep, '\D', '', 'g'), '^(\d{5})(\d{3})$', '\1-\2') end;
  v_compl := public.json_texto(d, array['complemento', 'complement', 'endereco.complemento', 'address.complement']);
  v_ref := public.json_texto(d, array['address_ref', 'referencia', 'ponto_referencia', 'endereco.referencia', 'address.reference']);
  v_compl := nullif(concat_ws(' · ', v_compl, case when v_ref is not null then 'Ref.: ' || v_ref end), '');
  v_tem_end := v_end is not null;

  -- coordenadas só se forem precisas (plataformas mandam arredondado: "-23" / "-44")
  v_lat_t := public.json_texto(d, array['coordinates.latitude', 'latitude', 'lat', 'endereco.latitude', 'address.latitude']);
  v_lng_t := public.json_texto(d, array['coordinates.longitude', 'longitude', 'lng', 'lon', 'endereco.longitude', 'address.longitude']);
  if v_lat_t ~ '^-?\d+\.\d{3,}$' and v_lng_t ~ '^-?\d+\.\d{3,}$'
     and v_lat_t::numeric between -34 and 6 and v_lng_t::numeric between -74 and -34 then
    v_lat := v_lat_t::numeric; v_lng := v_lng_t::numeric;
  end if;

  -- 1) código do cliente no Multipedidos; 2) celular real
  if v_cid is not null then
    select * into cl from public.clientes where id_multipedidos = v_cid;
  end if;
  if cl.id is null and v_cel is not null then
    select * into cl from public.clientes
     where public.celular_real(telefone) = v_cel
     order by ativo desc, id limit 1;
  end if;

  perform set_config('topburguer.integracao', 'on', true);

  if cl.id is null then
    -- 3) novo cadastro; nome + endereço iguais a outro = possível duplicado
    if v_tem_end then
      select id into v_dup from public.clientes c
       where public.texto_chave(c.endereco) = public.texto_chave(v_end)
         and public.texto_chave(split_part(c.nome, ' ', 1)) = public.texto_chave(split_part(v_nome, ' ', 1))
       order by c.id limit 1;
    end if;
    insert into public.clientes (nome, telefone, endereco, bairro, complemento, cidade, uf, cep,
                                 latitude, longitude, geo_precisao, id_multipedidos, origem, contato_restrito, possivel_duplicado_de,
                                 observacao)
    values (v_nome, v_cel, v_end, v_bairro, v_compl, v_cidade, v_uf, v_cep,
            v_lat, v_lng, case when v_lat is not null then 'endereco' end, v_cid,
            'Multipedidos' || coalesce(' · ' || public.origem_rotulo(p.origem), ''), v_market, v_dup,
            case when v_market then 'Cliente de marketplace: não usar os dados para marketing fora da plataforma.' end)
    returning * into cl;
  else
    -- existe: só completa o que está vazio; endereço novo atualiza se não foi editado à mão
    v_mudou_end := v_tem_end and not cl.endereco_manual
                   and (public.texto_chave(cl.endereco), public.texto_chave(cl.bairro))
                       is distinct from (public.texto_chave(v_end), public.texto_chave(coalesce(v_bairro, cl.bairro)));
    update public.clientes set
      id_multipedidos  = coalesce(id_multipedidos, v_cid),
      telefone         = coalesce(telefone, v_cel),
      contato_restrito = contato_restrito or v_market,
      origem           = coalesce(origem, 'Multipedidos' || coalesce(' · ' || public.origem_rotulo(p.origem), '')),
      endereco         = case when v_mudou_end or endereco is null then coalesce(v_end, endereco) else endereco end,
      bairro           = case when v_mudou_end or bairro is null then coalesce(v_bairro, bairro) else bairro end,
      complemento      = case when v_mudou_end then v_compl else coalesce(complemento, v_compl) end,
      cidade           = case when v_mudou_end or cidade is null then coalesce(v_cidade, cidade) else cidade end,
      uf               = case when v_mudou_end or uf is null then coalesce(v_uf, uf) else uf end,
      cep              = case when v_mudou_end then v_cep else coalesce(cep, v_cep) end,
      -- endereço mudou: posição antiga não vale mais (o mapa localiza de novo)
      latitude         = case when v_mudou_end or latitude is null then v_lat else latitude end,
      longitude        = case when v_mudou_end or longitude is null then v_lng else longitude end,
      geo_precisao     = case when v_mudou_end or latitude is null then case when v_lat is not null then 'endereco' end else geo_precisao end,
      geo_endereco     = case when v_mudou_end then null else geo_endereco end
     where id = cl.id;
  end if;

  perform set_config('topburguer.integracao', '', true);
  update public.pedidos_externos set cliente_id = cl.id where id = p_pedido and cliente_id is distinct from cl.id;
  return cl.id;
end;
$$;

-- pedido conciliado: a comanda recebe o cliente, se estava sem
create or replace function public.pedido_externo_cliente_na_comanda(p_pedido bigint)
returns void
language plpgsql security definer set search_path = public
as $$
declare p public.pedidos_externos;
begin
  select * into p from public.pedidos_externos where id = p_pedido;
  if p.comanda_id is null or p.cliente_id is null then return; end if;
  -- só preencher o cliente: liberado mesmo em dia já fechado
  perform set_config('topburguer.importando', 'on', true);
  update public.comandas set cliente_id = p.cliente_id where id = p.comanda_id and cliente_id is null;
  perform set_config('topburguer.importando', '', true);
exception when others then
  perform set_config('topburguer.importando', '', true);
end;
$$;

-- roda sozinho quando o pedido chega/atualiza ou quando é conciliado
create or replace function public.tg_pedido_externo_cliente()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if new.teste then return null; end if;
  if tg_op = 'INSERT' or new.cliente_nome is distinct from old.cliente_nome
     or new.cliente_telefone is distinct from old.cliente_telefone or new.dados is distinct from old.dados then
    begin
      perform public.pedido_externo_cliente(new.id);
    exception when others then
      raise warning 'Cliente do pedido % não gravado: %', new.id_externo, sqlerrm;   -- nunca derruba o recebimento
    end;
  end if;
  perform public.pedido_externo_cliente_na_comanda(new.id);
  return null;
end;
$$;
drop trigger if exists pedido_externo_cliente on public.pedidos_externos;
create trigger pedido_externo_cliente
  after insert or update of cliente_nome, cliente_telefone, dados, comanda_id on public.pedidos_externos
  for each row execute function public.tg_pedido_externo_cliente();

-- ---------------------------------------------------------------------
-- Possíveis duplicados: juntar ou dispensar
-- ---------------------------------------------------------------------
create or replace function public.clientes_juntar(p_manter bigint, p_remover bigint)
returns void
language plpgsql security definer set search_path = public
as $$
declare r public.clientes;
begin
  if not public.tem_papel('admin', 'gerente') then raise exception 'Sem permissão.'; end if;
  if p_manter = p_remover then raise exception 'Escolha dois cadastros diferentes.'; end if;
  select * into r from public.clientes where id = p_remover;
  if not found or not exists (select 1 from public.clientes where id = p_manter) then
    raise exception 'Cadastro não encontrado.';
  end if;
  perform set_config('topburguer.importando', 'on', true);
  update public.comandas set cliente_id = p_manter where cliente_id = p_remover;
  perform set_config('topburguer.importando', '', true);
  update public.pedidos_externos set cliente_id = p_manter where cliente_id = p_remover;
  update public.clientes set possivel_duplicado_de = null where possivel_duplicado_de = p_remover;
  -- libera o código do Multipedidos antes de passar para o que fica
  update public.clientes set id_multipedidos = null where id = p_remover;
  update public.clientes c set
    telefone = coalesce(c.telefone, r.telefone), email = coalesce(c.email, r.email), documento = coalesce(c.documento, r.documento),
    endereco = coalesce(c.endereco, r.endereco), bairro = coalesce(c.bairro, r.bairro), complemento = coalesce(c.complemento, r.complemento),
    cidade = coalesce(c.cidade, r.cidade), uf = coalesce(c.uf, r.uf), cep = coalesce(c.cep, r.cep),
    data_nascimento = coalesce(c.data_nascimento, r.data_nascimento),
    latitude = coalesce(c.latitude, r.latitude), longitude = coalesce(c.longitude, r.longitude),
    geo_precisao = case when c.latitude is null then r.geo_precisao else c.geo_precisao end,
    geo_endereco = case when c.latitude is null then r.geo_endereco else c.geo_endereco end,
    id_multipedidos = coalesce(c.id_multipedidos, r.id_multipedidos),
    contato_restrito = c.contato_restrito or r.contato_restrito,
    observacao = nullif(concat_ws(E'\n', c.observacao, case when r.observacao is distinct from c.observacao then r.observacao end), ''),
    possivel_duplicado_de = null
  where c.id = p_manter;
  delete from public.clientes where id = p_remover;
end;
$$;

create or replace function public.clientes_nao_duplicado(p_id bigint)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if not public.tem_papel('admin', 'gerente') then raise exception 'Sem permissão.'; end if;
  update public.clientes set possivel_duplicado_de = null where id = p_id;
end;
$$;

revoke execute on function public.pedido_externo_cliente(bigint), public.pedido_externo_cliente_na_comanda(bigint),
                           public.tg_pedido_externo_cliente() from public, anon, authenticated;
revoke execute on function public.clientes_juntar(bigint, bigint), public.clientes_nao_duplicado(bigint) from public, anon;
grant execute on function public.clientes_juntar(bigint, bigint), public.clientes_nao_duplicado(bigint) to authenticated;

-- ---------------------------------------------------------------------
-- Resumo do cliente: pedidos integrados ainda sem comanda também contam
-- ---------------------------------------------------------------------
drop view if exists public.clientes_resumo;
create view public.clientes_resumo with (security_invoker = true) as
with cmd as (
  select cliente_id, count(*) filter (where status <> 'cancelado') as pedidos,
         coalesce(sum(valor_pago) filter (where status <> 'cancelado'), 0) as total,
         max(data) filter (where status <> 'cancelado') as ultima
    from public.comandas where cliente_id is not null group by cliente_id
), ext as (
  select cliente_id, count(*) as pedidos, coalesce(sum(total), 0) as total, max(data) as ultima
    from public.pedidos_externos
   where cliente_id is not null and comanda_id is null and not cancelado and not teste and conciliacao <> 'ignorado'
   group by cliente_id
)
select cl.*,
       coalesce(cmd.pedidos, 0) + coalesce(ext.pedidos, 0)           as pedidos,
       coalesce(cmd.total, 0) + coalesce(ext.total, 0)               as total_gasto,
       nullif(greatest(coalesce(cmd.ultima, '-infinity'::date), coalesce(ext.ultima, '-infinity'::date)), '-infinity'::date) as ultima_compra,
       dup.nome                                                      as duplicado_de_nome
  from public.clientes cl
  left join cmd on cmd.cliente_id = cl.id
  left join ext on ext.cliente_id = cl.id
  left join public.clientes dup on dup.id = cl.possivel_duplicado_de;
grant select on public.clientes_resumo to authenticated;
