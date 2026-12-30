// Várias lojas vendendo ao mesmo tempo, cada uma com a sua credencial. Portal simulado com nock.

const { test, before, beforeEach, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const nock = require('nock').default

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'giju-loja-'))
const CONFIG_FILE = path.join(tmpDir, 'config.json')

Object.assign(process.env, {
    PORT: '3997', CONFIG_FILE, ADMIN_TOKEN: 'tk',
    GIJU_USER: 'PADRAO', GIJU_PASSWORD: 'senha-padrao',
    CPF: '1', OPERADORA: 'PERSONALCARD', CONDICAO: '1', EMAIL: 'a@a.com',
    COOKIE_REQ_2: 'initial=cookie-inicial',
})

const BASE = 'https://www1.tln.com.br'
const APP = 'http://127.0.0.1:3997'
const A = '/apps/ecommerce'
const CHAVE = 'abcdefghijklmnopqrstuvwxyz012345'
const field = (name, value) => `<input name="${name}" value="${value}">`

// Portal que mantém a sessão por cookie, definido no login de cada usuário.
// `delay` atrasa o login de cada usuário para forçar o intercalamento das vendas.
function fakePortal({ delay = {}, onStep1, loginStatus = 200 } = {}) {
    const seen = { logins: [], emails: [] }
    // passos 3-5 só respondem se o cookie for o da própria venda; sessão trocada derruba a venda
    const ownSession = (user) => (cookie) => /sess=([^;]+)/.exec(cookie || '')?.[1] === user
    const p = nock(BASE).persist()

    p.get(`${A}/autenticacao/Login`).reply(() => { onStep1?.(); return [200, field('__RequestVerificationToken', 'T1')] })

    for (const user of ['PADRAO', 'LOJA_A', 'LOJA_B']) {
        p.post(`${A}/autenticacao/login`, (b) => b.CpfCnpj === user && !!seen.logins.push({ user: b.CpfCnpj, password: b.Senha }))
            .delay(delay[user] || 0)
            .reply(loginStatus, field('__AuthorizationToken', `AUTH-${user}`), { 'Set-Cookie': `sess=${user}; Path=/` })

        // passos seguintes: o token identifica a venda, o cookie mostra a sessão usada
        p.post(`${A}/transacaolink/index`, (b) => b.__AuthorizationToken === `AUTH-${user}`)
            .matchHeader('cookie', ownSession(user))
            .reply(200, `<form action="${A}/transacaolink/geralink">${field('__RequestVerificationToken', `T2-${user}`)}</form>`)
        p.post(`${A}/transacaolink/geralink`, (b) => b.__AuthorizationToken === `AUTH-${user}` && !!seen.emails.push({ user, email: b.EmailCredenciado }))
            .matchHeader('cookie', ownSession(user))
            .reply(200, `<p>Link para Pagamento:</p><p><a href="${BASE}/us/${user}">link</a></p>`)
        p.get(`/us/${user}`)
            .matchHeader('cookie', ownSession(user))
            .reply(200, `<input id="s_chaveSessao" value="${CHAVE}"><input id="s_idSessaoPagamento" value="1">${field('token', `TOK-${user}`)}`)
    }
    p.post(`${A}/transacaolink/obtemtipocartao`).reply(200, [{ tipoCartao: 'CREDITO' }])
    p.post(`${A}/transacaolink/confirmatransacao`).reply(200, '<p>Transação confirmada!</p><p>Transação autorizada através do uso de senha pessoal</p>')
    return seen
}

const sale = (extra = {}) => fetch(`${APP}/giju-automation`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ card_number: '6298460000000000', ValorTransacao: '1,20', cpf: '41839999999', pin: '4321', ...extra }),
}).then(async (r) => ({ status: r.status, json: await r.json() }))

const cred = (user) => ({ GIJU_USER: user, GIJU_PASSWORD: `senha-${user}` })

const put = (route, body) => fetch(`${APP}${route}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tk' },
    body: JSON.stringify(body),
})

let output = ''
const origWrite = process.stdout.write.bind(process.stdout)

before(async () => {
    nock.disableNetConnect()
    nock.enableNetConnect(/127\.0\.0\.1|localhost/)
    process.stdout.write = (chunk, ...rest) => { output += String(chunk); return origWrite(chunk, ...rest) }
    require('../src/server.js')
    await new Promise((r) => setTimeout(r, 300))
})
beforeEach(() => { nock.cleanAll(); fs.rmSync(CONFIG_FILE, { force: true }) })
after(() => {
    process.stdout.write = origWrite
    nock.cleanAll(); nock.enableNetConnect()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    setImmediate(() => process.exit(0))
})

test('duas lojas ao mesmo tempo: cada venda usa só a própria credencial e a própria sessão', async () => {
    // A começa antes, mas o login dela demora: B entra e termina no meio do fluxo de A
    const seen = fakePortal({ delay: { LOJA_A: 300 } })
    const a = sale(cred('LOJA_A'))
    await new Promise((r) => setTimeout(r, 80))
    const [ra, rb] = await Promise.all([a, sale(cred('LOJA_B'))])

    for (const [r, user] of [[ra, 'LOJA_A'], [rb, 'LOJA_B']]) {
        assert.equal(r.json.message, 'success')
        assert.equal(r.json.sended.GIJU_USER, user)
        assert.ok(!JSON.stringify(r.json).includes(`senha-${user}`))
    }
    assert.deepEqual(seen.logins.map((l) => `${l.user}:${l.password}`).sort(), ['LOJA_A:senha-LOJA_A', 'LOJA_B:senha-LOJA_B'])
})

test('PUT /config no meio de uma venda sem credencial própria não altera a venda em andamento', async () => {
    let pending
    const seen = fakePortal({ onStep1: () => { pending ??= put('/config', cred('LOJA_B')) } })
    const r = await sale()
    await pending
    assert.equal(r.json.message, 'success')
    assert.equal(seen.logins[0].user, 'PADRAO')
    assert.ok(!('GIJU_USER' in r.json.sended), 'resposta sem credencial própria continua com o formato antigo')
})

test('só um dos dois campos, ou vazio => 400 e nada é enviado ao portal', async () => {
    const seen = fakePortal()
    for (const bad of [{ GIJU_USER: 'LOJA_A' }, { GIJU_PASSWORD: 'x' }, { GIJU_USER: 'LOJA_A', GIJU_PASSWORD: ' ' }, { GIJU_USER: null, GIJU_PASSWORD: null }]) {
        const r = await sale(bad)
        assert.equal(r.status, 400, JSON.stringify(bad))
        assert.equal(r.json.error, true)
    }
    assert.equal(seen.logins.length, 0)
})

test('EMAIL na venda vale só para ela; sem EMAIL, usa o do servidor', async () => {
    const seen = fakePortal({ delay: { LOJA_A: 200 } })
    const [a, b] = await Promise.all([
        sale({ ...cred('LOJA_A'), EMAIL: ' lojaa@teste.com ' }),
        sale(cred('LOJA_B')),
    ])
    assert.equal(a.json.sended.EMAIL, 'lojaa@teste.com')
    assert.ok(!('EMAIL' in b.json.sended))
    const byUser = Object.fromEntries(seen.emails.map((e) => [e.user, e.email]))
    assert.deepEqual(byUser, { LOJA_A: 'lojaa@teste.com', LOJA_B: 'a@a.com' })
})

test('EMAIL sem credencial própria também vale', async () => {
    const seen = fakePortal()
    const r = await sale({ EMAIL: 'so-email@teste.com' })
    assert.equal(r.json.message, 'success')
    assert.equal(seen.emails[0].email, 'so-email@teste.com')
    assert.ok(!('GIJU_USER' in r.json.sended))
})

test('EMAIL vazio ou inválido => 400 e nada é enviado ao portal', async () => {
    const seen = fakePortal()
    for (const bad of ['', '  ', 'sem-arroba', 123, null]) {
        const r = await sale({ EMAIL: bad })
        assert.equal(r.status, 400, JSON.stringify(bad))
    }
    assert.equal(seen.logins.length, 0)
})

test('a senha não aparece no log: venda, /CONFIG/ com outra grafia e erro HTTP no login', async () => {
    fakePortal({ loginStatus: 500 })
    const r = await sale({ GIJU_USER: 'LOJA_A', GIJU_PASSWORD: 'segredo-na-venda' })
    assert.equal(r.status, 500)
    assert.ok(!JSON.stringify(r.json).includes('segredo-na-venda'))
    await put('/CONFIG/', { GIJU_PASSWORD: 'segredo-no-put' })
    await new Promise((res) => setTimeout(res, 100))
    assert.ok(output.includes('/giju-automation') && output.includes('/CONFIG/'), 'as requisições foram logadas')
    assert.ok(!output.includes('segredo-na-venda'), 'senha da venda vazou')
    assert.ok(!output.includes('segredo-no-put'), 'senha do PUT vazou')
})
