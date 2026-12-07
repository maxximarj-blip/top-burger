// Cadastro e pagamento da equipe — usado por Entregadores e por Staff.
// As duas listas ficam separadas (tabelas diferentes no banco); só a regra de cálculo é a mesma.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '../lib/auth'
import { useCadastros } from '../lib/cadastros'
import { SeletorEmpresa, TagEmpresa, useEmpresas } from '../lib/empresas'
import { baixarCsv, brl, dataBR, hoje, inicioMes, fimMes, lerValor, mesExtenso, num, somarDias, valorParaCampo } from '../lib/format'
import { mensagemErro, supabase } from '../lib/supabase'
import type { CalculoPagamento, Funcionario, PeriodoEntregador, ResumoPagamento, TipoEquipe } from '../lib/types'
import { Periodo, type Intervalo } from './Periodo'
import { Alerta, Botao, Campo, Carregando, Cartao, Entrada, EntradaValor, Modal, Selecao, Selo, Vazio, useAvisos } from './ui'

type Pessoa = Partial<Omit<Funcionario, 'entrega_modo'>> & { entrega_modo?: 'fixo' | 'taxa' | null }

const CONFIG = {
  entregador: { tabela: 'entregadores', periodos: 'entregador_periodos', chave: 'entregador_id', singular: 'entregador', titulo: 'Entregadores', novo: '+ Entregador' },
  staff: { tabela: 'funcionarios', periodos: 'funcionario_periodos', chave: 'funcionario_id', singular: 'funcionário', titulo: 'Staff', novo: '+ Funcionário' },
} as const

const FORMAS: Record<string, string> = { pix: 'Pix', dinheiro: 'Dinheiro (sai do caixa)', transferencia: 'Transferência', outro: 'Outro' }

/** "Diária R$ 60,00 + R$ 5,00/entrega" */
export function textoRemuneracao(p: Pessoa) {
  const partes: string[] = []
  if (p.salario_mensal) partes.push(`Salário ${brl(p.salario_mensal)}`)
  if (p.valor_diaria) partes.push(`Diária ${brl(p.valor_diaria)}`)
  if (p.entrega_modo === 'fixo') partes.push(`${brl(p.valor_entrega)}/entrega`)
  if (p.entrega_modo === 'taxa') partes.push('Taxa de entrega')
  return partes.join(' + ') || '—'
}

// ---------------------------------------------------------------- remuneração (formulário)
interface Remun { diaria: boolean; valor_diaria: string; salario: boolean; salario_mensal: string; entrega: boolean; entrega_modo: 'fixo' | 'taxa'; valor_entrega: string }

const paraRemun = (p: Pessoa, tipo: TipoEquipe): Remun => ({
  diaria: p.valor_diaria != null, valor_diaria: valorParaCampo(p.valor_diaria),
  salario: p.salario_mensal != null, salario_mensal: valorParaCampo(p.salario_mensal),
  entrega: p.entrega_modo != null, entrega_modo: p.entrega_modo ?? (tipo === 'entregador' ? 'taxa' : 'fixo'), valor_entrega: valorParaCampo(p.valor_entrega),
})

function remunParaBanco(r: Remun) {
  return {
    valor_diaria: r.diaria ? lerValor(r.valor_diaria) : null,
    salario_mensal: r.salario ? lerValor(r.salario_mensal) : null,
    entrega_modo: r.entrega ? r.entrega_modo : null,
    valor_entrega: r.entrega && r.entrega_modo === 'fixo' ? lerValor(r.valor_entrega) : null,
  }
}

function erroRemun(r: Remun): string | null {
  if (!r.diaria && !r.salario && !r.entrega) return 'Escolha pelo menos uma forma de pagamento.'
  if (r.diaria && !(lerValor(r.valor_diaria) > 0)) return 'Informe o valor da diária.'
  if (r.salario && !(lerValor(r.salario_mensal) > 0)) return 'Informe o salário mensal.'
  if (r.entrega && r.entrega_modo === 'fixo' && !(lerValor(r.valor_entrega) > 0)) return 'Informe o valor por entrega.'
  return null
}

function CamposRemuneracao({ tipo, r, aoMudar }: { tipo: TipoEquipe; r: Remun; aoMudar: (r: Remun) => void }) {
  return (
    <fieldset className="remuneracao">
      <legend>Forma de pagamento <small className="tenue">— pode combinar</small></legend>
      <div className="remun-linha">
        <label className="check"><input type="checkbox" checked={r.diaria} onChange={(e) => aoMudar({ ...r, diaria: e.target.checked })} /> Diária</label>
        {r.diaria && <EntradaValor valor={r.valor_diaria} aoMudar={(v) => aoMudar({ ...r, valor_diaria: v })} aria-label="Valor da diária" />}
        {r.diaria && <small className="tenue">por dia trabalhado</small>}
      </div>
      <div className="remun-linha">
        <label className="check"><input type="checkbox" checked={r.salario} onChange={(e) => aoMudar({ ...r, salario: e.target.checked })} /> Salário mensal</label>
        {r.salario && <EntradaValor valor={r.salario_mensal} aoMudar={(v) => aoMudar({ ...r, salario_mensal: v })} aria-label="Salário mensal" />}
        {r.salario && <small className="tenue">proporcional aos dias ativos no mês</small>}
      </div>
      <div className="remun-linha">
        <label className="check"><input type="checkbox" checked={r.entrega} onChange={(e) => aoMudar({ ...r, entrega: e.target.checked })} /> Por entrega</label>
        {r.entrega && tipo === 'entregador' && (
          <Selecao value={r.entrega_modo} onChange={(e) => aoMudar({ ...r, entrega_modo: e.target.value as 'fixo' | 'taxa' })} aria-label="Como paga a entrega">
            <option value="taxa">Repassa a taxa de entrega da comanda</option>
            <option value="fixo">Valor fixo por entrega</option>
          </Selecao>
        )}
        {r.entrega && r.entrega_modo === 'fixo' && <EntradaValor valor={r.valor_entrega} aoMudar={(v) => aoMudar({ ...r, valor_entrega: v })} aria-label="Valor por entrega" />}
      </div>
      <small className="campo-dica">
        {tipo === 'entregador'
          ? 'Dias trabalhados = dias com entrega + dias marcados à mão no acerto. Entregas vêm das comandas de delivery próprio.'
          : 'Dias trabalhados são marcados no acerto. Entregas (se houver) são informadas no acerto.'}
      </small>
    </fieldset>
  )
}

// ---------------------------------------------------------------- cadastro
export function CadastroEquipe({ tipo, aoMudar }: { tipo: TipoEquipe; aoMudar?: () => void }) {
  const cfg = CONFIG[tipo]
  const { recarregar: recarregarCadastros } = useCadastros()
  const { avisar } = useAvisos()
  const { varias, padrao } = useEmpresas()
  const [lista, setLista] = useState<Pessoa[]>([])
  const [carregando, setCarregando] = useState(true)
  const [edit, setEdit] = useState<Pessoa | null>(null)
  const [remun, setRemun] = useState<Remun | null>(null)
  const [situacao, setSituacao] = useState<{ e: Pessoa; data: string; motivo: string } | null>(null)
  const [historico, setHistorico] = useState<PeriodoEntregador[]>([])
  const [verInativos, setVerInativos] = useState(true)

  const carregar = useCallback(async () => {
    const { data, error } = await supabase.from(cfg.tabela).select('*').order('nome')
    if (error) avisar(mensagemErro(error), 'erro')
    setLista((data as Pessoa[]) ?? [])
    setCarregando(false)
  }, [cfg.tabela, avisar])

  useEffect(() => { carregar() }, [carregar])

  const salvar = async (op: PromiseLike<{ error: unknown }>, ok = 'Salvo.') => {
    const { error } = await op
    if (error) { avisar(mensagemErro(error), 'erro'); return false }
    avisar(ok)
    await carregar()
    if (tipo === 'entregador') await recarregarCadastros()
    aoMudar?.()
    return true
  }

  const visiveis = lista.filter((e) => verInativos || e.ativo).sort((a, b) => Number(b.ativo) - Number(a.ativo) || (a.nome ?? '').localeCompare(b.nome ?? ''))
  const inativos = lista.filter((e) => !e.ativo).length

  const abrir = async (e: Pessoa) => {
    setEdit(e)
    setRemun(paraRemun(e, tipo))
    setHistorico([])
    if (e.id) {
      const { data } = await supabase.from(cfg.periodos).select('*').eq(cfg.chave, e.id).order('inicio', { ascending: false })
      setHistorico((data as PeriodoEntregador[]) ?? [])
    }
  }

  const gravar = async () => {
    if (!edit || !remun) return
    const erro = erroRemun(remun)
    if (erro) return avisar(erro, 'erro')
    const d: Record<string, unknown> = { nome: edit.nome!.trim(), telefone: edit.telefone || null, pix: edit.pix || null, data_inicio: edit.data_inicio, ...remunParaBanco(remun) }
    if (tipo === 'staff') Object.assign(d, { funcao: edit.funcao?.trim() || null, empresa_id: edit.empresa_id || padrao, observacao: edit.observacao?.trim() || null })
    if (edit.id && !edit.ativo) { d.data_inativacao = edit.data_inativacao; d.motivo_inativacao = edit.motivo_inativacao || null }
    const op = edit.id ? supabase.from(cfg.tabela).update(d).eq('id', edit.id) : supabase.from(cfg.tabela).insert(d)
    if (await salvar(op)) setEdit(null)
  }

  const confirmarSituacao = async () => {
    if (!situacao) return
    const { e, data, motivo } = situacao
    const op = e.ativo
      ? supabase.from(cfg.tabela).update({ ativo: false, data_inativacao: data, motivo_inativacao: motivo.trim() || null }).eq('id', e.id)
      : supabase.from(cfg.tabela).update({ ativo: true, data_inicio: data }).eq('id', e.id)
    if (await salvar(op, e.ativo ? `${e.nome} inativado em ${dataBR(data)}.` : `${e.nome} reativado em ${dataBR(data)}.`)) setSituacao(null)
  }

  return (
    <Cartao className="sem-padding" titulo={tipo === 'staff' ? 'Staff — funcionários' : 'Entregadores'}
      acoes={
        <>
          {inativos > 0 && (
            <label className="check">
              <input type="checkbox" checked={verInativos} onChange={(ev) => setVerInativos(ev.target.checked)} /> Mostrar inativos ({inativos})
            </label>
          )}
          <Botao variante="primario" onClick={() => abrir({ nome: '', ativo: true, data_inicio: hoje(), empresa_id: padrao, entrega_modo: tipo === 'entregador' ? 'taxa' : null })}>{cfg.novo}</Botao>
        </>
      }>
      {carregando ? <Carregando /> : visiveis.length === 0 ? <Vazio>Nenhum {cfg.singular} cadastrado.</Vazio> : (
        <table className="tabela tabela-quebra">
          <thead><tr><th>Nome</th><th>Pagamento</th><th>Contato</th><th>Início</th><th>Inativação</th><th>Situação</th><th /></tr></thead>
          <tbody>
            {visiveis.map((e) => (
              <tr key={e.id} className={e.ativo ? '' : 'inativa'}>
                <td className="forte">{e.nome}{tipo === 'staff' && <>{e.funcao && <small className="sub">{e.funcao}</small>}<TagEmpresa id={e.empresa_id} /></>}</td>
                <td data-rotulo="Pagamento">{textoRemuneracao(e)}</td>
                <td data-rotulo="Contato">{e.telefone || '—'}{e.pix && <small className="sub">Pix: {e.pix}</small>}</td>
                <td data-rotulo="Início">{dataBR(e.data_inicio)}</td>
                <td data-rotulo="Inativação">{e.data_inativacao ? <>{dataBR(e.data_inativacao)}{e.motivo_inativacao && <small className="sub">{e.motivo_inativacao}</small>}</> : '—'}</td>
                <td data-rotulo="Situação">
                  <button className="link" title={e.ativo ? 'Clique para inativar' : 'Clique para reativar'}
                    onClick={() => setSituacao({ e, data: e.ativo || !e.data_inativacao ? hoje() : [hoje(), somarDias(e.data_inativacao, 1)].sort()[1], motivo: '' })}>
                    <Selo tom={e.ativo ? 'ok' : 'neutro'}>{e.ativo ? 'Ativo' : 'Inativo'}</Selo>
                  </button>
                </td>
                <td className="n"><button className="link" onClick={() => abrir(e)}>editar</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {situacao && (
        <Modal aberto aoFechar={() => setSituacao(null)} titulo={situacao.e.ativo ? `Inativar ${situacao.e.nome}` : `Reativar ${situacao.e.nome}`}
          rodape={<><Botao variante="fantasma" onClick={() => setSituacao(null)}>Cancelar</Botao>
            <Botao variante={situacao.e.ativo ? 'perigo' : 'primario'} disabled={!situacao.data} onClick={confirmarSituacao}>{situacao.e.ativo ? 'Inativar' : 'Reativar'}</Botao></>}>
          {situacao.e.ativo ? (
            <>
              <p>
                {tipo === 'entregador'
                  ? `A partir do dia seguinte à inativação, ${situacao.e.nome} não aparece mais para novas comandas e o sistema bloqueia entregas com ele.`
                  : `A partir do dia seguinte à inativação, ${situacao.e.nome} deixa de contar salário e diárias.`}{' '}
                O histórico e os acertos continuam.
              </p>
              <div className="grade-2">
                <Campo rotulo="Data da inativação" dica={`Início: ${dataBR(situacao.e.data_inicio)}`}>
                  <Entrada type="date" value={situacao.data} min={situacao.e.data_inicio} onChange={(ev) => setSituacao({ ...situacao, data: ev.target.value })} aria-label="Data da inativação" />
                </Campo>
                <Campo rotulo="Motivo" dica="Opcional">
                  <Entrada value={situacao.motivo} onChange={(ev) => setSituacao({ ...situacao, motivo: ev.target.value })} placeholder="Ex.: pediu desligamento" aria-label="Motivo" />
                </Campo>
              </div>
            </>
          ) : (
            <>
              <p>{situacao.e.nome} está inativo desde {dataBR(situacao.e.data_inativacao)}. Ao reativar, começa um novo período e o anterior fica no histórico.</p>
              <Campo rotulo="Data de volta (novo início)">
                <Entrada type="date" value={situacao.data} onChange={(ev) => setSituacao({ ...situacao, data: ev.target.value })} aria-label="Data de volta" />
              </Campo>
            </>
          )}
        </Modal>
      )}

      {edit && remun && (
        <Modal aberto aoFechar={() => setEdit(null)} titulo={edit.id ? `Editar ${cfg.singular}` : `Novo ${cfg.singular}`}
          rodape={<Botao variante="primario" disabled={!edit.nome?.trim() || !edit.data_inicio} onClick={gravar}>Salvar</Botao>}>
          <div className={tipo === 'staff' ? 'grade-2' : ''}>
            <Campo rotulo="Nome"><Entrada value={edit.nome ?? ''} onChange={(e) => setEdit({ ...edit, nome: e.target.value })} aria-label="Nome" /></Campo>
            {tipo === 'staff' && (
              <Campo rotulo="Função" dica="Ex.: chapeiro, atendente, auxiliar">
                <Entrada value={edit.funcao ?? ''} onChange={(e) => setEdit({ ...edit, funcao: e.target.value })} aria-label="Função" />
              </Campo>
            )}
          </div>
          <div className="grade-2">
            <Campo rotulo="Telefone"><Entrada value={edit.telefone ?? ''} onChange={(e) => setEdit({ ...edit, telefone: e.target.value })} aria-label="Telefone" /></Campo>
            <Campo rotulo="Chave Pix"><Entrada value={edit.pix ?? ''} onChange={(e) => setEdit({ ...edit, pix: e.target.value })} aria-label="Chave Pix" /></Campo>
          </div>
          {tipo === 'staff' && varias && (
            <Campo rotulo="Empresa (CNPJ que paga)">
              <SeletorEmpresa valor={edit.empresa_id || padrao} aoMudar={(id) => setEdit({ ...edit, empresa_id: id })} />
            </Campo>
          )}
          <CamposRemuneracao tipo={tipo} r={remun} aoMudar={setRemun} />
          <div className="grade-2">
            <Campo rotulo={edit.id && historico.length > 1 ? 'Início do período atual' : 'Data de início'}>
              <Entrada type="date" value={edit.data_inicio ?? ''} onChange={(e) => setEdit({ ...edit, data_inicio: e.target.value })} aria-label="Data de início" />
            </Campo>
            {edit.id && !edit.ativo && (
              <Campo rotulo="Data da inativação">
                <Entrada type="date" value={edit.data_inativacao ?? ''} min={edit.data_inicio} onChange={(e) => setEdit({ ...edit, data_inativacao: e.target.value })} aria-label="Data da inativação" />
              </Campo>
            )}
          </div>
          {edit.id && !edit.ativo && (
            <Campo rotulo="Motivo da inativação"><Entrada value={edit.motivo_inativacao ?? ''} onChange={(e) => setEdit({ ...edit, motivo_inativacao: e.target.value })} /></Campo>
          )}
          {tipo === 'staff' && (
            <Campo rotulo="Observação" dica="Opcional"><Entrada value={edit.observacao ?? ''} onChange={(e) => setEdit({ ...edit, observacao: e.target.value })} aria-label="Observação" /></Campo>
          )}
          {edit.id && <small className="campo-dica">Mudou o valor? Vale para os períodos ainda não acertados; os acertos já feitos guardam o valor da época.</small>}
          {historico.length > 0 && (
            <>
              <h3 className="sub-titulo">Histórico de períodos</h3>
              <table className="tabela">
                <thead><tr><th>Início</th><th>Fim</th><th>Motivo</th></tr></thead>
                <tbody>
                  {historico.map((p) => (
                    <tr key={p.id}><td>{dataBR(p.inicio)}</td><td>{p.fim ? dataBR(p.fim) : <Selo tom="ok">em atividade</Selo>}</td><td>{p.motivo || '—'}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Modal>
      )}
    </Cartao>
  )
}

// ---------------------------------------------------------------- cálculo / acerto
function linhasCalculo(c: CalculoPagamento): { rotulo: string; valor: number }[] {
  const r = c.regra
  const l: { rotulo: string; valor: number }[] = []
  if (r.valor_diaria != null) l.push({ rotulo: `Diárias: ${c.dias.length} × ${brl(r.valor_diaria)}`, valor: Number(c.valor_diarias) })
  if (r.salario_mensal != null) {
    for (const m of c.salario_meses) {
      l.push({ rotulo: `Salário ${mesExtenso(m.mes).toLowerCase()}: ${m.dias === m.dias_mes ? 'mês inteiro' : `${m.dias} dias ÷ 30`}`, valor: Number(m.valor) })
    }
    if (!c.salario_meses.length) l.push({ rotulo: 'Salário: sem dias ativos no período', valor: 0 })
  }
  if (r.entrega_modo === 'fixo') l.push({ rotulo: `Entregas: ${num(c.entregas)} × ${brl(r.valor_entrega)}`, valor: Number(c.valor_entregas) })
  if (r.entrega_modo === 'taxa') l.push({ rotulo: `Entregas: ${num(c.entregas)} (taxa da comanda)`, valor: Number(c.valor_entregas) })
  if (Number(c.pago_avulso) > 0) l.push({ rotulo: '(−) Já pago no caixa no período', valor: -Number(c.pago_avulso) })
  return l
}

function resumoDias(c: CalculoPagamento, tipo: TipoEquipe) {
  const partes: string[] = []
  if (c.regra.valor_diaria != null || tipo === 'entregador') partes.push(`${c.dias.length} dia${c.dias.length === 1 ? '' : 's'} trabalhado${c.dias.length === 1 ? '' : 's'}`)
  else if (c.regra.salario_mensal != null) partes.push(`${c.dias_ativos} dias ativos`)
  if (c.entregas) partes.push(`${num(c.entregas)} entrega${c.entregas === 1 ? '' : 's'}`)
  return partes.join(' · ')
}

const diasEntre = (a: string, b: string) => {
  const r: string[] = []
  for (let d = a; d <= b && r.length < 62; d = somarDias(d, 1)) r.push(d)
  return r
}

export function PagamentosEquipe({ tipo, titulo, versao = 0 }: { tipo: TipoEquipe; titulo?: string; versao?: number }) {
  const { perfil } = useAuth()
  const { avisar, confirmar } = useAvisos()
  const [periodo, setPeriodo] = useState<Intervalo>({ inicio: inicioMes(hoje()), fim: fimMes(hoje()) })
  const [linhas, setLinhas] = useState<ResumoPagamento[]>([])
  const [erro, setErro] = useState<string | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [acerto, setAcerto] = useState<ResumoPagamento | null>(null)

  const carregar = useCallback(async () => {
    setCarregando(true)
    const { data, error } = await supabase.rpc('pessoal_resumo', { p_tipo: tipo, p_inicio: periodo.inicio, p_fim: periodo.fim })
    if (error) setErro(mensagemErro(error))
    else { setErro(null); setLinhas((data as ResumoPagamento[]) ?? []) }
    setCarregando(false)
  }, [tipo, periodo, versao])

  useEffect(() => { carregar() }, [carregar])

  const pagoNoPeriodo = (l: ResumoPagamento) => l.pagos.reduce((s, p) => s + Number(p.total), 0)
  const tot = {
    calculado: linhas.reduce((s, l) => s + Number(l.aberto?.bruto ?? 0), 0),
    pago: linhas.reduce((s, l) => s + pagoNoPeriodo(l), 0),
    aPagar: linhas.reduce((s, l) => s + Math.max(0, Number(l.aberto?.a_pagar ?? 0)), 0),
  }
  const acertos = linhas.flatMap((l) => l.pagos.map((p) => ({ ...p, nome: l.nome }))).sort((a, b) => b.fim.localeCompare(a.fim))

  const excluir = async (id: number, nome: string) => {
    const ok = await confirmar({ titulo: 'Excluir acerto', texto: <p>Excluir o acerto de {nome}? Se foi pago em dinheiro, a saída do caixa também é excluída.</p>, confirmar: 'Excluir', perigo: true })
    if (!ok) return
    const { error } = await supabase.from('pessoal_pagamentos').delete().eq('id', id)
    if (error) avisar(mensagemErro(error), 'erro')
    else { avisar('Acerto excluído.'); carregar() }
  }

  return (
    <>
      <Cartao className="sem-padding" titulo={titulo ?? 'Cálculo de pagamento'}
        acoes={
          <>
            <Periodo valor={periodo} aoMudar={setPeriodo} />
            <Botao disabled={!linhas.length} onClick={() => baixarCsv(`pagamentos_${tipo}_${periodo.inicio}_${periodo.fim}.csv`, [
              ['Nome', 'Forma de pagamento', 'Em aberto de', 'até', 'Dias', 'Entregas', 'Diárias', 'Salário', 'Entregas (R$)', 'Já pago no caixa', 'A pagar', 'Já acertado no período'],
              ...linhas.map((l) => {
                const c = l.aberto
                return [l.nome, c ? textoRemuneracao(c.regra) : '', c?.inicio ?? '', c?.fim ?? '', c?.dias.length ?? 0, c?.entregas ?? 0,
                  Number(c?.valor_diarias ?? 0), Number(c?.valor_salario ?? 0), Number(c?.valor_entregas ?? 0), Number(c?.pago_avulso ?? 0), Number(c?.a_pagar ?? 0), pagoNoPeriodo(l)]
              }),
            ])}>Exportar CSV</Botao>
          </>
        }>
        {erro && <Alerta tom="erro">{erro}</Alerta>}
        {carregando ? <Carregando /> : linhas.length === 0 ? <Vazio>Ninguém ativo nesse período.</Vazio> : (
          <table className="tabela tabela-quebra">
            <thead><tr><th>Nome</th><th>Em aberto</th><th>Cálculo</th><th className="n">Já acertado</th><th className="n">A pagar</th><th /></tr></thead>
            <tbody>
              {linhas.map((l) => {
                const c = l.aberto
                return (
                  <tr key={l.id} className={l.ativo ? '' : 'inativa'}>
                    <td className="forte">{l.nome}<small className="sub">{c ? textoRemuneracao(c.regra) : ''}</small></td>
                    <td data-rotulo="Em aberto">
                      {c ? <>{dataBR(c.inicio, true)} a {dataBR(c.fim, true)}<small className="sub">{resumoDias(c, tipo)}</small></>
                        : <Selo tom="ok">Tudo acertado</Selo>}
                    </td>
                    <td data-rotulo="Cálculo">
                      {c && linhasCalculo(c).map((x, i) => <small key={i} className="sub">{x.rotulo} = {brl(x.valor)}</small>)}
                    </td>
                    <td className="n" data-rotulo="Já acertado">{brl(pagoNoPeriodo(l))}{l.pago_ate && <small className="sub">até {dataBR(l.pago_ate, true)}</small>}</td>
                    <td className="n forte" data-rotulo="A pagar">{c ? brl(c.a_pagar) : '—'}</td>
                    <td className="n">{c && <Botao variante="primario" onClick={() => setAcerto(l)}>Acertar</Botao>}</td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr><td colSpan={3}>Total</td><td className="n" data-rotulo="Já acertado">{brl(tot.pago)}</td><td className="n" data-rotulo="A pagar">{brl(tot.aPagar)}</td><td /></tr>
            </tfoot>
          </table>
        )}
      </Cartao>
      <p className="campo-dica">
        "Em aberto" começa no dia seguinte ao último acerto. Para diárias, abra o acerto e marque os dias trabalhados.
        {tipo === 'entregador' && ' Pagamentos de entregador lançados direto no caixa (sem acerto) são descontados aqui.'}
        {' '}No DRE, o acerto entra no mês em que o período termina.
      </p>

      {acertos.length > 0 && (
        <Cartao className="sem-padding" titulo="Acertos registrados no período">
          <table className="tabela tabela-quebra">
            <thead><tr><th>Nome</th><th>Período</th><th>Pago em</th><th>Forma</th><th className="n">Total</th><th /></tr></thead>
            <tbody>
              {acertos.map((p) => (
                <tr key={p.id}>
                  <td className="forte">{p.nome}</td>
                  <td data-rotulo="Período">{dataBR(p.inicio, true)} a {dataBR(p.fim, true)}</td>
                  <td data-rotulo="Pago em">{dataBR(p.data_pagamento)}</td>
                  <td data-rotulo="Forma">{FORMAS[p.forma]?.split(' (')[0] ?? p.forma}</td>
                  <td className="n" data-rotulo="Total">{brl(p.total)}</td>
                  <td className="n">{perfil?.papel === 'admin' && <button className="link" onClick={() => excluir(p.id, p.nome)}>excluir</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Cartao>
      )}

      {acerto?.aberto && (
        <ModalAcerto tipo={tipo} resumo={acerto} aoFechar={() => setAcerto(null)} aoSalvar={() => { setAcerto(null); carregar() }} />
      )}
    </>
  )
}

function ModalAcerto({ tipo, resumo, aoFechar, aoSalvar }: { tipo: TipoEquipe; resumo: ResumoPagamento; aoFechar: () => void; aoSalvar: () => void }) {
  const { avisar } = useAvisos()
  const minimo = resumo.pago_ate ? somarDias(resumo.pago_ate, 1) : undefined
  const [inicio, setInicio] = useState(resumo.aberto!.inicio)
  const [fim, setFim] = useState(resumo.aberto!.fim)
  const [entregas, setEntregas] = useState('')
  const [ajustes, setAjustes] = useState<{ descricao: string; valor: string; sinal: 1 | -1 }[]>([])
  const [forma, setForma] = useState('pix')
  const [dataPg, setDataPg] = useState(hoje())
  const [obs, setObs] = useState('')
  const [calc, setCalc] = useState<CalculoPagamento | null>(null)
  const [erro, setErro] = useState<string | null>(null)
  const [salvando, setSalvando] = useState(false)

  const qtdEntregas = tipo === 'staff' ? Math.max(0, Math.trunc(Number(entregas) || 0)) : null

  const calcular = useCallback(async () => {
    if (!inicio || !fim || fim < inicio) { setErro('Período inválido.'); return }
    const { data, error } = await supabase.rpc('pessoal_calcular', { p_tipo: tipo, p_id: resumo.id, p_inicio: inicio, p_fim: fim, p_entregas: qtdEntregas })
    if (error) setErro(mensagemErro(error))
    else { setErro(null); setCalc(data as CalculoPagamento) }
  }, [tipo, resumo.id, inicio, fim, qtdEntregas])

  useEffect(() => { calcular() }, [calcular])

  const marcar = async (dia: string, trabalhou: boolean) => {
    const { error } = await supabase.rpc('pessoal_marcar_dia', { p_tipo: tipo, p_id: resumo.id, p_data: dia, p_trabalhou: trabalhou })
    if (error) avisar(mensagemErro(error), 'erro')
    else calcular()
  }

  const ajustesValidos = ajustes.filter((a) => a.descricao.trim() && lerValor(a.valor) > 0)
  const somaAjustes = ajustesValidos.reduce((s, a) => s + a.sinal * lerValor(a.valor), 0)
  const total = calc ? Math.round((Number(calc.a_pagar) + somaAjustes) * 100) / 100 : 0
  const ajusteIncompleto = ajustes.some((a) => (a.descricao.trim() || a.valor) && !(a.descricao.trim() && lerValor(a.valor) > 0))
  const dias = useMemo(() => (inicio && fim && fim >= inicio ? diasEntre(inicio, fim) : []), [inicio, fim])
  const usaDias = calc && (calc.regra.valor_diaria != null || tipo === 'entregador')

  const registrar = async () => {
    setSalvando(true)
    const { error } = await supabase.rpc('pessoal_registrar_pagamento', {
      p: {
        tipo, pessoa_id: resumo.id, inicio, fim, entregas: qtdEntregas,
        ajustes: ajustesValidos.map((a) => ({ descricao: a.descricao.trim(), valor: a.sinal * lerValor(a.valor) })),
        data_pagamento: dataPg, forma, observacao: obs,
      },
    })
    setSalvando(false)
    if (error) return setErro(mensagemErro(error))
    avisar(`Acerto de ${resumo.nome} registrado: ${brl(total)}.`)
    aoSalvar()
  }

  return (
    <Modal aberto largo aoFechar={aoFechar} titulo={`Acerto — ${resumo.nome}`}
      rodape={<>
        <Botao variante="fantasma" onClick={aoFechar}>Cancelar</Botao>
        <Botao variante="primario" disabled={!calc || !!erro || salvando || ajusteIncompleto || total < 0} onClick={registrar}>Registrar pagamento de {brl(total)}</Botao>
      </>}>
      <div className="grade-2">
        <Campo rotulo="De" dica={resumo.pago_ate ? `Último acerto até ${dataBR(resumo.pago_ate)}` : undefined}>
          <Entrada type="date" value={inicio} min={minimo} max={fim} onChange={(e) => e.target.value && setInicio(e.target.value)} aria-label="Início do acerto" />
        </Campo>
        <Campo rotulo="Até">
          <Entrada type="date" value={fim} min={inicio} onChange={(e) => e.target.value && setFim(e.target.value)} aria-label="Fim do acerto" />
        </Campo>
      </div>
      {erro && <Alerta tom="erro">{erro}</Alerta>}

      {usaDias && calc && (
        <>
          <h3 className="sub-titulo">Dias trabalhados <small className="tenue">({calc.dias.length}) — clique para marcar ou desmarcar</small></h3>
          <div className="dias-grade" role="group" aria-label="Dias trabalhados">
            {dias.map((d) => {
              const entrega = calc.dias_com_entrega.includes(d)
              const marcado = calc.dias_marcados.includes(d)
              const on = entrega || marcado
              return (
                <button key={d} type="button" className={`dia ${on ? 'on' : ''} ${entrega ? 'fixo' : ''}`} aria-pressed={on}
                  title={entrega ? 'Teve entrega neste dia' : marcado ? 'Marcado como trabalhado' : 'Não trabalhou'}
                  disabled={entrega} onClick={() => marcar(d, !marcado)}>
                  <span>{new Date(d + 'T12:00:00Z').toLocaleDateString('pt-BR', { weekday: 'short', timeZone: 'UTC' }).replace('.', '')}</span>
                  <strong>{d.slice(8)}/{d.slice(5, 7)}</strong>
                </button>
              )
            })}
          </div>
          {tipo === 'entregador' && <small className="campo-dica">Dias com entrega já contam sozinhos (destacados). Marque os dias em que trabalhou sem entrega.</small>}
        </>
      )}

      {tipo === 'staff' && calc?.regra.entrega_modo === 'fixo' && (
        <Campo rotulo="Entregas feitas no período" dica={`${brl(calc.regra.valor_entrega)} cada`}>
          <Entrada type="number" min={0} value={entregas} onChange={(e) => setEntregas(e.target.value)} aria-label="Entregas feitas" />
        </Campo>
      )}

      <h3 className="sub-titulo">Ajustes <small className="tenue">— bônus, hora extra, vale, adiantamento…</small></h3>
      {ajustes.map((a, i) => (
        <div key={i} className="ajuste-linha">
          <Selecao value={a.sinal} onChange={(e) => setAjustes(ajustes.map((x, j) => j === i ? { ...x, sinal: Number(e.target.value) as 1 | -1 } : x))} aria-label="Tipo do ajuste">
            <option value={1}>+ Acréscimo</option>
            <option value={-1}>− Desconto</option>
          </Selecao>
          <Entrada value={a.descricao} placeholder="Descrição" onChange={(e) => setAjustes(ajustes.map((x, j) => j === i ? { ...x, descricao: e.target.value } : x))} aria-label="Descrição do ajuste" />
          <EntradaValor valor={a.valor} aoMudar={(v) => setAjustes(ajustes.map((x, j) => j === i ? { ...x, valor: v } : x))} aria-label="Valor do ajuste" />
          <button type="button" className="link" onClick={() => setAjustes(ajustes.filter((_, j) => j !== i))}>remover</button>
        </div>
      ))}
      <Botao variante="fantasma" onClick={() => setAjustes([...ajustes, { descricao: '', valor: '', sinal: -1 }])}>+ Ajuste</Botao>

      {calc && (
        <table className="tabela tabela-mini tabela-quebra resumo-acerto">
          <tbody>
            {linhasCalculo(calc).map((x, i) => <tr key={i}><td>{x.rotulo}</td><td className="n">{brl(x.valor)}</td></tr>)}
            {ajustesValidos.map((a, i) => <tr key={`a${i}`}><td>{a.sinal > 0 ? '(+)' : '(−)'} {a.descricao}</td><td className="n">{brl(a.sinal * lerValor(a.valor))}</td></tr>)}
          </tbody>
          <tfoot><tr><td>Total a pagar</td><td className={`n ${total < 0 ? 'neg' : ''}`}>{brl(total)}</td></tr></tfoot>
        </table>
      )}
      {total < 0 && <Alerta tom="erro">Os descontos passaram do valor a pagar.</Alerta>}

      <div className="grade-3">
        <Campo rotulo="Pago em"><Entrada type="date" value={dataPg} onChange={(e) => setDataPg(e.target.value)} aria-label="Data do pagamento" /></Campo>
        <Campo rotulo="Forma">
          <Selecao value={forma} onChange={(e) => setForma(e.target.value)} aria-label="Forma do pagamento">
            {Object.entries(FORMAS).map(([v, r]) => <option key={v} value={v}>{r}</option>)}
          </Selecao>
        </Campo>
        <Campo rotulo="Observação" dica="Opcional"><Entrada value={obs} onChange={(e) => setObs(e.target.value)} aria-label="Observação do acerto" /></Campo>
      </div>
      {forma === 'dinheiro' && <small className="campo-dica">Em dinheiro, a saída é lançada no caixa de {dataBR(dataPg)} (o dia precisa estar aberto).</small>}
    </Modal>
  )
}


/** Aba de Configurações: cadastro + cálculo, com o cálculo recarregando quando o cadastro muda */
export function AbaEquipe({ tipo }: { tipo: TipoEquipe }) {
  const [versao, setVersao] = useState(0)
  return (
    <>
      <CadastroEquipe tipo={tipo} aoMudar={() => setVersao((v) => v + 1)} />
      <PagamentosEquipe tipo={tipo} versao={versao} titulo={tipo === 'staff' ? 'Pagamento do staff' : 'Pagamento dos entregadores'} />
    </>
  )
}
