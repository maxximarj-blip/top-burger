-- =====================================================================
-- Ranking de produtos — a partir dos itens dos pedidos do Multipedidos
--
--  Considera os pedidos do período que não foram cancelados, ignorados nem
--  de teste. Itens com o mesmo nome (sem diferenciar maiúscula/acento) são
--  somados juntos. Combo = item marcado como combo pelo Multipedidos
--  (is_combo / combo_id) ou com nome começando por "combo".
--  Devolve também o período anterior (mesmo tamanho, logo antes) para a tela
--  mostrar quem subiu e quem caiu no ranking.
--  Turno pela hora do pedido: manhã até 11h59, tarde 12h–17h59, noite 18h+.
-- =====================================================================

create or replace function public.ranking_produtos(p_inicio date, p_fim date, p_origem text default null)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_dias int := p_fim - p_inicio + 1;
  v_ant_ini date := p_inicio - (p_fim - p_inicio + 1);
  v_ant_fim date := p_inicio - 1;
  r jsonb;
begin
  if not public.tem_papel('admin', 'gerente') then raise exception 'Sem permissão.'; end if;
  if p_fim < p_inicio or v_dias > 400 then raise exception 'Escolha um período de até 400 dias.'; end if;

  with ped as (
    select p.id, p.data, p.total, p.itens,
           coalesce(public.origem_rotulo(p.origem), 'Sem origem') as origem,
           extract(hour from coalesce(p.criado_origem, p.recebido_em) at time zone 'America/Sao_Paulo')::int as hora
      from public.pedidos_externos p
     where p.data between v_ant_ini and p_fim
       and not p.teste and not p.cancelado and p.conciliacao <> 'ignorado'
  ), filtrado as (
    select * from ped where p_origem is null or origem = p_origem
  ), lin as (
    select f.id, f.data, f.origem,
           case when f.hora < 12 then 'manha' when f.hora < 18 then 'tarde' else 'noite' end as turno,
           coalesce(public.json_texto(i.value, array['menu_name', 'nome', 'name', 'descricao', 'produto', 'title']), '(item sem nome)') as nome,
           coalesce(public.json_numero(i.value, array['quantity', 'quantidade', 'qtd', 'quantity_double']), 1) as qtd,
           coalesce(public.json_numero(i.value, array['item_sub_total', 'total', 'valor_total', 'subtotal']),
                    public.json_numero(i.value, array['menu_price', 'preco', 'price', 'valor', 'valor_unitario'])
                      * coalesce(public.json_numero(i.value, array['quantity', 'quantidade', 'qtd']), 1), 0) as valor,
           (coalesce(i.value ->> 'is_combo', '0') in ('1', 'true')
            or public.json_texto(i.value, array['combo_id']) is not null
            or coalesce(public.json_texto(i.value, array['menu_name', 'nome', 'name']), '') ~* '^\s*combo') as combo
      from filtrado f
      cross join lateral jsonb_array_elements(case when jsonb_typeof(f.itens) = 'array' then f.itens else '[]'::jsonb end) i
     where jsonb_typeof(i.value) = 'object'
  ), lin_chave as (
    select *, coalesce(public.texto_chave(nome), nome) as chave, data >= p_inicio as atual from lin
  ), prod as (
    select chave,
           mode() within group (order by nome) as nome,
           bool_or(combo) as combo,
           sum(qtd) filter (where atual) as qtd,
           sum(valor) filter (where atual) as valor,
           count(distinct id) filter (where atual) as pedidos,
           sum(qtd) filter (where atual and turno = 'manha') as qtd_manha,
           sum(qtd) filter (where atual and turno = 'tarde') as qtd_tarde,
           sum(qtd) filter (where atual and turno = 'noite') as qtd_noite,
           sum(qtd) filter (where not atual) as qtd_ant,
           sum(valor) filter (where not atual) as valor_ant
      from lin_chave group by chave
  )
  select jsonb_build_object(
    'inicio', p_inicio, 'fim', p_fim, 'anterior_inicio', v_ant_ini, 'anterior_fim', v_ant_fim,
    'resumo', (select jsonb_build_object(
                 'pedidos', count(*),
                 'pedidos_com_itens', count(*) filter (where jsonb_typeof(itens) = 'array' and jsonb_array_length(itens) > 0),
                 'total_pedidos', coalesce(sum(total), 0))
               from filtrado where data >= p_inicio),
    'resumo_anterior', (select jsonb_build_object('pedidos', count(*), 'total_pedidos', coalesce(sum(total), 0))
                          from filtrado where data < p_inicio),
    'origens', (select coalesce(jsonb_agg(jsonb_build_object('origem', origem, 'pedidos', n, 'total', t) order by t desc), '[]')
                  from (select origem, count(*) n, coalesce(sum(total), 0) t from ped where data >= p_inicio group by origem) o),
    'produtos', (select coalesce(jsonb_agg(jsonb_build_object(
                    'chave', chave, 'nome', nome, 'combo', combo,
                    'qtd', coalesce(qtd, 0), 'valor', round(coalesce(valor, 0), 2), 'pedidos', coalesce(pedidos, 0),
                    'qtd_manha', coalesce(qtd_manha, 0), 'qtd_tarde', coalesce(qtd_tarde, 0), 'qtd_noite', coalesce(qtd_noite, 0),
                    'qtd_ant', coalesce(qtd_ant, 0), 'valor_ant', round(coalesce(valor_ant, 0), 2)) order by valor desc nulls last), '[]')
                   from prod)
  ) into r;
  return r;
end;
$$;

revoke execute on function public.ranking_produtos(date, date, text) from public, anon;
grant execute on function public.ranking_produtos(date, date, text) to authenticated;
