-- Treinador — schema do banco D1 "treinador" (Cloudflare)
-- O Worker também cria estas tabelas sozinho (CREATE TABLE IF NOT EXISTS),
-- então este arquivo é referência/importação manual, não pré-requisito.

CREATE TABLE IF NOT EXISTS perfil_regras (
  chave TEXT PRIMARY KEY,
  valor TEXT NOT NULL DEFAULT ''
);

-- "linha" preserva o número da linha da aba Plano_Semanal (cabeçalho = 1),
-- porque a IA e o frontend referenciam treinos por esse número.
CREATE TABLE IF NOT EXISTS plano_semanal (
  linha INTEGER PRIMARY KEY AUTOINCREMENT,
  data TEXT NOT NULL,
  nome TEXT NOT NULL,
  estrutura TEXT NOT NULL DEFAULT '',
  distancia_km REAL,
  pace_alvo TEXT NOT NULL DEFAULT '',
  sintaxe_intervals TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Enviar',
  event_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS corridas (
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
  parciais TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS bem_estar (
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
  notas TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS chat_historico (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data_hora TEXT NOT NULL,
  role TEXT NOT NULL,
  mensagem TEXT NOT NULL,
  resumo_acao TEXT NOT NULL DEFAULT '',
  modo TEXT NOT NULL DEFAULT 'rotina'
);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  data_hora TEXT NOT NULL,
  acao TEXT NOT NULL DEFAULT '',
  resultado TEXT NOT NULL DEFAULT ''
);

-- Primeira linha de dados é a 2 (a 1 era o cabeçalho da planilha).
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'plano_semanal', 1
   WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'plano_semanal');

CREATE INDEX IF NOT EXISTS idx_plano_status ON plano_semanal (status);
CREATE INDEX IF NOT EXISTS idx_chat_modo ON chat_historico (modo, id);
CREATE INDEX IF NOT EXISTS idx_corridas_data ON corridas (data);
