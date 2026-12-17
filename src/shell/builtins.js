import { coreBuiltins } from './builtins-core.js';
import { procBuiltins } from './builtins-proc.js';
import { netBuiltins } from './builtins-net.js';

/** Build a fresh name → command registry for a shell session. */
export function createBuiltins() {
  return { ...coreBuiltins, ...procBuiltins, ...netBuiltins };
}

export { coreBuiltins, procBuiltins, netBuiltins };
