/**
 * The trap-b gate: the PUBLISHED artifact must run under plain Node, never Bun.
 * Builds the package's own tsup `dist`, then drives the real `dist/cli.js` with
 * `node` (not `bun`) via a subprocess and asserts the built entrypoints import
 * no network or Bun modules. Runs headless (no Nightcore, no network).
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const PKG_ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(PKG_ROOT, 'dist');
const CLI = path.join(DIST, 'cli.js');
const RULES = path.join(DIST, 'rules.js');
const PINNED_TOOLS = path.join(DIST, 'pinned-tools.js');
const CI = path.join(DIST, 'ci.js');
const WEB_BUDGET = path.join(DIST, 'web-budget.js');

const fixtures: string[] = [];

function fixtureDir(command: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-node-'));
  fixtures.push(dir);
  mkdirSync(path.join(dir, '.noctcore'), { recursive: true });
  writeFileSync(
    path.join(dir, '.noctcore', 'harness.json'),
    JSON.stringify({ checks: [{ name: 'fixture', kind: 'lint-plugin', command }] }),
    'utf8',
  );
  return dir;
}

/**
 * A target dir with a committed lint-meta registry (`.noctcore/lint-meta/registry.js`,
 * CommonJS — the dir has no package.json so `.js` is CJS). `registrySource` is the
 * module body; `strays` are extra sibling files that MUST NOT be imported (bounded
 * eval). Returns the dir.
 */
function lintMetaFixture(registrySource: string, strays: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-lm-'));
  fixtures.push(dir);
  const lmDir = path.join(dir, '.noctcore', 'lint-meta');
  mkdirSync(lmDir, { recursive: true });
  writeFileSync(path.join(lmDir, 'registry.js'), registrySource, 'utf8');
  for (const [name, body] of Object.entries(strays)) {
    writeFileSync(path.join(lmDir, name), body, 'utf8');
  }
  return dir;
}

/** Run the built CLI under plain `node` (explicitly NOT bun). */
function runNode(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('node', [CLI, ...args], { encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

beforeAll(() => {
  // Self-sufficient: build the package's own dist if the gate battery hasn't
  // already (CI's test:node runs before any explicit harness build).
  if (
    !existsSync(CLI) ||
    !existsSync(RULES) ||
    !existsSync(PINNED_TOOLS) ||
    !existsSync(CI) ||
    !existsSync(WEB_BUDGET) ||
    !existsSync(path.join(DIST, 'ci-cli.js')) ||
    !existsSync(path.join(DIST, 'release-notes-cli.js')) ||
    !existsSync(path.join(DIST, 'changesets-changelog.js'))
  ) {
    const build = spawnSync('bun', ['run', 'build'], { cwd: PKG_ROOT, encoding: 'utf8' });
    if (build.status !== 0) {
      throw new Error(`tsup build failed:\n${build.stdout}\n${build.stderr}`);
    }
  }
}, 120_000);

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

describe('the published CLI runs under plain node (trap b)', () => {
  test('--version runs under node and prints the package version', () => {
    const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const res = runNode(['--version']);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(pkg.version);
  });

  test('check on a passing fixture exits 0', () => {
    const res = runNode(['check', '--dir', fixtureDir('node -e process.exit(0)')]);
    expect(res.status).toBe(0);
  });

  test('check on a failing fixture exits 1', () => {
    const res = runNode(['check', '--dir', fixtureDir('node -e process.exit(1)')]);
    expect(res.status).toBe(1);
  });
});

describe('the lint-meta subcommand runs under plain node (trap b, bounded eval)', () => {
  const PASS_REGISTRY = `module.exports = { META_RULES: [
    { id: 'ok', category: 'source-text', description: 'always passes', run: () => [] },
  ] };`;

  // A rule that reports a violation when a committed file matches — exercises the
  // real Node ctx (read/glob) end to end, not just a static return.
  const FAIL_REGISTRY = `module.exports = { META_RULES: [
    { id: 'no-todo', category: 'source-text', description: 'no TODO markers', ciCritical: true,
      run: (ctx) => ctx.read('note.txt')?.includes('TODO')
        ? [{ file: 'note.txt', rule: 'no-todo', message: 'found a TODO' }] : [] },
  ] };`;

  test('lint-meta --help exits 0 under node', () => {
    const res = runNode(['lint-meta', '--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('lint-meta');
  });

  test('an absent registry exits 0 (nothing to enforce)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-lm-empty-'));
    fixtures.push(dir);
    const res = runNode(['lint-meta', '--dir', dir]);
    expect(res.status).toBe(0);
  });

  test('a passing CJS registry exits 0', () => {
    const dir = lintMetaFixture(PASS_REGISTRY);
    const res = runNode(['lint-meta', '--dir', dir]);
    expect(res.status).toBe(0);
  });

  test('a violating rule reds the build (exit 1) via the real Node ctx', () => {
    const dir = lintMetaFixture(FAIL_REGISTRY);
    writeFileSync(path.join(dir, 'note.txt'), 'TODO: fix me', 'utf8');
    const res = runNode(['lint-meta', '--dir', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('[ERROR] no-todo');
  });

  test('bounded eval: a stray sibling .js is never imported/run', () => {
    // The stray writes a sentinel file if it is ever executed; after a run over the
    // enumerated registry, the sentinel must NOT exist.
    const sentinel = path.join(tmpdir(), `nc-harness-sentinel-${process.pid}-${Date.now()}`);
    const stray = `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran');`;
    const dir = lintMetaFixture(PASS_REGISTRY, { 'evil.js': stray });
    const res = runNode(['lint-meta', '--dir', dir]);
    expect(res.status).toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    rmSync(sentinel, { force: true });
  });
});

/**
 * The #325 proof: a bundle the Rust exporter WROTE actually reds a foreign CI.
 *
 * Everything under `fixtures/portable-lock/` is emitted by
 * `sidecar/harness/export/writer.rs` and byte-pinned by its tests, so these are the
 * exporter's real bytes, not a hand-written imitation. The target repo declares
 * `"type": "commonjs"` on purpose — the hostile case for ES-module rules, which is why
 * the exporter pins `.mts`.
 */
describe('an exported portable-lock bundle enforces in a foreign repo (#325)', () => {
  const FIXTURES = path.join(PKG_ROOT, 'fixtures', 'portable-lock');
  const BUNDLE_REL = path.join('.nightcore', 'export', 'portable-lock');
  const REGISTRY_REL = path.join(BUNDLE_REL, 'lint-meta', 'registry.mts');
  const MANIFEST_REL = path.join(BUNDLE_REL, 'harness.json');

  /** Stage the exporter's bundle into a fake target repo holding `source` at src/app.ts. */
  function exportedRepo(source: string, opts: { registry?: boolean } = {}): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-export-'));
    fixtures.push(dir);
    // A CommonJS repo: nothing here is ESM by default.
    writeFileSync(
      path.join(dir, 'package.json'),
      '{ "name": "target", "type": "commonjs" }',
      'utf8',
    );
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'app.ts'), source, 'utf8');

    mkdirSync(path.join(dir, BUNDLE_REL, 'lint-meta', 'rules'), { recursive: true });
    writeFileSync(
      path.join(dir, MANIFEST_REL),
      readFileSync(path.join(FIXTURES, 'harness.json.txt'), 'utf8'),
      'utf8',
    );
    if (opts.registry !== false) {
      writeFileSync(
        path.join(dir, REGISTRY_REL),
        readFileSync(path.join(FIXTURES, 'registry.mts.txt'), 'utf8'),
        'utf8',
      );
    }
    writeFileSync(
      path.join(dir, BUNDLE_REL, 'lint-meta', 'rules', 'no-todo-comments.mts'),
      readFileSync(path.join(FIXTURES, 'no-todo-comments.rule.ts.txt'), 'utf8'),
      'utf8',
    );
    return dir;
  }

  const VIOLATING = 'export const x = 1;\n// TODO: finish this\n';
  const CLEAN = 'export const x = 1;\n// finished\n';

  test('a violating repo is CAUGHT: exit 1, naming the rule and the file', () => {
    const dir = exportedRepo(VIOLATING);
    const res = runNode(['lint-meta', '--dir', dir, '--registry', REGISTRY_REL]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('[ERROR] no-todo-comments (src/app.ts)');
    // The TypeScript rule really ran (type-stripped) against the real Node ctx.
    expect(res.stdout).toContain('running 1 rule');
  });

  test('the same bundle exits 0 on a clean repo (it is not just always failing)', () => {
    const res = runNode(['lint-meta', '--dir', exportedRepo(CLEAN), '--registry', REGISTRY_REL]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('no violations');
  });

  test('the WHOLE chain reds: check --manifest → spawned lint-meta → violation', () => {
    // The bundle manifest's command is the exporter's, verbatim, except that the npx
    // resolver is swapped for this dist build — `npx @noctcore/harness@<v>` resolves to
    // exactly this artifact, and CI has no registry access here. Every ARGUMENT is the
    // exporter's own.
    const dir = exportedRepo(VIOLATING);
    const manifestPath = path.join(dir, MANIFEST_REL);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      checks: Array<{ command: string }>;
    };
    const exported = manifest.checks[0]?.command ?? '';
    expect(exported).toStartWith('npx --yes @noctcore/harness@');
    // The exporter writes `/` separators on every platform.
    expect(exported).toContain(`lint-meta --registry ${REGISTRY_REL.split(path.sep).join('/')}`);
    manifest.checks[0]!.command = exported.replace(
      /^npx --yes @noctcore\/harness@[^ ]+/,
      `node ${CLI}`,
    );
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');

    const res = runNode(['check', '--dir', dir, '--manifest', MANIFEST_REL]);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('✗ no-todo-comments');
    expect(res.stderr).toContain('[ERROR] no-todo-comments (src/app.ts)');
  });

  test('a bundle whose registry went missing reds the build, never passes vacuously', () => {
    const dir = exportedRepo(CLEAN, { registry: false });
    const res = runNode(['lint-meta', '--dir', dir, '--registry', REGISTRY_REL]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('No lint-meta registry at');
  });
});

describe('the built dist has no network or Bun imports (supply-chain posture)', () => {
  // Module specifiers that would betray a network dependency or a Bun coupling.
  const FORBIDDEN = [
    "'http'",
    '"http"',
    "'https'",
    '"https"',
    "'net'",
    '"net"',
    "'dns'",
    '"dns"',
    "'tls'",
    '"tls"',
    "'bun'",
    '"bun"',
    'node:http',
    'node:https',
    'node:net',
    'node:dns',
    'node:tls',
    'bun:',
  ];

  /** The `harness ci` bundle, allowed its one network call (#35). */
  const CI_ENTRY_FILES = ['ci-cli.js', 'ci-cli.cjs'];
  /** The `harness release-notes` bundle, allowed its optional GitHub and npm calls. */
  const RELEASE_NOTES_ENTRY_FILES = ['release-notes-cli.js', 'release-notes-cli.cjs'];
  const NETWORK_ENTRY_FILES = [...CI_ENTRY_FILES, ...RELEASE_NOTES_ENTRY_FILES];

  /** Every built JavaScript file, shared chunks included: a chunk is shipped code too. */
  function builtFiles(): string[] {
    return readdirSync(DIST)
      .filter((f) => f.endsWith('.js') || f.endsWith('.cjs'))
      .sort();
  }

  test('no forbidden module specifier and no fetch() call in any built file but the network entries', () => {
    const files = builtFiles().filter((f) => !NETWORK_ENTRY_FILES.includes(f));
    // The library entrypoints and the runner are all scanned, not just whatever happens to exist.
    for (const entry of [
      'cli',
      'index',
      'rules',
      'pinned-tools',
      'ci',
      'web-budget',
      'release-notes',
      'changesets-changelog',
    ]) {
      expect(files).toContain(`${entry}.js`);
      expect(files).toContain(`${entry}.cjs`);
    }

    for (const file of files) {
      const body = readFileSync(path.join(DIST, file), 'utf8');
      for (const needle of FORBIDDEN) {
        expect({ file, has: body.includes(needle) }).toEqual({ file, has: false });
      }
      expect({ file, fetch: /\bfetch\s*\(/.test(body) }).toEqual({ file, fetch: false });
    }
  });

  test('only the network entries name api.github.com, and only release-notes names the npm registry', () => {
    // Counts occurrences of the host names in built text; nothing here checks or sanitizes a URL.
    const naming = (host: string): string[] =>
      builtFiles().filter((f) => readFileSync(path.join(DIST, f), 'utf8').split(host).length > 1);
    expect(naming('api.github.com').sort()).toEqual([...NETWORK_ENTRY_FILES].sort());
    expect(naming('registry.npmjs.org').sort()).toEqual([...RELEASE_NOTES_ENTRY_FILES].sort());
  });

  test('the runner never bundles the release-notes entry: it imports it by a computed specifier', () => {
    for (const file of ['cli.js', 'cli.cjs']) {
      const body = readFileSync(path.join(DIST, file), 'utf8');
      expect(body).not.toMatch(/from\s*["']\.\/release-notes-cli/);
      expect(body).not.toMatch(/require\(\s*["']\.\/release-notes-cli/);
      expect(body).toContain('RELEASE_NOTES_ENTRY = "./release-notes-cli.js"');
    }
  });

  test('the release-notes entry reaches only api.github.com and the npm registry, with timeouts and no redirects', () => {
    for (const file of RELEASE_NOTES_ENTRY_FILES) {
      const body = readFileSync(path.join(DIST, file), 'utf8');
      for (const needle of FORBIDDEN) {
        expect({ file, has: body.includes(needle) }).toEqual({ file, has: false });
      }
      // Requests go through the injectable fetch, never a bare call.
      expect(body.match(/\bfetch\s*\(/g)).toBeNull();
      const urls = body.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`)$]*/gi) ?? [];
      const hosts = new Set(urls.map((url) => new URL(url).host));
      expect(hosts.has('api.github.com')).toBe(true);
      expect(hosts.has('registry.npmjs.org')).toBe(true);
      // github.com appears only as the text of links the notes print, never as a request.
      for (const host of hosts)
        expect(['api.github.com', 'registry.npmjs.org', 'github.com']).toContain(host);
      // Every request (the GitHub GET helper, the GraphQL call, the npm call) has a timeout and refuses redirects.
      expect(body.match(/AbortSignal\.timeout\(/g)?.length).toBe(3);
      expect(body.match(/redirect:\s*"error"/g)?.length).toBe(3);
    }
    const esm = readFileSync(path.join(DIST, 'release-notes-cli.js'), 'utf8');
    const specifiers = [...esm.matchAll(/^import\s[^;]*?from\s*"([^"]+)"/gm)].map(
      (m) => m[1] ?? '',
    );
    for (const specifier of specifiers) {
      const local = /^\.\/chunk-[A-Z0-9]+\.js$/.test(specifier);
      expect({
        specifier,
        ok: local || builtinModules.includes(specifier.replace(/^node:/, '')),
      }).toEqual({
        specifier,
        ok: true,
      });
    }
  });

  test('the runner never bundles the ci entry: it imports it by a computed specifier, on demand', () => {
    for (const file of ['cli.js', 'cli.cjs']) {
      const body = readFileSync(path.join(DIST, file), 'utf8');
      expect(body).not.toMatch(/from\s*["']\.\/ci-cli/);
      expect(body).not.toMatch(/require\(\s*["']\.\/ci-cli/);
      expect(body).toContain('CI_ENTRY = "./ci-cli.js"');
    }
  });

  test('the ci entry calls fetch only for api.github.com, with a timeout and no redirects', () => {
    for (const file of CI_ENTRY_FILES) {
      const body = readFileSync(path.join(DIST, file), 'utf8');
      for (const needle of FORBIDDEN) {
        expect({ file, has: body.includes(needle) }).toEqual({ file, has: false });
      }
      // Exactly one fetch call: the real IO's.
      expect(body.match(/\bfetch\s*\(/g)).toHaveLength(1);
      const urls = body.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`)]*/gi) ?? [];
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) expect(url).toBe('https://api.github.com');
      expect(body).toContain('AbortSignal.timeout(');
      expect(body).toMatch(/redirect:\s*"error"/);
    }
    // The ESM entry imports node builtins and its own shared chunks, nothing else.
    const esm = readFileSync(path.join(DIST, 'ci-cli.js'), 'utf8');
    const specifiers = [...esm.matchAll(/^import\s[^;]*?from\s*"([^"]+)"/gm)].map(
      (m) => m[1] ?? '',
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      const local = /^\.\/chunk-[A-Z0-9]+\.js$/.test(specifier);
      expect({
        specifier,
        ok: local || builtinModules.includes(specifier.replace(/^node:/, '')),
      }).toEqual({
        specifier,
        ok: true,
      });
    }
  });
});

/**
 * `harness ci affected-base` (#35) under plain node, against a real git repo,
 * with no network: a pull request needs no lookup, and a push with no token
 * falls back to a full run. Its outputs match what `@noctcore/harness/ci`
 * computes for the same inputs.
 */
describe('the ci command runs under plain node with no install (#35)', () => {
  let repo = '';
  let base = '';
  let head = '';

  function git(...args: string[]): string {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
    return res.stdout.trim();
  }

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'nc-harness-ci-'));
    fixtures.push(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    mkdirSync(path.join(repo, 'packages', 'ui', 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'packages', 'ui', 'package.json'), '{}');
    git('add', '.');
    git('commit', '-q', '-m', 'chore(repo): first');
    base = git('rev-parse', 'HEAD');
    writeFileSync(path.join(repo, 'packages', 'ui', 'src', 'a.ts'), 'export {};');
    git('add', '.');
    git('commit', '-q', '-m', 'feat(ui): second');
    head = git('rev-parse', 'HEAD');
  });

  /** Run the bin with a clean env (no inherited GitHub variables), files for GITHUB_ENV/OUTPUT. */
  function runCi(env: Record<string, string>, extra: string[] = []) {
    const out = mkdtempSync(path.join(tmpdir(), 'nc-harness-ci-out-'));
    fixtures.push(out);
    const envFile = path.join(out, 'env');
    const outputFile = path.join(out, 'output');
    const res = spawnSync(
      'node',
      [CLI, 'ci', 'affected-base', '--workflow', 'ci.yml', '--dir', repo, ...extra],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          GITHUB_ENV: envFile,
          GITHUB_OUTPUT: outputFile,
          ...env,
        },
      },
    );
    const read = (f: string) =>
      existsSync(f)
        ? readFileSync(f, 'utf8')
            .split('\n')
            .filter((l) => l !== '')
        : [];
    return { ...res, env: read(envFile), output: read(outputFile) };
  }

  /** What the library computes for the same inputs, in its own plain-node process. */
  function expected(
    input: { event: string; prBaseSha: string; prHeadSha: string; before: string },
    lookupThrows: boolean,
  ) {
    const url = pathToFileURL(CI).href;
    const script = `import * as ci from ${JSON.stringify(url)};
const input = ${JSON.stringify(input)};
const git = ci.nodeCiGitDeps(${JSON.stringify(repo)});
const deps = { ...git, isWorkspace: ci.nodeIsWorkspace(${JSON.stringify(repo)}),
  lastGreenPushSha: async () => { ${lookupThrows ? "throw new Error('no token');" : 'return null;'} } };
const chosen = await ci.chooseBase(input, deps);
const decision = ci.affectedBaseFrom(chosen, deps);
const range = ci.commitRange(input, chosen, deps.isAncestor);
process.stdout.write(JSON.stringify({
  env: ci.affectedEnvLines(decision),
  output: ['base=' + (decision.kind === 'affected' ? decision.base : ''),
    'flag=' + (decision.kind === 'affected' ? '--affected' : ''),
    'commit-from=' + range.from, 'commit-to=' + range.to],
}));`;
    const res = spawnSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(res.stderr).toBe('');
    return JSON.parse(res.stdout) as { env: string[]; output: string[] };
  }

  test('pull_request: diffs against its base, and matches affectedEnvLines and commitRange', () => {
    const res = runCi({ GITHUB_EVENT_NAME: 'pull_request', PR_BASE_SHA: base, PR_HEAD_SHA: head });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.env).toEqual([`TURBO_SCM_BASE=${base}`, 'TURBO_AFFECTED=--affected']);
    const want = expected(
      { event: 'pull_request', prBaseSha: base, prHeadSha: head, before: '' },
      false,
    );
    expect({ env: res.env, output: res.output }).toEqual(want);
  });

  test('push with no token: a full run, the reason printed, exit 0, and the pushed commit range', () => {
    const res = runCi({
      GITHUB_EVENT_NAME: 'push',
      PUSH_BEFORE_SHA: base,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_REF_NAME: 'main',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      'could not look up the last successful push run (the token is not set): running everything',
    );
    expect(res.env).toEqual(['TURBO_SCM_BASE=', 'TURBO_AFFECTED=']);
    const want = expected({ event: 'push', prBaseSha: '', prHeadSha: '', before: base }, true);
    expect({ env: res.env, output: res.output }).toEqual(want);
    expect(res.output).toContain(`commit-from=${base}`);
  });

  test('a usage error exits 2 and writes nothing', () => {
    const res = spawnSync('node', [CLI, 'ci', 'affected-base'], { encoding: 'utf8' });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--workflow is required');
  });
});

describe('the pinned-tools subpath runs under plain node', () => {
  // A repo CLI imports the subpath by file URL, the way an installed
  // `@noctcore/harness/pinned-tools` resolves, and judges a route with no I/O.
  test('imports, chooses a route from injected deps, and maps the verdict to an exit code', () => {
    const url = pathToFileURL(PINNED_TOOLS).href;
    const script = `import * as t from ${JSON.stringify(url)};
const route = t.chooseRoute(t.ACTIONLINT, '/repo', ['.github/workflows/ci.yml'], {
  nativeVersion: () => null,
  dockerAvailable: () => false,
});
const verdict = t.linterVerdict(route, 0);
process.stdout.write(route.kind + ' ' + verdict.status + ' ' + t.exitCodeFor(verdict.status));`;
    const res = spawnSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(res.stderr).toBe('');
    expect(res.stdout).toBe('blocked blocked 2');
  });
});

describe('the ci subpath runs under plain node', () => {
  // A repo CI script imports the subpath by file URL, the way an installed
  // `@noctcore/harness/ci` resolves, and decides a base with no I/O.
  test('imports, decides a base from injected deps, and writes the env lines', () => {
    const url = pathToFileURL(CI).href;
    const script = `import * as ci from ${JSON.stringify(url)};
const decision = await ci.decideAffectedBase(
  { event: 'pull_request', prBaseSha: 'a'.repeat(40), before: '' },
  { lastGreenPushSha: async () => null, isAncestor: () => true,
    changedFiles: () => ['packages/ui/a.ts'], isWorkspace: () => true },
);
process.stdout.write(ci.affectedEnvLines(decision).join(' '));`;
    const res = spawnSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(res.stderr).toBe('');
    expect(res.stdout).toBe(`TURBO_SCM_BASE=${'a'.repeat(40)} TURBO_AFFECTED=--affected`);
  });
});

describe('the web-budget subpath runs under plain node', () => {
  // A repo budget script imports the subpath by file URL, the way an installed
  // `@noctcore/harness/web-budget` resolves, and checks a synthetic build.
  test('imports, reads a manifest, weighs a route as nginx serves it, and fails it over its baseline', () => {
    const url = pathToFileURL(WEB_BUDGET).href;
    const script = `import * as wb from ${JSON.stringify(url)};
const graph = wb.parseManifest(JSON.stringify({
  'index.html': { file: 'assets/main.js', isEntry: true, dynamicImports: ['src/a.ts'] },
  'src/a.ts': { file: 'assets/a.js' },
}));
const encoding = wb.parseServedEncoding('server { gzip off; }');
const sizeOf = (file) => wb.servedSize(encoding, file, Buffer.alloc(file === 'assets/a.js' ? 1500 : 1000)).bytes;
const report = wb.checkRoutes(graph, sizeOf, {
  baselines: [{ route: '/a', sources: ['src/a.ts'], coldKb: 2, beyondKb: 1 }],
});
process.stdout.write(report.problems.map((p) => p.split(':').slice(0, 2).join(':')).join('|'));`;
    const res = spawnSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(res.stderr).toBe('');
    expect(res.stdout).toBe(
      '/a: cold 2.50 kB is 0.50 kB over its 2 kB baseline|/a: beyond the shell 1.50 kB is 0.50 kB over its 1 kB baseline',
    );
  });
});

describe('the rules subpath runs under plain node', () => {
  // A registry that imports the shipped rule factories by file URL, the way an
  // installed `@noctcore/harness/rules` resolves for a repo's own registry.
  test('a registry built from the rule factories loads, runs and reds on a violation', () => {
    const rulesUrl = pathToFileURL(RULES).href;
    const dir = lintMetaFixture('');
    const lmDir = path.join(dir, '.noctcore', 'lint-meta');
    rmSync(path.join(lmDir, 'registry.js'));
    writeFileSync(
      path.join(lmDir, 'registry.mjs'),
      `import * as rules from ${JSON.stringify(rulesUrl)};
export const META_RULES = [
  rules.createLockfileRegistryResolutionsRule(),
  rules.createGithubActionsSecretNoInstallRule(),
];
export const IDS = rules.RULE_IDS;`,
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {commit: 5f8b2e1, repo: https://example.test/left-pad.git, type: git}\n",
      'utf8',
    );
    const res = runNode([
      'lint-meta',
      '--dir',
      dir,
      '--registry',
      '.noctcore/lint-meta/registry.mjs',
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('[ERROR] lockfile-registry-resolutions (pnpm-lock.yaml):');
    expect(res.stderr).toContain('resolves from a git repository');
  });
});

describe('async rules and the catalog run under plain node (#277, #278)', () => {
  // a consumer's shape: runAsync with a destructured ctx, and no run at all.
  const ASYNC_REGISTRY = `module.exports = { META_RULES: [
    { id: 'async-no-todo', category: 'config', description: 'no TODO, checked later', ciCritical: true,
      runAsync: async ({ root }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return require('node:fs').readFileSync(root + '/note.txt', 'utf8').includes('TODO')
          ? [{ file: 'note.txt', rule: 'async-no-todo', message: 'found a TODO' }] : [];
      } },
    { id: 'rejects', category: 'config', description: 'always rejects',
      runAsync: () => Promise.reject(new Error('nope')) },
  ] };`;

  test('an async-only rule reports and a rejecting one reds the build', () => {
    const dir = lintMetaFixture(ASYNC_REGISTRY);
    writeFileSync(path.join(dir, 'note.txt'), 'TODO: fix me', 'utf8');
    const res = runNode(['lint-meta', '--dir', dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('[ERROR] async-no-todo (note.txt): found a TODO');
    expect(res.stderr).toContain('[ERROR] rejects: rule rejected — nope');
  });

  test('catalog writes RULES.md beside the registry, and --check then passes', () => {
    const dir = lintMetaFixture(ASYNC_REGISTRY);
    expect(runNode(['catalog', '--dir', dir]).status).toBe(0);
    const catalog = readFileSync(path.join(dir, '.noctcore', 'lint-meta', 'RULES.md'), 'utf8');
    expect(catalog).toContain('from `.noctcore/lint-meta/registry.js`. 2 rules, 1 CI-critical.');
    expect(catalog).toContain('| `async-no-todo` | config   | **yes**     |');
    expect(runNode(['catalog', '--check', '--dir', dir]).status).toBe(0);
  });

  test('catalog --check reds a stale catalog and prints the diff', () => {
    const dir = lintMetaFixture(ASYNC_REGISTRY);
    expect(runNode(['catalog', '--dir', dir, '--out', 'docs/RULES.md']).status).toBe(0);
    writeFileSync(
      path.join(dir, '.noctcore', 'lint-meta', 'registry.js'),
      ASYNC_REGISTRY.replace('ciCritical: true,', ''),
      'utf8',
    );
    const res = runNode(['catalog', '--check', '--dir', dir, '--out', 'docs/RULES.md']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('is out of date');
    expect(res.stderr).toMatch(/^-\d+: \| `async-no-todo` \| config {3}\| \*\*yes\*\* /m);
    expect(res.stderr).toMatch(/^\+\d+: \| `async-no-todo` \| config {3}\| no /m);
  });
});

/**
 * `harness release-notes` under plain node with no network: the format check
 * and the render read only the repository.
 */
describe('the release-notes command runs under plain node, offline', () => {
  function releaseRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-rn-'));
    fixtures.push(dir);
    const put = (file: string, text: string): void => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text, 'utf8');
    };
    put('package.json', JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }));
    put('packages/a/package.json', JSON.stringify({ name: '@acme/a', version: '0.2.0' }));
    put(
      '.noctcore/release-notes.json',
      JSON.stringify({
        repo: 'acme/a',
        site: 'https://acme.dev/a',
        shape: 'independent',
        packages: ['@acme/a'],
      }),
    );
    put(
      'changelog/releases.json',
      JSON.stringify({
        runs: [
          {
            id: '2026-12-03',
            date: '2026-12-03',
            packages: [{ name: '@acme/a', version: '0.2.0' }],
            entries: [
              {
                kind: 'new',
                packages: ['@acme/a'],
                bump: 'minor',
                summary: 'Add b.',
                behaviourChange: null,
                actionNeeded: null,
                docs: null,
                body: '',
                pr: 4,
                issues: [],
                commit: null,
              },
            ],
          },
        ],
        summarised: null,
      }),
    );
    put('.changeset/ok.md', "---\n'@acme/a': patch\n---\n\nFix c.\n");
    return dir;
  }

  test('render prints the run release and check passes a good changeset', () => {
    const dir = releaseRepo();
    const render = runNode(['release-notes', 'render', '--dir', dir]);
    expect(render.status).toBe(0);
    expect(render.stdout).toContain('This run published `@acme/a` 0.2.0.');
    expect(render.stdout).toContain('- `@acme/a`: Add b. ([#4](https://github.com/acme/a/pull/4))');
    const check = runNode(['release-notes', 'check', '--dir', dir]);
    expect({ status: check.status, out: check.stdout.trim() }).toEqual({
      status: 0,
      out: 'changesets ok: 1 pending',
    });
  });

  test('check fails a changeset for a package the repository does not release', () => {
    const dir = releaseRepo();
    writeFileSync(
      path.join(dir, '.changeset', 'bad.md'),
      "---\n'@acme/b': patch\n---\n\nFix d.\n",
      'utf8',
    );
    const check = runNode(['release-notes', 'check', '--dir', dir]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(
      'names "@acme/b", which is not a package this repository releases',
    );
  });
});

/** `harness verdict` and `harness diff guard` under plain node: the usage and blocked exits. */
describe('the verdict and diff guard commands run under plain node', () => {
  function emptyRepo(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'nc-harness-vd-'));
    fixtures.push(dir);
    const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
    expect(init.status).toBe(0);
    return dir;
  }

  function runIn(dir: string, args: string[]): { status: number | null; out: string } {
    const res = spawnSync('node', [CLI, ...args], { cwd: dir, encoding: 'utf8' });
    return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  }

  test('diff guard with no --base is blocked, exit 2', () => {
    const res = runIn(emptyRepo(), ['diff', 'guard']);
    expect(res.status).toBe(2);
    expect(res.out).toContain('no base ref: pass --base <ref>');
  });

  test('diff budget with no --base and no manifest is blocked, exit 2', () => {
    const res = runIn(emptyRepo(), ['diff', 'budget']);
    expect(res.status).toBe(2);
    expect(res.out).toContain('no base ref: pass --base <ref>');
  });

  test('verdict check without --require is a usage error, exit 2', () => {
    const res = runIn(emptyRepo(), ['verdict', 'check']);
    expect(res.status).toBe(2);
    expect(res.out).toContain('verdict check needs --require');
  });

  test('verdict check with nothing recorded is blocked, exit 2', () => {
    const dir = emptyRepo();
    const res = runIn(dir, ['verdict', 'check', '--require', 'gate', '--dir', path.join(dir, 'v')]);
    expect(res.status).toBe(2);
    expect(res.out).toContain('no verdict recorded');
  });
});
