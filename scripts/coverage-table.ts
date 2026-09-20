// Coverage over every source file, not only the ones a test happened to load.
//
// `bun test --coverage` reports a file only if some test imported it, so
// anything absent reads as zero and the total looks better than it is.
//
// "loaded" is what this can actually see, not "tested". The api is started as
// a separate process for the HTTP suites, so files it serves are exercised
// without ever being imported here: `onramp.ts` answers four requests in
// `contract.test.ts` and still reports nothing.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

type Counts = { lines: number; hitLines: number; funcs: number; hitFuncs: number }

const lcovPath = process.argv[2] ?? 'coverage/lcov.info'

function parseLcov(text: string): Map<string, Counts> {
  const files = new Map<string, Counts>()
  let file = ''
  let counts: Counts = { lines: 0, hitLines: 0, funcs: 0, hitFuncs: 0 }
  for (const line of text.split('\n')) {
    if (line.startsWith('SF:')) {
      file = line.slice(3).trim()
      counts = { lines: 0, hitLines: 0, funcs: 0, hitFuncs: 0 }
    } else if (line.startsWith('LF:')) {
      counts.lines = Number(line.slice(3))
    } else if (line.startsWith('LH:')) {
      counts.hitLines = Number(line.slice(3))
    } else if (line.startsWith('FNF:')) {
      counts.funcs = Number(line.slice(4))
    } else if (line.startsWith('FNH:')) {
      counts.hitFuncs = Number(line.slice(4))
    } else if (line.startsWith('end_of_record')) {
      files.set(file, counts)
    }
  }
  return files
}

function sourceFiles(): string[] {
  const out = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
  return out
    .split('\n')
    .filter((path) => /^(apps|packages)\/[^/]+\/src\/.*\.(ts|tsx)$/.test(path))
    .sort()
}

// Nothing to cover: a file of types, or a barrel of re-exports. Reporting 0%
// for these reads as untested when there is no code to run.
function hasRuntimeCode(path: string): boolean {
  return readFileSync(path, 'utf8')
    .split('\n')
    .some(
      (line) =>
        /^\s*(export\s+)?(async\s+)?(function|class|let|var)\s/.test(line) ||
        /^\s*(export\s+)?const\s+\w+\s*[:=]/.test(line),
    )
}

const covered = parseLcov(readFileSync(lcovPath, 'utf8'))
const rows: { path: string; funcs: string; lines: string; counts: Counts }[] = []
const total: Counts = { lines: 0, hitLines: 0, funcs: 0, hitFuncs: 0 }

function pct(hit: number, found: number): string {
  return found === 0 ? '100.00' : ((hit / found) * 100).toFixed(2)
}

for (const path of sourceFiles()) {
  if (!covered.has(path) && !hasRuntimeCode(path)) {
    rows.push({
      path,
      funcs: '—',
      lines: '—',
      counts: { lines: 0, hitLines: 0, funcs: 0, hitFuncs: 0 },
    })
    continue
  }
  const counts = covered.get(path) ?? { lines: 0, hitLines: 0, funcs: 0, hitFuncs: 0 }
  total.lines += counts.lines
  total.hitLines += counts.hitLines
  total.funcs += counts.funcs
  total.hitFuncs += counts.hitFuncs
  rows.push({
    path,
    funcs: covered.has(path) ? pct(counts.hitFuncs, counts.funcs) : '0.00',
    lines: covered.has(path) ? pct(counts.hitLines, counts.lines) : '0.00',
    counts,
  })
}

const width = Math.max(...rows.map((row) => row.path.length), 10)
const rule = `${'-'.repeat(width)}|--------|--------|-------`
console.log(`${'File'.padEnd(width)}| % Func | % Line | loaded`)
console.log(rule)
for (const row of rows) {
  const loaded = covered.has(row.path) ? 'yes' : row.funcs === '—' ? 'n/a' : 'no'
  console.log(
    `${row.path.padEnd(width)}|${row.funcs.padStart(7)} |${row.lines.padStart(7)} | ${loaded}`,
  )
}
console.log(rule)
console.log(
  `${'Instrumented'.padEnd(width)}|${pct(total.hitFuncs, total.funcs).padStart(7)} |${pct(total.hitLines, total.lines).padStart(7)} |`,
)

// An untested file has no instrumented lines, so it cannot pull the percentage
// down. Counting its physical lines is rough but it stops the total flattering
// a codebase half of which no test ever loads.
const untested = rows.filter((row) => !covered.has(row.path) && row.funcs !== '—')
const typesOnly = rows.filter((row) => row.funcs === '—').length
const untestedLines = untested.reduce(
  (sum, row) => sum + readFileSync(row.path, 'utf8').split('\n').length,
  0,
)
console.log(
  `${'All source'.padEnd(width)}|        |${pct(total.hitLines, total.lines + untestedLines).padStart(7)} |`,
)
console.log(
  `\n${rows.length} source files, ${typesOnly} with no runtime code.` +
    ` ${untested.length} never loaded by this run, ~${untestedLines} lines.`,
)
console.log(
  'Loaded means imported by a test in this process. A file served by the api,' +
    '\nwhich the HTTP suites start separately, is exercised without being loaded.',
)
