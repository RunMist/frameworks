import { describe, expect, test } from 'bun:test';
import {
  type BunPin,
  bunPinFilePaths,
  bunRuntimeWarnings,
  findBunPin,
  isBunVersionSetting,
  namedBunVersion,
  resolveBunRuntime
} from './bun-pin';

const repo = (files: Record<string, string>) => (path: string) => files[path];
const pkg = (value: unknown) => JSON.stringify(value);

const pin = (raw: string, source: BunPin['source'] = 'packageManager') => ({
  source,
  path: 'package.json',
  raw
});

describe('findBunPin', () => {
  test('packageManager wins over every other file', () => {
    const read = repo({
      'package.json': pkg({
        packageManager: 'bun@1.5.0',
        engines: { bun: '>=1.3.0' }
      }),
      '.bun-version': '1.4.4\n'
    });
    expect(findBunPin(read)).toEqual(pin('1.5.0'));
  });

  test('a packageManager for another tool is not a Bun pin', () => {
    const read = repo({
      'package.json': pkg({ packageManager: 'pnpm@10.0.0' }),
      '.tool-versions': 'nodejs 24.1.0\nbun 1.4.4 # runtime\n'
    });
    expect(findBunPin(read)).toEqual({
      source: '.tool-versions',
      path: '.tool-versions',
      raw: '1.4.4'
    });
  });

  test('reads mise.toml, then engines.bun last', () => {
    expect(
      findBunPin(repo({ 'mise.toml': '[tools]\nnode = "24"\nbun = "1.4"\n' }))
    ).toEqual({ source: 'mise.toml', path: 'mise.toml', raw: '1.4' });
    expect(
      findBunPin(repo({ 'package.json': pkg({ engines: { bun: '^1.4.0' } }) }))
    ).toEqual(pin('^1.4.0', 'engines.bun'));
  });

  test("a monorepo app uses its own pin, else the root's", () => {
    const read = repo({
      'package.json': pkg({ packageManager: 'bun@1.4.4' }),
      'apps/web/package.json': pkg({ packageManager: 'bun@1.5.0' }),
      'apps/api/package.json': pkg({ name: 'api' })
    });
    expect(findBunPin(read, 'apps/web')?.raw).toBe('1.5.0');
    expect(findBunPin(read, 'apps/api')?.path).toBe('package.json');
  });

  test('no pin, and a package.json that is not JSON', () => {
    expect(findBunPin(repo({}))).toBeNull();
    expect(findBunPin(repo({ 'package.json': '{nope' }))).toBeNull();
  });
});

test('bunPinFilePaths lists the version files only', () => {
  expect(
    bunPinFilePaths(['.bun-version', 'a/mise.toml', 'package.json', '.nvmrc'])
  ).toEqual(['.bun-version', 'a/mise.toml']);
});

test('namedBunVersion gives digits and dots, or nothing', () => {
  expect(namedBunVersion('v1.5.0')).toBe('1.5.0');
  expect(namedBunVersion('1.5.0+sha512.abc')).toBe('1.5.0');
  expect(namedBunVersion('1.4.x')).toBe('1.4');
  expect(namedBunVersion('1')).toBe('1');
  for (const raw of [
    'latest',
    '>=1.3.0',
    'canary',
    '',
    '1.5.0 || 1.4.5',
    'path:/tmp/x',
    '1.5.0; rm -rf /',
    '1.5.0\n--help'
  ])
    expect(namedBunVersion(raw)).toBeNull();
});

test('isBunVersionSetting', () => {
  for (const ok of ['auto', 'latest', '1.3', '1.5.0'])
    expect(isBunVersionSetting(ok)).toBe(true);
  for (const bad of ['', '22.x', 'v1.5.0', '^1.4.0', 'canary'])
    expect(isBunVersionSetting(bad)).toBe(false);
});

describe('resolveBunRuntime', () => {
  test('the setting wins over the repo', () => {
    expect(
      resolveBunRuntime({
        setting: '1.4.4',
        pin: pin('1.5.0'),
        projectVersion: '1.4.5'
      })
    ).toMatchObject({ version: '1.4.4', source: 'setting' });
    expect(
      resolveBunRuntime({ setting: 'latest', pin: pin('1.5.0') })
    ).toMatchObject({ version: 'latest', source: 'setting' });
  });

  test("Auto uses the repo's exact version over the running one", () => {
    for (const setting of ['auto', '', null, undefined])
      expect(
        resolveBunRuntime({
          setting,
          pin: pin('1.5.0'),
          projectVersion: '1.4.5'
        })
      ).toMatchObject({ version: '1.5.0', source: 'packageManager' });
  });

  test('no pin: the project keeps the version it runs', () => {
    expect(
      resolveBunRuntime({ setting: 'auto', pin: null, projectVersion: '1.4.5' })
    ).toMatchObject({ version: '1.4.5', source: 'project' });
  });

  test('no pin on a first deploy: the newest release', () => {
    expect(resolveBunRuntime({ setting: 'auto', pin: null })).toMatchObject({
      version: 'latest',
      source: 'default'
    });
  });

  test('a range keeps the running version while it allows it', () => {
    const range = pin('>=1.3.0', 'engines.bun');
    expect(
      resolveBunRuntime({ setting: null, pin: range, projectVersion: '1.4.5' })
    ).toMatchObject({ version: '1.4.5', source: 'project' });
    expect(
      resolveBunRuntime({
        setting: null,
        pin: pin('~1.5.0', 'engines.bun'),
        projectVersion: '1.4.5'
      })
    ).toMatchObject({ version: '1.5', source: 'engines.bun' });
    expect(
      resolveBunRuntime({ setting: null, pin: pin('^1.4.0', 'engines.bun') })
    ).toMatchObject({ version: '1', source: 'engines.bun' });
  });

  test('a pin nobody can read falls back and says so', () => {
    const resolved = resolveBunRuntime({
      setting: null,
      pin: pin('canary'),
      projectVersion: '1.4.5'
    });
    expect(resolved).toMatchObject({
      version: '1.4.5',
      source: 'project',
      pinUnresolved: true
    });
    expect(bunRuntimeWarnings(resolved)[0]).toContain('Could not read');
  });
});

describe('bunRuntimeWarnings', () => {
  const warn = (setting: string, raw: string) =>
    bunRuntimeWarnings(resolveBunRuntime({ setting, pin: pin(raw) }));

  test('a setting that contradicts the repo', () => {
    expect(warn('1.4.4', '1.5.0')[0]).toContain(
      'overrides packageManager "1.5.0" in package.json'
    );
    expect(warn('1.4.4', '>=1.5.0')).toHaveLength(1);
  });

  test('nothing when they agree, or on Auto', () => {
    expect(warn('1.5', '1.5.0')).toEqual([]);
    expect(warn('1.5.0', '^1.4.0')).toEqual([]);
    expect(warn('auto', '1.5.0')).toEqual([]);
  });
});
