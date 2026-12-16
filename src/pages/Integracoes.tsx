// Sistema → Integrações: conexão com o Multipedidos (webhook), canais e registro de envios.
// Os pedidos e a conciliação ficam em Comandas → Pedidos integrados.
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Alerta, Botao, Cabecalho, Campo, Carregando, Cartao, Modal, Opcoes, Selecao, Selo, Vazio, useAvisos } from '../components/ui'
import { useAuth } from '../lib/auth'
import { useCadastros } from '../lib/cadastros'
import { dataHoraBR, num } from '../lib/format'
import { mensagemErro, supabase } from '../lib/supabase'
import type { Integracao, IntegracaoEvento } from '../lib/types'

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
          <Alerta>
            Os pedidos recebidos e a conciliação com as comandas ficam em <Link to="/pedidos-integrados">Comandas → Pedidos integrados</Link>.
          </Alerta>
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

  const [progresso, setProgresso] = useState<string | null>(null)
  const reprocessar = async () => {
    if (!(await confirmar({ titulo: 'Reprocessar envios', texto: <p>Lê de novo todos os envios recebidos e atualiza os pedidos e os clientes. Os vínculos feitos à mão são mantidos. Pode levar alguns segundos.</p>, confirmar: 'Reprocessar' }))) return
    let depois = 0, lidos = 0, erros = 0
    setProgresso('Reprocessando…')
    // em lotes de até ~4 s cada: o Supabase corta chamadas longas
    for (;;) {
      const { data, error } = await supabase.rpc('integracao_reprocessar_lote', { p_integracao: ID, p_depois_de: depois })
      if (error) { setProgresso(null); return avisar(mensagemErro(error), 'erro') }
      const r = data as { processados: number; erros: number; ultimo_id: number; restantes: number; total: number }
      lidos += r.processados; erros += r.erros; depois = r.ultimo_id
      setProgresso(`Reprocessando… ${num(lidos)} de ${num(r.total)}`)
      if (r.restantes === 0 || r.processados + r.erros === 0) break
    }
    setProgresso(null)
    avisar(`${num(lidos)} envio(s) lido(s)${erros ? `, ${num(erros)} com erro` : ''}.`)
    aoReprocessar()
  }

  const NOME_EVENTO: Record<string, string> = { pedido: 'Pedido', nfce: 'NFC-e', status: 'Status', desconhecido: 'Não identificado' }
  const TOM: Record<string, 'ok' | 'erro' | 'neutro' | 'alerta'> = { processado: 'ok', erro: 'erro', ignorado: 'neutro', pendente: 'alerta' }

  return (
    <Cartao className="sem-padding" titulo="Registro de envios recebidos"
      acoes={<>
        <Opcoes nome="Filtrar envios" valor={situacao} aoMudar={setSituacao} opcoes={[{ valor: 'todos', rotulo: 'Todos' }, { valor: 'erro', rotulo: 'Com erro' }]} />
        <Botao onClick={reprocessar} disabled={!!progresso}>{progresso ?? 'Reprocessar'}</Botao>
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
