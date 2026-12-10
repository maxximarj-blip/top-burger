// Edge Function: recebe os webhooks do Multipedidos (pedidos, NFC-e e status de pedido).
//
// O Multipedidos só deixa cadastrar uma URL (sem senha nem cabeçalho), então a
// segurança vai na própria URL: um token secreto de 64 caracteres que o sistema
// gera e que pode ser trocado a qualquer momento em Sistema → Integrações.
//
//   https://<projeto>.supabase.co/functions/v1/multipedidos-webhook?evento=pedido&token=<token>
//
// Deploy (uma vez):
//   Supabase → Edge Functions → Deploy a new function → nome "multipedidos-webhook",
//   cole este arquivo e DESLIGUE "Verify JWT" (o Multipedidos não manda login).
//   Pela linha de comando: supabase functions deploy multipedidos-webhook --no-verify-jwt
// (SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY já vêm configuradas no Supabase)
//
// Tudo o que chega é gravado cru em integracao_eventos antes de qualquer leitura,
// então nenhum pedido se perde mesmo que o formato mude.

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
}

const CABECALHOS_GUARDADOS = ['content-type', 'user-agent', 'x-forwarded-for', 'x-real-ip', 'x-request-id', 'x-event', 'x-evento', 'x-multipedidos-event']

function resposta(status: number, corpo: unknown) {
  return new Response(JSON.stringify(corpo), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
}

/** Lê o corpo como JSON; aceita também formulário (x-www-form-urlencoded) e texto solto. */
export function lerCorpo(texto: string, tipo: string): unknown {
  const t = texto.trim()
  if (!t) return {}
  try {
    return JSON.parse(t)
  } catch {
    /* não é JSON puro */
  }
  if (tipo.includes('x-www-form-urlencoded') || /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(t)) {
    const obj: Record<string, unknown> = {}
    for (const [k, v] of new URLSearchParams(t)) {
      try {
        obj[k] = JSON.parse(v)
      } catch {
        obj[k] = v
      }
    }
    // formulário com o JSON dentro de um campo (data=, json=, payload=)
    for (const k of ['data', 'json', 'payload', 'pedido']) {
      if (obj[k] && typeof obj[k] === 'object' && Object.keys(obj).length === 1) return obj[k]
    }
    return obj
  }
  return { _bruto: t.slice(0, 100_000) }
}

type Rpc = (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>

export async function tratar(req: Request, rpc: Rpc): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const url = new URL(req.url)
  // GET serve para testar no navegador se a URL está no ar (não grava nada)
  if (req.method === 'GET') return resposta(200, { ok: true, servico: 'Top Burguer — webhook Multipedidos' })
  if (req.method !== 'POST') return resposta(405, { ok: false, erro: 'Use POST' })

  const evento = url.searchParams.get('evento') ?? req.headers.get('x-evento') ?? req.headers.get('x-event') ?? ''

  const texto = await req.text()
  if (texto.length > 2_000_000) return resposta(413, { ok: false, erro: 'Envio grande demais' })
  const payload = lerCorpo(texto, req.headers.get('content-type') ?? '')

  // a chave pode vir na URL (?token=) ou no campo "Token de autenticação (access_token)" do Multipedidos,
  // que pode chegar como ?access_token=, cabeçalho access_token / x-token / Authorization: Bearer, ou no corpo
  const doCorpo = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).access_token : undefined
  const token = url.searchParams.get('token') || url.searchParams.get('access_token') || req.headers.get('x-token')
    || req.headers.get('access_token') || req.headers.get('access-token')
    || (req.headers.get('authorization') ?? '').replace(/^(Bearer|Token)\s+/i, '').trim()
    || (typeof doCorpo === 'string' ? doCorpo : '')
  if (!token) return resposta(401, { ok: false, erro: 'Token ausente' })

  const cabecalhos: Record<string, string> = {}
  for (const h of CABECALHOS_GUARDADOS) {
    const v = req.headers.get(h)
    if (v) cabecalhos[h] = v.slice(0, 300)
  }
  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || null

  const { data, error } = await rpc('integracao_receber', {
    p_integracao: 'multipedidos',
    p_token: token,
    p_evento: evento,
    p_payload: payload,
    p_cabecalhos: cabecalhos,
    p_ip: ip,
  })
  // falha ao gravar: responde 500 para o Multipedidos tentar de novo
  if (error) return resposta(500, { ok: false, erro: 'Falha ao gravar o envio' })
  const r = (data ?? {}) as { ok?: boolean; motivo?: string; evento_id?: number }
  if (r.ok === false && r.motivo === 'token') return resposta(401, { ok: false, erro: 'Token inválido' })
  // gravado (mesmo que a leitura tenha falhado: o envio fica no log para reprocessar)
  return resposta(200, { ok: true, recebido: r.evento_id ?? null })
}

// ---- execução no Supabase (Deno) ----
declare const Deno: { serve: (h: (r: Request) => Response | Promise<Response>) => void; env: { get: (k: string) => string | undefined } } | undefined
if (typeof Deno !== 'undefined') {
  const base = Deno.env.get('SUPABASE_URL')!
  const chave = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const rpc: Rpc = async (fn, args) => {
    const r = await fetch(`${base}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: chave, Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    })
    const corpo = await r.json().catch(() => null)
    return r.ok ? { data: corpo, error: null } : { data: null, error: { message: corpo?.message ?? `HTTP ${r.status}` } }
  }
  Deno.serve((req) => tratar(req, rpc))
}
