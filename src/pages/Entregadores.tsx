import { PagamentosEquipe } from '../components/Equipe'
import { Cabecalho } from '../components/ui'

// Acerto de entregadores: mesmo cálculo da aba Entregadores em Configurações
// (diária, salário e/ou por entrega, conforme o cadastro de cada um).
export function Entregadores() {
  return (
    <div className="pagina">
      <Cabecalho titulo="Acerto de entregadores" subtitulo="Diária, salário e/ou entregas, conforme o cadastro de cada entregador" />
      <PagamentosEquipe tipo="entregador" titulo="Pagamento dos entregadores" />
    </div>
  )
}
