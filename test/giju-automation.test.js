// Testes de caracterização do fluxo /giju-automation.
// O portal da Giju é SIMULADO com nock: nenhuma chamada real é feita.
// Objetivo: congelar o comportamento atual para detectar regressões em refactors.

const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const nock = require('nock').default
const CryptoJS = require('crypto-js')

// env ANTES de carregar o server (dotenv não sobrescreve variáveis já definidas)
Object.assign(process.env, {
    PORT: '3999',
    CONFIG_FILE: '/nonexistent/config.json', // garante que só o .env vale neste arquivo
    ADMIN_TOKEN: '',
    GIJU_USER: '11222333000181',
    GIJU_PASSWORD: 'senha-teste',
    CPF: '99888777000166',
    OPERADORA: 'PERSONALCARD',
    CONDICAO: '1',
    EMAIL: 'credenciado@teste.com',
    COOKIE_REQ_1: 'unused=1',
    COOKIE_REQ_2: 'initial=cookie-inicial',
})

const BASE = 'https://www1.tln.com.br'
const APP = 'http://127.0.0.1:3999'
const CHAVE = 'abcdefghijklmnopqrstuvwxyz012345' // 32 chars: 16 key + 16 iv
const LINK = `${BASE}/us/abc123`

const decrypt = (b64) => {
    const key = CryptoJS.enc.Utf8.parse(CHAVE.substring(0, 16))
    const iv = CryptoJS.enc.Utf8.parse(CHAVE.substring(16, 32))
    return CryptoJS.AES.decrypt(b64, key, { iv, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 })
        .toString(CryptoJS.enc.Utf8)
}

const html = {
    login: '<form><input name="__RequestVerificationToken" value="TOKEN1"></form>',
    authed: '<form><input name="__AuthorizationToken" value="AUTH1"></form>',
    index: '<form action="/apps/ecommerce/transacaolink/geralink"><input name="__RequestVerificationToken" value="TOKEN2"></form>',
    link: `<p>Link para Pagamento:</p><p><a href="${LINK}">link</a></p>`,
    payment: `<input id="s_chaveSessao" value="${CHAVE}"><input id="s_idSessaoPagamento" value="SESSAO9"><input name="token" value="TOK7">`,
    ok: '<p>Transação confirmada!</p><p>Transação autorizada através do uso de senha pessoal</p>',
    fail: (h2) => `<title>Erro</title><div class="panel-body"><h2>${h2}</h2></div>`,
}

const body = { card_number: '6298460062163651', ValorTransacao: '1,20', cpf: '41839999999', pin: '4321' }

// Monta o portal simulado. `over` troca a resposta de um passo.
// Retorna `seen` com o que a API enviou em cada passo.
function mockPortal(over = {}) {
    const seen = {}
    const portal = nock(BASE).persist(false)

    portal.get('/apps/ecommerce/autenticacao/Login')
        .matchHeader('cookie', (v) => { seen.step1Cookie = v; return true })
        .reply(...(over[1] || [200, html.login, { 'Set-Cookie': 'ASP.NET_SessionId=sess-do-portal; Path=/' }]))

    portal.post('/apps/ecommerce/autenticacao/login', (b) => { seen.step2 = b; return true })
        .matchHeader('cookie', (v) => { seen.step2Cookie = v; return true })
        .reply(...(over[2] || [200, html.authed]))

    portal.post('/apps/ecommerce/transacaolink/index', (b) => { seen.step3 = b; return true })
        .reply(...(over[3] || [200, html.index]))

    portal.post('/apps/ecommerce/transacaolink/geralink', (b) => { seen.step4 = b; return true })
        .reply(...(over[4] || [200, html.link]))

    portal.get('/us/abc123').reply(...(over[5] || [200, html.payment]))

    portal.post('/apps/ecommerce/transacaolink/obtemtipocartao', (b) => { seen.step6 = b; return true })
        .reply(...(over[6] || [200, [{ tipoCartao: 'CREDITO' }]]))

    portal.post('/apps/ecommerce/transacaolink/confirmatransacao', (b) => { seen.step7 = b; return true })
        .reply(...(over[7] || [200, html.ok]))

    return seen
}

const call = async (payload = body) => {
    const res = await fetch(`${APP}/giju-automation`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    })
    return { status: res.status, json: await res.json() }
}

before(async () => {
    nock.disableNetConnect()
    nock.enableNetConnect(/127\.0\.0\.1|localhost/)
    require('../src/server.js')
    await new Promise((r) => setTimeout(r, 300)) // aguarda o listen
})
beforeEach(() => nock.cleanAll())
after(() => { nock.cleanAll(); nock.enableNetConnect(); setImmediate(() => process.exit(0)) })

test('GET / responde "Server up"', async () => {
    const res = await fetch(`${APP}/`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'Server up')
})

test('validação: faltando parâmetro obrigatório => 400 e nenhuma chamada ao portal', async () => {
    const seen = mockPortal()
    for (const missing of ['card_number', 'ValorTransacao', 'cpf']) {
        const { [missing]: _, ...partial } = body
        const r = await call(partial)
        assert.equal(r.status, 400)
        assert.equal(r.json.error, true)
        assert.equal(r.json.message, 'Missing params /giju-automation')
    }
    assert.equal(seen.step1Cookie, undefined, 'não deve ter chamado o portal')
})

test('caminho feliz: executa os 7 passos e retorna success', async () => {
    const seen = mockPortal()
    const r = await call()

    assert.equal(r.status, 200)
    assert.deepEqual(r.json, {
        message: 'success',
        error: false,
        sended: { cpfCnpj: '99888777000166', cartao: body.card_number, ValorTransacao: '1,20' },
    })
    assert.ok(nock.isDone(), 'todos os 7 passos devem ter sido chamados')

    // passo 2: login usa GIJU_USER / GIJU_PASSWORD + token do passo 1
    assert.deepEqual({ ...seen.step2 }, {
        CpfCnpj: '11222333000181', Senha: 'senha-teste', __RequestVerificationToken: 'TOKEN1',
    })
    // passo 3: authorization token do passo 2
    assert.deepEqual({ ...seen.step3 }, { __AuthorizationToken: 'AUTH1' })
    // passo 4: dados do credenciado vêm do env, valor vem do body
    assert.deepEqual({ ...seen.step4 }, {
        __AuthorizationToken: 'AUTH1',
        operadora: 'PERSONALCARD',
        ValorTransacao: '1,20',
        condicao: '1',
        EmailCredenciado: 'credenciado@teste.com',
        EmailDestinatario: '',
        CodigoPedido: '',
        __RequestVerificationToken: 'TOKEN2',
    })
    // passo 6
    assert.deepEqual({ ...seen.step6 }, { operadora: 'PERSONALCARD', numeroCartao: body.card_number })
})

test('passo 7: cartão, senha (4 primeiros dígitos do CPF) e PIN vão criptografados em AES e decifram corretamente', async () => {
    const seen = mockPortal()
    await call()
    const s = seen.step7

    assert.equal(s.chaveSessao, CHAVE)
    assert.equal(s.idSessaoPagamento, 'SESSAO9')
    assert.equal(s.cpfCnpj, '99888777000166')
    assert.equal(s.operadora, 'PERSONALCARD')
    assert.equal(s.token, 'TOK7')
    assert.equal(s.tipoCartao, 'CREDITO')
    assert.equal(s.__RequestVerificationToken, 'TOKEN2')
    assert.equal(decrypt(s.cartao), body.card_number)
    assert.equal(decrypt(s.senhaCartao), '4183')
    assert.equal(decrypt(s.pinCode), '4321')
    // nada em texto puro
    assert.ok(!JSON.stringify(s).includes(body.card_number))
})

test('sessão: cookie inicial (COOKIE_REQ_2) e set-cookie do portal são reenviados nos passos seguintes', async () => {
    const seen = mockPortal()
    await call()
    assert.match(seen.step1Cookie, /initial=cookie-inicial/)
    assert.match(seen.step2Cookie, /ASP\.NET_SessionId=sess-do-portal/)
})

// ---- falhas: cada passo deve devolver 400 + stepOfError do passo correto ----
const failures = [
    [3, { 3: [200, '<html></html>'] }, /passo 3/],
    [4, { 4: [200, '<html></html>'] }, /passo 4/],
    [5, { 5: [200, '<html></html>'] }, /passo 5/],
    [6, { 6: [200, []] }, /passo 6/],
]
for (const [n, over, re] of failures) {
    test(`falha no passo ${n} => 400, error, stepOfError do passo ${n}`, async () => {
        mockPortal(over)
        const r = await call()
        assert.equal(r.status, 400)
        assert.equal(r.json.error, true)
        assert.equal(r.json.success, false)
        assert.match(r.json.stepOfError, re)
    })
}

test('passo 3: mensagem específica quando cartão/senha são inválidos', async () => {
    mockPortal({ 3: [200, '<html></html>'] })
    const r = await call()
    assert.match(r.json.message, /Cartão ou senha inválidos!/)
})

test('passo 7: portal recusa => 400 com "<title> | <h2>" como message e stepOfError', async () => {
    mockPortal({ 7: [200, html.fail('Saldo insuficiente')] })
    const r = await call()
    assert.equal(r.status, 400)
    assert.equal(r.json.message, 'Erro | Saldo insuficiente')
    assert.equal(r.json.stepOfError, 'Erro | Saldo insuficiente')
    assert.equal(r.json.success, false)
})

test('erro HTTP do portal (500) é propagado como status da resposta', async () => {
    mockPortal({ 2: [500, 'boom'] })
    const r = await call()
    assert.equal(r.status, 500)
    assert.match(r.json.stepOfError, /passo 2/)
})

// ---- LEGADO: passos 1 e 2 sem token NÃO marcam error => HTTP 200 (ex.: senha do portal errada) ----
// getLogin/postLogin devolvem error:false quando o token não vem. Se a correção mudar isso para 400,
// estes testes devem ser atualizados de forma consciente (o consumidor WM10 pode depender do 200).
for (const [n, over] of [[1, { 1: [200, '<html></html>'] }], [2, { 2: [200, '<html></html>'] }]]) {
    test(`[LEGADO] falha no passo ${n} (sem token) => HTTP 200, error:false, mas com stepOfError do passo ${n}`, async () => {
        mockPortal(over)
        const r = await call()
        assert.equal(r.status, 200)
        assert.equal(r.json.error, false)
        assert.notEqual(r.json.message, 'success')
        assert.match(r.json.stepOfError, new RegExp(`passo ${n}`))
    })
}

// ---- comportamento LEGADO que pretendemos remover: fica documentado aqui ----
test('[LEGADO/atalho de teste] PIN 1234 + cartão final 3651 + "PIN code inválido" => success', async () => {
    mockPortal({ 7: [200, html.fail('PIN code inválido')] })
    const r = await call({ ...body, pin: '1234' })
    assert.equal(r.status, 200)
    assert.equal(r.json.message, 'success')
})

test('"PIN code inválido" com outro PIN continua sendo erro', async () => {
    mockPortal({ 7: [200, html.fail('PIN code inválido')] })
    const r = await call({ ...body, pin: '9999' })
    assert.equal(r.status, 400)
    assert.equal(r.json.message, 'Erro | PIN code inválido')
})
