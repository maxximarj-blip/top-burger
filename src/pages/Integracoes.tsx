// Sistema → Integrações: conexão com o Multipedidos (webhook) e conciliação
// dos pedidos recebidos com as comandas lançadas no sistema.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Periodo, type Intervalo } from '../components/Periodo'
import { Alerta, Botao, Cabecalho, Campo, Carregando, Cartao, Modal, Opcoes, Selecao, Selo, Vazio, useAvisos } from '../components/ui'
import { useAuth } from '../lib/auth'
import { useCadastros } from '../lib/cadastros'
import { baixarCsv, brl, dataBR, dataHoraBR, fimMes, hoje, inicioMes, num, somarDias } from '../lib/format'
import { mensagemErro, supabase } from '../lib/supabase'
import type { Comanda, Integracao, IntegracaoEvento, PedidoExterno, SituacaoConciliacao } from '../lib/types'

const ID = 'multipedidos'
const COLUNAS_INTEGRACAO = 'id,nome,ativo,empresa_id,config,ultimo_evento_em,criado_em'
const BASE = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/$/, '') ?? ''
const urlWebhook = (evento: string, token: string) => `${BASE}/functions/v1/multipedidos-webhook?evento=${evento}&token=${token}`

const EVENTOS = [
  { evento: 'pedido', nome: 'Pedidos', desc: 'Recebe um POST a cada novo pedido' },
  { evento: 'nfce', nome: 'NFC-e', desc: 'Recebe um POST a cada NFC-e emitida' },
  { evento: 'status', nome: 'Status de pedido', desc: 'Recebe um POST a cada mudança de status' },
] as const

const ORIGENS: { chave: string; rotulo: string }[] = [
  { chave: 'padrao', rotulo: 'Cardápio digital, WhatsApp, balcão (padrão)' },
  { chave: 'ifood', rotulo: 'Pedidos do iFood' },
  { chave: '99', rotulo: 'Pedidos do 99Food' },
  { chave: 'keeta', rotulo: 'Pedidos do Keeta' },
  { chave: 'aiqfome', rotulo: 'Pedidos do aiqfome' },
]

const SITUACAO: Record<SituacaoConciliacao, { rotulo: string; tom: 'ok' | 'alerta' | 'erro' | 'neutro' | 'info' }> = {
  conciliado: { rotulo: 'Conciliado', tom: 'ok' },
  divergente: { rotulo: 'Divergente', tom: 'erro' },
  pendente: { rotulo: 'Só no Multipedidos', tom: 'alerta' },
  cancelado: { rotulo: 'Cancelado', tom: 'neutro' },
  ignorado: { rotulo: 'Ignorado', tom: 'neutro' },
}
const REGRA: Record<string, string> = { codigo: 'pelo código externo', numero: 'pelo número da comanda', valor: 'pelo valor', manual: 'ligado à mão' }

type Filtro = SituacaoConciliacao | 'todos' | 'so_sistema'
type ComandaResumo = Pick<Comanda, 'id' | 'data' | 'numero' | 'turno' | 'canal_id' | 'valor_comanda' | 'taxa_entrega' | 'desconto' | 'codigo_externo' | 'status'>
const totalComanda = (c: ComandaResumo) => Number(c.valor_comanda) + Number(c.taxa_entrega) - Number(c.desconto)

export function Integracoes() {
  const { perfil } = useAuth()
  const admin = perfil?.papel === 'admin'
  const [integ, setInteg] = useState<Integracao | null>(null)
  const [erro, setErro] = useState<string | null>(null)
  const [versao, setVersao] = useState(0)

  const carregar = useCallback(async () => {
    const { data, error } = await supabase.from('integracoes').select(COLUNAS_INTEGRACAO).eq('id', ID).maybeSingle()
    if (error) setErro(mensagemErro(error))
    else { setErro(null); setInteg(data as Integracao | null) }
  }, [])
  useEffect(() => { carregar() }, [carregar])

  return (
    <div className="pagina">
      <Cabecalho titulo="Integrações" subtitulo="Conecte outros sistemas e receba os pedidos automaticamente para conciliar" />
      {erro && <Alerta tom="erro">{erro} — a migration de integrações já foi rodada no Supabase?</Alerta>}
      {!integ && !erro && <Carregando />}
      {integ && (
        <>
          <ConexaoMultipedidos integ={integ} admin={admin} aoMudar={() => { carregar(); setVersao((v) => v + 1) }} />
          <PedidosMultipedidos integ={integ} versao={versao} />
          {admin && <LogEventos versao={versao} aoReprocessar={() => setVersao((v) => v + 1)} />}
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- conexão
function ConexaoMultipedidos({ integ, admin, aoMudar }: { integ: Integracao; admin: boolean; aoMudar: () => void }) {
  const { avisar, confirmar } = useAvisos()
  const cad = useCadastros()
  const [token, setToken] = useState<string | null>(null)
  const [canais, setCanais] = useState<Record<string, number | null>>(integ.config.canais ?? {})
  const [testando, setTestando] = useState(false)
  const [teste, setTeste] = useState<{ ok: boolean; texto: string } | null>(null)

  useEffect(() => {
    if (!admin) return
    supabase.rpc('integracao_token', { p_integracao: ID, p_novo: false }).then(({ data }) => setToken((data as string) ?? null))
  }, [admin])
  useEffect(() => { setCanais(integ.config.canais ?? {}) }, [integ.config.canais])

  const alternar = async () => {
    const ativar = !integ.ativo
    if (!ativar && !(await confirmar({ titulo: 'Desativar integração', texto: <p>Os envios do Multipedidos continuam chegando e ficam no registro, mas não viram pedidos até você ativar de novo.</p>, confirmar: 'Desativar' }))) return
    const { error } = await supabase.from('integracoes').update({ ativo: ativar }).eq('id', ID)
    if (error) return avisar(mensagemErro(error), 'erro')
    avisar(ativar ? 'Integração ativada.' : 'Integração desativada.')
    aoMudar()
  }

  const novoToken = async () => {
    const ok = await confirmar({
      titulo: 'Gerar novo endereço',
      texto: <p>Os endereços atuais param de funcionar na hora. Depois você precisa colar os novos no Multipedidos (nos três eventos). Use isso se o endereço vazou.</p>,
      confirmar: 'Gerar novo', perigo: true,
    })
    if (!ok) return
    const { data, error } = await supabase.rpc('integracao_token', { p_integracao: ID, p_novo: true })
    if (error) return avisar(mensagemErro(error), 'erro')
    setToken(data as string)
    avisar('Novo endereço gerado. Atualize no Multipedidos.')
  }

  const salvarCanais = async () => {
    const { error } = await supabase.from('integracoes').update({ config: { ...integ.config, canais } }).eq('id', ID)
    if (error) return avisar(mensagemErro(error), 'erro')
    avisar('Canais salvos. Use "Conciliar de novo" para aplicar aos pedidos já recebidos.')
    aoMudar()
  }

  const copiar = async (texto: string) => {
    try { await navigator.clipboard.writeText(texto); avisar('Endereço copiado.') } catch { avisar('Não consegui copiar. Selecione o texto e copie.', 'erro') }
  }

  const testar = async () => {
    if (!token) return
    setTestando(true); setTeste(null)
    try {
      const r = await fetch(urlWebhook('pedido', token), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _teste: true, id: `TESTE-${Date.now()}`, numero: 'TESTE', origem: 'Teste do sistema', total: 0, data_criacao: new Date().toISOString() }),
      })
      const corpo = await r.json().catch(() => null)
      if (r.ok) setTeste({ ok: true, texto: integ.ativo ? 'Conexão funcionando: o envio de teste chegou e foi gravado (aparece como "Ignorado").' : 'Conexão funcionando: o envio chegou. Ative a integração para os pedidos começarem a ser lidos.' })
      else if (r.status === 401) setTeste({ ok: false, texto: 'O endereço respondeu, mas recusou o token. Gere o endereço de novo.' })
      else setTeste({ ok: false, texto: `A função respondeu com erro (${r.status}${corpo?.erro ? `: ${corpo.erro}` : ''}).` })
    } catch {
      setTeste({ ok: false, texto: 'Não consegui falar com a função "multipedidos-webhook". Ela já foi publicada no Supabase (com "Verify JWT" desligado)?' })
    }
    setTestando(false)
    aoMudar()
  }

  return (
    <Cartao className="sem-padding" titulo={<>Multipedidos <Selo tom={integ.ativo ? 'ok' : 'neutro'}>{integ.ativo ? 'Ativa' : 'Desativada'}</Selo></>}
      acoes={admin && <Botao variante={integ.ativo ? 'fantasma' : 'primario'} onClick={alternar}>{integ.ativo ? 'Desativar' : 'Ativar integração'}</Botao>}>
      <div className="integ-corpo">
        <p className="integ-status">
          {integ.ultimo_evento_em ? <>Último envio recebido em <strong>{dataHoraBR(integ.ultimo_evento_em)}</strong>.</> : 'Nenhum envio recebido ainda.'}
          {' '}Os pedidos chegam por webhook e são conciliados com as comandas lançadas aqui.
        </p>

        {admin && (
          <>
            <h3 className="sub-titulo">Endereços para colar no Multipedidos</h3>
            <div className="integ-urls">
              {EVENTOS.map((e) => (
                <div key={e.evento} className="integ-url">
                  <div>
                    <strong>{e.nome}</strong>
                    <small className="sub">{e.desc}</small>
                  </div>
                  <code aria-label={`Endereço ${e.nome}`}>{token ? urlWebhook(e.evento, token) : '…'}</code>
                  <Botao disabled={!token} onClick={() => token && copiar(urlWebhook(e.evento, token))}>Copiar</Botao>
                </div>
              ))}
            </div>
            <div className="integ-acoes">
              <Botao onClick={testar} disabled={!token || testando}>{testando ? 'Testando…' : 'Testar conexão'}</Botao>
              <Botao variante="fantasma" onClick={novoToken}>Gerar novo endereço</Botao>
            </div>
            {teste && <Alerta tom={teste.ok ? 'ok' : 'erro'}>{teste.texto}</Alerta>}
            <small className="campo-dica">O endereço tem uma chave secreta: não compartilhe. Se vazar, gere um novo e atualize no Multipedidos.</small>

            <details className="integ-passos">
              <summary>Como cadastrar no Multipedidos</summary>
              <ol>
                <li>No Multipedidos, abra <strong>Integrações → Webhook</strong>.</li>
                <li>Em <strong>Pedidos</strong>, clique em <strong>Adicionar destino</strong> e cole o endereço de Pedidos daqui.</li>
                <li>Faça o mesmo em <strong>NFC-e</strong> e em <strong>Status de pedido</strong>, cada um com o seu endereço.</li>
                <li>Volte aqui, clique em <strong>Ativar integração</strong> e faça um pedido de teste no Multipedidos. Ele deve aparecer em "Pedidos recebidos" em segundos.</li>
              </ol>
            </details>

            <h3 className="sub-titulo">Em qual canal de comanda procurar cada pedido</h3>
            <div className="integ-canais">
              {ORIGENS.map((o) => (
                <Campo key={o.chave} rotulo={o.rotulo}>
                  <Selecao value={canais[o.chave] ?? ''} aria-label={o.rotulo}
                    onChange={(ev) => setCanais({ ...canais, [o.chave]: ev.target.value ? Number(ev.target.value) : null })}>
                    <option value="">Qualquer canal</option>
                    {cad.canais.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
                  </Selecao>
                </Campo>
              ))}
            </div>
            <Botao onClick={salvarCanais}>Salvar canais</Botao>
          </>
        )}
      </div>
    </Cartao>
  )
}

// ---------------------------------------------------------------- pedidos e conciliação
function PedidosMultipedidos({ integ, versao }: { integ: Integracao; versao: number }) {
  const cad = useCadastros()
  const { avisar } = useAvisos()
  const [periodo, setPeriodo] = useState<Intervalo>({ inicio: inicioMes(hoje()), fim: fimMes(hoje()) })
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
  useEffect(() => { carregar() }, [carregar, versao])

  const doPeriodo = pedidos.filter((p) => p.data >= periodo.inicio && p.data <= periodo.fim)
  const ligadas = new Set(pedidos.map((p) => p.comanda_id).filter(Boolean))
  // comandas sem pedido: só a partir do dia do primeiro pedido recebido (antes disso a integração não existia)
  const soSistema = primeiroDia
    ? comandas.filter((c) => c.data >= periodo.inicio && c.data <= periodo.fim && c.data >= primeiroDia && c.status !== 'cancelado' && !ligadas.has(c.id))
    : []
  const conta = (s: SituacaoConciliacao) => doPeriodo.filter((p) => p.conciliacao === s)
  const soma = (l: PedidoExterno[]) => l.reduce((s, p) => s + Number(p.total ?? 0), 0)
  const validos = doPeriodo.filter((p) => !p.teste && p.conciliacao !== 'ignorado')
  const lista = filtro === 'todos' ? doPeriodo : filtro === 'so_sistema' ? [] : conta(filtro)

  const reconciliar = async () => {
    const { data, error } = await supabase.rpc('pedidos_externos_reconciliar', { p_integracao: ID, p_inicio: periodo.inicio, p_fim: periodo.fim })
    if (error) return avisar(mensagemErro(error), 'erro')
    avisar(`${num(data as number)} pedido(s) conciliado(s) de novo.`)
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
    <Cartao className="sem-padding" titulo="Pedidos recebidos e conciliação"
      acoes={<>
        <Periodo valor={periodo} aoMudar={setPeriodo} />
        <Botao onClick={reconciliar}>Conciliar de novo</Botao>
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
        {!canaisMapeados.length && <Alerta>Escolha os canais de comanda na conexão acima para a conciliação procurar as comandas certas.</Alerta>}
      </div>

      {carregando ? <Carregando /> : filtro === 'so_sistema' ? (
        soSistema.length === 0 ? <Vazio>Nenhuma comanda sem pedido no Multipedidos nesse período.</Vazio> : (
          <table className="tabela tabela-quebra">
            <thead><tr><th>Comanda</th><th>Data</th><th>Canal</th><th>Código externo</th><th className="n">Valor</th></tr></thead>
            <tbody>
              {soSistema.map((c) => (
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
        <Vazio>{pedidos.length ? 'Nenhum pedido nessa situação.' : integ.ultimo_evento_em ? 'Nenhum pedido nesse período.' : 'Nenhum pedido recebido ainda. Cadastre os endereços no Multipedidos e ative a integração.'}</Vazio>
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
                    <small className="sub">{[p.origem, p.modalidade].filter(Boolean).join(' · ') || '—'}</small>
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
                    {p.status && <small className="sub">Status: {p.status}</small>}
                    {p.conciliacao_motivo && p.conciliacao !== 'conciliado' && <small className="sub">{p.conciliacao_motivo}</small>}
                  </td>
                  <td className="n"><button className="link" onClick={() => setAberto(p)}>detalhes</button></td>
                </tr>
              )
            })}
          </tbody>
        </table>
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

  return (
    <Modal aberto largo aoFechar={aoFechar} titulo={`Pedido ${p.numero ? `#${p.numero}` : p.id_externo}`}
      rodape={<Botao variante="fantasma" onClick={aoFechar}>Fechar</Botao>}>
      <div className="grade-3 detalhe-pedido">
        <div><small className="tenue">ID no Multipedidos</small><div>{p.id_externo}</div></div>
        <div><small className="tenue">Data e hora</small><div>{p.criado_origem ? dataHoraBR(p.criado_origem) : dataBR(p.data)}</div></div>
        <div><small className="tenue">Status</small><div>{p.status || '—'}{p.cancelado && <> <Selo tom="erro">cancelado</Selo></>}</div></div>
        <div><small className="tenue">Origem / modalidade</small><div>{[p.origem, p.modalidade].filter(Boolean).join(' · ') || '—'}</div></div>
        <div><small className="tenue">Cliente</small><div>{p.cliente_nome || '—'}{p.cliente_telefone && <small className="sub">{p.cliente_telefone}</small>}</div></div>
        <div><small className="tenue">Pagamento</small><div>{p.forma_pagamento || '—'}</div></div>
        <div><small className="tenue">Subtotal · entrega · desconto</small><div>{brl(p.subtotal)} · {brl(p.taxa_entrega)} · {brl(p.desconto)}</div></div>
        <div><small className="tenue">Total</small><div className="forte">{p.total != null ? brl(p.total) : '—'}</div></div>
        <div><small className="tenue">NFC-e</small><div>{p.nfce?.numero ? `Nº ${p.nfce.numero}` : '—'}{p.nfce?.chave && <small className="sub quebra">{p.nfce.chave}</small>}</div></div>
      </div>

      {itens.length > 0 && (
        <>
          <h3 className="sub-titulo">Itens</h3>
          <table className="tabela tabela-mini tabela-quebra">
            <tbody>
              {itens.map((it, i) => (
                <tr key={i}>
                  <td>{txt(it, ['quantidade', 'qtd', 'quantity']) ?? 1}× {txt(it, ['nome', 'name', 'descricao', 'produto', 'title']) ?? 'Item'}</td>
                  <td className="n">{txt(it, ['total', 'valor_total', 'valor', 'preco', 'price']) != null ? brl(Number(String(txt(it, ['total', 'valor_total', 'valor', 'preco', 'price'])).replace(',', '.'))) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3 className="sub-titulo">Conciliação</h3>
      <p>
        <Selo tom={SITUACAO[p.conciliacao].tom}>{SITUACAO[p.conciliacao].rotulo}</Selo>{' '}
        {c ? <>Comanda nº {c.numero} de {dataBR(c.data)} ({cad.nomeCanal(c.canal_id)}, {brl(totalComanda(c))}){p.conciliacao_regra && <>, {REGRA[p.conciliacao_regra]}</>}.</> : 'Sem comanda ligada.'}
        {p.conciliacao_motivo && <small className="sub">{p.conciliacao_motivo}</small>}
      </p>
      <div className="integ-ligar">
        <Selecao value={escolha} onChange={(e) => setEscolha(e.target.value)} aria-label="Comanda para ligar">
          <option value="">Escolha uma comanda para ligar…</option>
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
      {verJson && <pre className="json-bruto">{JSON.stringify(p.dados, null, 2)}</pre>}
    </Modal>
  )
}

// ---------------------------------------------------------------- registro de envios (admin)
function LogEventos({ versao, aoReprocessar }: { versao: number; aoReprocessar: () => void }) {
  const { avisar, confirmar } = useAvisos()
  const [eventos, setEventos] = useState<IntegracaoEvento[]>([])
  const [limite, setLimite] = useState(30)
  const [aberto, setAberto] = useState<IntegracaoEvento | null>(null)
  const [situacao, setSituacao] = useState<'todos' | 'erro'>('todos')

  const carregar = useCallback(async () => {
    let q = supabase.from('integracao_eventos').select('*').eq('integracao_id', ID).order('recebido_em', { ascending: false }).limit(limite)
    if (situacao === 'erro') q = q.eq('status', 'erro')
    const { data } = await q
    setEventos((data as IntegracaoEvento[]) ?? [])
  }, [limite, situacao])
  useEffect(() => { carregar() }, [carregar, versao])

  const reprocessar = async () => {
    if (!(await confirmar({ titulo: 'Reprocessar envios', texto: <p>Lê de novo todos os envios recebidos e atualiza os pedidos. Os vínculos feitos à mão são mantidos.</p>, confirmar: 'Reprocessar' }))) return
    const { data, error } = await supabase.rpc('integracao_reprocessar', { p_integracao: ID, p_desde: null })
    if (error) return avisar(mensagemErro(error), 'erro')
    const r = data as { processados: number; erros: number }
    avisar(`${num(r.processados)} envio(s) lido(s)${r.erros ? `, ${num(r.erros)} com erro` : ''}.`)
    aoReprocessar()
  }

  const NOME_EVENTO: Record<string, string> = { pedido: 'Pedido', nfce: 'NFC-e', status: 'Status', desconhecido: 'Não identificado' }
  const TOM: Record<string, 'ok' | 'erro' | 'neutro' | 'alerta'> = { processado: 'ok', erro: 'erro', ignorado: 'neutro', pendente: 'alerta' }

  return (
    <Cartao className="sem-padding" titulo="Registro de envios recebidos"
      acoes={<>
        <Opcoes nome="Filtrar envios" valor={situacao} aoMudar={setSituacao} opcoes={[{ valor: 'todos', rotulo: 'Todos' }, { valor: 'erro', rotulo: 'Com erro' }]} />
        <Botao onClick={reprocessar}>Reprocessar</Botao>
      </>}>
      {eventos.length === 0 ? <Vazio>Nenhum envio {situacao === 'erro' ? 'com erro' : 'recebido ainda'}.</Vazio> : (
        <table className="tabela tabela-quebra">
          <thead><tr><th>Recebido em</th><th>Evento</th><th>Situação</th><th /></tr></thead>
          <tbody>
            {eventos.map((e) => (
              <tr key={e.id}>
                <td className="forte">{dataHoraBR(e.recebido_em)}</td>
                <td data-rotulo="Evento">{NOME_EVENTO[e.evento] ?? e.evento}</td>
                <td data-rotulo="Situação"><Selo tom={TOM[e.status]}>{e.status}</Selo>{e.erro && <small className="sub">{e.erro}</small>}</td>
                <td className="n"><button className="link" onClick={() => setAberto(e)}>ver envio</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {eventos.length >= limite && <div className="integ-corpo"><Botao variante="fantasma" onClick={() => setLimite(limite + 50)}>Mostrar mais</Botao></div>}
      {aberto && (
        <Modal aberto largo aoFechar={() => setAberto(null)} titulo={`Envio de ${dataHoraBR(aberto.recebido_em)}`} rodape={<Botao variante="fantasma" onClick={() => setAberto(null)}>Fechar</Botao>}>
          {aberto.erro && <Alerta tom="erro">{aberto.erro}</Alerta>}
          {aberto.cabecalhos && <small className="sub">Enviado por: {aberto.cabecalhos['user-agent'] ?? '—'}</small>}
          <pre className="json-bruto">{JSON.stringify(aberto.payload, null, 2)}</pre>
        </Modal>
      )}
    </Cartao>
  )
}
