// Node versions are dynamic: see node-releases.ts (release lines + status)
// and node-pin.ts (repo pins, resolving the version a build uses). Bun's
// rules are in bun-pin.ts.

import { BUN_VERSION_AUTO } from './bun-pin';

export const DEFAULT_BUN_VERSION = BUN_VERSION_AUTO;
