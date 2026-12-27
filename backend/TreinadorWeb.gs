/**
 * TreinadorWeb.gs — Backend do Treinador de Corrida (Sub-2h)
 * Versão: 4.0 — 26/12/2026
 *
 * O que mudou na v4 (sem quebrar o frontend atual):
 *   - Ação "estado" também via POST (token no corpo, fora da URL).
 *     O GET continua funcionando por compatibilidade transitória.
 *   - LockService nas escritas (chat, aplicar_treino, registrar_bem_estar).
 *   - Validação no servidor da ação sugerida pela IA e do bem-estar.
 *   - Aba "Logs" enxuta (criada automaticamente) com limpeza automática.
 *   - Tratamento robusto de respostas/erros do Gemini.
 *
 * IMPLANTAÇÃO (sem computador, pelo navegador do celular ou com o Muse):
 *   1. Abra o projeto no Google Apps Script (vinculado à planilha Log_corrida).
 *   2. Substitua o conteúdo deste arquivo e salve.
 *   3. Implantar > Gerenciar implantações > Editar (lápis) >
 *      Versão: Nova versão > Implantar.
 *   REGRA DE OURO: sempre atualize a MESMA implantação. Nunca crie
 *   "Nova implantação", senão a URL /exec muda e o site para de conectar.
 *
 * Propriedades necessárias em Configurações do Projeto > Propriedades do Script:
 *   - GEMINI_API_KEY : chave do Google AI Studio (nunca vai no código)
 *   - APP_TOKEN      : senha do app (nunca vai no código)
 *
 * DEPENDÊNCIA EXTERNA: a função enviarTreinosParaIntervals() NÃO fica
 * neste arquivo. Ela vive em outro script/gatilho do projeto e é chamada
 * de forma defensiva (typeof === 'function'). Se ela não existir, os
 * treinos ficam marcados na planilha aguardando o gatilho automático.
 */

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const BACKEND_VERSAO = '4.0';

const ABAS = {
  PERFIL: 'Perfil_Regras',
  PLANO: 'Plano_Semanal',
  CORRIDAS: 'Corridas',
  BEM_ESTAR: 'Bem_Estar',
  CHAT: 'Chat_Historico',
  LOGS: 'Logs'
};

const MODOS_VALIDOS = ['ciclo', 'musculacao', 'nutricao', 'tecnica', 'pos_corrida', 'rotina'];
const LIMITE_MENSAGEM_CHAT = 4000;
const LIMITE_LINHAS_LOG = 300;

// ==================== ROTAS WEB APP ====================

function estadoPayload_() {
  return {
    ok: true,
    treinos: lerPlanoSemanal_(),
    corridas: lerUltimasCorridas_(40),
    bem_estar: lerUltimoBemEstar_(30),
    historico: lerHistoricoChat_(120),
    diagnostico: gerarDiagnostico_()
  };
}

function doGet(e) {
  // Compatibilidade transitória: o frontend atual ainda busca o estado
  // via GET com token na URL. O caminho preferido é POST (token no corpo).
  try {
    validarToken_(e && e.parameter ? e.parameter.token : '');
    const acao = (e && e.parameter && e.parameter.acao) ? e.parameter.acao : 'estado';

    if (acao === 'estado') {
      return responderJson_(estadoPayload_());
    }

    return responderJson_({ ok: false, erro: 'Ação GET desconhecida.' });
  } catch (err) {
    registrarLog_('doGet', 'ERRO: ' + err.message);
    return responderJson_({ ok: false, erro: err.message });
  }
}

function doPost(e) {
  let acaoAtual = 'desconhecida';
  try {
    const conteudo = (e && e.postData && e.postData.contents) ? e.postData.contents : '';
    if (!conteudo) throw new Error('Requisição vazia.');
    if (conteudo.length > 50000) throw new Error('Requisição grande demais.');

    let body;
    try {
      body = JSON.parse(conteudo);
    } catch (_) {
      throw new Error('Corpo da requisição não é JSON válido.');
    }
    validarToken_(body.token);
    acaoAtual = String(body.acao || 'desconhecida');

    if (body.acao === 'estado') {
      // Preferido: token no corpo, fora da URL/histórico/logs.
      return responderJson_(estadoPayload_());
    }

    if (body.acao === 'chat') {
      const msg = String(body.mensagem || '').trim();
      const modo = String(body.modo || 'rotina');
      if (!msg) throw new Error('Mensagem vazia.');
      if (msg.length > LIMITE_MENSAGEM_CHAT) {
        throw new Error('Mensagem longa demais (máximo de ' + LIMITE_MENSAGEM_CHAT + ' caracteres).');
      }
      if (MODOS_VALIDOS.indexOf(modo) === -1) throw new Error('Módulo inválido.');

      // Trava só nas escritas; a chamada ao Gemini fica fora do lock
      // para não bloquear outras gravações enquanto a IA responde.
      comLock_(function () { registrarChat_('user', msg, 'modo=' + modo); });
      const respostaIA = chamarGemini_(msg, modo);
      const acaoTxt = respostaIA.acao_sugerida
        ? ' | ' + respostaIA.acao_sugerida.tipo + ': ' +
          ((respostaIA.acao_sugerida.treino && respostaIA.acao_sugerida.treino.nome) || '')
        : '';

      comLock_(function () {
        registrarChat_('model', respostaIA.resposta, 'modo=' + modo + acaoTxt);
      });
      registrarLog_('chat', 'OK modo=' + modo + (respostaIA.acao_sugerida ? ' com ação sugerida' : ''));

      return responderJson_({
        ok: true,
        modo: modo,
        resposta: respostaIA.resposta,
        acao_sugerida: respostaIA.acao_sugerida || null
      });
    }

    if (body.acao === 'aplicar_treino') {
      const resultado = comLock_(function () {
        return aplicarAcaoNoPlano_(body.acao_sugerida);
      });
      registrarLog_('aplicar_treino', 'OK: ' + resultado);
      return responderJson_({ ok: true, resultado: resultado, treinos: lerPlanoSemanal_() });
    }

    if (body.acao === 'registrar_bem_estar') {
      const resultado = comLock_(function () {
        return salvarBemEstar_(body.dados || {});
      });
      registrarLog_('registrar_bem_estar', 'OK: ' + resultado);
      return responderJson_({ ok: true, resultado: resultado, bem_estar: lerUltimoBemEstar_(30) });
    }

    if (body.acao === 'sincronizar') {
      const msgSync = comLock_(function () { return dispararSyncIntervals_(); });
      registrarLog_('sincronizar', msgSync);
      return responderJson_({
        ok: true,
        mensagem: msgSync,
        treinos: lerPlanoSemanal_(),
        diagnostico: gerarDiagnostico_()
      });
    }

    return responderJson_({ ok: false, erro: 'Ação POST desconhecida.' });
  } catch (err) {
    registrarLog_(acaoAtual, 'ERRO: ' + err.message);
    return responderJson_({ ok: false, erro: err.message });
  }
}

// ==================== INTEGRAÇÃO GEMINI (6 MÓDULOS) ====================

function chamarGemini_(mensagemUsuario, modo) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) throw new Error('GEMINI_API_KEY não configurada nas Propriedades do Script.');

  const contextoPlanilha = montarContextoPlanilha_();
  // Filtra histórico do módulo atual para manter as conversas separadas como no Notebook
  const historicoModulo = lerHistoricoChat_(120)
    .filter(h => h.modo === modo)
    .slice(-14);

  const papeis = {
    ciclo: 'MÓDULO: Planejamento de Ciclo & Metas. Atue como treinador estratégico do ciclo de 14 semanas para a Meia Maratona Sub-2h (11/04/2027, início 04/01/2027, prova intermediária 11/01/2027). Foque em periodização 3:1, progressão de volume (22 km até 42 km), checkpoints (Sem 4, 8 e 11) e evolução de VDOT a partir de 37.',
    musculacao: 'MÓDULO: Musculação e Meia-Maratona. Atue como preparador físico. Split A/B na terça e quinta em academia completa, priorizando hipertrofia de superiores e moderando volume/fadiga de inferiores para proteger os treinos de corrida e o longão de sábado.',
    nutricao: 'MÓDULO: Nutrição Meia Maratona. Atue como nutricionista esportivo. Meta de recomposição corporal (75 kg -> 70 kg, perder gordura e ganhar massa em superiores), 3 a 4 refeições/dia com comida brasileira comum do dia a dia (sem itens exóticos), horário de acordar irregular (5h-9h), corridas na semana no fim da tarde e longões sábado de manhã (jejum matinal permitido), gel de carboidrato SEM cafeína apenas em longões e intervalados longos/fortes.',
    tecnica: 'MÓDULO: Manutenção Técnica & Scripts. Atue como engenheiro de automação esportiva ajudando com a planilha Log_corrida, Google Apps Script, integração Intervals.icu, Zepp/Amazfit Active 2, Runalyze e sintaxe de treinos (sempre em km decimais, ex: 0.75km, nunca metros ou mm).',
    pos_corrida: 'MÓDULO: Análise Pós-Corrida. Atue como analista de performance. Avalie as corridas executadas na aba Corridas cruzando com Bem_Estar (CTL, ATL, TSB, sono, fadiga, dor), pace, RPE e calor/umidade de Fortaleza — desconsiderando completamente zonas de frequência cardíaca (FC).',
    rotina: 'MÓDULO: Rotina Semanal & Treinos. Atue como treinador do dia a dia. Prescreva, ajuste ou reprograme sessões da semana (Seg E, Qua Qualidade, Sex E a partir da Sem 5, Sáb Longão; nunca compensar km perdidos; prioridade Longão > Qualidade > Rodagem leve).'
  };

  const systemInstruction = `
${papeis[modo] || papeis.rotina}
Responda em português do Brasil, de forma clara, objetiva e prática.

REGRAS INEGOCIÁVEIS:
1. Respeite integralmente as regras da aba Perfil_Regras abaixo.
2. Para treinos de corrida, prescreva SEMPRE por distância exata em km e ritmo (pace min/km) + RPE (1-10). NUNCA use duração fixa nem zonas de frequência cardíaca (FC).
3. Na sintaxe do Intervals.icu, use SEMPRE quilômetros decimais (ex: 0.75km, 0.4km, 0.2km, 1.5km) — NUNCA use metros (m) ou milímetros (mm).
4. Se o atleta pedir para criar, ajustar ou excluir um treino na Plano_Semanal, preencha "acao_sugerida". Caso contrário, retorne "acao_sugerida": null.

FORMATO DE SAÍDA OBRIGATÓRIO (JSON puro):
{
  "resposta": "Texto claro e bem estruturado para o atleta",
  "acao_sugerida": null | {
    "tipo": "adicionar" | "atualizar" | "excluir",
    "linha": numero_da_linha_na_planilha_ou_null,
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

=== DADOS ATUAIS DA PLANILHA ===
${contextoPlanilha}
`.trim();

  const contents = historicoModulo.map(h => ({
    role: h.role === 'model' ? 'model' : 'user',
    parts: [{ text: h.mensagem }]
  }));

  if (!contents.length || contents[contents.length - 1].parts[0].text !== mensagemUsuario) {
    contents.push({ role: 'user', parts: [{ text: mensagemUsuario }] });
  }

  // Chave no cabeçalho, não na URL (URL aparece em logs/histórico).
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    GEMINI_MODEL + ':generateContent';
  const payload = {
    system_instruction: { parts: [{ text: systemInstruction }] },
    contents: contents,
    generationConfig: {
      temperature: 0.4,
      responseMimeType: 'application/json'
    }
  };

  let lastErr = '';
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    const resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': apiKey },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    const code = resp.getResponseCode();
    const text = resp.getContentText();

    if (code === 200) {
      return interpretarRespostaGemini_(text);
    }

    let msgErro = text;
    try {
      const errJson = JSON.parse(text);
      if (errJson.error && errJson.error.message) msgErro = errJson.error.message;
    } catch (_) {}

    lastErr = 'Erro Gemini API (' + code + '): ' + msgErro;

    if ((code === 503 || code === 429) && tentativa < 3) {
      Utilities.sleep(1500 * tentativa);
      continue;
    }
    break;
  }

  throw new Error(lastErr);
}

function interpretarRespostaGemini_(text) {
  let data;
  try {
    data = JSON.parse(text);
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

  const textoJson = partes.map(function (p) { return p.text || ''; }).join('');
  let resultado;
  try {
    resultado = JSON.parse(textoJson);
  } catch (_) {
    throw new Error('A resposta da IA veio fora do formato esperado. Tente de novo.');
  }

  if (!resultado || typeof resultado.resposta !== 'string' || !resultado.resposta.trim()) {
    throw new Error('A IA não retornou texto de resposta. Tente de novo.');
  }

  // Ação sugerida só passa adiante se tiver formato mínimo válido;
  // a validação completa acontece ao aplicar (validarAcaoTreino_).
  const acao = resultado.acao_sugerida;
  if (!acao || typeof acao !== 'object' ||
      ['adicionar', 'atualizar', 'excluir'].indexOf(acao.tipo) === -1) {
    resultado.acao_sugerida = null;
  }

  return resultado;
}

// ==================== LEITURA, DIAGNÓSTICO E ESCRITA ====================

function gerarDiagnostico_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  return {
    planilha: ss.getName(),
    backend_versao: BACKEND_VERSAO,
    modelo_ia: GEMINI_MODEL,
    tem_gemini_key: Boolean(props.getProperty('GEMINI_API_KEY')),
    tem_funcao_sync: typeof enviarTreinosParaIntervals === 'function',
    abas_ok: Object.values(ABAS).map(nome => ({ nome, existe: Boolean(ss.getSheetByName(nome)) })),
    atualizado_em: Utilities.formatDate(new Date(), 'America/Fortaleza', 'dd/MM/yyyy HH:mm')
  };
}

function montarContextoPlanilha_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const abaPerfil = ss.getSheetByName(ABAS.PERFIL);
  if (!abaPerfil) throw new Error('Aba Perfil_Regras não encontrada na planilha.');
  const perfilVals = abaPerfil.getDataRange().getDisplayValues();
  const perfilTxt = perfilVals
    .filter(r => r.some(c => c.trim() !== ''))
    .map(r => r.filter(c => c.trim() !== '').join(' | '))
    .join('\n');

  const plano = lerPlanoSemanal_();
  const planoTxt = plano.map(t =>
    `Linha ${t.linha} | ${t.data} | ${t.nome} | ${t.distancia_km} km | ${t.estrutura} | Pace: ${t.pace_alvo} | Status: ${t.status}`
  ).join('\n');

  const corridas = lerUltimasCorridas_(10);
  const corridasTxt = corridas.map(c =>
    `${c.data} | ${c.treino} | ${c.distancia_km} km | ${c.tempo} | Pace: ${c.pace} | RPE: ${c.rpe || '-'} | Load: ${c.carga || '-'} | Obs: ${c.obs || '-'}`
  ).join('\n');

  const bem = lerUltimoBemEstar_(7);
  const bemTxt = bem.map(b =>
    `${b.data} | CTL:${b.ctl} ATL:${b.atl} TSB:${b.tsb} | Sono:${b.sono} (${b.score_sono}) | Peso:${b.peso || '-'} | Fadiga:${b.fadiga_subj || '-'} | Dor:${b.dor || '-'} | Notas:${b.notas || '-'}`
  ).join('\n');

  return `[PERFIL E REGRAS]\n${perfilTxt}\n\n[PLANO SEMANAL]\n${planoTxt}\n\n[ÚLTIMAS CORRIDAS]\n${corridasTxt}\n\n[BEM-ESTAR (7 DIAS)]\n${bemTxt}`;
}

function lerPlanoSemanal_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.PLANO);
  if (!sheet) throw new Error('Aba Plano_Semanal não encontrada na planilha.');
  const vals = sheet.getDataRange().getDisplayValues();
  const lista = [];
  for (let i = 1; i < vals.length; i++) {
    if (!vals[i][0] && !vals[i][1]) continue;
    lista.push({
      linha: i + 1,
      data: vals[i][0],
      nome: vals[i][1],
      estrutura: vals[i][2],
      distancia_km: vals[i][3],
      pace_alvo: vals[i][4],
      sintaxe_intervals: vals[i][5],
      status: vals[i][6],
      event_id: vals[i][7]
    });
  }
  return lista;
}

function lerUltimasCorridas_(limite) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.CORRIDAS);
  if (!sheet) return [];
  const vals = sheet.getDataRange().getDisplayValues();
  if (vals.length <= 1) return [];
  const recorte = vals.slice(Math.max(1, vals.length - limite));
  return recorte.map(r => ({
    id: r[0],
    data: r[1],
    treino: r[2],
    distancia_km: parseNum_(r[3]),
    tempo: r[4],
    pace: r[5],
    rpe: r[6],
    obs: r[7],
    tipo: r[8],
    carga: parseNum_(r[13]),
    parciais: r[19] || ''
  }));
}

function lerUltimoBemEstar_(limite) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.BEM_ESTAR);
  if (!sheet) return [];
  const vals = sheet.getDataRange().getDisplayValues();
  if (vals.length <= 1) return [];
  const recorte = vals.slice(Math.max(1, vals.length - limite));
  return recorte.map(r => ({
    data: r[0],
    ctl: parseNum_(r[1]),
    atl: parseNum_(r[2]),
    tsb: parseNum_(r[3]),
    sono: r[5],
    score_sono: parseNum_(r[6]),
    hrv: parseNum_(r[7]),
    peso: parseNum_(r[10]),
    fadiga_subj: r[11],
    dor: r[12],
    prontidao: r[15],
    notas: r[16]
  }));
}

function salvarBemEstar_(dadosBrutos) {
  const dados = validarBemEstar_(dadosBrutos || {});
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.BEM_ESTAR);
  if (!sheet) throw new Error('Aba Bem_Estar não encontrada na planilha.');
  const dataAlvo = dados.data;
  const vals = sheet.getDataRange().getDisplayValues();
  let linhaEncontrada = -1;

  for (let i = vals.length - 1; i >= 1; i--) {
    if (vals[i][0] === dataAlvo) {
      linhaEncontrada = i + 1;
      break;
    }
  }

  if (linhaEncontrada === -1) {
    const novaLinha = new Array(17).fill('');
    novaLinha[0] = dataAlvo;
    if (dados.peso !== null) novaLinha[10] = dados.peso;
    if (dados.fadiga_subj) novaLinha[11] = dados.fadiga_subj;
    if (dados.dor) novaLinha[12] = dados.dor;
    if (dados.notas) novaLinha[16] = dados.notas;
    sheet.appendRow(novaLinha);
    return 'Registro criado em Bem_Estar para ' + dataAlvo + '.';
  } else {
    if (dados.peso !== null) sheet.getRange(linhaEncontrada, 11).setValue(dados.peso);
    if (dados.fadiga_subj) sheet.getRange(linhaEncontrada, 12).setValue(dados.fadiga_subj);
    if (dados.dor) sheet.getRange(linhaEncontrada, 13).setValue(dados.dor);
    if (dados.notas) sheet.getRange(linhaEncontrada, 17).setValue(dados.notas);
    return 'Bem_Estar atualizado para ' + dataAlvo + '.';
  }
}

function validarBemEstar_(dados) {
  const hoje = Utilities.formatDate(new Date(), 'America/Fortaleza', 'yyyy-MM-dd');
  const data = dados.data ? String(dados.data).trim() : hoje;
  if (!dataValidaISO_(data)) {
    throw new Error('Data de bem-estar inválida (use AAAA-MM-DD).');
  }

  let peso = null;
  if (dados.peso !== undefined && dados.peso !== null && String(dados.peso).trim() !== '') {
    peso = parseNum_(dados.peso);
    if (peso === null || peso < 40 || peso > 150) {
      throw new Error('Peso fora do intervalo plausível (40 a 150 kg).');
    }
  }

  return {
    data: data,
    peso: peso,
    fadiga_subj: textoLimitado_(dados.fadiga_subj, 200, 'Fadiga'),
    dor: textoLimitado_(dados.dor, 200, 'Dor'),
    notas: textoLimitado_(dados.notas, 1000, 'Notas')
  };
}

function aplicarAcaoNoPlano_(acaoBruta) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.PLANO);
  if (!sheet) throw new Error('Aba Plano_Semanal não encontrada na planilha.');
  const acao = validarAcaoTreino_(acaoBruta, sheet.getLastRow());
  const t = acao.treino;

  if (acao.tipo === 'adicionar') {
    sheet.appendRow([
      t.data,
      t.nome,
      t.estrutura,
      t.distancia_km,
      t.pace_alvo,
      t.sintaxe_intervals,
      'Enviar',
      ''
    ]);
    dispararSyncIntervals_();
    return 'Treino adicionado e marcado para envio.';
  }

  if (acao.tipo === 'atualizar') {
    sheet.getRange(acao.linha, 1, 1, 7).setValues([[
      t.data,
      t.nome,
      t.estrutura,
      t.distancia_km,
      t.pace_alvo,
      t.sintaxe_intervals,
      'Atualizar'
    ]]);
    dispararSyncIntervals_();
    return 'Linha ' + acao.linha + ' atualizada e marcada para sincronização.';
  }

  // excluir
  sheet.getRange(acao.linha, 7).setValue('Excluir');
  dispararSyncIntervals_();
  return 'Linha ' + acao.linha + ' marcada como Excluir.';
}

/**
 * Valida e normaliza a ação (da IA ou do formulário manual) ANTES de
 * gravar. Nada entra na Plano_Semanal fora destes limites.
 */
function validarAcaoTreino_(acao, ultimaLinha) {
  if (!acao || typeof acao !== 'object') throw new Error('Ação inválida.');
  const tipo = String(acao.tipo || '');
  if (['adicionar', 'atualizar', 'excluir'].indexOf(tipo) === -1) {
    throw new Error('Tipo de ação inválido (use adicionar, atualizar ou excluir).');
  }

  let linha = null;
  if (tipo === 'atualizar' || tipo === 'excluir') {
    linha = Number(acao.linha);
    if (!isFinite(linha) || Math.floor(linha) !== linha || linha <= 1) {
      throw new Error('Linha inválida para ' + tipo + ' (precisa ser um número inteiro maior que 1).');
    }
    if (ultimaLinha && linha > ultimaLinha) {
      throw new Error('Linha ' + linha + ' não existe na Plano_Semanal.');
    }
  }

  if (tipo === 'excluir') {
    return { tipo: tipo, linha: linha, treino: null };
  }

  const t = (acao.treino && typeof acao.treino === 'object') ? acao.treino : {};

  const data = String(t.data || '').trim();
  if (!dataValidaISO_(data)) {
    throw new Error('Data do treino inválida (use AAAA-MM-DD).');
  }

  const nome = textoLimitado_(t.nome, 120, 'Nome do treino');
  if (!nome) throw new Error('Nome do treino é obrigatório.');

  const estrutura = textoLimitado_(t.estrutura, 500, 'Estrutura do treino');
  if (!estrutura) throw new Error('Estrutura do treino é obrigatória.');

  const distancia = parseNum_(t.distancia_km);
  if (distancia === null || distancia <= 0 || distancia > 60) {
    throw new Error('Distância inválida (precisa ser maior que 0 e até 60 km).');
  }

  const paceAlvo = textoLimitado_(t.pace_alvo, 120, 'Pace alvo');
  const sintaxe = textoLimitado_(t.sintaxe_intervals, 1000, 'Sintaxe Intervals');
  if (sintaxe && temMetrosSoltos_(sintaxe)) {
    throw new Error('Sintaxe Intervals com metros/mm soltos. Use km decimais (ex.: 0.75km).');
  }

  return {
    tipo: tipo,
    linha: linha,
    treino: {
      data: data,
      nome: nome,
      estrutura: estrutura,
      distancia_km: distancia,
      pace_alvo: paceAlvo,
      sintaxe_intervals: sintaxe
    }
  };
}

/**
 * Detecta "750m", "750 m", "500mm" na sintaxe do Intervals.
 * "0.75km" e "5:22/km" não disparam (o m faz parte de km).
 */
function temMetrosSoltos_(sintaxe) {
  return /\d+(?:[.,]\d+)?\s*(?:mm|m)\b/i.test(String(sintaxe || ''));
}

function dispararSyncIntervals_() {
  try {
    if (typeof enviarTreinosParaIntervals === 'function') {
      enviarTreinosParaIntervals();
      return 'Sincronização com Intervals.icu executada.';
    }
    return 'Planilha atualizada (aguardando gatilho automático do Intervals.icu).';
  } catch (e) {
    return 'Planilha atualizada, mas houve aviso no sync: ' + e.message;
  }
}

// ==================== HISTÓRICO POR MÓDULO E AUXILIARES ====================

function garantirCabecalhoChat_(sheet) {
  const a1 = sheet.getRange('A1').getValue();
  const b1 = sheet.getRange('B1').getValue();
  if (a1 === 'Data_Hora' && b1 === '') {
    sheet.getRange('A1:A4').clearContent();
    sheet.getRange('A1:D1').setValues([['Data_Hora', 'Role', 'Mensagem', 'Resumo_Acao']]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
}

function registrarChat_(role, mensagem, resumoAcao) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.CHAT);
  garantirCabecalhoChat_(sheet);
  const agora = Utilities.formatDate(new Date(), 'America/Fortaleza', 'yyyy-MM-dd HH:mm:ss');
  sheet.appendRow([agora, role, mensagem, resumoAcao || '']);
}

function extrairModo_(resumoAcao, mensagem) {
  const m = String(resumoAcao || '').match(/modo=([a-z_]+)/);
  if (m) return m[1];
  const tag = String(mensagem || '').match(/^\[([A-Z_]+)\]/);
  if (tag) {
    const mapa = { TREINADOR: 'rotina', NUTRICIONISTA: 'nutricao', MUSCULACAO: 'musculacao' };
    return mapa[tag[1]] || tag[1].toLowerCase();
  }
  return 'rotina';
}

function lerHistoricoChat_(limite) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ABAS.CHAT);
  garantirCabecalhoChat_(sheet);
  const vals = sheet.getDataRange().getDisplayValues();
  if (vals.length <= 1) return [];
  const recorte = vals.slice(Math.max(1, vals.length - limite));
  return recorte.map(r => ({
    data_hora: r[0],
    role: r[1],
    mensagem: r[2],
    resumo_acao: r[3],
    modo: extrairModo_(r[3], r[2])
  }));
}

function parseNum_(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseFloat(String(val).replace(',', '.'));
  return isNaN(n) ? null : n;
}

function validarToken_(tokenRecebido) {
  const tokenSalvo = PropertiesService.getScriptProperties().getProperty('APP_TOKEN');
  if (!tokenSalvo) throw new Error('APP_TOKEN não configurado nas Propriedades do Script.');
  // Comparação sem atalho e mensagem única: não vaza onde errou.
  const recebido = String(tokenRecebido || '');
  let diferenca = recebido.length ^ tokenSalvo.length;
  const limite = Math.max(recebido.length, tokenSalvo.length);
  for (let i = 0; i < limite; i++) {
    diferenca |= (recebido.charCodeAt(i) || 0) ^ (tokenSalvo.charCodeAt(i) || 0);
  }
  if (diferenca !== 0) throw new Error('Token inválido.');
}

/** Executa uma escrita com trava, para duas gravações não se atropelarem. */
function comLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    throw new Error('Outra gravação está em andamento. Aguarde alguns segundos e tente de novo.');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/**
 * Log enxuto na aba Logs (criada se não existir).
 * Nunca lança erro: falha ao logar não pode quebrar a requisição.
 * Não registra token nem conteúdo de mensagens.
 */
function registrarLog_(acao, resultado) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName(ABAS.LOGS);
    if (!sheet) {
      sheet = ss.insertSheet(ABAS.LOGS);
      sheet.getRange('A1:C1')
        .setValues([['Data_Hora', 'Acao', 'Resultado']])
        .setFontWeight('bold');
      sheet.setFrozenRows(1);
    }
    const agora = Utilities.formatDate(new Date(), 'America/Fortaleza', 'yyyy-MM-dd HH:mm:ss');
    sheet.appendRow([agora, String(acao || ''), String(resultado || '').slice(0, 500)]);

    const excesso = sheet.getLastRow() - 1 - LIMITE_LINHAS_LOG;
    if (excesso > 0) sheet.deleteRows(2, excesso);
  } catch (_) {
    // Silêncio proposital.
  }
}

function dataValidaISO_(data) {
  const m = String(data || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  const dia = Number(m[3]);
  if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return false;
  const d = new Date(Date.UTC(ano, mes - 1, dia));
  return d.getUTCFullYear() === ano && d.getUTCMonth() === mes - 1 && d.getUTCDate() === dia;
}

function textoLimitado_(valor, limite, rotulo) {
  const texto = String(valor === undefined || valor === null ? '' : valor).trim();
  if (texto.length > limite) {
    throw new Error(rotulo + ' longo demais (máximo de ' + limite + ' caracteres).');
  }
  return texto;
}

function responderJson_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
