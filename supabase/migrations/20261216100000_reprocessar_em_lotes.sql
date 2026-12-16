-- =====================================================================
-- Reprocessar e conciliar em lotes (evita "statement timeout")
--
--  O Supabase limita cada chamada da tela a poucos segundos. Reprocessar
--  todos os envios de uma vez estourava esse limite. Agora cada chamada
--  trabalha até ~4 segundos, devolve de onde parou e a tela chama de novo
--  até terminar. Índices deixam a busca de cliente (celular / endereço)
--  instantânea, sem varrer a tabela inteira a cada pedido.
-- =====================================================================

create index if not exists clientes_celular_idx on public.clientes (public.celular_real(telefone));
create index if not exists clientes_endereco_chave_idx on public.clientes (public.texto_chave(endereco));
create index if not exists integracao_eventos_id_idx on public.integracao_eventos (integracao_id, id);

-- Reprocessa os envios depois de p_depois_de (id), até ~4 s por chamada
create or replace function public.integracao_reprocessar_lote(p_integracao text, p_depois_de bigint default 0)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r record;
  ok int := 0; falhas int := 0; v_ultimo bigint := coalesce(p_depois_de, 0);
  v_inicio timestamptz := clock_timestamp();
begin
  if not public.tem_papel('admin') then raise exception 'Só o administrador reprocessa envios.'; end if;
  for r in
    select id from public.integracao_eventos
     where integracao_id = p_integracao and status <> 'ignorado' and id > v_ultimo
     order by id
  loop
    begin
      perform public.multipedidos_processar(r.id);
      ok := ok + 1;
    exception when others then
      update public.integracao_eventos set status = 'erro', erro = sqlerrm where id = r.id;
      falhas := falhas + 1;
    end;
    v_ultimo := r.id;
    exit when clock_timestamp() - v_inicio > interval '4 seconds';
  end loop;
  return jsonb_build_object(
    'processados', ok, 'erros', falhas, 'ultimo_id', v_ultimo,
    'restantes', (select count(*) from public.integracao_eventos
                   where integracao_id = p_integracao and status <> 'ignorado' and id > v_ultimo),
    'total', (select count(*) from public.integracao_eventos where integracao_id = p_integracao and status <> 'ignorado'));
end;
$$;

-- Concilia de novo os pedidos do período depois de p_depois_de (id), até ~4 s por chamada
create or replace function public.pedidos_externos_reconciliar_lote(p_integracao text, p_inicio date, p_fim date, p_depois_de bigint default 0)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r record; n int := 0; v_ultimo bigint := coalesce(p_depois_de, 0);
  v_inicio timestamptz := clock_timestamp();
begin
  if not public.tem_papel('admin', 'gerente') then raise exception 'Sem permissão.'; end if;
  for r in
    select id from public.pedidos_externos
     where integracao_id = p_integracao and data between p_inicio and p_fim and not conciliacao_manual and id > v_ultimo
     order by id
  loop
    perform public.pedido_externo_conciliar(r.id);
    n := n + 1;
    v_ultimo := r.id;
    exit when clock_timestamp() - v_inicio > interval '4 seconds';
  end loop;
  return jsonb_build_object(
    'conciliados', n, 'ultimo_id', v_ultimo,
    'restantes', (select count(*) from public.pedidos_externos
                   where integracao_id = p_integracao and data between p_inicio and p_fim and not conciliacao_manual and id > v_ultimo));
end;
$$;

revoke execute on function public.integracao_reprocessar_lote(text, bigint),
                           public.pedidos_externos_reconciliar_lote(text, date, date, bigint) from public, anon;
grant execute on function public.integracao_reprocessar_lote(text, bigint),
                          public.pedidos_externos_reconciliar_lote(text, date, date, bigint) to authenticated;
