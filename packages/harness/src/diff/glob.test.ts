import { describe, expect, test } from 'bun:test';

import { compileGlob, compileGlobs } from './glob.js';

describe('compileGlob', () => {
  test('** matches at any depth, including none', () => {
    const match = compileGlob('**/routeTree.gen.ts');
    expect(match('routeTree.gen.ts')).toBe(true);
    expect(match('apps/web/src/routeTree.gen.ts')).toBe(true);
    expect(match('apps/web/src/routeTree.gen.tsx')).toBe(false);
    expect(match('apps/web/notroutetree.gen.ts')).toBe(false);
  });

  test('a trailing ** matches everything below the folder, not the folder name alone', () => {
    const match = compileGlob('apps/api/src/@generated/**');
    expect(match('apps/api/src/@generated/a/b.ts')).toBe(true);
    expect(match('apps/api/src/@generated')).toBe(false);
    expect(match('apps/api/src/other/a.ts')).toBe(false);
  });

  test('a bare name is anchored at the repo root', () => {
    const match = compileGlob('pnpm-lock.yaml');
    expect(match('pnpm-lock.yaml')).toBe(true);
    expect(match('sub/pnpm-lock.yaml')).toBe(false);
  });

  test('* stays inside a segment and matches dotfiles; ? is one character; braces alternate', () => {
    expect(compileGlob('src/*.ts')('src/a.ts')).toBe(true);
    expect(compileGlob('src/*.ts')('src/deep/a.ts')).toBe(false);
    expect(compileGlob('src/*')('src/.hidden')).toBe(true);
    expect(compileGlob('a?.ts')('ab.ts')).toBe(true);
    expect(compileGlob('a?.ts')('abc.ts')).toBe(false);
    expect(compileGlob('x/*.{json,yaml}')('x/a.yaml')).toBe(true);
    expect(compileGlob('x/*.{json,yaml}')('x/a.toml')).toBe(false);
  });

  test('regex metacharacters in a pattern are literal', () => {
    expect(compileGlob('a+b(1).ts')('a+b(1).ts')).toBe(true);
    expect(compileGlob('a.ts')('aXts')).toBe(false);
  });

  test('rejects an empty pattern and an unclosed brace; compileGlobs is any-of', () => {
    expect(() => compileGlob('')).toThrow('empty');
    expect(() => compileGlob('x/{a,b')).toThrow('unclosed');
    expect(compileGlobs(['a.ts', 'b/**'])('b/c')).toBe(true);
    expect(compileGlobs([])('a.ts')).toBe(false);
  });
});
