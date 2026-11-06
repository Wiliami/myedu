# System Design — MyEdu

Marketplace de cursos online: instrutores publicam cursos em vídeo (gratuitos ou pagos) e estudantes se matriculam neles.

Fontes: [README.md](./README.md) (features e RBAC), [REGRAS_DE_NEGOCIO.md](./REGRAS_DE_NEGOCIO.md) (regras de negócio e requisitos não funcionais) e o código atual em `apps/api` e `apps/web`.

---

## 1. Escopo

### Requisitos funcionais (README)

| Módulo | Capacidades |
|---|---|
| **Auth** | Login com e-mail e senha · recuperação de senha por e-mail · cadastro (nome, e-mail, senha) |
| **Instructors** | Cadastro de instrutor · busca/listagem de instrutores |
| **Students** | Cadastro de estudante · busca/listagem de estudantes |
| **Courses** | Cadastro · busca/listagem · atualização |
| **Enrollments** | Matrícula em curso pago ou gratuito · detalhes · atualização · exclusão |

### Regras de negócio relevantes para o design

- O instrutor **é um usuário comum** que ativa o perfil de instrutor no painel e aceita os termos de uso para criadores. Ou seja, *instrutor é um papel adicional da conta*, não um tipo de conta separado.
- Um curso só pode ser publicado se tiver:
  - pelo menos **5 aulas publicadas**;
  - pelo menos **30 minutos** de vídeo no total;
  - título, subtítulo, descrição detalhada (conteúdo, objetivos, público-alvo) e imagem de capa.
- Qualidade de áudio e proibição de cursos inteiramente gerados por IA/TTS **não são verificáveis automaticamente com confiabilidade**, então viram uma etapa de **revisão manual por um administrador** antes da publicação.

### Requisitos não funcionais

- Vídeos hospedados no **Vimeo** (upload e streaming).
- Stack: React + shadcn/ui no front, Fastify + Drizzle ORM + PostgreSQL na API.

---

## 2. Arquitetura

```mermaid
flowchart LR
  subgraph Client
    WEB[apps/web<br/>React + Vite + shadcn/ui]
  end

  subgraph Backend
    API[apps/api<br/>Fastify + Zod + Drizzle]
  end

  DB[(PostgreSQL 16)]
  VIMEO[Vimeo API<br/>upload + player]
  MAIL[Provedor de e-mail<br/>Resend / SES]
  PAY[Gateway de pagamento<br/>Stripe / Mercado Pago / Asaas]
  STORE[Object storage<br/>capas de curso — S3/R2]

  WEB -- REST/JSON + JWT --> API
  WEB -- upload direto tus --> VIMEO
  WEB -- player embed --> VIMEO
  API --> DB
  API -- cria ticket de upload,<br/>lê duração --> VIMEO
  VIMEO -- webhook: vídeo processado --> API
  API -- reset de senha --> MAIL
  API -- cria checkout --> PAY
  PAY -- webhook: pagamento --> API
  API -- URL pré-assinada --> STORE
```

**Decisões principais**

| Decisão | Motivo |
|---|---|
| **Monólito modular** (uma API Fastify, módulos por domínio) | Escopo e time pequenos; microserviços adicionariam custo operacional sem benefício agora. Módulos bem separados permitem extrair depois se preciso. |
| **Upload de vídeo direto do navegador para o Vimeo** | Evita trafegar arquivos de GB pela API. A API só cria o ticket de upload e guarda o `vimeo_video_id`. |
| **Pagamento via checkout hospedado + webhook** | A API nunca toca em dados de cartão (fora do escopo PCI). A matrícula paga só é ativada pelo webhook, nunca pelo retorno do front. |
| **JWT de acesso curto + refresh token em cookie httpOnly** | Stateless para a maioria das requisições, com revogação possível via tabela de refresh tokens. |

---

## 3. Modelo de dados

Mudança principal em relação ao código atual: substituir a tabela `students` por **`users`** + papéis. Estudante, instrutor e admin são a mesma pessoa/conta com papéis diferentes (regra de negócio do instrutor).

```mermaid
erDiagram
  users ||--o{ user_roles : has
  users ||--o| instructor_profiles : "may have"
  users ||--o{ password_reset_tokens : has
  users ||--o{ refresh_tokens : has
  users ||--o{ courses : "teaches (instructor)"
  users ||--o{ enrollments : "enrolls (student)"
  courses ||--o{ lessons : contains
  courses ||--o{ enrollments : has
  enrollments ||--o{ payments : "paid by"

  users {
    uuid id PK
    varchar name
    varchar email UK
    varchar password_hash
    timestamp created_at
    timestamp updated_at
  }
  user_roles {
    uuid user_id PK,FK
    enum role PK "admin | instructor | student"
  }
  instructor_profiles {
    uuid user_id PK,FK
    text bio
    timestamp terms_accepted_at
    varchar terms_version
  }
  password_reset_tokens {
    uuid id PK
    uuid user_id FK
    varchar token_hash
    timestamp expires_at
    timestamp used_at
  }
  refresh_tokens {
    uuid id PK
    uuid user_id FK
    varchar token_hash
    timestamp expires_at
    timestamp revoked_at
  }
  courses {
    uuid id PK
    uuid instructor_id FK
    varchar title
    varchar subtitle
    varchar slug UK
    text description
    text learning_objectives
    text target_audience
    varchar cover_image_url
    int price_cents "0 = gratuito"
    char currency "BRL"
    enum status "draft | in_review | published | rejected | archived"
    int total_duration_seconds
    text review_notes
    timestamp published_at
  }
  lessons {
    uuid id PK
    uuid course_id FK
    varchar title
    int position
    varchar vimeo_video_id
    int duration_seconds
    enum status "uploading | processing | ready | published"
  }
  enrollments {
    uuid id PK
    uuid student_id FK
    uuid course_id FK
    enum status "pending_payment | active | cancelled | refunded"
    int price_paid_cents
    timestamp enrolled_at
    timestamp cancelled_at
  }
  payments {
    uuid id PK
    uuid enrollment_id FK
    varchar provider
    varchar provider_payment_id UK
    int amount_cents
    enum status "pending | paid | failed | refunded"
    timestamp created_at
  }
```

**Restrições e índices**

- `enrollments`: `UNIQUE (student_id, course_id)` — impede matrícula duplicada.
- `courses.price_cents >= 0`; valores monetários sempre em centavos (inteiro), nunca `float`.
- `lessons`: `UNIQUE (course_id, position)`.
- Índices: `courses(status, published_at)` para o catálogo, `courses(instructor_id)`, `enrollments(student_id)`.
- Busca por texto em cursos/instrutores: começar com `ILIKE` + `pg_trgm`; migrar para full-text search do Postgres se o catálogo crescer.
- `courses.total_duration_seconds` é desnormalizado (soma de `lessons.duration_seconds` publicadas) e recalculado ao publicar/despublicar aulas.

---

## 4. RBAC

A tabela do README só cobre Student e Administrator. Proposta completa com os três papéis (`own` = somente recursos próprios):

| Recurso / ação | Administrator | Instructor | Student |
|---|---|---|---|
| Criar conta (signup) | ✅ | ✅ | ✅ (público) |
| Listar/buscar estudantes | ✅ | 🟨 só alunos dos próprios cursos | ❌ |
| Ver/editar/excluir estudante | ✅ | ❌ | 🟨 own |
| Ativar perfil de instrutor | ✅ | — | ✅ (vira instrutor) |
| Listar/buscar instrutores | ✅ | ✅ | ✅ (público) |
| Editar perfil de instrutor | ✅ | 🟨 own | ❌ |
| Criar curso | ✅ | ✅ | ❌ |
| Listar/buscar cursos publicados | ✅ | ✅ | ✅ (público) |
| Atualizar curso / gerenciar aulas | ✅ | 🟨 own | ❌ |
| Enviar curso para revisão | — | 🟨 own | ❌ |
| Aprovar/rejeitar curso | ✅ | ❌ | ❌ |
| Matricular-se em curso | ✅ | ✅ | ✅ |
| Ver matrícula | ✅ | 🟨 dos próprios cursos | 🟨 own |
| Atualizar matrícula (status) | ✅ | ❌ | ❌ |
| Cancelar matrícula | ✅ | ❌ | 🟨 own (regra de reembolso a definir) |
| Assistir aula | ✅ | 🟨 próprios cursos | 🟨 com matrícula `active` |

> ✅ permitido · 🟨 permitido com restrição · ❌ negado

**Implementação:** um `preHandler` do Fastify (`verifyJwt`) popula `request.user = { id, roles }`; um helper `authorize(action, resource)` aplica a tabela acima. Regras de posse (`own`) ficam na camada de serviço, porque dependem de consultar o recurso. Se as regras crescerem, adotar CASL (`@casl/ability`).

---

## 5. API (REST)

Prefixo `/v1`. Listagens paginadas com `?page=&perPage=&q=`, resposta `{ data, meta: { page, perPage, total } }`.

### Auth
| Método | Rota | Auth | Descrição |
|---|---|---|---|
| POST | `/auth/sign-up` | — | Cria conta (`name`, `email`, `password`); recebe o papel `student` |
| POST | `/auth/sign-in` | — | Retorna access token + seta refresh cookie |
| POST | `/auth/refresh` | cookie | Rotaciona o refresh token |
| POST | `/auth/sign-out` | cookie | Revoga o refresh token |
| POST | `/auth/password/forgot` | — | Envia e-mail de reset; **sempre responde 204** (não revela se o e-mail existe) |
| POST | `/auth/password/reset` | — | `token` + nova senha |
| GET | `/me` | ✔ | Perfil + papéis |

### Instructors
| Método | Rota | Auth | Descrição |
|---|---|---|---|
| POST | `/instructors` | ✔ | Ativa o perfil de instrutor do usuário logado (exige `acceptTerms: true`) |
| GET | `/instructors` | — | Busca/listagem |
| GET | `/instructors/:id` | — | Perfil público + cursos publicados |
| PATCH | `/instructors/:id` | own/admin | Atualiza bio |

### Students
| Método | Rota | Auth | Descrição |
|---|---|---|---|
| POST | `/students` | admin | Cadastro feito pelo admin (o autocadastro é via `/auth/sign-up`) |
| GET | `/students` | admin / instructor (restrito) | Busca/listagem |
| GET | `/students/:id` | admin / own | Detalhes |
| PATCH | `/students/:id` | admin / own | Atualização |
| DELETE | `/students/:id` | admin | Exclusão (soft delete recomendado) |

### Courses & lessons
| Método | Rota | Auth | Descrição |
|---|---|---|---|
| POST | `/courses` | instructor | Cria em `draft` |
| GET | `/courses` | — | Catálogo (somente `published`); filtros `q`, `instructorId`, `free` |
| GET | `/courses/:slug` | — | Detalhes + lista de aulas (sem o vídeo) |
| PATCH | `/courses/:id` | own/admin | Atualiza metadados e preço |
| POST | `/courses/:id/cover/upload-url` | own | URL pré-assinada para a capa |
| POST | `/courses/:id/lessons` | own | Cria aula e devolve **ticket de upload do Vimeo** |
| PATCH | `/courses/:id/lessons/:lessonId` | own | Título, posição, publicar |
| POST | `/courses/:id/submit` | own | `draft → in_review` (valida as RNs) |
| POST | `/courses/:id/review` | admin | `{ approved, notes }` → `published` ou `rejected` |
| GET | `/courses/:id/lessons/:lessonId/player` | matriculado/own | Dados do embed do Vimeo |

### Enrollments
| Método | Rota | Auth | Descrição |
|---|---|---|---|
| POST | `/enrollments` | ✔ | `{ courseId }` → gratuito: `active`; pago: `pending_payment` + `checkoutUrl` |
| GET | `/enrollments` | ✔ | Matrículas do usuário (admin vê todas) |
| GET | `/enrollments/:id` | own/admin/instrutor do curso | Detalhes |
| PATCH | `/enrollments/:id` | admin | Altera status |
| DELETE | `/enrollments/:id` | own/admin | Cancela (`cancelled`, não apaga a linha) |

### Webhooks
| Método | Rota | Descrição |
|---|---|---|
| POST | `/webhooks/payments` | Assinatura verificada; idempotente por `provider_payment_id` |
| POST | `/webhooks/vimeo` | Vídeo processado → grava `duration_seconds`, aula `ready` |

---

## 6. Fluxos principais

### 6.1 Recuperação de senha

```mermaid
sequenceDiagram
  actor U as Usuário
  participant W as Web
  participant A as API
  participant D as DB
  participant M as E-mail

  U->>W: informa e-mail
  W->>A: POST /auth/password/forgot
  A->>D: busca usuário
  alt usuário existe
    A->>D: salva hash(token), expira em 1h
    A->>M: envia link /reset?token=...
  end
  A-->>W: 204 (sempre)
  U->>W: abre link, nova senha
  W->>A: POST /auth/password/reset
  A->>D: valida hash, expiração e uso único
  A->>D: atualiza password_hash, marca token usado, revoga refresh tokens
  A-->>W: 204
```

### 6.2 Publicação de curso

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> in_review: submit (valida RNs automáticas)
  in_review --> published: admin aprova (áudio ok, não é IA/TTS)
  in_review --> rejected: admin rejeita (review_notes)
  rejected --> draft: instrutor edita
  published --> archived
  archived --> draft
```

Validações no `submit` (retornam `422` com a lista do que falta):

1. O usuário tem perfil de instrutor com `terms_accepted_at` preenchido.
2. `title`, `subtitle`, `description`, `learning_objectives`, `target_audience` e `cover_image_url` preenchidos.
3. Pelo menos 5 aulas com status `published` (o que exige vídeo `ready`).
4. Soma de `duration_seconds` das aulas publicadas ≥ 1800.

### 6.3 Matrícula

```mermaid
sequenceDiagram
  actor S as Estudante
  participant A as API
  participant D as DB
  participant P as Gateway

  S->>A: POST /enrollments {courseId}
  A->>D: curso published? já matriculado?
  alt curso gratuito (price_cents = 0)
    A->>D: insert enrollment (active)
    A-->>S: 201 enrollment
  else curso pago
    A->>D: insert enrollment (pending_payment) + payment (pending)
    A->>P: cria checkout (metadata: enrollmentId)
    A-->>S: 201 { enrollment, checkoutUrl }
    S->>P: paga
    P->>A: webhook payment.succeeded
    A->>D: payment=paid, enrollment=active (transação, idempotente)
  end
```

- O preço é **copiado** para `price_paid_cents` no momento da matrícula: se o instrutor mudar o preço depois, o histórico não muda.
- Matrículas `pending_payment` que ficarem paradas por mais de 24h são expiradas por um job agendado.

### 6.4 Upload de aula (Vimeo)

1. Instrutor cria a aula → API chama a Vimeo API (`upload.approach = tus`) e salva `vimeo_video_id` com status `uploading`.
2. O front envia o arquivo direto para o `upload_link` do Vimeo.
3. O Vimeo termina o transcode → webhook (ou polling de fallback) → API lê `duration` e marca a aula como `ready`.
4. Privacidade no Vimeo: `view: disable` + `embed: whitelist` com o domínio da plataforma, para que o vídeo só toque dentro do player do site. O endpoint `/player` só devolve o embed para quem tem matrícula ativa.

---

## 7. Requisitos não funcionais

| Tema | Diretriz |
|---|---|
| **Segurança** | Senhas com argon2id (ou bcrypt cost ≥ 12) · rate limit em `/auth/*` (`@fastify/rate-limit`) · CORS restrito ao domínio do web · validação de toda entrada com Zod (`fastify-type-provider-zod`) · `@fastify/helmet` · assinatura verificada em todos os webhooks |
| **Dados** | Migrações versionadas com `drizzle-kit generate` + `migrate` (não usar `push` fora de dev) · soft delete em usuários (LGPD: anonimização sob pedido) · valores em centavos |
| **Erros** | Handler global: `ZodError → 400`, não autenticado `→ 401`, sem permissão `→ 403`, não encontrado `→ 404`, conflito (e-mail ou matrícula duplicada) `→ 409`, regra de negócio `→ 422` |
| **Observabilidade** | Logs estruturados (pino, já embutido no Fastify) com `requestId` · health check `/health` verificando o DB |
| **Testes** | Unitários nos serviços (regras de publicação, matrícula) · integração com Postgres em container (Testcontainers ou o próprio docker-compose) |
| **Documentação** | OpenAPI gerado a partir dos schemas Zod (`@fastify/swagger`) — substitui o `client.http` com o tempo |

---

## 8. Estrutura de pastas proposta (`apps/api/src`)

```
src/
  http/
    server.ts
    plugins/          # auth (jwt), error-handler, cors, rate-limit
    middlewares/      # verify-jwt, authorize
  modules/
    auth/             # routes.ts, service.ts, schemas.ts
    users/
    instructors/
    students/
    courses/          # inclui lessons e a máquina de estados de publicação
    enrollments/
    payments/         # integração com gateway + webhook
  integrations/
    vimeo.ts
    mailer.ts
    storage.ts
  db/
    index.ts
    schema/           # um arquivo por tabela
    migrations/
  env.ts              # validação das variáveis de ambiente com Zod
```

Cada módulo segue `routes → service → db`: rotas só validam e chamam o serviço; regras de negócio ficam no serviço (testável sem HTTP).

---

## 9. Divergências entre o README e o código atual

Pontos para ajustar ao seguir este design:

1. **Título do README** diz "React + Shadcn UI + Drizzle ORM", mas a API usa Fastify + PostgreSQL, e o `apps/web` ainda não tem shadcn instalado.
2. **Tabela `students`** tem `age` e `role (student|admin)`, mas não tem `password`. O cadastro do README pede nome, e-mail e senha e não menciona idade. Proposta: tabela `users` + `user_roles`.
3. **RBAC** lista três papéis, mas a tabela de permissões só cobre Administrator e Student, e a legenda usa ✅ enquanto a tabela usa 🟩.
4. **Vimeo** aparece como requisito não funcional, mas na prática é uma decisão de integração (seção 6.4).
5. **`createStudent`** não valida e-mail (`z.string()` em vez de `z.email()`), não trata e-mail duplicado (hoje vira erro 500) e retorna o resultado do insert em vez do registro criado (`.returning()`).
6. **`package.json` da API** tem scripts do Vite (`dev`, `build`, `preview`) que não se aplicam ao backend.
7. **CORS** está fixo em `http://localhost:5173`; deveria vir de variável de ambiente.

---

## 10. Roadmap sugerido

1. **Fundação:** `env.ts`, handler de erros, `users` + `user_roles`, migrações.
2. **Auth:** sign-up, sign-in, JWT/refresh, recuperação de senha.
3. **RBAC:** `verifyJwt` + `authorize`; reescrever `/students` sobre `users`.
4. **Instrutores:** ativação de perfil + aceite de termos.
5. **Cursos e aulas:** CRUD, capa, integração com o Vimeo, fluxo de publicação e revisão.
6. **Matrículas gratuitas.**
7. **Pagamentos:** gateway, webhook, matrículas pagas e expiração das pendentes.
8. **Front:** telas com shadcn/ui para cada módulo.

### Decisões em aberto

- Qual gateway de pagamento usar (Stripe, Mercado Pago ou Asaas; Pix é relevante no Brasil)?
- Qual a política de cancelamento e reembolso (ex.: 7 dias, conforme o CDC)?
- Como fica o repasse ao instrutor (split de pagamento no gateway ou repasse manual)?
- Há limite de idade para estudantes? Se sim, `birth_date` volta ao modelo.
