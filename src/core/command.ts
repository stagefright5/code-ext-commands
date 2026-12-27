import type * as vscode from 'vscode';
import type { Logger } from './logger';
import type { CommandRegistry } from './registry';
import type { ExtensionServices } from './services';

export const DEFAULT_COMMAND_CATEGORY = 'SF5 Commands';

export interface CommandContext {
  readonly extensionContext: vscode.ExtensionContext;
  readonly output: Logger;
  readonly services: ExtensionServices;
  readonly registry: CommandRegistry;
}

export interface CommandDefinition<TArgs extends unknown[] = unknown[]> {
  /** Unique VS Code command ID (must match package.json contributes.commands[].command). */
  readonly id: string;
  /** Command title (must match package.json contributes.commands[].title). */
  readonly title: string;
  /** Category in the Command Palette (defaults to "SF5 Commands"). */
  readonly category?: string;
  /** Concise description used for documentation and registry introspection. */
  readonly description: string;
  /** Searchable domain tags (e.g. ['git', 'multi-repo']). */
  readonly tags?: readonly string[];
  /** Command handler invoked when triggered from the palette, keybinding, or API. */
  execute(ctx: CommandContext, ...args: TArgs): Promise<void> | void;
  /** Optional cleanup hook called when the extension deactivates. */
  dispose?(): void;
}

/**
 * Type-safe factory for declaring a command definition.
 */
export function defineCommand<TArgs extends unknown[] = unknown[]>(
  definition: CommandDefinition<TArgs>,
): CommandDefinition<TArgs> {
  return Object.freeze({
    category: DEFAULT_COMMAND_CATEGORY,
    ...definition,
  });
}
