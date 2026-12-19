/**
 * Bun version pins in a repo, and resolving the version a build uses.
 *
 * Like node-pin.ts, one rule set for the dashboard and for the build itself.
 * Bun has no LTS lines and can break in a minor release, so a project keeps
 * the exact version it runs until its repo or its settings ask for another.
 */

import {
  firstLine,
  fromMiseToml,
  fromToolVersions,
  isReadableRange,
  joinPath,
  pinSearchDirs,
  type ReadRepoFile,
  rangeAllowsVersion
} from './node-pin';

export type BunPinSource =
  | 'packageManager'
  | '.bun-version'
  | '.tool-versions'
  | 'mise.toml'
  | '.mise.toml'
  | 'engines.bun';

export type BunPin = {
  source: BunPinSource;
  /** Repo-relative path of the file the pin came from. */
  path: string;
  /** The version as written ("1.5.0", ">=1.3.0"), without `bun@`. */
  raw: string;
};

/** Project setting: the repo's pin, else the version the project runs. */
export const BUN_VERSION_AUTO = 'auto';
/** Project setting: the newest release at each deploy. */
export const BUN_VERSION_LATEST = 'latest';

const BUN_TOOLS = ['bun'];

const VERSION_FILES: Array<[BunPinSource, (content: string) => string | null]> =
  [
    ['.bun-version', firstLine],
    ['.tool-versions', content => fromToolVersions(content, BUN_TOOLS)],
    ['mise.toml', content => fromMiseToml(content, BUN_TOOLS)],
    ['.mise.toml', content => fromMiseToml(content, BUN_TOOLS)]
  ];

const fromPackageJson = (content: string) => {
  try {
    const pkg = JSON.parse(content) as {
      packageManager?: unknown;
      engines?: { bun?: unknown };
    };
    const manager =
      typeof pkg.packageManager === 'string'
        ? pkg.packageManager.trim().match(/^bun@(.+)$/)?.[1]
        : undefined;
    return {
      packageManager: manager ?? null,
      engines: typeof pkg.engines?.bun === 'string' ? pkg.engines.bun : null
    };
  } catch {
    return { packageManager: null, engines: null };
  }
};

/**
 * Finds the repo's Bun pin for an app. Precedence (first match wins, each
 * kind searched from the app dir up to the repo root): `packageManager` in
 * package.json, then `.bun-version`, `.tool-versions`, `mise.toml` and
 * `.mise.toml`, then `engines.bun`.
 */
export const findBunPin = (
  read: ReadRepoFile,
  appPath = '.'
): BunPin | null => {
  const dirs = pinSearchDirs(appPath);
  const inPackageJson = (
    key: 'packageManager' | 'engines',
    source: BunPinSource
  ): BunPin | null => {
    for (const dir of dirs) {
      const path = joinPath(dir, 'package.json');
      const content = read(path);
      const raw = content === undefined ? null : fromPackageJson(content)[key];
      if (raw) return { source, path, raw };
    }
    return null;
  };

  const manager = inPackageJson('packageManager', 'packageManager');
  if (manager) return manager;
  for (const dir of dirs) {
    for (const [source, parse] of VERSION_FILES) {
      const path = joinPath(dir, source);
      const content = read(path);
      const raw = content === undefined ? null : parse(content);
      if (raw) return { source, path, raw };
    }
  }
  return inPackageJson('engines', 'engines.bun');
};

const PIN_FILE_NAMES = new Set<string>(VERSION_FILES.map(([name]) => name));

/** The tree paths a caller must fetch for pin detection (besides package.json). */
export const bunPinFilePaths = (filePaths: string[]) =>
  filePaths.filter(path => PIN_FILE_NAMES.has(path.split('/').pop() ?? ''));

/**
 * A version that names one release or one line: "1.5.0", "v1.5", "1.4.x".
 * Null for a range, an alias or anything else. The result reaches an
 * installer's command line, so it holds digits and dots only.
 */
export const namedBunVersion = (raw: string): string | null => {
  const match = raw
    .trim()
    .match(
      /^v?(\d{1,4})(?:\.(\d{1,4}|x|\*))?(?:\.(\d{1,4}|x|\*))?(?:\+\S*)?$/i
    );
  if (!match) return null;
  const parts: string[] = [];
  for (const part of match.slice(1, 4)) {
    if (part === undefined || !/^\d+$/.test(part)) break;
    parts.push(part);
  }
  return parts.join('.');
};

/** Whether a version names exactly one release. */
export const isExactBunVersion = (version: string) =>
  /^\d+\.\d+\.\d+$/.test(version);

/** Whether a project's Bun setting is one a build can use. */
export const isBunVersionSetting = (setting: string) =>
  setting === BUN_VERSION_AUTO ||
  setting === BUN_VERSION_LATEST ||
  namedBunVersion(setting) === setting;

export type BunRuntimeSource = 'setting' | 'project' | 'default' | BunPinSource;

export type ResolvedBunRuntime = {
  /** What the build installs: "1.5.0", a line ("1.4") or "latest". */
  version: string;
  source: BunRuntimeSource;
  /** The repo pin, whether it was used, overridden or unreadable. */
  pin: BunPin | null;
  /** Auto found a pin it couldn't read and fell back. */
  pinUnresolved: boolean;
};

/**
 * The Bun a build uses: an explicit setting, else the repo's pin, else the
 * version the project runs now, else the newest release (a first deploy).
 * A range such as `>=1.3.0` says what works, not what to run: the project
 * keeps its version while the range allows it.
 */
export const resolveBunRuntime = (input: {
  setting: string | null | undefined;
  pin: BunPin | null;
  /** The version of the project's last successful deploy. */
  projectVersion?: string | null;
}): ResolvedBunRuntime => {
  const { pin } = input;
  const setting = input.setting?.trim() || BUN_VERSION_AUTO;
  if (setting !== BUN_VERSION_AUTO) {
    const version =
      setting === BUN_VERSION_LATEST ? setting : namedBunVersion(setting);
    if (version)
      return { version, source: 'setting', pin, pinUnresolved: false };
  }

  const running =
    input.projectVersion && isExactBunVersion(input.projectVersion)
      ? input.projectVersion
      : null;
  const fallback = running
    ? ({ version: running, source: 'project' } as const)
    : ({ version: BUN_VERSION_LATEST, source: 'default' } as const);
  if (!pin) return { ...fallback, pin, pinUnresolved: false };

  const named = namedBunVersion(pin.raw);
  if (named)
    return { version: named, source: pin.source, pin, pinUnresolved: false };
  if (pin.raw.trim().toLowerCase() === BUN_VERSION_LATEST)
    return {
      version: BUN_VERSION_LATEST,
      source: pin.source,
      pin,
      pinUnresolved: false
    };
  if (!isReadableRange(pin.raw))
    return { ...fallback, pin, pinUnresolved: true };
  if (running && rangeAllowsVersion(pin.raw, running))
    return { version: running, source: 'project', pin, pinUnresolved: false };
  return {
    version: newestLineOf(pin.raw),
    source: pin.source,
    pin,
    pinUnresolved: false
  };
};

// The line whose newest release a range means: `^1.4.0` is 1, `~1.4.0` is
// 1.4. Anything else is the newest release; bunRuntimeWarnings says when the
// range does not allow what ran.
const newestLineOf = (range: string) => {
  const caret = range.trim().match(/^\^\s*v?([1-9]\d*)(\.\d+){0,2}$/);
  if (caret?.[1]) return caret[1];
  const tilde = range.trim().match(/^~\s*v?(\d+\.\d+)(\.\d+)?$/);
  return tilde?.[1] ?? BUN_VERSION_LATEST;
};

const pinLabel = (pin: BunPin) => `${pin.source} "${pin.raw}" in ${pin.path}`;

/** Deploy-log and dashboard warnings for a resolved Bun runtime. */
export const bunRuntimeWarnings = (resolved: ResolvedBunRuntime): string[] => {
  const { pin, source, version } = resolved;
  if (!pin) return [];
  if (resolved.pinUnresolved)
    return [
      `Could not read ${pinLabel(pin)}; this deploy uses Bun ${version}. Write an exact version, such as 1.5.0.`
    ];
  if (source !== 'setting' || version === BUN_VERSION_LATEST) return [];
  const named = namedBunVersion(pin.raw);
  const agrees = named
    ? version === named ||
      version.startsWith(`${named}.`) ||
      named.startsWith(`${version}.`)
    : !isExactBunVersion(version) || rangeAllowsVersion(pin.raw, version);
  return agrees
    ? []
    : [
        `The project's Bun setting (${version}) overrides ${pinLabel(pin)}. Set it to Auto to follow the repo.`
      ];
};
