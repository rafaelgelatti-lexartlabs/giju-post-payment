// Testes da API de config (/config) e do uso das credenciais dinâmicas no fluxo de pagamento.
// Portal da Giju simulado com nock; arquivo de config em diretório temporário.

const { test, before, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const nock = require('nock').default

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'giju-config-'))
const CONFIG_FILE = path.join(tmpDir, 'sub', 'config.json')

Object.assign(process.env, {
    PORT: '3998',
    CONFIG_FILE,
    ADMIN_TOKEN: 'admin-token-de-teste',
    GIJU_USER: '11222333000181',
    GIJU_PASSWORD: '11222333000181', // hoje: iguais (regra do portal)
    CPF: '99888777000166',
    OPERADORA: 'PERSONALCARD',
    CONDICAO: '1',
    EMAIL: 'credenciado@teste.com',
    COOKIE_REQ_2: 'initial=cookie-inicial',
})

const BASE = 'https://www1.tln.com.br'
const APP = 'http://127.0.0.1:3998'
const CHAVE = 'abcdefghijklmnopqrstuvwxyz012345'
const AUTH = { authorization: `Bearer ${process.env.ADMIN_TOKEN}` }

const html = {
    login: '<form><input name="__RequestVerificationToken" value="TOKEN1"></form>',
    authed: '<form><input name="__AuthorizationToken" value="AUTH1"></form>',
    index: '<form action="/apps/ecommerce/transacaolink/geralink"><input name="__RequestVerificationToken" value="TOKEN2"></form>',
    link: `<p>Link para Pagamento:</p><p><a href="${BASE}/us/abc123">link</a></p>`,
    payment: `<input id="s_chaveSessao" value="${CHAVE}"><input id="s_idSessaoPagamento" value="SESSAO9"><input name="token" value="TOK7">`,
    ok: '<p>Transação confirmada!</p><p>Transação autorizada através do uso de senha pessoal</p>',
}

function mockPortal() {
    const seen = { step1Cookies: [] }
    const p = nock(BASE)
    p.get('/apps/ecommerce/autenticacao/Login')
        .matchHeader('cookie', (v) => { seen.step1Cookies.push(v); return true })
        .reply(200, html.login, { 'Set-Cookie': 'ASP.NET_SessionId=sess-do-portal; Path=/' })
    p.post('/apps/ecommerce/autenticacao/login', (b) => { seen.step2 = { ...b }; return true }).reply(200, html.authed)
    p.post('/apps/ecommerce/transacaolink/index').reply(200, html.index)
    p.post('/apps/ecommerce/transacaolink/geralink', (b) => { seen.step4 = { ...b }; return true }).reply(200, html.link)
    p.get('/us/abc123').reply(200, html.payment)
    p.post('/apps/ecommerce/transacaolink/obtemtipocartao').reply(200, [{ tipoCartao: 'CREDITO' }])
    p.post('/apps/ecommerce/transacaolink/confirmatransacao', (b) => { seen.step7 = { ...b }; return true }).reply(200, html.ok)
    return seen
}

const pay = () => fetch(`${APP}/giju-automation`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ card_number: '6298460062164328', ValorTransacao: '1,20', cpf: '41839999999', pin: '4321' }),
}).then((r) => r.json())

const put = (body, headers = AUTH) => fetch(`${APP}/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
})
const get = (headers = AUTH) => fetch(`${APP}/config`, { headers })

// captura tudo que o servidor escreve em stdout (para provar que a senha não vai pro log)
let stdout = ''
const origWrite = process.stdout.write.bind(process.stdout)

before(async () => {
    nock.disableNetConnect()
    nock.enableNetConnect(/127\.0\.0\.1|localhost/)
    process.stdout.write = (chunk, ...rest) => { stdout += String(chunk); return origWrite(chunk, ...rest) }
    require('../src/server.js')
    await new Promise((r) => setTimeout(r, 300))
})
beforeEach(() => {
    nock.cleanAll()
    fs.rmSync(path.dirname(CONFIG_FILE), { recursive: true, force: true })
})
after(() => {
    process.stdout.write = origWrite
    nock.cleanAll(); nock.enableNetConnect()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    setImmediate(() => process.exit(0))
})

// ---------- autenticação da rota ----------
test('/config sem token => 401; token errado => 401', async () => {
    assert.equal((await get({})).status, 401)
    assert.equal((await get({ authorization: 'Bearer errado' })).status, 401)
    assert.equal((await put({ EMAIL: 'x@y.com' }, {})).status, 401)
    assert.equal(fs.existsSync(CONFIG_FILE), false, 'PUT não autorizado não pode gravar nada')
})

test('/config fica desativada (503) se ADMIN_TOKEN não estiver definido', async () => {
    const saved = process.env.ADMIN_TOKEN
    process.env.ADMIN_TOKEN = ''
    try {
        assert.equal((await get(AUTH)).status, 503)
    } finally { process.env.ADMIN_TOKEN = saved }
})

// ---------- leitura ----------
test('GET /config: sem arquivo, vem do .env; mostra GIJU_USER e esconde a senha', async () => {
    const r = await get()
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.deepEqual(j, {
        GIJU_USER: '11222333000181',
        GIJU_PASSWORD_set: true,
        CPF: '99888777000166',
        OPERADORA: 'PERSONALCARD',
        CONDICAO: '1',
        EMAIL: 'credenciado@teste.com',
    })
    assert.ok(!('GIJU_PASSWORD' in j))
    assert.ok(!JSON.stringify(j).includes('GIJU_PASSWORD":'))
})

// ---------- escrita ----------
test('PUT /config valida: campo desconhecido, vazio, tipo errado, CONDICAO não numérica, body vazio', async () => {
    for (const bad of [{ FOO: 'x' }, { EMAIL: '   ' }, { EMAIL: { a: 1 } }, { CONDICAO: 'abc' }, {}]) {
        const r = await put(bad)
        assert.equal(r.status, 400, JSON.stringify(bad))
    }
    assert.equal(fs.existsSync(CONFIG_FILE), false)
})

test('PUT /config parcial: persiste só o que mudou, o resto continua vindo do .env; arquivo com modo 600', async () => {
    const r = await put({ EMAIL: 'novo@teste.com' })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.EMAIL, 'novo@teste.com')
    assert.equal(j.OPERADORA, 'PERSONALCARD') // não tocado

    assert.deepEqual(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')), { EMAIL: 'novo@teste.com' })
    assert.equal((fs.statSync(CONFIG_FILE).mode & 0o777).toString(8), '600')

    assert.equal((await (await get()).json()).EMAIL, 'novo@teste.com') // GET reflete
})

test('PUT /config nunca devolve a senha, nem quando ela é alterada', async () => {
    const j = await (await put({ GIJU_PASSWORD: 'segredo-novo' })).json()
    assert.equal(j.GIJU_PASSWORD_set, true)
    assert.ok(!JSON.stringify(j).includes('segredo-novo'))
})

// ---------- uso no fluxo ----------
test('sem arquivo: pagamento usa as credenciais do .env (compatibilidade com produção atual)', async () => {
    const seen = mockPortal()
    const r = await pay()
    assert.equal(r.message, 'success')
    assert.deepEqual(seen.step2, {
        CpfCnpj: '11222333000181', Senha: '11222333000181', __RequestVerificationToken: 'TOKEN1',
    })
})

test('usuário e senha DIFERENTES: cada um é enviado ao portal no seu campo, sem validação cruzada', async () => {
    await put({ GIJU_USER: '55666777000199', GIJU_PASSWORD: 'outra-senha' })
    const seen = mockPortal()
    const r = await pay()
    assert.equal(r.message, 'success')
    assert.equal(seen.step2.CpfCnpj, '55666777000199')
    assert.equal(seen.step2.Senha, 'outra-senha')
})

test('trocar só a senha mantém o usuário; trocar só o usuário mantém a senha', async () => {
    await put({ GIJU_PASSWORD: 'so-senha' })
    let seen = mockPortal()
    await pay()
    assert.equal(seen.step2.CpfCnpj, '11222333000181')
    assert.equal(seen.step2.Senha, 'so-senha')

    nock.cleanAll()
    await put({ GIJU_USER: '00000000000191' })
    seen = mockPortal()
    await pay()
    assert.equal(seen.step2.CpfCnpj, '00000000000191')
    assert.equal(seen.step2.Senha, 'so-senha')
})

test('demais campos da config chegam nos passos 4 e 7 (OPERADORA, CONDICAO, EMAIL, CPF)', async () => {
    await put({ OPERADORA: 'OUTRA', CONDICAO: 3, EMAIL: 'novo@teste.com', CPF: '12312312312' })
    const seen = mockPortal()
    await pay()
    assert.equal(seen.step4.operadora, 'OUTRA')
    assert.equal(seen.step4.condicao, '3')
    assert.equal(seen.step4.EmailCredenciado, 'novo@teste.com')
    assert.equal(seen.step7.cpfCnpj, '12312312312')
})

test('a alteração vale já na próxima chamada, sem reiniciar o servidor', async () => {
    let seen = mockPortal()
    await pay()
    assert.equal(seen.step2.Senha, '11222333000181')
    nock.cleanAll()

    await put({ GIJU_PASSWORD: 'trocada-agora' })
    seen = mockPortal()
    await pay()
    assert.equal(seen.step2.Senha, 'trocada-agora')
})

test('PUT descarta a sessão antiga do portal (cookie jar) e mantém só o cookie inicial', async () => {
    let seen = mockPortal()
    await pay()                                   // 1ª chamada: portal define ASP.NET_SessionId
    nock.cleanAll()

    seen = mockPortal()
    await pay()                                   // 2ª chamada sem PUT: sessão antiga ainda no jar
    assert.match(seen.step1Cookies[0], /ASP\.NET_SessionId=sess-do-portal/)
    nock.cleanAll()

    await put({ GIJU_PASSWORD: 'nova' })          // troca de credencial => reset
    seen = mockPortal()
    await pay()
    assert.doesNotMatch(seen.step1Cookies[0], /ASP\.NET_SessionId/)
    assert.match(seen.step1Cookies[0], /initial=cookie-inicial/)
})

// ---------- segurança dos logs ----------
test('senha enviada no PUT /config não aparece nos logs', async () => {
    const SECRET = 'senha-que-nao-pode-vazar-123'
    await put({ GIJU_PASSWORD: SECRET })
    await new Promise((r) => setTimeout(r, 100)) // morgan loga ao fim da resposta
    assert.ok(stdout.includes('/config'), 'a requisição deve ter sido logada')
    assert.ok(!stdout.includes(SECRET), 'a senha vazou no log')
})
