/**
 * Startup configuration rules (SEC-05).
 *
 * validateEnv() only looks at the object it is given. It does not read files,
 * print anything or exit, so every rule can be unit tested. config/loadEnv.js
 * applies the result when the server starts.
 *
 * A reason describes the rule that failed and must never include the value:
 * the values checked here are secrets and credential-bearing connection strings.
 */

// RFC 7518 section 3.2: an HMAC key must be at least as long as the hash output (256 bits for HS256).
const MIN_SECRET_BYTES = 32;

// Random hex uses nearly all 16 digits, so this only rejects values such as "aaaa...".
const MIN_DISTINCT_CHARACTERS = 8;

// Matches anywhere in the value, so variations of documented or old default values are caught too.
const PLACEHOLDER_PATTERN = /change.?me|replace.?me|placeholder|example|^your|<[^>]*>|dev.?session.?secret|did.?seed.?secret/i;
const COMMON_WORDS = new Set(['secret', 'password', 'test', 'dev', 'default', 'dummy', 'none', 'null', 'undefined']);

const isPlaceholder = (value) => PLACEHOLDER_PATTERN.test(value) || COMMON_WORDS.has(value.toLowerCase());

/** Secrets the operator generates. All of them are HMAC keys that can be attacked offline. */
function generatedSecret(value) {
    if (isPlaceholder(value)) return 'is a placeholder or a known default, not a real secret';
    if (Buffer.byteLength(value, 'utf8') < MIN_SECRET_BYTES) return `must be at least ${MIN_SECRET_BYTES} bytes long`;
    if (new Set(value).size < MIN_DISTINCT_CHARACTERS) return 'is too repetitive to be a random secret';
    return null;
}

/** Credentials GitHub issues, so their length and format are GitHub's to decide. */
function issuedCredential(value) {
    if (isPlaceholder(value)) return 'is a placeholder, not a real credential';
    if (/\s/.test(value)) return 'must not contain whitespace';
    return null;
}

function mongodbUri(value) {
    if (/<[^>]+>/.test(value)) return 'still contains a <placeholder>';
    if (!/^mongodb(\+srv)?:\/\/[^\s/]/.test(value)) return 'must be a mongodb:// or mongodb+srv:// connection string';
    return null;
}

function httpUrl(value) {
    try {
        const { protocol } = new URL(value);
        if (protocol === 'http:' || protocol === 'https:') return null;
    } catch {
        // Fall through: URL parse errors can echo their input, so they are never reported.
    }
    return 'must be an absolute http:// or https:// URL';
}

function port(value) {
    const isValid = /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
    return isValid ? null : 'must be a whole number from 1 to 65535';
}

function flowAddress(value) {
    return /^0x[0-9a-fA-F]{16}$/.test(value) ? null : 'must be 0x followed by 16 hexadecimal characters';
}

function flowPrivateKey(value) {
    return /^(0x)?[0-9a-fA-F]{64}$/.test(value) ? null : 'must be 64 hexadecimal characters';
}

/** Comma-separated absolute http(s) origins, as needed by the CORS allow-list (SEC-12). */
function originList(value) {
    const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) return 'must list at least one origin';
    for (const part of parts) {
        let parsed;
        try {
            parsed = new URL(part);
        } catch {
            return 'must contain only absolute http(s) origins';
        }
        // CORS entries are origins, not arbitrary URLs. Reject credentials,
        // paths, queries and fragments so the allow-list has unambiguous scope.
        if (
            !['http:', 'https:'].includes(parsed.protocol) ||
            parsed.username ||
            parsed.password ||
            (parsed.pathname !== '/' && parsed.pathname !== '') ||
            parsed.search ||
            parsed.hash
        ) {
            return 'must contain only absolute http(s) origins without credentials, paths, queries or fragments';
        }
    }
    return null;
}

/** Whole number within an inclusive range, used for durations and hop counts. */
function wholeNumberInRange(min, max, label) {
    return (value) => {
        const isValid = /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
        return isValid ? null : `must be a whole number from ${min} to ${max} (${label})`;
    };
}

const ONE_DAY_MS = 1000 * 60 * 60 * 24;

const RULES = {
    MONGODB_URI: { required: true, check: mongodbUri },
    GITHUB_CLIENT_ID: { required: true, check: issuedCredential },
    GITHUB_CLIENT_SECRET: { required: true, check: issuedCredential },
    SESSION_SECRET: { required: true, check: generatedSecret },
    JWT_SECRET: { required: true, check: generatedSecret },
    DID_SEED_SECRET: { required: true, check: generatedSecret },
    GITHUB_WEBHOOK_SECRET: { required: true, check: generatedSecret },
    GITHUB_PAT: { check: issuedCredential },
    GITHUB_CALLBACK_URL: { check: httpUrl },
    FRONTEND_URL: { check: httpUrl },
    PORT: { check: port },
    FLOW_ADDRESS: { check: flowAddress },
    FLOW_CONTRACT_ADDRESS: { check: flowAddress },
    FLOW_PRIVATE_KEY: { check: flowPrivateKey },
    CORS_ORIGINS: { check: originList },
    SESSION_STORE: { check: (value) => (value === 'mongo' ? null : "must be 'mongo' when set") },
    SESSION_MAX_AGE_MS: { check: wholeNumberInRange(60000, 1000 * 60 * 60 * 24 * 30, 'session lifetime') },
    TRUST_PROXY_HOPS: { check: wholeNumberInRange(0, 16, 'reverse proxies in front of the app') },
    SHUTDOWN_TIMEOUT_MS: { check: wholeNumberInRange(1000, 120000, 'graceful shutdown budget') },
    // Rate limits (SEC-08): a zero or non-numeric limit must fail boot rather
    // than silently disable limiting or lock every client out.
    RATE_LIMIT_WINDOW_MS: { check: wholeNumberInRange(1000, 1000 * 60 * 60, 'rate limit window') },
    RATE_LIMIT_API_MAX: { check: wholeNumberInRange(1, 100000, 'general API requests per window') },
    RATE_LIMIT_AUTH_MAX: { check: wholeNumberInRange(1, 100000, 'auth requests per window') },
    RATE_LIMIT_SCORING_MAX: { check: wholeNumberInRange(1, 100000, 'scoring requests per window') },
    RATE_LIMIT_WEBHOOK_MAX: { check: wholeNumberInRange(1, 100000, 'webhook deliveries per window') },
};

function checkValue(value, { required, check }) {
    if (value === undefined || value === '') return required ? 'is required but not set' : null;
    if (value !== value.trim()) return 'must not be blank or have spaces around it';
    return check(value);
}

/** Each key protects something different, so one leaked key must not unlock the others. */
function findReusedSecrets(env) {
    const firstUse = new Map();
    const errors = [];
    for (const [name, rule] of Object.entries(RULES)) {
        const value = env[name];
        if (rule.check !== generatedSecret || checkValue(value, rule)) continue; // Already reported by its own rule.
        if (firstUse.has(value)) errors.push({ name, reason: `must be different from ${firstUse.get(value)}` });
        else firstUse.set(value, name);
    }
    return errors;
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {{ errors: { name: string, reason: string }[], warnings: string[] }}
 */
export function validateEnv(env) {
    const errors = [];
    for (const [name, rule] of Object.entries(RULES)) {
        const reason = checkValue(env[name], rule);
        if (reason) errors.push({ name, reason });
    }
    errors.push(...findReusedSecrets(env));

    // flowService can read payouts with an address alone, but a key or contract is useless without one.
    if (!env.FLOW_ADDRESS && (env.FLOW_PRIVATE_KEY || env.FLOW_CONTRACT_ADDRESS)) {
        errors.push({ name: 'FLOW_ADDRESS', reason: 'is required when FLOW_PRIVATE_KEY or FLOW_CONTRACT_ADDRESS is set' });
    }

    // Production must name its origins explicitly; falling back to localhost in a
    // deployment would silently lock every real browser out (SEC-12).
    if (env.NODE_ENV === 'production' && !env.CORS_ORIGINS) {
        errors.push({ name: 'CORS_ORIGINS', reason: 'is required when NODE_ENV is production, because the development localhost fallback must not reach a deployment' });
    }

    // A production deployment that keeps sessions in process memory loses every
    // login on restart and cannot scale past one instance.
    if (env.NODE_ENV === 'production' && env.SESSION_STORE !== 'mongo') {
        errors.push({ name: 'SESSION_STORE', reason: "must be set to 'mongo' when NODE_ENV is production, so sessions survive a restart" });
    }

    const warnings = [];
    if (!env.FLOW_PRIVATE_KEY) warnings.push('FLOW_PRIVATE_KEY is not set, so on-chain payout transactions will fail until it is configured.');
    if (!env.GITHUB_PAT) warnings.push('GITHUB_PAT is not set, so Proof-of-Build cannot be verified and new contributions will not be scored.');
    if (env.NODE_ENV !== 'production') {
        warnings.push('NODE_ENV is not production, so cookies are not marked secure and CORS falls back to FRONTEND_URL. Do not deploy this configuration.');
    }
    if (env.NODE_ENV === 'production' && env.TRUST_PROXY_HOPS === undefined) {
        warnings.push('TRUST_PROXY_HOPS is not set, so the app assumes one reverse proxy. Set it to 0 when the app terminates TLS itself.');
    }
    if (env.SESSION_MAX_AGE_MS && Number(env.SESSION_MAX_AGE_MS) > ONE_DAY_MS * 7) {
        warnings.push('SESSION_MAX_AGE_MS is longer than seven days, which keeps a stolen cookie usable for that long.');
    }

    return { errors, warnings };
}

export function formatConfigErrors(errors) {
    return [
        'Server configuration is invalid, so the server will not start.',
        '',
        ...errors.map(({ name, reason }) => `  - ${name} ${reason}`),
        '',
        'Set these in the environment or in backend/.env (see backend/.env.example).',
        'Generate each secret separately with:',
        `  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
    ].join('\n');
}
