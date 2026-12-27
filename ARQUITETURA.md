# Arquitetura — Projeto Treinador de Corrida (Sub-2h)

> **Atualização 26/12/2026 — backend migrado para a Cloudflare.**
> O backend em produção agora é o Worker `treinador-api`
> (https://treinador-api.miguelalves0601.workers.dev, código em
> `backend/worker.js`) com banco D1 `treinador` (schema em
> `backend/schema.sql`) e sincronização com o Intervals.icu a cada
> 15 minutos via cron do Worker. Os dados da planilha `Log_corrida`
> foram migrados integralmente (plano, corridas, bem-estar, perfil e
> histórico de chat, incluindo colunas extras). Segredos (APP_TOKEN,
> GEMINI_API_KEY, INTERVALS_API_KEY, INTERVALS_ATHLETE_ID) ficam nos
> secrets do Worker. O Apps Script + planilha abaixo ficam como
> histórico/backup e não são mais a fonte dos dados.

> Atualizado em **26/12/2026**: redesign do site publicado e backend v4.
> Este documento explica como o sistema funciona, onde cada parte fica e
> como fazer manutenção — inclusive pelo celular, sem computador.

---

## 1. Visão geral

Cinco camadas conectadas, todas na nuvem e sem custo de servidor:

```text
[ Celular / Navegador ]
         │
         ▼
1. FRONTEND ──► GitHub Pages (index.html, repositório público Treinador)
         │  (HTTPS + APP_TOKEN)
         ▼
2. BACKEND ──► Google Apps Script (TreinadorWeb.gs, URL /exec)
         │        código versionado em repositório PRIVADO
         ├──► 3. BANCO DE DADOS ──► Google Sheets (Log_corrida)
         ├──► 4. IA ──► Gemini API (Google AI Studio)
         └──► 5. TREINOS & RELÓGIO ──► Intervals.icu ──► Zepp / Amazfit Active 2
```

A decisão de arquitetura é **manter essa base** (custo zero, dados e
sincronização já funcionando) e profissionalizar o entorno: código do
backend versionado, validações no servidor, logs e este documento vivo.

---

## 2. Frontend (a interface)

- **Arquivo:** `index.html` único (HTML + CSS + JS, sem build).
- **Onde fica:** GitHub Pages, a partir do repositório público `Treinador`.
  Commit de um `index.html` novo na branch `main` atualiza o site em ~1 minuto.
- **Visual atual (redesign de 26/12/2026):** dashboard grafite/preto com
  acentos menta/verde e coral, visual clean, sem azul dominante.
  - **Tela inicial** em uma tela só: manchete do ciclo, anel de progresso
    com dias para a prova, próximo treino, volume semanal, forma (TSB),
    sono/HRV, peso com meta de 70 kg, calendário da semana, carga
    muscular e checklist diário.
  - **Menu lateral** com Início + os 6 módulos; no celular (até 768px)
    vira **gaveta recolhível** (hambúrguer + overlay + swipe), conteúdo em
    largura total e botão flutuante `+` respeitando a área segura.
  - Painéis mostram estado vazio honesto ("Conecte sua planilha", `--`)
    até sincronizar — nenhum número é inventado.
- **Os 6 módulos:** Ciclo & Metas, Rotina & Treinos, Pós-Corrida,
  Musculação, Nutrição, Scripts & Tech. Cada um tem seu chat com a IA.
- **Gráficos:** Chart.js (volume semanal e CTL/ATL/TSB), redimensionados
  ao abrir o módulo para não nascerem com tamanho errado no celular.
- **Guardado no aparelho (`localStorage`):** URL `/exec`, `APP_TOKEN`,
  checks da musculação (Split A/B) e checklist diário por data.
  Nada disso vai para o repositório.

## 3. Backend (a ponte)

- **Arquivo:** `TreinadorWeb.gs`, Google Apps Script vinculado à planilha
  `Log_corrida`, publicado como App da Web (URL terminada em `/exec`).
- **Código versionado:** o fonte vive versionado neste repositório, na pasta `backend/`
  (este pacote), para ter histórico e poder voltar atrás. O Apps Script é
  só onde ele roda; segredos nunca entram no código.
- **Ações (todas exigem `APP_TOKEN`):**
  | Ação | Método | O que faz |
  |---|---|---|
  | `estado` | POST (preferido) ou GET (compatibilidade) | Devolve treinos, corridas, bem-estar, histórico e diagnóstico num JSON só |
  | `chat` | POST | Registra a mensagem, chama o Gemini com o contexto da planilha e grava a resposta |
  | `aplicar_treino` | POST | Adiciona/atualiza/exclui treino na `Plano_Semanal` (após validação) e dispara o sync |
  | `registrar_bem_estar` | POST | Cria/atualiza a linha do dia na `Bem_Estar` (após validação) |
  | `sincronizar` | POST | Dispara a sincronização com o Intervals.icu |
- **Correções da v4 (26/12/2026):**
  - `estado` também via POST, com o token no corpo — fora da URL, do
    histórico do navegador e de logs. O GET antigo continua funcionando
    até o frontend migrar.
  - **LockService** nas escritas: duas gravações simultâneas (ex.: clique
    + gatilho) não se atropelam nem duplicam registro. A chamada ao
    Gemini fica fora da trava para não bloquear o resto.
  - **Validação no servidor** antes de gravar qualquer ação da IA ou do
    formulário: tipo permitido, data `AAAA-MM-DD` real, nome/estrutura
    obrigatórios com limite de tamanho, distância entre 0 e 60 km,
    sintaxe Intervals sem metros/mm soltos (só km decimais, ex.: `0.75km`),
    linha inteira e existente para atualizar/excluir.
  - Bem-estar validado: data real, peso entre 40 e 150 kg quando presente,
    textos com limite de tamanho.
  - Chat com limite de tamanho de mensagem e lista fechada de módulos.
  - **Aba `Logs`** criada automaticamente (data/hora, ação, resultado),
    com limpeza automática mantendo as últimas ~300 linhas. Falha ao
    logar nunca quebra a requisição; token e mensagens não são logados.
  - Respostas do Gemini tratadas com checagem de `candidates`/`parts` e
    JSON inválido virando erro claro na tela, não tela quebrada.
  - Chave do Gemini enviada em cabeçalho, não na URL; comparação de token
    sem vazar onde errou.
- **Por que Apps Script:** as chaves ficam escondidas nas Propriedades do
  Script, o acesso à planilha é nativo da conta Google e a cota gratuita
  sobra para uso pessoal.

### Dependência externa: sync com Intervals.icu

A função `enviarTreinosParaIntervals()` **não fica no `TreinadorWeb.gs`**.
Ela vive em outro script/gatilho do projeto Apps Script (com gatilho
automático de ~15 minutos). O backend a chama de forma defensiva
(`typeof === 'function'`): se ela não estiver no projeto, os treinos
ficam marcados na planilha (`Enviar`/`Atualizar`/`Excluir`) aguardando o
gatilho, e o diagnóstico do app mostra `tem_funcao_sync: false`.
**Ao mexer no projeto, não apague esse outro arquivo nem o gatilho.**

## 4. Banco de dados (Google Sheets `Log_corrida`)

| Aba | Conteúdo |
|---|---|
| `Perfil_Regras` | Regras inegociáveis (meta sub-2h em 11/04/2027, VDOT 37, periodização 3:1, pace/RPE sem FC, km decimais, clima de Fortaleza, 75 → 70 kg, Split A/B). A IA lê em toda conversa. |
| `Plano_Semanal` | Treinos prescritos: data, nome, estrutura, distância, pace, sintaxe Intervals, status (`Enviar`/`Atualizar`/`Excluir`/`Enviado`) e `Intervals Event ID` na coluna H. |
| `Corridas` | Histórico executado (gráficos de volume e Pós-Corrida). |
| `Bem_Estar` | CTL, ATL, TSB, sono, HRV, peso, fadiga, dor, notas. |
| `Chat_Historico` | Conversas por módulo (tag `modo=...` em `Resumo_Acao`). |
| `Logs` | Registro enxuto de escritas e erros do backend (v4, automático). |

Sheets permite conferir, corrigir e exportar qualquer dado manualmente.
Recomendação: manter uma cópia de segurança periódica da planilha
(Arquivo > Fazer uma cópia) antes de mudanças grandes.

## 5. IA (Gemini)

- **Serviço:** Gemini API via Google AI Studio, modelo configurado no
  topo do `TreinadorWeb.gs` (`GEMINI_MODEL`).
- Cada módulo tem um papel próprio (treinador, nutricionista, analista…).
  O backend monta o contexto com `Perfil_Regras`, plano, últimas corridas
  e 7 dias de bem-estar, mais as últimas mensagens daquele módulo.
- Resposta sempre em JSON estruturado: `resposta` (texto do chat) e
  `acao_sugerida` (`adicionar`/`atualizar`/`excluir` ou `null`).
- **Trava de segurança:** a ação sugerida só entra na planilha quando o
  Miguel toca em **Aplicar** no card do chat — e, desde a v4, só depois
  de passar na validação do servidor.
- A API tem cota própria do AI Studio; não consome assinatura Gemini Pro.

## 6. Treinos e relógio (Intervals.icu)

- Treino criado/editado recebe status `Enviar`/`Atualizar`/`Excluir`.
- `enviarTreinosParaIntervals()` (script externo, ver seção 3) lê essas
  linhas e atualiza o calendário do Intervals.icu, que sincroniza com o
  Zepp/Amazfit Active 2.
- O `Intervals Event ID` (coluna H) garante atualização em vez de duplicar.
- Sintaxe sempre em **km decimais** e pace — nunca metros, mm ou zonas de FC.

## 7. Fluxos

**Ao abrir o site:** o `index.html` lê URL e token do `localStorage`,
pede `estado` ao backend e preenche dashboard, KPIs, gráficos e históricos.

**No chat:** `POST chat` → backend registra, chama o Gemini com contexto,
grava a resposta e devolve texto + ação sugerida (se houver). Aplicar
dispara `POST aplicar_treino`, que valida, grava e sincroniza.

**Botão `+`:** bem-estar/peso via `registrar_bem_estar`; treino manual via
`aplicar_treino` com status `Enviar`.

## 8. Segurança e privacidade

- Repositório do site é público, mas o `index.html` não contém dados de
  treino, chave de IA nem token. Sem a URL `/exec` **e** o `APP_TOKEN`,
  o site não mostra nada.
- Segredos só em **Apps Script > Propriedades do Script**
  (`GEMINI_API_KEY`, `APP_TOKEN`) e no `localStorage` do aparelho.
- O código do backend fica versionado neste repositório; ele
  não contém segredos — só lê das Propriedades.
- Se o token vazar: troque o `APP_TOKEN` nas Propriedades e atualize na
  engrenagem ⚙️ do site. Nada mais precisa mudar.

## 9. Manutenção (pelo celular, sem computador)

- **Visual/textos do site:** editar o `index.html` do repositório público
  `Treinador` (pelo GitHub no navegador ou pedindo ao Muse, que publica
  com aprovação). Atualiza em ~1 minuto.
- **Backend:** editar o `backend/TreinadorWeb.gs` neste repositório e colar
  no Apps Script pelo navegador, ou pedir ao Muse para preparar a versão
  nova. Depois: **Implantar > Gerenciar implantações > Editar (lápis) >
  Versão: Nova versão > Implantar**.
  - **Regra de ouro:** sempre a **mesma implantação**. "Nova implantação"
    muda a URL `/exec` e o site para de conectar.
- **Regras da IA:** editar a aba `Perfil_Regras` direto na planilha.
- **Erros comuns:**
  - `Token inválido` → token da engrenagem ⚙️ diferente do das Propriedades.
  - `Erro 404` do Gemini → nome do modelo errado/descontinuado em `GEMINI_MODEL`.
  - `Erro 503/429` → sobrecarga/cota temporária do Google; aguardar e tentar de novo.
  - Treino não chegou ao relógio → conferir status na `Plano_Semanal`, a aba
    `Logs` e se o script/gatilho do sync continua no projeto.
