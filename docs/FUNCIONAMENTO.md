# giju-post-payment — Como funciona

API Node/Express que **automatiza o preenchimento manual do portal de e-commerce da Giju** (`https://www1.tln.com.br/apps/ecommerce`). Em vez de uma pessoa entrar no portal, gerar um link de pagamento e digitar os dados do cartão, a WM10 faz um `POST` nesta API e ela executa todo o fluxo sozinha, fazendo scraping do HTML (axios + cheerio).

Todo o código está em `src/server.js`. O `src/t.js` é um rascunho local (não rastreado) para testar a criptografia.

## Endpoints

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/` | Health check. Responde `Server up`. |
| `POST` | `/giju-automation` | Executa o fluxo completo de pagamento. |
| `GET` | `/config` | Consulta a configuração do credenciado (sem a senha). Requer `ADMIN_TOKEN`. |
| `PUT` | `/config` | Altera a configuração do credenciado. Requer `ADMIN_TOKEN`. |

### `POST /giju-automation`

Body JSON:

| Campo | Obrigatório | Descrição |
|---|---|---|
| `card_number` | sim | Número completo do cartão (PersonalCard). |
| `ValorTransacao` | sim | Valor no formato do portal, ex.: `"1,20"`. |
| `cpf` | sim | CPF do portador. Os **4 primeiros dígitos** viram a senha do cartão (`card_password`). |
| `pin` | não | PIN code do cartão. |
| `GIJU_USER` | não | Usuário do portal para **esta venda**. Só junto com `GIJU_PASSWORD`. |
| `GIJU_PASSWORD` | não | Senha do portal para esta venda. Nunca vai para o log. |

Sucesso: `{ "message": "success", "error": false, "sended": { cpfCnpj, cartao, ValorTransacao } }`

Erro: `{ error: true, success: false, message, stepOfError, sended: {...} }`, com status `400` (ou o status do erro HTTP do portal). `stepOfError` indica em qual passo falhou.

### Lojas com credenciais diferentes

Cada loja envia `GIJU_USER` e `GIJU_PASSWORD` na própria venda. Não use `PUT /config` para alternar entre lojas: a configuração é global.

- Os dois campos ou nenhum. Só um deles (ou vazio) responde `400` sem chamar o portal, para não cobrar na conta de outra loja.
- Sem os campos, vale a configuração do servidor (`/config` ou `.env`).
- Cada venda tem sua própria sessão no portal (cookie jar), então vendas simultâneas não se misturam.
- A venda aprovada com credencial própria devolve `sended.GIJU_USER`. Se ele não vier, a venda saiu na credencial do servidor (ex.: nome do campo escrito errado).
- A venda também aceita `EMAIL` (opcional, com ou sem credencial própria): é o e-mail do credenciado usado naquela venda. Aprovada, devolve `sended.EMAIL`.
- Operadora, condição e CPF continuam vindo da configuração do servidor.

## Fluxo (função `runAll`)

Cada requisição à API repete os 7 passos abaixo, sempre com um novo login:

| # | Função | Chamada no portal | O que faz |
|---|---|---|---|
| 1 | `getLogin` | `GET /autenticacao/Login` | Pega o `__RequestVerificationToken` (anti-CSRF) do HTML. |
| 2 | `postLogin` | `POST /autenticacao/login` | Faz login com `CpfCnpj` = `GIJU_USER` e `Senha` = `GIJU_PASSWORD`. Retorna o `__AuthorizationToken`. |
| 3 | `transaction` | `POST /transacaolink/index` | Abre a tela de transação e pega um novo `__RequestVerificationToken`. |
| 4 | `generateLink` | `POST /transacaolink/geralink` | Gera o **link de pagamento** com operadora, valor, condição e e-mail do credenciado. |
| 5 | `payment` | `GET <link gerado>` | Abre o link e extrai `chaveSessao`, `idSessaoPagamento` e `token` dos campos ocultos. |
| 6 | `tipoDeCartao` | `POST /transacaolink/obtemtipocartao` | Consulta o tipo do cartão a partir do número. |
| 7 | `sendPayment` | `POST /transacaolink/confirmatransacao` | Envia cartão, senha do cartão e PIN **criptografados em AES-128-CBC** (a chave e o IV vêm da `chaveSessao` da etapa 5). Sucesso = HTML contendo "Transação confirmada!" e "Transação autorizada através do uso de senha pessoal". |

```
WM10 ──POST /giju-automation──► API ──1 GET login──────────► Portal Giju
                                    ──2 POST login (GIJU_*)─►
                                    ──3 POST index──────────►
                                    ──4 POST geralink───────► (gera link)
                                    ──5 GET link────────────► (chaveSessao…)
                                    ──6 POST obtemtipocartao►
                                    ──7 POST confirmatransacao (AES)►
WM10 ◄──── success / erro + stepOfError ────┘
```

A sessão do portal é mantida por um `CookieJar` (tough-cookie) **criado a cada venda**, começando só com `COOKIE_REQ_2`, e preenchido por interceptors do axios.

## Origem de cada dado

| Dado | Vem de |
|---|---|
| Login no portal (CNPJ/CPF e senha) | `GIJU_USER`, `GIJU_PASSWORD` (config) |
| `cpfCnpj` enviado no passo 7 | `CPF` (config) |
| `operadora` | `OPERADORA` (config) |
| `condicao` (parcelas/condição) | `CONDICAO` (config) |
| `EmailCredenciado` | `EMAIL` (config) |
| Cookie inicial da sessão | `COOKIE_REQ_2` (`.env`) |

"config" = arquivo editável via API, com fallback para o `.env` (ver seção abaixo).
| Cartão, valor, CPF do portador, PIN | body da requisição |

`COOKIE_REQ_1` existe no `.env` mas **não é usada** no código.

Importante: o cartão é enviado **inteiro** (não só os últimos dígitos). Só a *senha do cartão* é derivada do CPF do portador (4 primeiros dígitos).

## Configuração (`.env`)

`PORT`, `COMPOSE_PROJECT_NAME`, `GIJU_USER`, `GIJU_PASSWORD`, `CPF`, `OPERADORA`, `CONDICAO`, `EMAIL`, `COOKIE_REQ_1`, `COOKIE_REQ_2`, `ADMIN_TOKEN` (habilita `/config`) e, opcionalmente, `CONFIG_FILE` (padrão `data/config.json`). Os 6 campos do credenciado funcionam como valor inicial/fallback da config dinâmica. O `.env` está no `.gitignore`.

## Configuração dinâmica (`/config`)

Os 6 campos do credenciado (`GIJU_USER`, `GIJU_PASSWORD`, `CPF`, `OPERADORA`, `CONDICAO`, `EMAIL`) podem ser alterados via API, sem editar o `.env` nem reiniciar o servidor.

- **Precedência:** arquivo `data/config.json` (ou o caminho em `CONFIG_FILE`) > variáveis do `.env`. Campos ausentes no arquivo continuam vindo do `.env`; sem arquivo, tudo vem do `.env` (comportamento anterior).
- **Autenticação:** `Authorization: Bearer <ADMIN_TOKEN>`. Sem `ADMIN_TOKEN` no ambiente, `/config` responde `503` (desativada). Token ausente/errado: `401`.
- **`GIJU_USER` e `GIJU_PASSWORD` são independentes.** Hoje têm o mesmo valor (regra do portal: o CNPJ da Giju), mas nada no código os relaciona. Para separá-los basta enviar um valor para cada.
- **Efeito imediato:** vale já na próxima chamada de `/giju-automation`. Vendas já em andamento terminam com os valores que leram no início.
- **Segurança:** o arquivo é gravado com modo `600`, e `/data` está no `.gitignore`. A senha nunca é devolvida pela API nem aparece nos logs (o body de `/config` é redigido). A senha fica em texto no arquivo; a proteção é permissão de arquivo + `ADMIN_TOKEN`. Cifrá-la não adicionaria segurança real enquanto a chave ficasse no mesmo servidor.

### `GET /config`

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<host>/config
```

```json
{
  "GIJU_USER": "<cnpj>",
  "GIJU_PASSWORD_set": true,
  "CPF": "<cpf>",
  "OPERADORA": "PERSONALCARD",
  "CONDICAO": "1",
  "EMAIL": "credenciado@exemplo.com"
}
```

`GIJU_USER` aparece em claro; da senha só se informa se está definida.

### `PUT /config`

Envie **apenas os campos que quer alterar**:

```bash
curl -X PUT https://<host>/config \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"GIJU_USER": "<novo>", "GIJU_PASSWORD": "<nova>"}'
```

Responde `200` com o mesmo formato do `GET`. `400` se houver campo desconhecido, valor vazio/não textual ou `CONDICAO` não numérica.

O `nodemon.json` ignora `data/`: gravar a config **não** reinicia o servidor (sem isso, o nodemon do container reiniciaria a cada `PUT`). O deploy on-prem está em [DEPLOY_ONPREM.md](DEPLOY_ONPREM.md).

Em Docker, o arquivo fica em `./data` (a pasta do projeto é montada em `/app`), então sobrevive a restarts e recriações do container.

## Testes

```bash
npm test
```

36 testes com o portal **simulado** (`nock`): nenhuma chamada real, nenhuma transação. `test/giju-automation.test.js` congela o comportamento do fluxo de pagamento (inclui comportamentos legados marcados como `[LEGADO]`); `test/config.test.js` cobre a API de config e o uso das credenciais no fluxo; `test/credencial-por-venda.test.js`, lojas vendendo ao mesmo tempo. Os testes não substituem um pagamento de teste real contra o portal, já que o HTML simulado foi montado a partir do código.

## Executar

```bash
npm install
npm start          # node src/server.js
npm run dev        # nodemon
docker compose up -d --build   # usa .env via env_file; Dockerfile roda `npm run dev`
```

CORS liberado apenas para `https://app.wm10.com.br`.

## Pontos de atenção encontrados na análise

1. **Sem autenticação** em `/giju-automation`. O CORS só restringe navegadores; qualquer cliente HTTP que alcance o servidor consegue disparar pagamentos.
2. **Logs com dados sensíveis**: o morgan registra `req.body` (número do cartão, CPF, PIN) em cada requisição.
3. **Atalho de teste no código de produção** (`sendPayment`): se o portal responder "PIN code inválido", o `pin` for `1234` e o cartão terminar em `3651`, a API devolve **sucesso**. Deveria ser removido ou ficar atrás de flag de ambiente.
4. ~~Um único `CookieJar` para todas as vendas~~ — resolvido: um por venda.
5. **`.env_example` versionado parece conter valores reais** (usuário, senha e cookies). Deve virar placeholders e as credenciais antigas devem ser consideradas expostas.
6. ~~Credenciais fixas no `.env`~~ — resolvido pela config dinâmica (`/config`).
7. **Falha de login responde HTTP 200**: nos passos 1 e 2, token ausente (ex.: senha do portal errada) retorna `error:false`, então a API responde 200 sem `message: "success"`, só com `stepOfError`. Mantido de propósito (a WM10 pode depender); coberto por testes `[LEGADO]`.
8. Headers do navegador (`sec-ch-ua` do Brave/Chrome 135) fixos; se o portal começar a validar, podem precisar de atualização.
