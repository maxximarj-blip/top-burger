// Comandas → Pedidos integrados: pedidos que chegam do Multipedidos (webhook)
// conciliados com as comandas lançadas no sistema.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Periodo, type Intervalo } from '../components/Periodo'
import { Alerta, Botao, Cabecalho, Carregando, Cartao, Entrada, Modal, Selecao, Selo, Vazio, useAvisos } from '../components/ui'
import { useAuth } from '../lib/auth'
import { useCadastros } from '../lib/cadastros'
import { baixarCsv, brl, dataBR, dataHoraBR, hoje, num, somarDias } from '../lib/format'
import { mensagemErro, supabase } from '../lib/supabase'
import type { Comanda, Integracao, PedidoExterno, SituacaoConciliacao } from '../lib/types'

const ID = 'multipedidos'
const POR_PAGINA = 100

const SITUACAO: Record<SituacaoConciliacao, { rotulo: string; tom: 'ok' | 'alerta' | 'erro' | 'neutro' | 'info' }> = {
  conciliado: { rotulo: 'Conciliado', tom: 'ok' },
  divergente: { rotulo: 'Divergente', tom: 'erro' },
  pendente: { rotulo: 'Só no Multipedidos', tom: 'alerta' },
  cancelado: { rotulo: 'Cancelado', tom: 'neutro' },
  ignorado: { rotulo: 'Ignorado', tom: 'neutro' },
}
const REGRA: Record<string, string> = { codigo: 'pelo código externo', numero: 'pelo número da comanda', valor: 'pelo valor', manual: 'ligado à mão' }

// status do Multipedidos em português
const STATUS: Record<string, string> = {
  CREATED: 'Recebido', PLACED: 'Recebido', CONFIRMED: 'Confirmado', PREPARING: 'Em preparo', IN_PRODUCTION: 'Em preparo',
  READY: 'Pronto', READY_TO_PICKUP: 'Pronto para retirada', DISPATCHED: 'Saiu para entrega', DELIVERED: 'Entregue',
  CONCLUDED: 'Concluído', FINISHED: 'Concluído', OVER: 'Concluído', CLOSED: 'Concluído', COMPLETED: 'Concluído', PAID: 'Pago',
  ACCEPTED: 'Aceito', SCHEDULED: 'Agendado', WAITING: 'Aguardando', ON_THE_WAY: 'Saiu para entrega', OUT_FOR_DELIVERY: 'Saiu para entrega', CANCELLED: 'Cancelado', CANCELED: 'Cancelado', REJECTED: 'Recusado',
}
const ORIGEM: Record<string, string> = { '99food': '99Food', ifood: 'iFood', keeta: 'Keeta', aiqfome: 'aiqfome' }
const MODALIDADE: Record<string, string> = { delivery: 'Delivery', takeout: 'Retirada', pickup: 'Retirada', indoor: 'Mesa', dine_in: 'Mesa', counter: 'Balcão' }
const traduz = (m: Record<string, string>, v: string | null) => (v ? m[v] ?? m[v.toLowerCase()] ?? m[v.toUpperCase()] ?? v : null)
/** código curto da plataforma (o que aparece no tablet do iFood/99) */
const refCurta = (p: PedidoExterno) => (p.referencias ?? []).find((r) => /^\d{4,9}$/.test(r) && r !== p.numero && r !== p.id_externo) ?? null

type Filtro = SituacaoConciliacao | 'todos' | 'so_sistema'
type ComandaResumo = Pick<Comanda, 'id' | 'data' | 'numero' | 'turno' | 'canal_id' | 'valor_comanda' | 'taxa_entrega' | 'desconto' | 'codigo_externo' | 'status'>
const totalComanda = (c: ComandaResumo) => Number(c.valor_comanda) + Number(c.taxa_entrega) - Number(c.desconto)

export function PedidosIntegrados() {
  const { perfil } = useAuth()
  const [integ, setInteg] = useState<Integracao | null>(null)
  const [erro, setErro] = useState<string | null>(null)

  useEffect(() => {
    supabase.from('integracoes').select('id,nome,ativo,empresa_id,config,ultimo_evento_em,criado_em').eq('id', ID).maybeSingle()
      .then(({ data, error }) => {
        if (error) setErro(mensagemErro(error))
        else setInteg(data as Integracao | null)
      })
  }, [])

  return (
    <div className="pagina">
      <Cabecalho titulo="Pedidos integrados" subtitulo="Pedidos recebidos do Multipedidos e a conciliação com as comandas lançadas" />
      {erro && <Alerta tom="erro">{erro}</Alerta>}
      {!integ && !erro && <Carregando />}
      {integ && !integ.ativo && (
        <Alerta>
          A integração com o Multipedidos está desativada: pedidos novos não estão entrando.
          {perfil?.papel === 'admin' && <> Ative em <Link to="/integracoes">Sistema → Integrações</Link>.</>}
        </Alerta>
      )}
      {integ && <PedidosMultipedidos integ={integ} />}
    </div>
  )
}

function PedidosMultipedidos({ integ }: { integ: Integracao }) {
  const cad = useCadastros()
  const { avisar } = useAvisos()
  const [periodo, setPeriodo] = useState<Intervalo>({ inicio: hoje(), fim: hoje() })
  const [busca, setBusca] = useState('')
  const [limite, setLimite] = useState(POR_PAGINA)
  const [pedidos, setPedidos] = useState<PedidoExterno[]>([])
  const [comandas, setComandas] = useState<ComandaResumo[]>([])
  const [primeiroDia, setPrimeiroDia] = useState<string | null>(null)
  const [filtro, setFiltro] = useState<Filtro>('todos')
  const [carregando, setCarregando] = useState(true)
  const [aberto, setAberto] = useState<PedidoExterno | null>(null)

  const canaisMapeados = useMemo(() => {
    const ids = Object.values(integ.config.canais ?? {}).filter((v): v is number => v != null)
    return [...new Set(ids)]
  }, [integ.config.canais])

  const carregar = useCallback(async () => {
    setCarregando(true)
    const ini = somarDias(periodo.inicio, -1), fim = somarDias(periodo.fim, 1)
    const [p, c, prim] = await Promise.all([
      supabase.from('pedidos_externos').select('*').eq('integracao_id', ID).gte('data', ini).lte('data', fim).order('criado_origem', { ascending: false }),
      canaisMapeados.length
        ? supabase.from('comandas').select('id,data,numero,turno,canal_id,valor_comanda,taxa_entrega,desconto,codigo_externo,status')
            .gte('data', ini).lte('data', fim).in('canal_id', canaisMapeados).order('data')
        : Promise.resolve({ data: [], error: null }),
      supabase.from('pedidos_externos').select('data').eq('integracao_id', ID).eq('teste', false).order('data').limit(1),
    ])
    if (p.error) avisar(mensagemErro(p.error), 'erro')
    setPedidos((p.data as PedidoExterno[]) ?? [])
    setComandas((c.data as ComandaResumo[]) ?? [])
    setPrimeiroDia((prim.data as { data: string }[] | null)?.[0]?.data ?? null)
    setCarregando(false)
  }, [periodo, canaisMapeados, avisar])
  useEffect(() => { carregar() }, [carregar])
  useEffect(() => { setLimite(POR_PAGINA) }, [periodo, busca])

  const doPeriodo = pedidos.filter((p) => p.data >= periodo.inicio && p.data <= periodo.fim)
  const ligadas = new Set(pedidos.map((p) => p.comanda_id).filter(Boolean))
  // comandas sem pedido: só a partir do dia do primeiro pedido recebido (antes disso a integração não existia)
  const soSistema = primeiroDia
    ? comandas.filter((c) => c.data >= periodo.inicio && c.data <= periodo.fim && c.data >= primeiroDia && c.status !== 'cancelado' && !ligadas.has(c.id))
    : []
  const conta = (s: SituacaoConciliacao) => doPeriodo.filter((p) => p.conciliacao === s)
  const soma = (l: PedidoExterno[]) => l.reduce((s, p) => s + Number(p.total ?? 0), 0)
  const validos = doPeriodo.filter((p) => !p.teste && p.conciliacao !== 'ignorado')
  const termo = busca.trim().toLowerCase().replace(/^#/, '')
  const casa = (p: PedidoExterno) => !termo || [p.numero, p.id_externo, p.cliente_nome, p.cliente_telefone, p.origem, ...(p.referencias ?? []),
    p.total != null ? brl(p.total) : null, comandas.find((c) => c.id === p.comanda_id)?.numero?.toString()]
    .some((v) => v != null && String(v).toLowerCase().includes(termo))
  const listaCompleta = (filtro === 'todos' ? doPeriodo : filtro === 'so_sistema' ? [] : conta(filtro)).filter(casa)
  const lista = listaCompleta.slice(0, limite)
  const soSistemaFiltrado = soSistema.filter((c) => !termo || [c.numero, c.codigo_externo, brl(totalComanda(c))].some((v) => v != null && String(v).toLowerCase().includes(termo)))

  const [conciliando, setConciliando] = useState(false)
  const reconciliar = async () => {
    setConciliando(true)
    let depois = 0, total = 0
    for (;;) {
      const { data, error } = await supabase.rpc('pedidos_externos_reconciliar_lote', { p_integracao: ID, p_inicio: periodo.inicio, p_fim: periodo.fim, p_depois_de: depois })
      if (error) { setConciliando(false); return avisar(mensagemErro(error), 'erro') }
      const r = data as { conciliados: number; ultimo_id: number; restantes: number }
      total += r.conciliados; depois = r.ultimo_id
      if (r.restantes === 0 || r.conciliados === 0) break
    }
    setConciliando(false)
    avisar(`${num(total)} pedido(s) conciliado(s) de novo.`)
    carregar()
  }

  const kpis: { f: Filtro; rotulo: string; qtd: number; valor?: number }[] = [
    { f: 'todos', rotulo: 'Recebidos', qtd: validos.length, valor: soma(validos.filter((p) => !p.cancelado)) },
    { f: 'conciliado', rotulo: 'Conciliados', qtd: conta('conciliado').length, valor: soma(conta('conciliado')) },
    { f: 'divergente', rotulo: 'Divergentes', qtd: conta('divergente').length, valor: soma(conta('divergente')) },
    { f: 'pendente', rotulo: 'Só no Multipedidos', qtd: conta('pendente').length, valor: soma(conta('pendente')) },
    { f: 'so_sistema', rotulo: 'Só no sistema', qtd: soSistema.length, valor: soSistema.reduce((s, c) => s + totalComanda(c), 0) },
    { f: 'cancelado', rotulo: 'Cancelados', qtd: conta('cancelado').length },
  ]

  const exportar = () => baixarCsv(`multipedidos_${periodo.inicio}_${periodo.fim}.csv`, [
    ['Data', 'Hora', 'Pedido', 'ID Multipedidos', 'Origem', 'Modalidade', 'Cliente', 'Pagamento', 'Total', 'Situação', 'Comanda', 'Valor comanda', 'Diferença', 'Motivo'],
    ...doPeriodo.map((p) => {
      const c = comandas.find((x) => x.id === p.comanda_id)
      return [p.data, p.criado_origem ? dataHoraBR(p.criado_origem).split(' ').pop() ?? '' : '', p.numero ?? '', p.id_externo, p.origem ?? '', p.modalidade ?? '',
        p.cliente_nome ?? '', p.forma_pagamento ?? '', Number(p.total ?? 0), SITUACAO[p.conciliacao].rotulo, c ? c.numero : '', c ? totalComanda(c) : '', p.diferenca ?? '', p.conciliacao_motivo ?? '']
    }),
    ...soSistema.map((c) => [c.data, '', '', '', cad.nomeCanal(c.canal_id), '', '', '', '', 'Só no sistema', c.numero, totalComanda(c), '', 'Comanda sem pedido no Multipedidos']),
  ])

  return (
    <Cartao className="sem-padding" titulo="Pedidos e conciliação"
      acoes={<>
        <Periodo valor={periodo} aoMudar={setPeriodo} />
        <Botao onClick={reconciliar} disabled={conciliando}>{conciliando ? 'Conciliando…' : 'Conciliar de novo'}</Botao>
        <Botao disabled={!doPeriodo.length && !soSistema.length} onClick={exportar}>Exportar CSV</Botao>
      </>}>
      <div className="integ-corpo">
        <div className="kpis-compactos kpis-filtro" role="group" aria-label="Filtrar por situação">
          {kpis.map((k) => (
            <button key={k.f} type="button" className={filtro === k.f ? 'ativo' : ''} aria-pressed={filtro === k.f} onClick={() => setFiltro(k.f)}>
              <span className="kpi-rotulo">{k.rotulo}</span>
              <strong>{num(k.qtd)}</strong>
              {k.valor != null && <small className="kpi-detalhe">{brl(k.valor)}</small>}
            </button>
          ))}
        </div>
        {!canaisMapeados.length && <Alerta>Os canais de comanda da integração não estão configurados (Sistema → Integrações): a conciliação procura em qualquer canal.</Alerta>}
        <Entrada type="search" value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar por nº do pedido, código da plataforma, cliente, nº da comanda ou valor" aria-label="Buscar pedido" />
      </div>

      {carregando ? <Carregando /> : filtro === 'so_sistema' ? (
        soSistemaFiltrado.length === 0 ? <Vazio>Nenhuma comanda sem pedido no Multipedidos nesse período.</Vazio> : (
          <table className="tabela tabela-quebra">
            <thead><tr><th>Comanda</th><th>Data</th><th>Canal</th><th>Código externo</th><th className="n">Valor</th></tr></thead>
            <tbody>
              {soSistemaFiltrado.map((c) => (
                <tr key={c.id}>
                  <td className="forte">Nº {c.numero}</td>
                  <td data-rotulo="Data">{dataBR(c.data)}{c.turno && <small className="sub">{c.turno}</small>}</td>
                  <td data-rotulo="Canal">{cad.nomeCanal(c.canal_id)}</td>
                  <td data-rotulo="Código externo">{c.codigo_externo || '—'}</td>
                  <td className="n" data-rotulo="Valor">{brl(totalComanda(c))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      ) : lista.length === 0 ? (
        <Vazio>{termo ? 'Nenhum pedido encontrado com essa busca.' : pedidos.length ? 'Nenhum pedido nessa situação.' : integ.ultimo_evento_em ? 'Nenhum pedido nesse período.' : 'Nenhum pedido recebido ainda.'}</Vazio>
      ) : (
        <table className="tabela tabela-quebra">
          <thead><tr><th>Pedido</th><th>Data</th><th>Pagamento</th><th className="n">Total</th><th>Comanda</th><th>Situação</th><th /></tr></thead>
          <tbody>
            {lista.map((p) => {
              const c = comandas.find((x) => x.id === p.comanda_id)
              const sit = SITUACAO[p.conciliacao]
              return (
                <tr key={p.id} className={p.conciliacao === 'ignorado' ? 'inativa' : ''}>
                  <td className="forte">
                    {p.numero ? `#${p.numero}` : p.id_externo}{p.teste && <> <Selo tom="info">teste</Selo></>}
                    <small className="sub">{[traduz(ORIGEM, p.origem), traduz(MODALIDADE, p.modalidade)].filter(Boolean).join(' · ') || '—'}{refCurta(p) && ` · ref. ${refCurta(p)}`}</small>
                    {p.cliente_nome && <small className="sub">{p.cliente_nome}</small>}
                  </td>
                  <td data-rotulo="Data">{dataBR(p.data)}{p.criado_origem && <small className="sub">{new Date(p.criado_origem).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}</small>}</td>
                  <td data-rotulo="Pagamento">{p.forma_pagamento || '—'}{p.nfce?.numero && <small className="sub">NFC-e {p.nfce.numero}</small>}</td>
                  <td className="n" data-rotulo="Total">{p.total != null ? brl(p.total) : '—'}</td>
                  <td data-rotulo="Comanda">
                    {p.comanda_id ? <>Nº {c?.numero ?? p.comanda_id}{c && <small className="sub">{cad.nomeCanal(c.canal_id)} · {brl(totalComanda(c))}</small>}{p.conciliacao_regra && <small className="sub">{REGRA[p.conciliacao_regra]}</small>}</> : '—'}
                  </td>
                  <td data-rotulo="Situação">
                    <Selo tom={sit.tom}>{sit.rotulo}</Selo>
                    {p.status && <small className="sub">Status: {traduz(STATUS, p.status)}</small>}
                    {p.conciliacao_motivo && p.conciliacao !== 'conciliado' && <small className="sub">{p.conciliacao_motivo}</small>}
                  </td>
                  <td className="n"><button className="link" onClick={() => setAberto(p)}>detalhes</button></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {filtro !== 'so_sistema' && listaCompleta.length > lista.length && (
        <div className="integ-corpo">
          <Botao variante="fantasma" onClick={() => setLimite(limite + POR_PAGINA)}>Mostrar mais ({num(listaCompleta.length - lista.length)} restantes)</Botao>
        </div>
      )}
      {aberto && <DetalhePedido pedido={aberto} comandas={comandas} aoFechar={() => setAberto(null)} aoMudar={() => { setAberto(null); carregar() }} />}
    </Cartao>
  )
}

function DetalhePedido({ pedido: p, comandas, aoFechar, aoMudar }: { pedido: PedidoExterno; comandas: ComandaResumo[]; aoFechar: () => void; aoMudar: () => void }) {
  const cad = useCadastros()
  const { avisar } = useAvisos()
  const [escolha, setEscolha] = useState<string>('')
  const [opcoes, setOpcoes] = useState<ComandaResumo[]>([])
  const [verJson, setVerJson] = useState(false)

  // comandas do dia (±1) de qualquer canal, para ligar à mão
  useEffect(() => {
    supabase.from('comandas').select('id,data,numero,turno,canal_id,valor_comanda,taxa_entrega,desconto,codigo_externo,status')
      .gte('data', somarDias(p.data, -1)).lte('data', somarDias(p.data, 1)).order('data')
      .then(({ data }) => setOpcoes((data as ComandaResumo[]) ?? []))
  }, [p.data])

  const rpc = async (fn: string, args: Record<string, unknown>, ok: string) => {
    const { error } = await supabase.rpc(fn, args)
    if (error) return avisar(mensagemErro(error), 'erro')
    avisar(ok); aoMudar()
  }
  const c = comandas.find((x) => x.id === p.comanda_id) ?? opcoes.find((x) => x.id === p.comanda_id)
  const itens = Array.isArray(p.itens) ? (p.itens as Record<string, unknown>[]) : []
  const txt = (o: Record<string, unknown>, ks: string[]) => ks.map((k) => o[k]).find((v) => v != null && v !== '') as string | number | undefined

  const dados = (p.dados && typeof p.dados === 'object' ? p.dados : {}) as Record<string, unknown>
  const endereco = txt(dados, ['address', 'endereco', 'endereco_completo'])
  const bairro = txt(dados, ['bairro', 'neighborhood'])
  const referencia = txt(dados, ['address_ref', 'referencia', 'complemento'])
  const valorItem = (it: Record<string, unknown>) => {
    const v = txt(it, ['item_sub_total', 'total', 'valor_total', 'valor', 'preco', 'price'])
    return v != null ? Number(String(v).replace(',', '.')) : null
  }
  const sit = SITUACAO[p.conciliacao]

  return (
    <Modal aberto largo aoFechar={aoFechar} titulo={`Pedido ${p.numero ? `#${p.numero}` : p.id_externo}`}
      rodape={<Botao variante="fantasma" onClick={aoFechar}>Fechar</Botao>}>
      <div className="ped-grade">
        <section className="ped-bloco">
          <h4>Pedido</h4>
          <dl className="ped-campos">
            <div><dt>ID no Multipedidos</dt><dd>{p.id_externo}</dd></div>
            {refCurta(p) && <div><dt>Código na plataforma</dt><dd>{refCurta(p)}</dd></div>}
            <div><dt>Data e hora</dt><dd>{p.criado_origem ? dataHoraBR(p.criado_origem) : dataBR(p.data)}</dd></div>
            <div><dt>Status</dt><dd>{traduz(STATUS, p.status) || '—'}{p.cancelado && <> <Selo tom="erro">cancelado</Selo></>}</dd></div>
            <div><dt>Origem</dt><dd>{traduz(ORIGEM, p.origem) || '—'}</dd></div>
            <div><dt>Modalidade</dt><dd>{traduz(MODALIDADE, p.modalidade) || '—'}</dd></div>
          </dl>
        </section>

        <section className="ped-bloco">
          <h4>Cliente</h4>
          <dl className="ped-campos ped-campos-1">
            <div><dt>Nome</dt><dd>{p.cliente_nome || '—'}{p.cliente_id ? <small className="sub"><Link to="/clientes">No cadastro de clientes</Link></small> : null}</dd></div>
            <div><dt>Telefone</dt><dd>{p.cliente_telefone || '—'}</dd></div>
            {endereco != null && <div><dt>Endereço</dt><dd>{String(endereco)}{referencia ? <small className="sub">Ref.: {String(referencia)}</small> : null}</dd></div>}
            {endereco == null && bairro != null && <div><dt>Bairro</dt><dd>{String(bairro)}</dd></div>}
          </dl>
        </section>

        <section className="ped-bloco">
          <h4>Valores</h4>
          <dl className="ped-extrato">
            <div><dt>Itens</dt><dd>{brl(p.subtotal)}</dd></div>
            <div><dt>Entrega</dt><dd>{brl(p.taxa_entrega)}</dd></div>
            <div><dt>Taxa de serviço</dt><dd>{brl(p.taxa_servico)}</dd></div>
            <div><dt>Desconto</dt><dd>{Number(p.desconto ?? 0) ? `− ${brl(p.desconto)}` : brl(0)}</dd></div>
            <div className="ped-total"><dt>Total pago pelo cliente</dt><dd>{p.total != null ? brl(p.total) : '—'}</dd></div>
          </dl>
        </section>

        <section className="ped-bloco">
          <h4>Pagamento e nota</h4>
          <dl className="ped-campos ped-campos-1">
            <div><dt>Forma de pagamento</dt><dd>{p.forma_pagamento || '—'}</dd></div>
            <div><dt>NFC-e</dt><dd>{p.nfce?.numero ? `Nº ${p.nfce.numero}${p.nfce.serie ? ` · série ${p.nfce.serie}` : ''}` : 'Não emitida (ou ainda não recebida)'}</dd></div>
            {p.nfce?.chave && <div><dt>Chave de acesso</dt><dd className="quebra ped-chave">{p.nfce.chave}</dd></div>}
          </dl>
        </section>

        {itens.length > 0 && (
          <section className="ped-bloco ped-largo">
            <h4>Itens <small className="tenue">({num(itens.length)})</small></h4>
            <ul className="ped-itens">
              {itens.map((it, i) => (
                <li key={i}>
                  <span className="ped-qtd">{txt(it, ['quantity', 'quantidade', 'qtd']) ?? 1}×</span>
                  <span className="ped-item">{txt(it, ['menu_name', 'nome', 'name', 'descricao', 'produto', 'title']) ?? 'Item'}
                    {txt(it, ['notes', 'observacao', 'obs']) ? <small className="sub">{String(txt(it, ['notes', 'observacao', 'obs']))}</small> : null}</span>
                  <span className="ped-valor">{valorItem(it) != null ? brl(valorItem(it)) : ''}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className={`ped-bloco ped-largo ped-conc ped-conc-${p.conciliacao}`}>
          <h4>Conciliação</h4>
          <div className="ped-conc-topo">
            <Selo tom={sit.tom}>{sit.rotulo}</Selo>
            <div>
              {c ? <>Comanda <strong>nº {c.numero}</strong> de {dataBR(c.data)} · {cad.nomeCanal(c.canal_id)} · {brl(totalComanda(c))}
                {p.conciliacao_regra && <small className="sub">Ligado {REGRA[p.conciliacao_regra]?.replace(/^ligado /, '')}</small>}</> : 'Nenhuma comanda ligada.'}
              {p.conciliacao_motivo && p.conciliacao !== 'conciliado' && <small className="sub">{p.conciliacao_motivo}</small>}
            </div>
          </div>
          <div className="integ-ligar">
            <Selecao value={escolha} onChange={(e) => setEscolha(e.target.value)} aria-label="Comanda para ligar">
              <option value="">{c ? 'Trocar por outra comanda…' : 'Escolha uma comanda para ligar…'}</option>
              {opcoes.filter((o) => o.id !== p.comanda_id).map((o) => (
                <option key={o.id} value={o.id}>{dataBR(o.data, true)} · nº {o.numero} · {cad.nomeCanal(o.canal_id)} · {brl(totalComanda(o))}{o.status === 'cancelado' ? ' · cancelada' : ''}</option>
              ))}
            </Selecao>
            <Botao variante="primario" disabled={!escolha} onClick={() => rpc('pedido_externo_vincular', { p_pedido: p.id, p_comanda: Number(escolha) }, 'Pedido ligado à comanda.')}>Ligar</Botao>
          </div>
          <div className="integ-acoes">
            {p.conciliacao_manual && p.conciliacao !== 'ignorado' && <Botao variante="fantasma" onClick={() => rpc('pedido_externo_vincular', { p_pedido: p.id, p_comanda: null }, 'Voltou para a conciliação automática.')}>Voltar ao automático</Botao>}
            {p.conciliacao === 'ignorado'
              ? <Botao variante="fantasma" onClick={() => rpc('pedido_externo_ignorar', { p_pedido: p.id, p_ignorar: false }, 'Pedido voltou a ser considerado.')}>Voltar a considerar</Botao>
              : <Botao variante="fantasma" onClick={() => rpc('pedido_externo_ignorar', { p_pedido: p.id, p_ignorar: true, p_motivo: 'Ignorado à mão' }, 'Pedido ignorado na conciliação.')}>Ignorar na conciliação</Botao>}
            <Botao variante="fantasma" onClick={() => setVerJson(!verJson)}>{verJson ? 'Esconder envio original' : 'Ver envio original'}</Botao>
          </div>
        </section>
      </div>
      {verJson && <pre className="json-bruto">{JSON.stringify(p.dados, null, 2)}</pre>}
    </Modal>
  )
}

// ---------------------------------------------------------------- registro de envios (admin)
