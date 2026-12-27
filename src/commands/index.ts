import type { CommandDefinition } from '../core/command';
import type { CommandRegistry } from '../core/registry';
import { gitCommands } from './git';

/**
 * Add new command module arrays here as new domains are added
 * (e.g. workspaceCommands, terminalCommands, editorCommands).
 */
export const commandModules: readonly (readonly CommandDefinition[])[] = [
  gitCommands,
];

export const allCommands: readonly CommandDefinition[] = commandModules.flat();

export function registerAllCommands(registry: CommandRegistry): CommandRegistry {
  return registry.registerAll(allCommands);
}
