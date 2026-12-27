import type { CommandDefinition } from '../../core/command';
import { pullAllReposCommand, pullRebaseAllReposCommand } from './pullAllRepos';

export { pullAllReposCommand, pullRebaseAllReposCommand };

export const gitCommands: readonly CommandDefinition[] = [
  pullAllReposCommand,
  pullRebaseAllReposCommand,
];
