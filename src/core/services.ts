import type { Logger } from './logger';
import { GitService } from '../services/git/gitApi';

/**
 * Shared service container injected into every registered command via CommandContext.
 * Add new domain services here as the extension grows.
 */
export interface ExtensionServices {
  readonly git: GitService;
}

export function createExtensionServices(logger: Logger): ExtensionServices {
  return {
    git: new GitService(logger),
  };
}
