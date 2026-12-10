-- =====================================================================
-- Multipedidos — o evento "Status de pedido" chega com o pedido completo
--  (order_status OVER, CONCLUDED…). Antes só o status era lido; agora, se o
--  envio de status traz os dados do pedido, ele é lido por inteiro.
--  Depois de rodar: Sistema → Integrações → Reprocessar.
-- =====================================================================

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

  -- envio com o pedido completo (o Multipedidos manda o pedido inteiro também no evento de status)
  if e.evento in ('pedido', 'desconhecido')
     or (e.evento = 'status' and (d ? 'items' or d ? 'itens' or d ? 'total' or d ? 'total_net_value' or d ? 'order_no' or d ? 'source')) then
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

revoke execute on function public.multipedidos_processar(bigint) from public, anon, authenticated;
