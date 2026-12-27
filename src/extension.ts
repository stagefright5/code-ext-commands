import * as vscode from 'vscode';
import { registerAllCommands } from './commands';
import { CommandRegistry } from './core/registry';
import { createExtensionServices } from './core/services';

let activeRegistry: CommandRegistry | undefined;

export function activate(extensionContext: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('SF5 Commands', { log: true });
  extensionContext.subscriptions.push(output);

  const services = createExtensionServices(output);
  const registry = registerAllCommands(new CommandRegistry());

  const registration = registry.activate(
    {
      extensionContext,
      output,
      services,
      registry,
    },
    {
      registerCommand: (id, callback) => vscode.commands.registerCommand(id, callback),
      onError: async (definition, error, ctx) => {
        const message = error instanceof Error ? error.message : String(error);
        const choice = await vscode.window.showErrorMessage(
          `${definition.title} failed: ${message}`,
          'Show Output',
        );
        if (choice === 'Show Output') {
          ctx.output.show(true);
        }
      },
    },
  );

  extensionContext.subscriptions.push(registration);
  activeRegistry = registry;
}

export function deactivate(): void {
  activeRegistry?.dispose();
  activeRegistry = undefined;
}
