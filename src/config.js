// Configuração dinâmica do credenciado.
// Precedência: arquivo (editado via API) > variáveis de ambiente (.env).
// Campos ausentes no arquivo continuam vindo do .env, então a migração é transparente.

const fs = require('fs')
const path = require('path')

const FIELDS = ['GIJU_USER', 'GIJU_PASSWORD', 'CPF', 'OPERADORA', 'CONDICAO', 'EMAIL']
const SECRET_FIELDS = ['GIJU_PASSWORD']

const configFile = () => process.env.CONFIG_FILE || path.join(__dirname, '..', 'data', 'config.json')

function readFileLayer() {
    try {
        const parsed = JSON.parse(fs.readFileSync(configFile(), 'utf8'))
        const out = {}
        for (const f of FIELDS) if (parsed[f] !== undefined && parsed[f] !== null) out[f] = String(parsed[f])
        return out
    } catch (e) {
        if (e.code === 'ENOENT') return {}
        throw new Error(`Config file inválido (${configFile()}): ${e.message}`)
    }
}

function getConfig() {
    const fromEnv = {}
    for (const f of FIELDS) if (process.env[f] !== undefined) fromEnv[f] = process.env[f]
    return { ...fromEnv, ...readFileLayer() }
}

// Valida um patch parcial. Retorna { value } ou { error }.
function validatePatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return { error: 'Body deve ser um objeto JSON' }
    }
    const keys = Object.keys(patch)
    if (keys.length === 0) return { error: 'Nenhum campo informado' }

    const unknown = keys.filter((k) => !FIELDS.includes(k))
    if (unknown.length) return { error: `Campos desconhecidos: ${unknown.join(', ')}. Permitidos: ${FIELDS.join(', ')}` }

    const value = {}
    for (const k of keys) {
        const v = patch[k]
        if (typeof v !== 'string' && typeof v !== 'number') return { error: `${k} deve ser texto` }
        const s = String(v).trim()
        if (!s) return { error: `${k} não pode ser vazio` }
        if (k === 'CONDICAO' && !/^\d+$/.test(s)) return { error: 'CONDICAO deve ser numérico' }
        value[k] = s
    }
    return { value }
}

// Grava apenas os campos do patch por cima do que já está no arquivo (escrita atômica, modo 600).
function setConfig(patch) {
    const file = configFile()
    const next = { ...readFileLayer(), ...patch }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
    return getConfig()
}

// Visão pública: tudo, exceto segredos (que só informam se estão definidos).
function publicView(cfg = getConfig()) {
    const out = {}
    for (const f of FIELDS) {
        if (SECRET_FIELDS.includes(f)) out[`${f}_set`] = Boolean(cfg[f])
        else out[f] = cfg[f] ?? null
    }
    return out
}

module.exports = { FIELDS, getConfig, setConfig, validatePatch, publicView }
