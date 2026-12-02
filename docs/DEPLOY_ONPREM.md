# Deploy on-prem (a partir do zip) — passo a passo

Esta versão adiciona a **config dinâmica** (`GET/PUT /config`) para trocar as credenciais do portal Giju sem editar o `.env` nem reiniciar. O fluxo de pagamento (`/giju-automation`) não muda.

**Antes de começar, saiba que:**
- O zip do GitHub **não traz** `.env`, `node_modules` nem `data/`. Em produção esses três já existem (ou serão criados) e **não podem ser sobrescritos**.
- **Não há dependência de runtime nova**; só mudou uma devDependency (`nock`, usada nos testes). Não é preciso `npm install` se o `node_modules` atual está íntegro.
- O `Dockerfile` e o `compose.yaml` **não mudaram**. O código vem da pasta montada (`.:/app`), então não precisa de `--build`.
- Faça em horário de baixo movimento: o container é recriado e leva alguns segundos.

Convenções: `<PASTA>` = pasta atual do projeto em produção; `<HOST>:<PORTA>` = onde a API responde (`PORT` do `.env`).

---

## 1. Backup (obrigatório)

```bash
cd <PASTA>/..
cp -a <PASTA> <PASTA>.bak-$(date +%Y%m%d)
```

Confirme que o backup contém o `.env` e o `node_modules`. É o seu rollback de código.

## 2. Copiar a versão nova por cima, preservando `.env`, `node_modules` e `data`

Descompacte o zip em uma pasta separada (o GitHub cria algo como `giju-post-payment-main/`) e copie **sem apagar nada** da pasta de produção:

```bash
rsync -a --exclude .env --exclude node_modules --exclude data \
  /caminho/do/zip-descompactado/giju-post-payment-main/ <PASTA>/
```

Não use `--delete`. Se não houver `rsync`, copie manualmente estes itens, sem tocar no `.env`: `src/`, `test/`, `docs/`, `nodemon.json`, `package.json`, `package-lock.json`, `.gitignore`, `.env_example`, `Dockerfile`, `compose.yaml`, `README.md`.

**Confira que o `nodemon.json` foi copiado.** Ele impede que gravar a config reinicie o servidor (sem ele, cada `PUT /config` reinicia o nodemon e pode derrubar um pagamento em andamento).

```bash
cat <PASTA>/nodemon.json
```

## 3. Conferir o `node_modules`

```bash
ls <PASTA>/node_modules/express <PASTA>/node_modules/nodemon > /dev/null && echo OK
```

- `OK`: siga para o passo 4.
- Erro: o `node_modules` não está na pasta (o bind mount `.:/app` esconde o do image). Instale:
  ```bash
  cd <PASTA> && docker compose run --rm --entrypoint npm backend install
  ```

## 4. Definir o `ADMIN_TOKEN` no `.env`

Gere um token longo e aleatório e **adicione** (não altere as demais linhas):

```bash
openssl rand -hex 32
```

```
ADMIN_TOKEN="<token-gerado>"
```

Guarde o token em local seguro (cofre de senhas). Sem `ADMIN_TOKEN`, `/config` fica desativada (responde `503`) e o resto funciona normalmente.

## 5. Recriar o container

O `env_file` só é lido quando o container é criado, então reiniciar não basta:

```bash
cd <PASTA>
docker compose up -d --force-recreate
docker compose ps
docker compose logs --tail 30
```

Esperado nos logs: `Api Giju esta rodando na porta <PORTA>`.

## 6. Verificações (nesta ordem)

Use o token sem deixá-lo no histórico do shell:

```bash
read -s ADMIN_TOKEN; export ADMIN_TOKEN
```

```bash
# 6.1 saúde
curl -s http://<HOST>:<PORTA>/                       # => Server up

# 6.2 /config protegida
curl -s -o /dev/null -w "%{http_code}\n" http://<HOST>:<PORTA>/config   # => 401

# 6.3 config atual (vem do .env, ainda não há arquivo)
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" http://<HOST>:<PORTA>/config
```

No 6.3 confira que `GIJU_USER`, `CPF`, `OPERADORA`, `CONDICAO` e `EMAIL` batem com o que está hoje no `.env`, e que `GIJU_PASSWORD_set` é `true`. A senha nunca é exibida.

## 7. Pagamento de teste ANTES de trocar qualquer credencial

Faça o pagamento de teste de sempre (cartão de teste, R$ 1,20) pelo fluxo normal da WM10.

- Esperado: `"message": "success"`.
- Isso prova que o deploy não quebrou o fluxo. **Se falhar, pare aqui e vá para o Rollback.**

## 8. Teste "mesmas credenciais"

Grave a config com os **mesmos valores atuais**. É uma troca sem mudança real, que exercita o arquivo, o reset de sessão e a leitura:

```bash
curl -s -X PUT http://<HOST>:<PORTA>/config \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"GIJU_USER":"<valor-atual>","GIJU_PASSWORD":"<valor-atual>"}'
```

Esperado: `200` e a visão da config. Em seguida, outro pagamento de teste ⇒ `success`. O arquivo `<PASTA>/data/config.json` passa a existir (permissão `600`).

## 9. Trocar para as novas credenciais do cliente

```bash
curl -s -X PUT http://<HOST>:<PORTA>/config \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"GIJU_USER":"<novo-usuario>","GIJU_PASSWORD":"<nova-senha>"}'
```

Envie só os campos que mudam. Usuário e senha são independentes (hoje iguais, por regra do portal; se um dia forem diferentes, basta enviar um valor para cada). A mudança vale na próxima chamada, sem reiniciar.

Faça **um** pagamento de teste:
- `success`: concluído.
- Login recusado pelo portal: a API responde **HTTP 200** sem `"message": "success"`, com `stepOfError` contendo `passo 2` (comportamento antigo, mantido de propósito). **Olhe o `message`/`stepOfError`, não só o status HTTP.** Não repita a tentativa várias vezes; tentativas inválidas seguidas podem bloquear a conta no portal. Corrija o valor e tente de novo uma vez, ou volte atrás (Rollback de credenciais).

## 10. Pós-deploy

- Restrinja `/config` a rede interna/VPN e use HTTPS no proxy; o token trafega no header.
- A partir do passo 8, **`data/config.json` tem prioridade sobre o `.env`**: editar `GIJU_USER`/`GIJU_PASSWORD`/etc. no `.env` deixa de ter efeito enquanto o arquivo existir. Troque sempre pela API.
- Faça backup de `<PASTA>/data/` junto com o `.env`.

---

## Rollback

**Só as credenciais (instantâneo, sem restart):**
- Reenvie o `PUT /config` com os valores antigos, **ou**
- Apague o arquivo para voltar a valer o `.env`: `rm <PASTA>/data/config.json`.

**O código inteiro:**
```bash
cd <PASTA>/..
docker compose -f <PASTA>/compose.yaml down
mv <PASTA> <PASTA>.falhou && mv <PASTA>.bak-AAAAMMDD <PASTA>
cd <PASTA> && docker compose up -d --force-recreate
```

(O container antigo não conhece `/config`; o backup restaura o `.env` e o código de antes.)
