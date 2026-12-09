/**
 * Structured logging (SEC-11).
 *
 * Every line is a JSON object, so a log shipper can index the fields instead of
 * parsing prose. Four identifiers are carried through the whole pipeline --
 * request, webhook delivery, job and transaction -- which is what makes an event
 * traceable from a GitHub delivery to a payout proposal.
 *
 * No dependency is introduced on purpose: the output format is a single
 * `JSON.stringify`, and a logger is the wrong place to add a supply-chain
 * surface to a service that moves money. Swapping in pino later is a change to
 * `emit()` alone.
 *
 * Redaction runs on every value before it is written, because the alternative --
 * trusting each call site to omit credentials -- fails the first time someone
 * logs a whole request object.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/** Higher rank wins when the configured level is lower than a call. */
function isEnabled(configured, level) {
    return LEVELS[level] >= LEVELS[configured];
}

function configuredLevel() {
    const raw = (process.env.LOG_LEVEL || 'info').toLowerCase();
    return Object.prototype.hasOwnProperty.call(LEVELS, raw) ? raw : 'info';
}

const REDACTED = '[REDACTED]';

/** Field names whose value must never reach a log line. */
const SENSITIVE_KEY = /token|secret|password|passwd|authorization|cookie|private[_-]?key|api[_-]?key|credential|session[_-]?id/i;

/** Credential shapes that can appear inside an otherwise harmless string. */
const SENSITIVE_VALUE = [
    /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,          // GitHub tokens
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,        // GitHub fine-grained tokens
    /\bBearer\s+[A-Za-z0-9._\-]{8,}\b/gi,       // Authorization headers
    /\b0x[a-fA-F0-9]{64}\b/g,                   // Flow private keys
];

const MAX_DEPTH = 6;
const MAX_STRING = 1000;

function scrubString(value) {
    let out = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...[truncated]` : value;
    for (const pattern of SENSITIVE_VALUE) out = out.replace(pattern, REDACTED);
    return out;
}

/**
 * Recursively redact. Cycles are cut rather than followed, so a request object
 * that points back at itself cannot hang the logger.
 */
function redact(value, depth = 0, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    if (depth > MAX_DEPTH) return '[depth limit]';

    if (typeof value === 'string') return scrubString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function') return '[function]';
    if (value instanceof Error) {
        return { name: value.name, message: scrubString(value.message), stack: value.stack ? scrubString(value.stack) : undefined };
    }
    if (value instanceof Date) return value.toISOString();

    if (typeof value === 'object') {
        if (seen.has(value)) return '[circular]';
        seen.add(value);

        if (Array.isArray(value)) {
            return value.slice(0, 50).map((item) => redact(item, depth + 1, seen));
        }

        const out = {};
        for (const [key, inner] of Object.entries(value)) {
            // A sensitive key is dropped to a fixed marker, never inspected further.
            out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redact(inner, depth + 1, seen);
        }
        return out;
    }

    return String(value);
}

/**
 * Bound logger. `child()` returns a new logger that repeats the given fields on
 * every line, which is how a request id follows a webhook through scoring.
 */
export function createLogger(bindings = {}) {
    const level = configuredLevel();

    function emit(callLevel, message, fields) {
        if (!isEnabled(level, callLevel)) return;

        const line = {
            ts: new Date().toISOString(),
            level: callLevel,
            msg: typeof message === 'string' ? scrubString(message) : message,
            ...redact(bindings),
            ...(fields ? redact(fields) : {}),
        };

        // One write per line keeps interleaved lines from different requests intact.
        const target = callLevel === 'error' ? process.stderr : process.stdout;
        try {
            target.write(`${JSON.stringify(line)}\n`);
        } catch {
            // Serialisation must never take the request down; fall back to a bare line.
            target.write(`${JSON.stringify({ ts: line.ts, level: 'error', msg: 'log serialisation failed' })}\n`);
        }
    }

    return {
        level,
        debug: (msg, fields) => emit('debug', msg, fields),
        info: (msg, fields) => emit('info', msg, fields),
        warn: (msg, fields) => emit('warn', msg, fields),
        error: (msg, fields) => emit('error', msg, fields),
        child: (extra) => createLogger({ ...bindings, ...extra }),
    };
}

/** Process-wide logger for code that has no request in hand. */
export const logger = createLogger({ service: 'kinetic-backend' });

export const LOG_LEVELS = Object.keys(LEVELS);
export { redact };
