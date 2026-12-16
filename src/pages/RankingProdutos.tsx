// Análises → Ranking de produtos: o que mais sai, a partir dos itens dos pedidos do Multipedidos.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Periodo, type Intervalo } from '../components/Periodo'
import { Alerta, Botao, Cabecalho, Carregando, Cartao, Kpi, Opcoes, Selo, Vazio } from '../components/ui'
import { baixarCsv, brl, dataBR, fimMes, hoje, inicioMes, num, pct } from '../lib/format'
import { mensagemErro, supabase } from '../lib/supabase'

interface Produto {
  chave: string
  nome: string
  combo: boolean
  qtd: number
  valor: number
  pedidos: number
  qtd_manha: number
  qtd_tarde: number
  qtd_noite: number
  qtd_ant: number
  valor_ant: number
}
interface Ranking {
  inicio: string
  fim: string
  anterior_inicio: string
  anterior_fim: string
  resumo: { pedidos: number; pedidos_com_itens: number; total_pedidos: number }
  resumo_anterior: { pedidos: number; total_pedidos: number }
  origens: { origem: string; pedidos: number; total: number }[]
  produtos: Produto[]
}
type Medida = 'qtd' | 'valor'
type Classe = 'A' | 'B' | 'C'

const TURNOS = [
  { chave: 'qtd_manha', nome: 'Manhã', faixa: 'até 11h59' },
  { chave: 'qtd_tarde', nome: 'Tarde', faixa: '12h às 17h59' },
  { chave: 'qtd_noite', nome: 'Noite', faixa: 'a partir das 18h' },
] as const

/** variação % com sinal, ou null quando não há base */
function variacao(atual: number, anterior: number) {
  if (!anterior) return null
  return (atual - anterior) / anterior
}

export function RankingProdutos() {
  const [periodo, setPeriodo] = useState<Intervalo>({ inicio: inicioMes(hoje()), fim: fimMes(hoje()) })
  const [origem, setOrigem] = useState<string>('')
  const [dados, setDados] = useState<Ranking | null>(null)
  const [erro, setErro] = useState<string | null>(null)
  const [carregando, setCarregando] = useState(true)

  const carregar = useCallback(async () => {
    setCarregando(true)
    // período futuro conta só até hoje (o anterior fica do mesmo tamanho)
    const fim = periodo.fim > hoje() && periodo.inicio <= hoje() ? hoje() : periodo.fim
    const { data, error } = await supabase.rpc('ranking_produtos', { p_inicio: periodo.inicio, p_fim: fim, p_origem: origem || null })
    if (error) setErro(mensagemErro(error))
    else { setErro(null); setDados(data as Ranking) }
    setCarregando(false)
  }, [periodo, origem])
  useEffect(() => { carregar() }, [carregar])

  const produtos = useMemo(() => (dados?.produtos ?? []).filter((p) => p.qtd > 0), [dados])
  const itens = produtos.reduce((s, p) => s + Number(p.qtd), 0)
  const fatItens = produtos.reduce((s, p) => s + Number(p.valor), 0)
  const r = dados?.resumo
  const ant = dados?.resumo_anterior

  // curva ABC pelo faturamento (todos os itens): A = 80% do faturamento, B = até 95%, C = o resto
  const abc = useMemo(() => {
    const m = new Map<string, Classe>()
    let acum = 0
    for (const p of [...produtos].sort((a, b) => b.valor - a.valor)) {
      const antes = acum
      acum += Number(p.valor)
      m.set(p.chave, fatItens && antes / fatItens < 0.8 ? 'A' : fatItens && antes / fatItens < 0.95 ? 'B' : 'C')
    }
    return m
  }, [produtos, fatItens])
  const qtdA = [...abc.values()].filter((c) => c === 'A').length

  const origensDisponiveis = dados?.origens.map((o) => o.origem) ?? []

  const exportar = () => baixarCsv(`ranking_produtos_${periodo.inicio}_${periodo.fim}.csv`, [
    ['Posição (faturamento)', 'Produto', 'Tipo', 'Curva ABC', 'Quantidade', 'Faturamento', 'Pedidos', 'Manhã', 'Tarde', 'Noite', 'Qtd período anterior', 'Faturamento período anterior'],
    ...[...produtos].sort((a, b) => b.valor - a.valor).map((p, i) => [
      i + 1, p.nome, p.combo ? 'Combo' : 'Produto', abc.get(p.chave) ?? '', Number(p.qtd), Number(p.valor), p.pedidos,
      Number(p.qtd_manha), Number(p.qtd_tarde), Number(p.qtd_noite), Number(p.qtd_ant), Number(p.valor_ant)]),
  ])

  return (
    <div className="pagina">
      <Cabecalho titulo="Ranking de produtos" subtitulo="O que mais sai, a partir dos itens dos pedidos do Multipedidos" />

      <Cartao className="sem-padding ranking-filtros" titulo="Período e origem"
        acoes={<>
          <Periodo valor={periodo} aoMudar={setPeriodo} />
          <Botao disabled={!produtos.length} onClick={exportar}>Exportar CSV</Botao>
        </>}>
        <div className="integ-corpo">
          <Opcoes nome="Origem dos pedidos" valor={origem} aoMudar={setOrigem}
            opcoes={[{ valor: '', rotulo: 'Todas as origens' }, ...origensDisponiveis.map((o) => ({ valor: o, rotulo: o })),
              ...(origem && !origensDisponiveis.includes(origem) ? [{ valor: origem, rotulo: origem }] : [])]} />
        </div>
      </Cartao>

      {erro && <Alerta tom="erro">{erro}</Alerta>}
      {carregando && !dados ? <Carregando /> : dados && r && (
        <>
          <div className="kpis">
            <Kpi destaque rotulo="Pedidos" valor={num(r.pedidos)} detalhe={textoVariacao(r.pedidos, ant?.pedidos ?? 0)} />
            <Kpi rotulo="Itens vendidos" valor={num(itens)} detalhe={`${produtos.length} produtos diferentes`} />
            <Kpi rotulo="Faturamento em itens" valor={brl(fatItens)} detalhe={`Pedidos: ${brl(r.total_pedidos)} com entrega e taxas`} />
            <Kpi rotulo="Ticket médio" valor={brl(r.pedidos ? r.total_pedidos / r.pedidos : 0)} detalhe={`${(r.pedidos_com_itens ? itens / r.pedidos_com_itens : 0).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} itens por pedido`} />
          </div>
          <p className="campo-dica ranking-nota">
            Comparando com {dataBR(dados.anterior_inicio)} a {dataBR(dados.anterior_fim)} (mesmo número de dias, logo antes).
            {r.pedidos > r.pedidos_com_itens && ` ${num(r.pedidos - r.pedidos_com_itens)} pedido(s) chegaram sem itens e ficam fora do ranking.`}
          </p>

          {r.pedidos === 0 ? (
            <Cartao><Vazio>Nenhum pedido do Multipedidos nesse período. Os pedidos aparecem em <Link to="/pedidos-integrados">Pedidos integrados</Link>.</Vazio></Cartao>
          ) : (
            <>
              <div className="ranking-grade">
                <ListaRanking titulo="Produtos mais vendidos" produtos={produtos.filter((p) => !p.combo)} abc={abc} vazio="Nenhum produto avulso no período." />
                <ListaRanking titulo="Combos mais pedidos" produtos={produtos.filter((p) => p.combo)} abc={abc} vazio="Nenhum combo vendido no período." />
              </div>

              <Cartao titulo="Campeões de cada turno">
                <div className="ranking-turnos">
                  {TURNOS.map((t) => {
                    const top = [...produtos].filter((p) => Number(p[t.chave]) > 0).sort((a, b) => Number(b[t.chave]) - Number(a[t.chave])).slice(0, 5)
                    const totalTurno = produtos.reduce((s, p) => s + Number(p[t.chave]), 0)
                    return (
                      <section key={t.chave} className="ped-bloco">
                        <h4>{t.nome} <small className="tenue">· {t.faixa} · {num(totalTurno)} itens</small></h4>
                        {top.length === 0 ? <p className="tenue">Sem vendas.</p> : (
                          <ol className="ranking-mini">
                            {top.map((p) => <li key={p.chave}><span>{p.nome}</span><strong>{num(Number(p[t.chave]))}</strong></li>)}
                          </ol>
                        )}
                      </section>
                    )
                  })}
                </div>
              </Cartao>

              <Cartao titulo="Origem dos pedidos">
                <div className="ranking-origens">
                  {dados.origens.map((o) => {
                    const totalGeral = dados.origens.reduce((s, x) => s + Number(x.total), 0)
                    const parte = totalGeral ? Number(o.total) / totalGeral : 0
                    return (
                      <div key={o.origem} className="ranking-origem">
                        <div className="ranking-origem-topo"><strong>{o.origem}</strong><span>{brl(o.total)} · {num(o.pedidos)} pedidos · {pct(parte)}</span></div>
                        <div className="ranking-barra"><span style={{ width: `${Math.max(parte * 100, 1)}%` }} /></div>
                      </div>
                    )
                  })}
                </div>
                <small className="campo-dica">Faturamento total dos pedidos (itens + entrega + taxas), sem o filtro de origem.</small>
              </Cartao>

              <p className="campo-dica ranking-nota">
                Curva ABC: {num(qtdA)} produto(s) fazem 80% do faturamento em itens (A). B são os que levam até 95%; C, o restante.
                Turno pela hora do pedido. Nomes iguais com maiúsculas ou acentos diferentes são somados juntos.
              </p>
            </>
          )}
        </>
      )}
    </div>
  )
}

function textoVariacao(atual: number, anterior: number) {
  const v = variacao(atual, anterior)
  if (v == null) return anterior === 0 && atual > 0 ? 'Sem pedidos no período anterior' : '—'
  return `${v >= 0 ? '▲' : '▼'} ${pct(Math.abs(v))} vs período anterior`
}

function ListaRanking({ titulo, produtos, abc, vazio }: { titulo: string; produtos: Produto[]; abc: Map<string, Classe>; vazio: string }) {
  const [medida, setMedida] = useState<Medida>('qtd')
  const [todos, setTodos] = useState(false)
  const ordenar = (lista: Produto[], campo: 'qtd' | 'valor' | 'qtd_ant' | 'valor_ant') =>
    [...lista].sort((a, b) => Number(b[campo]) - Number(a[campo]) || a.nome.localeCompare(b.nome))
  const atual = ordenar(produtos, medida)
  const antes = ordenar(produtos.filter((p) => Number(medida === 'qtd' ? p.qtd_ant : p.valor_ant) > 0), medida === 'qtd' ? 'qtd_ant' : 'valor_ant')
  const posAnt = new Map(antes.map((p, i) => [p.chave, i + 1]))
  const maior = Number(atual[0]?.[medida] ?? 0)
  const total = atual.reduce((s, p) => s + Number(p[medida]), 0)
  const mostrar = todos ? atual : atual.slice(0, 10)

  return (
    <Cartao className="sem-padding" titulo={titulo}
      acoes={<Opcoes nome={`Ordenar ${titulo}`} valor={medida} aoMudar={setMedida} opcoes={[{ valor: 'qtd', rotulo: 'Quantidade' }, { valor: 'valor', rotulo: 'Faturamento' }]} />}>
      {atual.length === 0 ? <Vazio>{vazio}</Vazio> : (
        <>
          <ol className="ranking-lista">
            {mostrar.map((p, i) => {
              const pos = i + 1
              const anterior = posAnt.get(p.chave)
              const mov = anterior == null ? null : anterior - pos
              const valor = Number(p[medida])
              return (
                <li key={p.chave} className={pos <= 3 ? `ranking-podio ranking-p${pos}` : ''}>
                  <span className="ranking-pos">{pos}º</span>
                  <div className="ranking-info">
                    <div className="ranking-nome">
                      <strong>{p.nome}</strong>
                      <Selo tom={abc.get(p.chave) === 'A' ? 'ok' : abc.get(p.chave) === 'B' ? 'info' : 'neutro'}>{abc.get(p.chave) ?? 'C'}</Selo>
                      <span className={`ranking-mov ${mov == null ? 'novo' : mov > 0 ? 'sobe' : mov < 0 ? 'desce' : ''}`}
                        title={anterior == null ? 'Não vendeu no período anterior' : `Estava em ${anterior}º no período anterior`}>
                        {mov == null ? 'novo' : mov > 0 ? `▲ ${mov}` : mov < 0 ? `▼ ${-mov}` : '='}
                      </span>
                    </div>
                    <div className="ranking-barra"><span style={{ width: `${maior ? Math.max((valor / maior) * 100, 2) : 0}%` }} /></div>
                    <small className="sub">
                      {num(Number(p.qtd))} un · {brl(p.valor)} · em {num(p.pedidos)} pedido{p.pedidos === 1 ? '' : 's'}
                      {total ? ` · ${pct(valor / total)} do ${medida === 'qtd' ? 'volume' : 'faturamento'}` : ''}
                    </small>
                  </div>
                  <span className="ranking-valor">{medida === 'qtd' ? num(valor) : brl(valor)}</span>
                </li>
              )
            })}
          </ol>
          {atual.length > 10 && (
            <div className="integ-corpo"><Botao variante="fantasma" onClick={() => setTodos(!todos)}>{todos ? 'Mostrar só os 10 primeiros' : `Ver todos (${atual.length})`}</Botao></div>
          )}
        </>
      )}
    </Cartao>
  )
}
