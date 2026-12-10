-- =====================================================================
-- Multipedidos — leitura ajustada ao formato real do envio (10/12/2026)
--
--  O primeiro pedido real (99Food) mostrou o formato do Multipedidos:
--    order_no ............... número do pedido no Multipedidos
--    ifood_short_reference .. código curto do iFood/99 (o que aparece no tablet)
--    integration_order_id ... id do pedido na plataforma
--    order_status, delivery_type, source, name, phone
--    total .................. valor dos ITENS
--    delivery_fee, service_fee, discount_value
--    total_net_value ........ o que o cliente pagou (itens + entrega + serviço − desconto)
--
--  - O pedido guarda todos esses códigos (referencias) e a conciliação procura
--    qualquer um deles no código externo e no número da comanda.
--  - Como a loja pode lançar a comanda pelo valor dos itens, itens + entrega
--    ou pelo total pago, a conciliação por valor aceita qualquer um deles.
--  - Horário sem fuso que cairia no futuro é tratado como UTC.
--  Depois de rodar: Sistema → Integrações → Reprocessar.
-- =====================================================================

alter table public.pedidos_externos
  add column if not exists taxa_servico numeric(12, 2),
  add column if not exists referencias  text[];

-- valores possíveis do pedido para comparar com a comanda
create or replace function public.pedido_valores_possiveis(p public.pedidos_externos)
returns numeric[]
language sql immutable
as $$
  select coalesce(array_agg(distinct round(v, 2)), '{}')
    from unnest(array[
      p.total,                                                                        -- pago pelo cliente
      p.total - coalesce(p.taxa_servico, 0),                                          -- sem a taxa de serviço da plataforma
      p.subtotal - coalesce(p.desconto, 0),                                           -- só itens
      p.subtotal + coalesce(p.taxa_entrega, 0) - coalesce(p.desconto, 0)              -- itens + entrega
    ]) v
   where v is not null
$$;

create or replace function public.pedido_externo_conciliar(p_id bigint)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  p public.pedidos_externos;
  i public.integracoes;
  v_canal smallint;
  v_codigos text[];   -- códigos que podem estar no "código externo" da comanda
  v_nums integer[];   -- números que podem estar no "número" da comanda
  v_valores numeric[];-- jeitos de lançar o valor: pago pelo cliente, itens, itens + entrega
  c record;
  v_situacao text; v_motivo text; v_dif numeric; v_ref numeric;
begin
  select * into p from public.pedidos_externos where id = p_id for update;
  if not found or p.conciliacao_manual then return; end if;
  if p.teste then
    update public.pedidos_externos set conciliacao = 'ignorado', conciliacao_regra = null, comanda_id = null,
           conciliacao_motivo = 'Envio de teste', diferenca = null where id = p_id;
    return;
  end if;
  select * into i from public.integracoes where id = p.integracao_id;
  v_canal := public.integracao_canal(i.config, p.origem);
  select coalesce(array_agg(distinct lower(x)), '{}') into v_codigos
    from unnest(array_cat(array[p.id_externo, p.numero, '#' || p.numero], coalesce(p.referencias, '{}'))) x where x is not null;
  select coalesce(array_agg(distinct regexp_replace(x, '\D', '', 'g')::integer), '{}') into v_nums
    from unnest(array_cat(array[p.numero], coalesce(p.referencias, '{}'))) x
   where x is not null and x <> p.id_externo and regexp_replace(x, '\D', '', 'g') ~ '^\d{1,9}$';
  v_valores := public.pedido_valores_possiveis(p);

  select x.*, x.valor_comanda + x.taxa_entrega - x.desconto as total_cmd,
         case
           when lower(btrim(x.codigo_externo)) = any (v_codigos) then 'codigo'
           when x.numero = any (v_nums) and x.data = p.data
                and (exists (select 1 from unnest(v_valores) v where abs(x.valor_comanda + x.taxa_entrega - x.desconto - v) <= 0.05)
                     or not exists (select 1 from unnest(v_valores) v where abs(x.valor_comanda + x.taxa_entrega - x.desconto - v) <= 0.01)) then 'numero'
           else 'valor'
         end as regra
    into c
    from public.comandas x
   where x.empresa_id = i.empresa_id
     and x.data between p.data - 1 and p.data + 1
     and (v_canal is null or x.canal_id = v_canal)
     and not exists (select 1 from public.pedidos_externos o where o.comanda_id = x.id and o.id <> p.id)
     and (lower(btrim(x.codigo_externo)) = any (v_codigos)
          or (x.numero = any (v_nums) and x.data = p.data)
          or (x.data = p.data and exists (select 1 from unnest(v_valores) v where abs(x.valor_comanda + x.taxa_entrega - x.desconto - v) <= 0.01)))
   -- 1º código externo; 2º número com valor batendo; 3º só valor; 4º só número (vira divergente)
   order by case
              when lower(btrim(x.codigo_externo)) = any (v_codigos) then 1
              when x.numero = any (v_nums) and x.data = p.data
                   and exists (select 1 from unnest(v_valores) v where abs(x.valor_comanda + x.taxa_entrega - x.desconto - v) <= 0.05) then 2
              when x.data = p.data
                   and exists (select 1 from unnest(v_valores) v where abs(x.valor_comanda + x.taxa_entrega - x.desconto - v) <= 0.01) then 3
              else 4 end,
            (x.status = 'cancelado') = p.cancelado desc, x.id
   limit 1;

  if c.id is null then
    v_situacao := case when p.cancelado then 'cancelado' else 'pendente' end;
    v_motivo := case when p.cancelado then 'Cancelado no Multipedidos e sem comanda no sistema'
                     else 'Sem comanda correspondente no sistema' end;
    update public.pedidos_externos
       set comanda_id = null, conciliacao = v_situacao, conciliacao_regra = null,
           conciliacao_motivo = v_motivo, diferenca = null, atualizado_em = now()
     where id = p_id;
    return;
  end if;

  -- compara com o jeito de lançar mais próximo do valor da comanda
  select v into v_ref from unnest(v_valores) v order by abs(c.total_cmd - v) limit 1;
  v_dif := round(coalesce(v_ref, 0) - c.total_cmd, 2);
  if p.cancelado and c.status <> 'cancelado' then
    v_situacao := 'divergente'; v_motivo := 'Cancelado no Multipedidos, mas a comanda está ativa';
  elsif not p.cancelado and c.status = 'cancelado' then
    v_situacao := 'divergente'; v_motivo := 'Comanda cancelada no sistema, pedido ativo no Multipedidos';
  elsif p.cancelado then
    v_situacao := 'cancelado'; v_motivo := 'Cancelado nos dois';
  elsif v_ref is null then
    v_situacao := 'divergente'; v_motivo := 'Pedido sem valor no envio do Multipedidos';
  elsif abs(v_dif) > 0.05 then
    v_situacao := 'divergente';
    v_motivo := format('Valor diferente: pedido %s × comanda %s', public.texto_reais(v_ref), public.texto_reais(c.total_cmd));
  else
    v_situacao := 'conciliado'; v_motivo := null;
  end if;

  update public.pedidos_externos
     set comanda_id = c.id, conciliacao = v_situacao, conciliacao_regra = c.regra,
         conciliacao_motivo = v_motivo, diferenca = v_dif, atualizado_em = now()
   where id = p_id;
end;
$$;

create or replace function public.multipedidos_processar(p_evento_id bigint)
returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  e public.integracao_eventos;
  d jsonb;
  v_id text; v_status text; v_quando timestamptz; v_pid bigint;
  v_total numeric; v_sub numeric; v_taxa numeric; v_desc numeric;
  v_teste boolean;
  v_liquido numeric; v_serv numeric; v_refs text[];
begin
  select * into e from public.integracao_eventos where id = p_evento_id;
  d := public.json_pedido_raiz(e.payload);
  v_teste := coalesce((e.payload ->> '_teste')::boolean, false);

  -- identificador do pedido (no evento de NFC-e, o "id" pode ser da nota: procura antes o id do pedido)
  if e.evento = 'nfce' then
    v_id := coalesce(public.json_texto(d, array['pedido_id', 'id_pedido', 'pedido.id', 'order_id', 'orderId', 'pedido.numero', 'numero_pedido']),
                     public.json_texto(e.payload, array['pedido_id', 'id_pedido', 'pedido.id', 'order_id', 'orderId']));
  else
    v_id := coalesce(public.json_texto(d, array['id', 'pedido_id', 'id_pedido', 'order_id', 'orderId', 'uuid', '_id', 'codigo', 'integration_order_id']),
                     public.json_texto(e.payload, array['id', 'pedido_id', 'id_pedido', 'order_id', 'orderId']));
  end if;
  if v_id is null then
    raise exception 'Não achei o identificador do pedido neste envio.';
  end if;

  v_status := coalesce(public.json_texto(d, array['order_status', 'status', 'situacao', 'status_pedido', 'novo_status', 'state', 'status.nome', 'status.descricao']),
                       public.json_texto(e.payload, array['order_status', 'status', 'situacao', 'novo_status', 'state']));
  v_quando := coalesce(public.json_data_hora(d, array['data_criacao', 'placed_at', 'created_at', 'createdAt', 'criado_em', 'data_pedido',
                                                       'data_hora', 'dataHora', 'data', 'date', 'horario']), e.recebido_em);
  -- horário sem fuso que cairia no futuro em relação à chegada = veio em UTC
  if v_quando > e.recebido_em + interval '20 minutes'
     and (v_quando - interval '3 hours') between e.recebido_em - interval '1 day' and e.recebido_em + interval '20 minutes' then
    v_quando := v_quando - interval '3 hours';
  end if;

  -- pedido novo (ou atualização com os dados completos)
  insert into public.pedidos_externos (integracao_id, id_externo, data, criado_origem, recebido_em, teste)
  values (e.integracao_id, v_id, (v_quando at time zone 'America/Sao_Paulo')::date, v_quando, e.recebido_em, v_teste)
  on conflict (integracao_id, id_externo) do nothing;
  select id into v_pid from public.pedidos_externos where integracao_id = e.integracao_id and id_externo = v_id;

  if e.evento in ('pedido', 'desconhecido') then
    v_liquido := public.json_numero(d, array['total_net_value', 'valor_liquido', 'total_pago', 'valor_pago']);
    v_serv  := public.json_numero(d, array['service_fee', 'taxa_servico', 'serviceFee', 'taxa_de_servico']);
    v_total := public.json_numero(d, array['total', 'valor_total', 'total_pedido', 'valorTotal', 'totalPrice', 'total_price', 'valor_final', 'amount', 'valor', 'totais.total', 'total.valor']);
    v_sub   := public.json_numero(d, array['subtotal', 'sub_total', 'subTotal', 'valor_produtos', 'valor_itens', 'totais.subtotal']);
    v_taxa  := public.json_numero(d, array['taxa_entrega', 'valor_entrega', 'taxaEntrega', 'delivery_fee', 'deliveryFee', 'frete', 'taxa_de_entrega', 'entrega.taxa', 'totais.taxa_entrega']);
    v_desc  := public.json_numero(d, array['desconto', 'valor_desconto', 'discount_value', 'descontos', 'discount', 'totais.desconto']);
    -- Multipedidos: "total" = itens; "total_net_value" = o que o cliente pagou (itens + entrega + serviço − desconto)
    if v_liquido is not null then
      v_sub := coalesce(v_sub, v_total);
      v_total := v_liquido;
    end if;
    -- todos os códigos do pedido (Multipedidos, plataforma, código curto do iFood/99)
    select coalesce(array_agg(distinct x), '{}') into v_refs
      from unnest(array[v_id,
                        public.json_texto(d, array['order_no']), public.json_texto(d, array['uuid']),
                        public.json_texto(d, array['integration_order_id']), public.json_texto(d, array['integration_origin.id']),
                        public.json_texto(d, array['ifood_short_reference']), public.json_texto(d, array['ifood_localizer']),
                        public.json_texto(d, array['display_id']), public.json_texto(d, array['numero'])]) x
     where x is not null;
    if v_total is null and v_sub is not null then
      v_total := v_sub + coalesce(v_taxa, 0) - coalesce(v_desc, 0);
    end if;
    update public.pedidos_externos set
      numero           = coalesce(public.json_texto(d, array['order_no', 'numero', 'numero_pedido', 'numeroPedido', 'number', 'display_id', 'displayId', 'codigo_pedido', 'senha', 'sequencial', 'codigo']), numero),
      data             = (v_quando at time zone 'America/Sao_Paulo')::date,
      criado_origem    = v_quando,
      status           = coalesce(v_status, status),
      origem           = coalesce(public.json_texto(d, array['origem', 'canal', 'canal_venda', 'plataforma', 'marketplace', 'source', 'integration_origin.platform', 'origin', 'sales_channel', 'origem.nome']), origem),
      modalidade       = coalesce(public.json_texto(d, array['delivery_type', 'tipo', 'tipo_pedido', 'modalidade', 'tipo_entrega', 'type', 'order_type', 'orderType', 'forma_entrega']), modalidade),
      cliente_nome     = coalesce(public.json_texto(d, array['cliente.nome', 'cliente.name', 'customer.name', 'client.name', 'nome_cliente', 'cliente_nome', 'cliente', 'name']), cliente_nome),
      cliente_telefone = coalesce(public.json_texto(d, array['cliente.telefone', 'cliente.celular', 'cliente.fone', 'cliente.phone', 'customer.phone', 'telefone', 'telefone_cliente', 'celular', 'phone']), cliente_telefone),
      subtotal         = coalesce(v_sub, subtotal),
      taxa_entrega     = coalesce(v_taxa, taxa_entrega),
      desconto         = coalesce(v_desc, desconto),
      taxa_servico     = coalesce(v_serv, taxa_servico),
      referencias      = case when cardinality(v_refs) > 0 then v_refs else referencias end,
      total            = coalesce(v_total, total),
      forma_pagamento  = coalesce(public.json_texto(d, array['forma_pagamento', 'formaPagamento', 'metodo_pagamento', 'payment_method', 'paymentMethod',
                                                              'pagamento.forma', 'pagamento.tipo', 'pagamento.nome', 'pagamento',
                                                              'pagamentos.0.forma', 'pagamentos.0.tipo', 'pagamentos.0.nome', 'pagamentos.0.forma_pagamento',
                                                              'payments.0.method', 'payments.0.name', 'payment.method']), forma_pagamento),
      pagamentos       = coalesce(d -> 'pagamentos', d -> 'payments', case when jsonb_typeof(d -> 'pagamento') in ('object', 'array') then d -> 'pagamento' end, pagamentos),
      itens            = coalesce(d -> 'itens', d -> 'items', d -> 'produtos', itens),
      teste            = v_teste or teste,
      dados            = e.payload,
      atualizado_em    = now()
     where id = v_pid;
  elsif e.evento = 'status' then
    update public.pedidos_externos set status = coalesce(v_status, status), atualizado_em = now() where id = v_pid;
  elsif e.evento = 'nfce' then
    update public.pedidos_externos set
      nfce = jsonb_strip_nulls(jsonb_build_object(
        'chave',  public.json_texto(d, array['chave', 'chave_acesso', 'chaveAcesso', 'nfce.chave', 'access_key', 'chNFe']),
        'numero', public.json_texto(d, array['numero_nfce', 'nfce.numero', 'numero_nota', 'nNF', 'numero']),
        'serie',  public.json_texto(d, array['serie', 'nfce.serie']),
        'valor',  public.json_numero(d, array['valor', 'valor_total', 'total', 'vNF', 'nfce.valor']),
        'status', public.json_texto(d, array['status', 'situacao']),
        'url',    public.json_texto(d, array['url', 'url_danfe', 'link', 'pdf']))),
      atualizado_em = now()
     where id = v_pid;
  end if;

  -- cancelado?
  update public.pedidos_externos
     set cancelado = coalesce(status, '') ~* '(cancel|recus|estorn|rejeit)'
   where id = v_pid;

  perform public.pedido_externo_conciliar(v_pid);
  update public.integracao_eventos set status = 'processado', erro = null, pedido_id = v_pid where id = p_evento_id;
  return v_pid;
end;
$$;

create or replace function public.pedido_externo_vincular(p_pedido bigint, p_comanda bigint)
returns void
language plpgsql security definer set search_path = public
as $$
declare p public.pedidos_externos; c record; v_dif numeric; v_ref numeric;
begin
  if not public.tem_papel('admin', 'gerente') then raise exception 'Sem permissão.'; end if;
  select * into p from public.pedidos_externos where id = p_pedido for update;
  if not found then raise exception 'Pedido não encontrado.'; end if;
  if p_comanda is null then
    update public.pedidos_externos set conciliacao_manual = false, comanda_id = null where id = p_pedido;
    perform public.pedido_externo_conciliar(p_pedido);
    return;
  end if;
  if exists (select 1 from public.pedidos_externos where comanda_id = p_comanda and id <> p_pedido) then
    raise exception 'Esta comanda já está ligada a outro pedido do Multipedidos.';
  end if;
  select x.*, x.valor_comanda + x.taxa_entrega - x.desconto as total_cmd into c from public.comandas x where x.id = p_comanda;
  if c.id is null then raise exception 'Comanda não encontrada.'; end if;
  select v into v_ref from unnest(public.pedido_valores_possiveis(p)) v order by abs(c.total_cmd - v) limit 1;
  v_dif := round(coalesce(v_ref, 0) - c.total_cmd, 2);
  update public.pedidos_externos
     set comanda_id = p_comanda, conciliacao_manual = true, conciliacao_regra = 'manual',
         conciliacao = case when abs(v_dif) <= 0.05 then 'conciliado' else 'divergente' end,
         conciliacao_motivo = case when abs(v_dif) <= 0.05 then 'Ligado à mão'
                                   else format('Ligado à mão — valor diferente: pedido %s × comanda %s',
                                               public.texto_reais(v_ref), public.texto_reais(c.total_cmd)) end,
         diferenca = v_dif, atualizado_em = now()
   where id = p_pedido;
end;
$$;

revoke execute on function public.pedido_externo_conciliar(bigint), public.multipedidos_processar(bigint) from public, anon, authenticated;
