// Structured logging for the long-running services.
//
// Fly captures stdout from the machine, so a logger needs no transport, no
// agent and no library to ship anything. What it does need is shape: Fly stores
// logs in VictoriaLogs, and LogsQL can filter on JSON fields but has to pattern
// match on prose. `level:error service:worker` is a query; "mint attempt failed
// for 440dd422" is a grep.
//
// Hence one JSON object per line, and no winston. Winston exists to manage
// transports we do not have.
//
// The CLI deliberately does not use this. An operator reading a terminal wants
// sentences, not JSON.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type Fields = Record<string, string | number | boolean | null | undefined>

// Values that are not JSON by default. bigint is the one that matters here:
// block numbers and token amounts are all bigint, and JSON.stringify throws on
// them rather than skipping them, which would lose the whole line.
function encode(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  return value
}

export type Logger = {
  debug(message: string, fields?: Fields): void
  info(message: string, fields?: Fields): void
  warn(message: string, fields?: Fields): void
  error(message: string, fields?: Fields | { error?: unknown }): void
  // A logger with fields attached to every line it writes
  with(fields: Fields): Logger
}

export function createLogger(service: string, base: Fields = {}): Logger {
  const write = (level: LogLevel, message: string, fields?: Fields | { error?: unknown }) => {
    const line = JSON.stringify(
      { time: new Date().toISOString(), level, service, msg: message, ...base, ...fields },
      (_key, value) => encode(value),
    )
    // stderr for anything a person should look at, stdout otherwise. Fly keeps
    // the distinction, and it is what makes "show me only problems" possible
    // without trusting the level field.
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`)
    } else {
      process.stdout.write(`${line}\n`)
    }
  }

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    with: (fields) => createLogger(service, { ...base, ...fields }),
  }
}
