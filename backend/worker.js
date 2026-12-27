/**
 * Treinador API — backend Cloudflare Worker + D1
 * Versão: cloudflare-1.0 — 26/12/2026
 *
 * Espelha a API do backend Apps Script v4 (TreinadorWeb.gs), para o
 * frontend atual funcionar sem mudanças de contrato:
 *   POST /  (ou /api)  JSON { acao, token, ... }
 *     acao: estado | chat | aplicar_treino | registrar_bem_estar | sincronizar
 *   GET  /health       público, sem dados
 *
 * Bindings/secrets esperados (nunca no código):
 *   DB                    binding D1 (banco "treinador")
 *   APP_TOKEN             secret — senha do app
 *   GEMINI_API_KEY        secret — chave do Google AI Studio
 *   GEMINI_MODEL          var opcional (padrão abaixo)
 *   INTERVALS_API_KEY     secret — chave do Intervals.icu
 *   INTERVALS_ATHLETE_ID  var/secret — id do atleta no Intervals.icu
 *
 * Cron (scheduled): sincroniza treinos pendentes com o Intervals.icu.
 * Sugestão de trigger: a cada 15 minutos, como o gatilho antigo.
 */

const BACKEND_VERSAO = 'cloudflare-1.0';
const GEMINI_MODEL_PADRAO = 'gemini-3.5-flash-lite';
const MODOS_VALIDOS = ['ciclo', 'musculacao', 'nutricao', 'tecnica', 'pos_corrida', 'rotina'];
const LIMITE_MENSAGEM_CHAT = 4000;
const LIMITE_CORPO = 50000;
const LIMITE_LINHAS_LOG = 300;
const FUSO = 'America/Fortaleza';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function responderJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
  });
}

// ==================== SCHEMA D1 (idempotente, preguiçoso) ====================

const DDL = [
  `CREATE TABLE IF NOT EXISTS perfil_regras (
     chave TEXT PRIMARY KEY,
     valor TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS plano_semanal (
     linha INTEGER PRIMARY KEY AUTOINCREMENT,
     data TEXT NOT NULL,
     nome TEXT NOT NULL,
     estrutura TEXT NOT NULL DEFAULT '',
     distancia_km REAL,
     pace_alvo TEXT NOT NULL DEFAULT '',
     sintaxe_intervals TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'Enviar',
     event_id TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS corridas (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     id_origem TEXT NOT NULL DEFAULT '',
     data TEXT NOT NULL DEFAULT '',
     treino TEXT NOT NULL DEFAULT '',
     distancia_km REAL,
     tempo TEXT NOT NULL DEFAULT '',
     pace TEXT NOT NULL DEFAULT '',
     rpe TEXT NOT NULL DEFAULT '',
     obs TEXT NOT NULL DEFAULT '',
     tipo TEXT NOT NULL DEFAULT '',
     carga REAL,
     parciais TEXT NOT NULL DEFAULT '',
     gap TEXT NOT NULL DEFAULT '',
     elevacao TEXT NOT NULL DEFAULT '',
     cadencia TEXT NOT NULL DEFAULT '',
     passada TEXT NOT NULL DEFAULT '',
     intensidade TEXT NOT NULL DEFAULT '',
     ctl_atl TEXT NOT NULL DEFAULT '',
     sensacao TEXT NOT NULL DEFAULT '',
     tenis TEXT NOT NULL DEFAULT '',
     intervalos TEXT NOT NULL DEFAULT '',
     notas_intervals TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS bem_estar (
     data TEXT PRIMARY KEY,
     ctl REAL,
     atl REAL,
     tsb REAL,
     sono TEXT NOT NULL DEFAULT '',
     score_sono REAL,
     hrv REAL,
     peso REAL,
     fadiga_subj TEXT NOT NULL DEFAULT '',
     dor TEXT NOT NULL DEFAULT '',
     prontidao TEXT NOT NULL DEFAULT '',
     notas TEXT NOT NULL DEFAULT '',
     ramp_rate TEXT NOT NULL DEFAULT '',
     fc_repouso TEXT NOT NULL DEFAULT '',
     passos TEXT NOT NULL DEFAULT '',
     estresse TEXT NOT NULL DEFAULT '',
     humor TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE TABLE IF NOT EXISTS chat_historico (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     data_hora TEXT NOT NULL,
     role TEXT NOT NULL,
     mensagem TEXT NOT NULL,
     resumo_acao TEXT NOT NULL DEFAULT '',
     modo TEXT NOT NULL DEFAULT 'rotina'
   )`,
  `CREATE TABLE IF NOT EXISTS logs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     data_hora TEXT NOT NULL,
     acao TEXT NOT NULL DEFAULT '',
     resultado TEXT NOT NULL DEFAULT ''
   )`,
  // Primeira linha de dados é a 2 (a 1 era o cabeçalho da planilha).
  `INSERT INTO sqlite_sequence (name, seq)
     SELECT 'plano_semanal', 1
      WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'plano_semanal')`,
  `CREATE INDEX IF NOT EXISTS idx_plano_status ON plano_semanal (status)`,
  `CREATE INDEX IF NOT EXISTS idx_chat_modo ON chat_historico (modo, id)`,
  `CREATE INDEX IF NOT EXISTS idx_corridas_data ON corridas (data)`
];

const schemaPronto = new WeakMap();

function garantirSchema(env) {
  if (!env.DB) throw new Error('Banco D1 (binding DB) não configurado.');
  let promessa = schemaPronto.get(env.DB);
  if (!promessa) {
    promessa = (async () => {
      for (const sql of DDL) await env.DB.prepare(sql).run();
      // Colunas extras em bancos criados antes delas existirem.
      const extras = [
        ['corridas', 'gap'], ['corridas', 'elevacao'], ['corridas', 'cadencia'],
        ['corridas', 'passada'], ['corridas', 'intensidade'], ['corridas', 'ctl_atl'],
        ['corridas', 'sensacao'], ['corridas', 'tenis'], ['corridas', 'intervalos'],
        ['corridas', 'notas_intervals'], ['bem_estar', 'ramp_rate'],
        ['bem_estar', 'fc_repouso'], ['bem_estar', 'passos'],
        ['bem_estar', 'estresse'], ['bem_estar', 'humor']
      ];
      for (const [tabela, coluna] of extras) {
        try {
          await env.DB.prepare(
            `ALTER TABLE ${tabela} ADD COLUMN ${coluna} TEXT NOT NULL DEFAULT ''`
          ).run();
        } catch (_) { /* coluna já existe */ }
      }
    })();
    schemaPronto.set(env.DB, promessa);
  }
  return promessa;
}

// ==================== AUXILIARES ====================

function parseNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseFloat(String(val).replace(',', '.'));
  return Number.isNaN(n) ? null : n;
}

function dataValidaISO(data) {
  const m = String(data || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  const dia = Number(m[3]);
  if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return false;
  const d = new Date(Date.UTC(ano, mes - 1, dia));
  return d.getUTCFullYear() === ano && d.getUTCMonth() === mes - 1 && d.getUTCDate() === dia;
}

function textoLimitado(valor, limite, rotulo) {
  const texto = String(valor === undefined || valor === null ? '' : valor).trim();
  if (texto.length > limite) {
    throw new Error(rotulo + ' longo demais (máximo de ' + limite + ' caracteres).');
  }
  return texto;
}

/** Detecta "750m", "750 m", "500mm". "0.75km" e "5:22/km" não disparam. */
function temMetrosSoltos(sintaxe) {
  return /\d+(?:[.,]\d+)?\s*(?:mm|m)\b/i.test(String(sintaxe || ''));
}

function partesFortaleza(agora = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: FUSO,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  });
  const p = {};
  for (const parte of fmt.formatToParts(agora)) p[parte.type] = parte.value;
  return p;
}

function hojeFortaleza() {
  const p = partesFortaleza();
  return `${p.year}-${p.month}-${p.day}`;
}

function agoraFortaleza() {
  const p = partesFortaleza();
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function atualizadoEmFortaleza() {
  const p = partesFortaleza();
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

function validarToken(env, tokenRecebido) {
  const tokenSalvo = env.APP_TOKEN;
  if (!tokenSalvo) throw new Error('APP_TOKEN não configurado no Worker.');
  // Comparação sem atalho e mensagem única: não vaza onde errou.
  const recebido = String(tokenRecebido || '');
  const salvo = String(tokenSalvo);
  let diferenca = recebido.length ^ salvo.length;
  const limite = Math.max(recebido.length, salvo.length);
  for (let i = 0; i < limite; i++) {
    diferenca |= (recebido.charCodeAt(i) || 0) ^ (salvo.charCodeAt(i) || 0);
  }
  if (diferenca !== 0) throw new Error('Token inválido.');
}

async function registrarLog(env, acao, resultado) {
  try {
    await env.DB.prepare(
      'INSERT INTO logs (data_hora, acao, resultado) VALUES (?, ?, ?)'
    ).bind(agoraFortaleza(), String(acao || ''), String(resultado || '').slice(0, 500)).run();
    await env.DB.prepare(
      `DELETE FROM logs WHERE id NOT IN
         (SELECT id FROM logs ORDER BY id DESC LIMIT ${LIMITE_LINHAS_LOG})`
    ).run();
  } catch (_) {
    // Silêncio proposital: falha ao logar não quebra a requisição.
  }
}

function extrairModo(resumoAcao, mensagem) {
  const m = String(resumoAcao || '').match(/modo=([a-z_]+)/);
  if (m) return m[1];
  const tag = String(mensagem || '').match(/^\[([A-Z_]+)\]/);
  if (tag) {
    const mapa = { TREINADOR: 'rotina', NUTRICIONISTA: 'nutricao', MUSCULACAO: 'musculacao' };
    return mapa[tag[1]] || tag[1].toLowerCase();
  }
  return 'rotina';
}

// ==================== LEITURA ====================

async function lerPlanoSemanal(env) {
  const { results } = await env.DB.prepare(
    `SELECT linha, data, nome, estrutura, distancia_km, pace_alvo,
            sintaxe_intervals, status, event_id
       FROM plano_semanal ORDER BY linha ASC`
  ).all();
  return results.map(t => ({
    linha: t.linha,
    data: t.data,
    nome: t.nome,
    estrutura: t.estrutura,
    distancia_km: t.distancia_km,
    pace_alvo: t.pace_alvo,
    sintaxe_intervals: t.sintaxe_intervals,
    status: t.status,
    event_id: t.event_id || ''
  }));
}

async function lerUltimasCorridas(env, limite) {
  const { results } = await env.DB.prepare(
    `SELECT id_origem, data, treino, distancia_km, tempo, pace, rpe, obs,
            tipo, carga, parciais
       FROM corridas ORDER BY id DESC LIMIT ?`
  ).bind(limite).all();
  return results.reverse().map(c => ({
    id: c.id_origem,
    data: c.data,
    treino: c.treino,
    distancia_km: c.distancia_km,
    tempo: c.tempo,
    pace: c.pace,
    rpe: c.rpe,
    obs: c.obs,
    tipo: c.tipo,
    carga: c.carga,
    parciais: c.parciais || ''
  }));
}

async function lerUltimoBemEstar(env, limite) {
  const { results } = await env.DB.prepare(
    `SELECT data, ctl, atl, tsb, sono, score_sono, hrv, peso, fadiga_subj,
            dor, prontidao, notas
       FROM bem_estar ORDER BY data DESC LIMIT ?`
  ).bind(limite).all();
  return results.reverse();
}

async function lerHistoricoChat(env, limite) {
  const { results } = await env.DB.prepare(
    `SELECT data_hora, role, mensagem, resumo_acao, modo
       FROM chat_historico ORDER BY id DESC LIMIT ?`
  ).bind(limite).all();
  return results.reverse().map(h => ({
    data_hora: h.data_hora,
    role: h.role,
    mensagem: h.mensagem,
    resumo_acao: h.resumo_acao,
    modo: h.modo || extrairModo(h.resumo_acao, h.mensagem)
  }));
}

async function lerPerfilTexto(env) {
  const { results } = await env.DB.prepare(
    'SELECT chave, valor FROM perfil_regras ORDER BY chave ASC'
  ).all();
  return results
    .map(r => String(r.valor || '').trim())
    .filter(Boolean)
    .join('\n');
}

function intervalsConfigurado(env) {
  return Boolean(env.INTERVALS_API_KEY && env.INTERVALS_ATHLETE_ID);
}

async function gerarDiagnostico(env) {
  const tabelas = ['perfil_regras', 'plano_semanal', 'corridas', 'bem_estar', 'chat_historico', 'logs'];
  let existentes = new Set();
  try {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all();
    existentes = new Set(results.map(r => r.name));
  } catch (_) {}
  return {
    planilha: 'Cloudflare D1',
    backend_versao: BACKEND_VERSAO,
    modelo_ia: env.GEMINI_MODEL || GEMINI_MODEL_PADRAO,
    tem_gemini_key: Boolean(env.GEMINI_API_KEY),
    tem_funcao_sync: intervalsConfigurado(env),
    abas_ok: tabelas.map(nome => ({ nome, existe: existentes.has(nome) })),
    atualizado_em: atualizadoEmFortaleza()
  };
}

async function estadoPayload(env) {
  const [treinos, corridas, bemEstar, historico, diagnostico] = await Promise.all([
    lerPlanoSemanal(env),
    lerUltimasCorridas(env, 40),
    lerUltimoBemEstar(env, 30),
    lerHistoricoChat(env, 120),
    gerarDiagnostico(env)
  ]);
  return { ok: true, treinos, corridas, bem_estar: bemEstar, historico, diagnostico };
}

// ==================== VALIDAÇÃO (igual à v4) ====================

function validarBemEstar(dados) {
  const data = dados.data ? String(dados.data).trim() : hojeFortaleza();
  if (!dataValidaISO(data)) {
    throw new Error('Data de bem-estar inválida (use AAAA-MM-DD).');
  }
  let peso = null;
  if (dados.peso !== undefined && dados.peso !== null && String(dados.peso).trim() !== '') {
    peso = parseNum(dados.peso);
    if (peso === null || peso < 40 || peso > 150) {
      throw new Error('Peso fora do intervalo plausível (40 a 150 kg).');
    }
  }
  return {
    data,
    peso,
    fadiga_subj: textoLimitado(dados.fadiga_subj, 200, 'Fadiga'),
    dor: textoLimitado(dados.dor, 200, 'Dor'),
    notas: textoLimitado(dados.notas, 1000, 'Notas')
  };
}

function validarAcaoTreino(acao) {
  if (!acao || typeof acao !== 'object') throw new Error('Ação inválida.');
  const tipo = String(acao.tipo || '');
  if (!['adicionar', 'atualizar', 'excluir'].includes(tipo)) {
    throw new Error('Tipo de ação inválido (use adicionar, atualizar ou excluir).');
  }

  let linha = null;
  if (tipo === 'atualizar' || tipo === 'excluir') {
    linha = Number(acao.linha);
    if (!Number.isFinite(linha) || Math.floor(linha) !== linha || linha <= 1) {
      throw new Error('Linha inválida para ' + tipo + ' (precisa ser um número inteiro maior que 1).');
    }
  }
  if (tipo === 'excluir') return { tipo, linha, treino: null };

  const t = (acao.treino && typeof acao.treino === 'object') ? acao.treino : {};
  const data = String(t.data || '').trim();
  if (!dataValidaISO(data)) {
    throw new Error('Data do treino inválida (use AAAA-MM-DD).');
  }
  const nome = textoLimitado(t.nome, 120, 'Nome do treino');
  if (!nome) throw new Error('Nome do treino é obrigatório.');
  const estrutura = textoLimitado(t.estrutura, 500, 'Estrutura do treino');
  if (!estrutura) throw new Error('Estrutura do treino é obrigatória.');

  const distancia = parseNum(t.distancia_km);
  if (distancia === null || distancia <= 0 || distancia > 60) {
    throw new Error('Distância inválida (precisa ser maior que 0 e até 60 km).');
  }
  const paceAlvo = textoLimitado(t.pace_alvo, 120, 'Pace alvo');
  const sintaxe = textoLimitado(t.sintaxe_intervals, 1000, 'Sintaxe Intervals');
  if (sintaxe && temMetrosSoltos(sintaxe)) {
    throw new Error('Sintaxe Intervals com metros/mm soltos. Use km decimais (ex.: 0.75km).');
  }

  return {
    tipo,
    linha,
    treino: {
      data,
      nome,
      estrutura,
      distancia_km: distancia,
      pace_alvo: paceAlvo,
      sintaxe_intervals: sintaxe
    }
  };
}

// ==================== ESCRITA ====================

async function salvarBemEstar(env, dadosBrutos) {
  const dados = validarBemEstar(dadosBrutos || {});
  const existente = await env.DB.prepare(
    'SELECT data FROM bem_estar WHERE data = ?'
  ).bind(dados.data).first();

  if (!existente) {
    await env.DB.prepare(
      `INSERT INTO bem_estar (data, peso, fadiga_subj, dor, notas)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(dados.data, dados.peso, dados.fadiga_subj, dados.dor, dados.notas).run();
    return 'Registro criado em Bem_Estar para ' + dados.data + '.';
  }

  // Campo vazio = não mexer (mesmo comportamento da planilha).
  const campos = [];
  const valores = [];
  if (dados.peso !== null) { campos.push('peso = ?'); valores.push(dados.peso); }
  if (dados.fadiga_subj) { campos.push('fadiga_subj = ?'); valores.push(dados.fadiga_subj); }
  if (dados.dor) { campos.push('dor = ?'); valores.push(dados.dor); }
  if (dados.notas) { campos.push('notas = ?'); valores.push(dados.notas); }
  if (campos.length) {
    valores.push(dados.data);
    await env.DB.prepare(
      `UPDATE bem_estar SET ${campos.join(', ')} WHERE data = ?`
    ).bind(...valores).run();
  }
  return 'Bem_Estar atualizado para ' + dados.data + '.';
}

async function aplicarAcaoNoPlano(env, acaoBruta) {
  const acao = validarAcaoTreino(acaoBruta);
  const t = acao.treino;

  if (acao.tipo === 'adicionar') {
    await env.DB.prepare(
      `INSERT INTO plano_semanal
         (data, nome, estrutura, distancia_km, pace_alvo, sintaxe_intervals, status, event_id)
       VALUES (?, ?, ?, ?, ?, ?, 'Enviar', '')`
    ).bind(t.data, t.nome, t.estrutura, t.distancia_km, t.pace_alvo, t.sintaxe_intervals).run();
    await dispararSyncIntervals(env);
    return 'Treino adicionado e marcado para envio.';
  }

  const existente = await env.DB.prepare(
    'SELECT linha FROM plano_semanal WHERE linha = ?'
  ).bind(acao.linha).first();
  if (!existente) throw new Error('Linha ' + acao.linha + ' não existe na Plano_Semanal.');

  if (acao.tipo === 'atualizar') {
    await env.DB.prepare(
      `UPDATE plano_semanal
          SET data = ?, nome = ?, estrutura = ?, distancia_km = ?,
              pace_alvo = ?, sintaxe_intervals = ?, status = 'Atualizar'
        WHERE linha = ?`
    ).bind(t.data, t.nome, t.estrutura, t.distancia_km, t.pace_alvo, t.sintaxe_intervals, acao.linha).run();
    await dispararSyncIntervals(env);
    return 'Linha ' + acao.linha + ' atualizada e marcada para sincronização.';
  }

  await env.DB.prepare(
    "UPDATE plano_semanal SET status = 'Excluir' WHERE linha = ?"
  ).bind(acao.linha).run();
  await dispararSyncIntervals(env);
  return 'Linha ' + acao.linha + ' marcada como Excluir.';
}

async function registrarChat(env, role, mensagem, resumoAcao, modo) {
  await env.DB.prepare(
    `INSERT INTO chat_historico (data_hora, role, mensagem, resumo_acao, modo)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(agoraFortaleza(), role, mensagem, resumoAcao || '', modo).run();
}

// ==================== GEMINI (6 MÓDULOS) ====================

const PAPEIS = {
  ciclo: 'MÓDULO: Planejamento de Ciclo & Metas. Atue como treinador estratégico do ciclo de 14 semanas para a Meia Maratona Sub-2h (11/04/2027, início 04/01/2027, prova intermediária 11/01/2027). Foque em periodização 3:1, progressão de volume (22 km até 42 km), checkpoints (Sem 4, 8 e 11) e evolução de VDOT a partir de 37.',
  musculacao: 'MÓDULO: Musculação e Meia-Maratona. Atue como preparador físico. Split A/B na terça e quinta em academia completa, priorizando hipertrofia de superiores e moderando volume/fadiga de inferiores para proteger os treinos de corrida e o longão de sábado.',
  nutricao: 'MÓDULO: Nutrição Meia Maratona. Atue como nutricionista esportivo. Meta de recomposição corporal (75 kg -> 70 kg, perder gordura e ganhar massa em superiores), 3 a 4 refeições/dia com comida brasileira comum do dia a dia (sem itens exóticos), horário de acordar irregular (5h-9h), corridas na semana no fim da tarde e longões sábado de manhã (jejum matinal permitido), gel de carboidrato SEM cafeína apenas em longões e intervalados longos/fortes.',
  tecnica: 'MÓDULO: Manutenção Técnica & Scripts. Atue como engenheiro de automação esportiva ajudando com o backend do Treinador (Cloudflare Worker + D1), integração Intervals.icu, Zepp/Amazfit Active 2, Runalyze e sintaxe de treinos (sempre em km decimais, ex: 0.75km, nunca metros ou mm).',
  pos_corrida: 'MÓDULO: Análise Pós-Corrida. Atue como analista de performance. Avalie as corridas executadas cruzando com Bem_Estar (CTL, ATL, TSB, sono, fadiga, dor), pace, RPE e calor/umidade de Fortaleza — desconsiderando completamente zonas de frequência cardíaca (FC).',
  rotina: 'MÓDULO: Rotina Semanal & Treinos. Atue como treinador do dia a dia. Prescreva, ajuste ou reprograme sessões da semana (Seg E, Qua Qualidade, Sex E a partir da Sem 5, Sáb Longão; nunca compensar km perdidos; prioridade Longão > Qualidade > Rodagem leve).'
};

async function montarContexto(env) {
  const [perfilTxt, plano, corridas, bem] = await Promise.all([
    lerPerfilTexto(env),
    lerPlanoSemanal(env),
    lerUltimasCorridas(env, 10),
    lerUltimoBemEstar(env, 7)
  ]);
  const planoTxt = plano.map(t =>
    `Linha ${t.linha} | ${t.data} | ${t.nome} | ${t.distancia_km} km | ${t.estrutura} | Pace: ${t.pace_alvo} | Status: ${t.status}`
  ).join('\n');
  const corridasTxt = corridas.map(c =>
    `${c.data} | ${c.treino} | ${c.distancia_km} km | ${c.tempo} | Pace: ${c.pace} | RPE: ${c.rpe || '-'} | Load: ${c.carga || '-'} | Obs: ${c.obs || '-'}`
  ).join('\n');
  const bemTxt = bem.map(b =>
    `${b.data} | CTL:${b.ctl} ATL:${b.atl} TSB:${b.tsb} | Sono:${b.sono} (${b.score_sono}) | Peso:${b.peso || '-'} | Fadiga:${b.fadiga_subj || '-'} | Dor:${b.dor || '-'} | Notas:${b.notas || '-'}`
  ).join('\n');
  return `[PERFIL E REGRAS]\n${perfilTxt}\n\n[PLANO SEMANAL]\n${planoTxt}\n\n[ÚLTIMAS CORRIDAS]\n${corridasTxt}\n\n[BEM-ESTAR (7 DIAS)]\n${bemTxt}`;
}

function interpretarRespostaGemini(texto) {
  let data;
  try {
    data = JSON.parse(texto);
  } catch (_) {
    throw new Error('O Gemini respondeu em formato inesperado. Tente de novo.');
  }
  const candidatos = data && data.candidates;
  if (!candidatos || !candidatos.length) {
    const motivo = data && data.promptFeedback && data.promptFeedback.blockReason;
    throw new Error(motivo
      ? 'O Gemini bloqueou a resposta (' + motivo + '). Reformule a mensagem.'
      : 'O Gemini não retornou resposta. Tente de novo em alguns segundos.');
  }
  const partes = candidatos[0].content && candidatos[0].content.parts;
  if (!partes || !partes.length) {
    throw new Error('O Gemini retornou uma resposta vazia. Tente de novo.');
  }
  const textoJson = partes.map(p => p.text || '').join('');
  let resultado;
  try {
    resultado = JSON.parse(textoJson);
  } catch (_) {
    throw new Error('A resposta da IA veio fora do formato esperado. Tente de novo.');
  }
  if (!resultado || typeof resultado.resposta !== 'string' || !resultado.resposta.trim()) {
    throw new Error('A IA não retornou texto de resposta. Tente de novo.');
  }
  const acao = resultado.acao_sugerida;
  if (!acao || typeof acao !== 'object' ||
      !['adicionar', 'atualizar', 'excluir'].includes(acao.tipo)) {
    resultado.acao_sugerida = null;
  }
  return resultado;
}

async function chamarGemini(env, mensagemUsuario, modo) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY não configurada no Worker.');
  }
  const modelo = env.GEMINI_MODEL || GEMINI_MODEL_PADRAO;
  const contexto = await montarContexto(env);

  const { results } = await env.DB.prepare(
    `SELECT role, mensagem FROM chat_historico
      WHERE modo = ? ORDER BY id DESC LIMIT 14`
  ).bind(modo).all();
  const historicoModulo = results.reverse();

  const systemInstruction = `
${PAPEIS[modo] || PAPEIS.rotina}
Responda em português do Brasil, de forma clara, objetiva e prática.

REGRAS INEGOCIÁVEIS:
1. Respeite integralmente as regras do Perfil abaixo.
2. Para treinos de corrida, prescreva SEMPRE por distância exata em km e ritmo (pace min/km) + RPE (1-10). NUNCA use duração fixa nem zonas de frequência cardíaca (FC).
3. Na sintaxe do Intervals.icu, use SEMPRE quilômetros decimais (ex: 0.75km, 0.4km, 0.2km, 1.5km) — NUNCA use metros (m) ou milímetros (mm).
4. Se o atleta pedir para criar, ajustar ou excluir um treino no Plano Semanal, preencha "acao_sugerida". Caso contrário, retorne "acao_sugerida": null.

FORMATO DE SAÍDA OBRIGATÓRIO (JSON puro):
{
  "resposta": "Texto claro e bem estruturado para o atleta",
  "acao_sugerida": null | {
    "tipo": "adicionar" | "atualizar" | "excluir",
    "linha": numero_da_linha_ou_null,
    "treino": {
      "data": "YYYY-MM-DD",
      "nome": "Nome do Treino",
      "estrutura": "Ex: 1,5 km leve + 4x (750 m limiar + 500 m leve) + 500 m leve",
      "distancia_km": 7,
      "pace_alvo": "Ex: T: 5:22-5:27/km | E: 6:25-6:55/km",
      "sintaxe_intervals": "Sintaxe pronta para Intervals.icu em km decimais"
    }
  }
}

=== DADOS ATUAIS ===
${contexto}
`.trim();

  const contents = historicoModulo.map(h => ({
    role: h.role === 'model' ? 'model' : 'user',
    parts: [{ text: h.mensagem }]
  }));
  if (!contents.length || contents[contents.length - 1].parts[0].text !== mensagemUsuario) {
    contents.push({ role: 'user', parts: [{ text: mensagemUsuario }] });
  }

  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    modelo + ':generateContent';
  const payload = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig: { temperature: 0.4, responseMimeType: 'application/json' }
  };

  let ultimoErro = '';
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': env.GEMINI_API_KEY
      },
      body: JSON.stringify(payload)
    });
    const texto = await resp.text();
    if (resp.status === 200) return interpretarRespostaGemini(texto);

    let msgErro = texto;
    try {
      const errJson = JSON.parse(texto);
      if (errJson.error && errJson.error.message) msgErro = errJson.error.message;
    } catch (_) {}
    ultimoErro = 'Erro Gemini API (' + resp.status + '): ' + msgErro;

    if ((resp.status === 503 || resp.status === 429) && tentativa < 3) {
      await new Promise(r => setTimeout(r, 1500 * tentativa));
      continue;
    }
    break;
  }
  throw new Error(ultimoErro);
}

// ==================== INTERVALS.ICU ====================

function eventoIntervals(treino) {
  const descricao = treino.sintaxe_intervals
    ? treino.sintaxe_intervals
    : [treino.estrutura, treino.pace_alvo ? 'Pace: ' + treino.pace_alvo : '']
        .filter(Boolean).join('\n');
  const evento = {
    category: 'WORKOUT',
    type: 'Run',
    name: treino.nome,
    start_date_local: treino.data + 'T06:00:00',
    description: descricao
  };
  if (treino.distancia_km) evento.distance = Math.round(treino.distancia_km * 1000);
  return evento;
}

async function intervalsFetch(env, metodo, caminho, corpo) {
  const auth = btoa('API_KEY:' + env.INTERVALS_API_KEY);
  const resp = await fetch('https://intervals.icu' + caminho, {
    method: metodo,
    headers: {
      Authorization: 'Basic ' + auth,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: corpo ? JSON.stringify(corpo) : undefined
  });
  const texto = await resp.text();
  let dados = null;
  try { dados = texto ? JSON.parse(texto) : null; } catch (_) {}
  if (!resp.ok) {
    throw new Error('Intervals.icu respondeu ' + resp.status +
      (texto ? ': ' + texto.slice(0, 200) : ''));
  }
  return dados;
}

/**
 * Envia treinos pendentes (Enviar/Atualizar/Excluir) ao Intervals.icu.
 * Erro num treino não impede os outros; fica registrado em logs e o
 * status continua pendente para a próxima tentativa.
 */
async function sincronizarIntervals(env) {
  if (!intervalsConfigurado(env)) {
    return 'Intervals.icu aguardando configuração (INTERVALS_API_KEY e INTERVALS_ATHLETE_ID). Treinos seguem marcados como pendentes.';
  }
  const atleta = encodeURIComponent(String(env.INTERVALS_ATHLETE_ID));
  const { results: pendentes } = await env.DB.prepare(
    `SELECT linha, data, nome, estrutura, distancia_km, pace_alvo,
            sintaxe_intervals, status, event_id
       FROM plano_semanal
      WHERE status IN ('Enviar', 'Atualizar', 'Excluir')
      ORDER BY linha ASC`
  ).all();

  let enviados = 0;
  let falhas = 0;
  for (const treino of pendentes) {
    try {
      if (treino.status === 'Excluir') {
        if (treino.event_id) {
          await intervalsFetch(env, 'DELETE',
            `/api/v1/athlete/${atleta}/events/${encodeURIComponent(treino.event_id)}`);
        }
        await env.DB.prepare(
          "UPDATE plano_semanal SET status = 'Excluído', event_id = '' WHERE linha = ?"
        ).bind(treino.linha).run();
      } else if (treino.status === 'Atualizar' && treino.event_id) {
        await intervalsFetch(env, 'PUT',
          `/api/v1/athlete/${atleta}/events/${encodeURIComponent(treino.event_id)}`,
          eventoIntervals(treino));
        await env.DB.prepare(
          "UPDATE plano_semanal SET status = 'Enviado' WHERE linha = ?"
        ).bind(treino.linha).run();
      } else {
        const criado = await intervalsFetch(env, 'POST',
          `/api/v1/athlete/${atleta}/events`, eventoIntervals(treino));
        const eventId = criado && criado.id ? String(criado.id) : '';
        await env.DB.prepare(
          "UPDATE plano_semanal SET status = 'Enviado', event_id = ? WHERE linha = ?"
        ).bind(eventId, treino.linha).run();
      }
      enviados++;
    } catch (e) {
      falhas++;
      await registrarLog(env, 'sync_intervals',
        'ERRO linha ' + treino.linha + ' (' + treino.status + '): ' + e.message);
    }
  }

  if (!pendentes.length) return 'Sincronização com Intervals.icu executada (nada pendente).';
  return 'Sincronização com Intervals.icu executada: ' + enviados + ' treino(s) ok' +
    (falhas ? ', ' + falhas + ' com erro (ver logs, tentará de novo)' : '') + '.';
}

// ==================== IMPORTAÇÃO DO INTERVALS.ICU ====================

function fmtTempo(segundos) {
  if (!segundos && segundos !== 0) return '';
  const s = Math.round(segundos);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return [h, m, r].map(n => String(n).padStart(2, '0')).join(':');
}

function fmtPace(velocidadeMs) {
  if (!velocidadeMs || velocidadeMs <= 0) return '';
  const segPorKm = 1000 / velocidadeMs;
  const m = Math.floor(segPorKm / 60);
  const s = Math.round(segPorKm % 60);
  return m + ':' + String(s).padStart(2, '0') + '/km';
}

function fmtSono(segundos) {
  if (!segundos) return '';
  const h = Math.floor(segundos / 3600);
  const m = Math.round((segundos % 3600) / 60);
  return h + 'h' + String(m).padStart(2, '0');
}

function numTxt(valor, casas = 1) {
  if (valor === null || valor === undefined) return '';
  return Number(valor).toFixed(casas).replace('.', ',');
}

function dataDiasAtras(dias) {
  const d = new Date(Date.now() - dias * 86400000);
  return d.toISOString().slice(0, 10);
}

/**
 * Puxa bem-estar e corridas do Intervals.icu (últimos 45 dias).
 * Bem-estar: upsert por data, sem apagar campos manuais (peso, fadiga,
 * dor, prontidão, notas). Corridas: só insere as que ainda não existem
 * (dedupe por id_origem), preservando RPE/observações já registradas.
 */
async function importarIntervals(env) {
  if (!intervalsConfigurado(env)) return 'Importação aguardando configuração do Intervals.icu.';
  const atleta = encodeURIComponent(String(env.INTERVALS_ATHLETE_ID));
  const oldest = dataDiasAtras(45);
  const newest = hojeFortaleza();
  let diasBem = 0;
  let corridasNovas = 0;

  const wellness = await intervalsFetch(env, 'GET',
    `/api/v1/athlete/${atleta}/wellness?oldest=${oldest}&newest=${newest}`);
  for (const d of wellness || []) {
    if (!d || !dataValidaISO(String(d.id || ''))) continue;
    const ctl = d.ctl ?? null;
    const atl = d.atl ?? null;
    await env.DB.prepare(
      `INSERT INTO bem_estar (data, ctl, atl, tsb, sono, score_sono, hrv,
          ramp_rate, fc_repouso, passos, estresse, humor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(data) DO UPDATE SET
         ctl = excluded.ctl, atl = excluded.atl, tsb = excluded.tsb,
         sono = CASE WHEN excluded.sono <> '' THEN excluded.sono ELSE bem_estar.sono END,
         score_sono = COALESCE(excluded.score_sono, bem_estar.score_sono),
         hrv = COALESCE(excluded.hrv, bem_estar.hrv),
         ramp_rate = CASE WHEN excluded.ramp_rate <> '' THEN excluded.ramp_rate ELSE bem_estar.ramp_rate END,
         fc_repouso = CASE WHEN excluded.fc_repouso <> '' THEN excluded.fc_repouso ELSE bem_estar.fc_repouso END,
         passos = CASE WHEN excluded.passos <> '' THEN excluded.passos ELSE bem_estar.passos END,
         estresse = CASE WHEN excluded.estresse <> '' THEN excluded.estresse ELSE bem_estar.estresse END,
         humor = CASE WHEN excluded.humor <> '' THEN excluded.humor ELSE bem_estar.humor END`
    ).bind(
      d.id, ctl, atl,
      (ctl !== null && atl !== null) ? Math.round((ctl - atl) * 10) / 10 : null,
      fmtSono(d.sleepSecs), d.sleepScore ?? null, d.hrv ?? null,
      numTxt(d.rampRate), d.restingHR ? String(d.restingHR) : '',
      d.steps ? String(d.steps) : '',
      d.stress ? String(d.stress) : '', d.mood ? String(d.mood) : ''
    ).run();
    diasBem++;
  }

  const atividades = await intervalsFetch(env, 'GET',
    `/api/v1/athlete/${atleta}/activities?oldest=${oldest}&newest=${newest}`);
  for (const a of atividades || []) {
    if (!a || !['Run', 'VirtualRun'].includes(a.type)) continue;
    const idOrigem = String(a.id || '');
    if (!idOrigem) continue;
    const existe = await env.DB.prepare(
      'SELECT id FROM corridas WHERE id_origem = ? LIMIT 1'
    ).bind(idOrigem).first();
    if (existe) continue;
    await env.DB.prepare(
      `INSERT INTO corridas (id_origem, data, treino, distancia_km, tempo,
          pace, tipo, carga, gap, elevacao, cadencia, passada)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      idOrigem,
      String(a.start_date_local || '').slice(0, 10),
      a.name || 'Corrida',
      a.distance ? Math.round(a.distance / 10) / 100 : null,
      fmtTempo(a.moving_time),
      fmtPace(a.average_speed),
      a.type,
      a.icu_training_load ?? null,
      fmtPace(a.gap),
      a.total_elevation_gain ? String(Math.round(a.total_elevation_gain)) : '',
      a.average_cadence ? String(Math.round(a.average_cadence * 2)) : '',
      a.average_stride ? numTxt(a.average_stride, 2) : ''
    ).run();
    corridasNovas++;
  }

  return 'Importação do Intervals.icu: ' + diasBem + ' dia(s) de bem-estar, ' +
    corridasNovas + ' corrida(s) nova(s).';
}

async function dispararImportacaoIntervals(env) {
  try {
    return await importarIntervals(env);
  } catch (e) {
    return 'Aviso na importação do Intervals.icu: ' + e.message;
  }
}

async function dispararSyncIntervals(env) {
  try {
    return await sincronizarIntervals(env);
  } catch (e) {
    return 'Dados atualizados, mas houve aviso no sync: ' + e.message;
  }
}

// ==================== ROTAS ====================

async function tratarPost(env, body) {
  validarToken(env, body.token);
  const acao = String(body.acao || 'desconhecida');

  if (acao === 'estado') {
    return responderJson(await estadoPayload(env));
  }

  if (acao === 'chat') {
    const msg = String(body.mensagem || '').trim();
    const modo = String(body.modo || 'rotina');
    if (!msg) throw new Error('Mensagem vazia.');
    if (msg.length > LIMITE_MENSAGEM_CHAT) {
      throw new Error('Mensagem longa demais (máximo de ' + LIMITE_MENSAGEM_CHAT + ' caracteres).');
    }
    if (!MODOS_VALIDOS.includes(modo)) throw new Error('Módulo inválido.');

    await registrarChat(env, 'user', msg, 'modo=' + modo, modo);
    const respostaIA = await chamarGemini(env, msg, modo);
    const acaoTxt = respostaIA.acao_sugerida
      ? ' | ' + respostaIA.acao_sugerida.tipo + ': ' +
        ((respostaIA.acao_sugerida.treino && respostaIA.acao_sugerida.treino.nome) || '')
      : '';
    await registrarChat(env, 'model', respostaIA.resposta, 'modo=' + modo + acaoTxt, modo);
    await registrarLog(env, 'chat',
      'OK modo=' + modo + (respostaIA.acao_sugerida ? ' com ação sugerida' : ''));

    return responderJson({
      ok: true,
      modo,
      resposta: respostaIA.resposta,
      acao_sugerida: respostaIA.acao_sugerida || null
    });
  }

  if (acao === 'aplicar_treino') {
    const resultado = await aplicarAcaoNoPlano(env, body.acao_sugerida);
    await registrarLog(env, 'aplicar_treino', 'OK: ' + resultado);
    return responderJson({ ok: true, resultado, treinos: await lerPlanoSemanal(env) });
  }

  if (acao === 'registrar_bem_estar') {
    const resultado = await salvarBemEstar(env, body.dados || {});
    await registrarLog(env, 'registrar_bem_estar', 'OK: ' + resultado);
    return responderJson({
      ok: true,
      resultado,
      bem_estar: await lerUltimoBemEstar(env, 30)
    });
  }

  if (acao === 'sincronizar') {
    const importacaoMsg = await dispararImportacaoIntervals(env);
    const mensagem = importacaoMsg + ' ' + await sincronizarIntervals(env);
    await registrarLog(env, 'sincronizar', mensagem);
    return responderJson({
      ok: true,
      mensagem,
      treinos: await lerPlanoSemanal(env),
      diagnostico: await gerarDiagnostico(env)
    });
  }

  return responderJson({ ok: false, erro: 'Ação POST desconhecida.' });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return responderJson({ ok: true, servico: 'treinador-api', versao: BACKEND_VERSAO });
    }

    if (request.method !== 'POST' || !['/', '/api'].includes(url.pathname)) {
      return responderJson({ ok: false, erro: 'Rota não encontrada.' }, 404);
    }

    let acaoAtual = 'desconhecida';
    try {
      const conteudo = await request.text();
      if (!conteudo) throw new Error('Requisição vazia.');
      if (conteudo.length > LIMITE_CORPO) throw new Error('Requisição grande demais.');

      let body;
      try {
        body = JSON.parse(conteudo);
      } catch (_) {
        throw new Error('Corpo da requisição não é JSON válido.');
      }
      acaoAtual = String(body.acao || 'desconhecida');

      await garantirSchema(env);
      return await tratarPost(env, body);
    } catch (err) {
      try { await garantirSchema(env); } catch (_) {}
      await registrarLog(env, acaoAtual, 'ERRO: ' + err.message);
      return responderJson({ ok: false, erro: err.message });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await garantirSchema(env);
      const importacaoMsg = await dispararImportacaoIntervals(env);
      const mensagem = await dispararSyncIntervals(env);
      await registrarLog(env, 'cron_sync', importacaoMsg + ' ' + mensagem);
    })());
  }
};
