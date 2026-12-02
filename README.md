# Durable Workflow Engine

Motor de workflows duráveis em **TypeScript** (Node 22+, ESM, `tsconfig` strict máximo) estruturado como monorepo **pnpm**, com DSL tipada, validação **Zod**, persistência via **event sourcing** em **SQLite (`better-sqlite3`)**, replay determinístico com retomada pós-crash, compensações **Saga (LIFO)**, **API Fastify com OpenAPI 3.1**, **CLI** e painel web (**React + Vite**) para inspeção da linha do tempo de eventos.

## Visão geral

Processos críticos como processamento de pedidos e liquidação de faturas falham no meio do caminho (timeouts, instabilidade de gateways, quedas de processo). Este motor garante durabilidade sem reexecutar efeitos colaterais já concluídos:

- **DSL tipada (`@dwe/core`)**: `defineWorkflow` com inferência completa dos tipos de entrada e saída entre steps, validação Zod de entrada/saída, retries com backoff exponencial + jitter limitado, timeouts por tentativa (`AbortSignal`), execução paralela (`ctx.parallel`), ramificação condicional durável (`ctx.when`), timer durável (`ctx.sleep`) e compensações estilo **Saga** em ordem LIFO.
- **Event Sourcing em SQLite (`better-sqlite3`)**: cada transição (`WORKFLOW_STARTED`, `STEP_STARTED`, `STEP_RETRY_SCHEDULED`, `STEP_COMPLETED`, `STEP_FAILED`, `BRANCH_EVALUATED`, `COMPENSATION_STARTED`, `COMPENSATION_COMPLETED`, etc.) é gravada com índice monotônico `event_index` em modo `WAL` com migrações versionadas.
- **Replay determinístico e recuperação após crash**: ao chamar `resume(executionId)`, o motor reconstrói o estado a partir do log de eventos, devolve a saída persistida dos steps concluídos sem reexecutá-los e re-registra suas compensações para que um rollback posterior desfaça inclusive etapas concluídas antes da queda.
- **Idempotência de disparo**: suporte a `Idempotency-Key` com `SHA-256` sobre JSON canônico — replay idêntico retorna `200 OK` sem duplicar eventos; payload divergente com a mesma chave retorna `409 Conflict` (RFC 7807).
- **Interfaces**:
  - `@dwe/api`: API HTTP **Fastify** com documentação interativa **OpenAPI 3.1** em `/docs` e `/docs/json`.
  - `@dwe/cli`: CLI `dwe` para listar workflows, executar, inspecionar eventos, retomar, cancelar e subir o servidor.
  - `@dwe/web`: painel **React + Vite** que lista execuções, permite disparar cenários de exemplo e exibe a linha do tempo detalhada de eventos.
- **2 workflows realistas incluídos**:
  1. `order-fulfillment`: reserva de estoque + análise antifraude em paralelo, revisão condicional para pedidos de alto valor (`>= R$ 5.000,00`), cobrança com retry exponencial + jitter e despacho com rollback Saga LIFO em caso de falha.
  2. `invoice-settlement`: liquidação de fatura em centavos inteiros com cálculo de taxa em _basis points_, retenção fiscal condicional, transferência bancária com compensação e notificações em paralelo.

## Arquitetura

```mermaid
flowchart LR
    subgraph Interfaces["Interfaces"]
        CLI["CLI (dwe)"]
        WEB["Painel React + Vite"]
        API["API Fastify + OpenAPI 3.1"]
    end

    subgraph Core["@dwe/core"]
        DSL["DSL Tipada (defineWorkflow)\nstep | parallel | when | sleep"]
        ENG["WorkflowEngine\nReplay Determinístico + Retries + Timeout"]
        SAGA["Pilha Saga LIFO\nCompensação Resiliente"]
    end

    subgraph Storage["Persistência"]
        STORE["SQLiteEventStore (better-sqlite3, WAL)"]
        DB[("workflow_executions\nworkflow_events\nschema_migrations")]
    end

    WEB --> API
    CLI --> ENG
    API --> ENG
    DSL --> ENG
    ENG --> SAGA
    ENG --> STORE
    SAGA --> STORE
    STORE --> DB
```

## Estrutura do monorepo

```text
packages/
  core/   # DSL tipada, WorkflowEngine, SQLiteEventStore, retry/jitter, 2 workflows de exemplo
  api/    # Servidor Fastify, rotas /api/v1/*, OpenAPI 3.1 (/docs) e RFC 7807
  cli/    # CLI dwe (workflows, run, inspect, list, resume, cancel, serve)
  web/    # Painel React + Vite com filtro de execuções e linha do tempo de eventos
examples/ # Payloads JSON sintéticos para testar CLI e API
```

## Decisões de projeto

1. **TypeScript no rigor máximo**: `tsconfig.base.json` ativa `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax` e `useUnknownInCatchVariables`, combinados com `typescript-eslint` (`strictTypeChecked` + `stylisticTypeChecked`).
2. **Event sourcing determinístico em vez de snapshots mutáveis**: o log `workflow_events` com `UNIQUE(execution_id, event_index)` permite auditar exatamente o que aconteceu (tentativas, atrasos de retry, ramificações condicionais e compensações) e retomar execuções após queda sem efeitos colaterais duplicados.
3. **Compensação LIFO através de fronteiras de crash**: durante o replay, ao reutilizar um `STEP_COMPLETED` persistido, o motor re-registra a função `compensate` correspondente. Assim, se um passo posterior falhar após a retomada, os passos concluídos antes do crash também são compensados.
4. **Valores monetários em centavos inteiros**: os workflows de exemplo (`order-fulfillment` e `invoice-settlement`) representam valores em centavos inteiros validados por Zod (`z.number().int().positive()`), evitando imprecisão de ponto flutuante.
5. **Backoff exponencial com jitter limitado**: `computeRetryDelayMs` garante via testes _property-based_ (`fast-check`) que o atraso calculado é sempre um inteiro dentro de `[0, maxDelayMs]`, mesmo sob tentativas altas.

## Como rodar

### Pré-requisitos

- Node.js 22+
- pnpm 12+

### Instalação e build

```bash
pnpm install
pnpm build
```

### Rodando pela CLI com os exemplos sintéticos

```bash
pnpm dwe workflows
pnpm dwe run order-fulfillment --input "@examples/order-success.json" --idempotency-key demo-ord-1 --db ./demo.db
pnpm dwe run order-fulfillment --input "@examples/order-saga-rollback.json" --db ./demo.db
pnpm dwe run invoice-settlement --input "@examples/invoice-settlement.json" --db ./demo.db
pnpm dwe list --db ./demo.db
```

### Subindo API Fastify + Painel Web

```bash
# Terminal 1: API + OpenAPI (/docs)
pnpm dwe serve --host 127.0.0.1 --port 3000 --db ./demo.db --web-dir ./packages/web/dist

# Ou em desenvolvimento do painel React (proxy automático para :3000):
pnpm --filter @dwe/web dev
```

Documentação OpenAPI disponível em `http://127.0.0.1:3000/docs` (JSON em `/docs/json`).

### Docker

```bash
docker build -t durable-workflow-engine .
docker run --rm -p 3000:3000 -v dwe-data:/data durable-workflow-engine
```

O contêiner serve simultaneamente a API (`/api/v1/*`), o Swagger (`/docs`) e o painel web compilado (`/`), executando como usuário não-root `appuser`.

### Qualidade, tipagem, lint e testes

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test:coverage
```

## Exemplo de saída real

Execução da CLI sobre `examples/order-success.json` (1 falha transiente simulada no pagamento com retry automático + branch condicional `high-value-review`) e `examples/order-saga-rollback.json` (falha de envio disparando compensação LIFO):

```json
{
  "execution": {
    "id": "exec_95895516bbdb488f",
    "workflowName": "order-fulfillment",
    "workflowVersion": "1.0.0",
    "idempotencyKey": "demo-ord-1",
    "status": "COMPLETED",
    "output": {
      "orderId": "ORD-2026-001",
      "reservationId": "res_ORD-2026-001",
      "paymentId": "pay_ORD-2026-001_2",
      "shipmentId": "shp_ORD-2026-001",
      "totalCents": 640000,
      "currency": "BRL",
      "highValueReviewed": true
    }
  },
  "replayed": false
}
```

```json
{
  "execution": {
    "id": "exec_9e180c04c64e4a77",
    "workflowName": "order-fulfillment",
    "workflowVersion": "1.0.0",
    "status": "COMPENSATED",
    "output": null,
    "errorMessage": "Carrier unavailable for order \"ORD-2026-002\""
  },
  "replayed": false
}
```

## Limitações conhecidas

- A persistência usa **SQLite** em modo `WAL`, ideal para instância única, testes determinísticos e execução local; ambientes multi-worker distribuídos exigiriam um banco centralizado (como PostgreSQL) e _leases_ de execução por worker.
- O cancelamento via `POST /api/v1/executions/:id/cancel` é **cooperativo**: o motor verifica o sinal de cancelamento antes de iniciar cada step/branch/timer, em fatias curtas durante `ctx.sleep` e antes de concluir a execução, disparando as compensações já registradas.
- `ctx.sleep` aceita durações entre `0` e `60.000 ms` (60 s); valores fora dessa faixa são rejeitados com `ValidationError` (timers de horas/dias exigiriam um agendador persistente externo).
- As saídas retornadas por steps são persistidas em JSON para replay; tipos não JSON-nativos (como `Date` ou `Map`) devem ser convertidos explicitamente para primitivos/objetos JSON.
- A API não implementa autenticação/autorização própria nesta versão e mantém CORS aberto (`origin: true`), assumindo uso em rede privada ou atrás de um gateway autenticador.

## Licença

Distribuído sob licença [MIT](LICENSE) — Copyright (c) 2026 EaRHickenbick.
