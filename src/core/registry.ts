import type { CommandContext, CommandDefinition } from './command';

export interface DisposableLike {
  dispose(): void;
}

export type CommandRegistrar = (
  commandId: string,
  callback: (...args: unknown[]) => unknown,
) => DisposableLike;

export type CommandErrorReporter = (
  definition: CommandDefinition,
  error: unknown,
  ctx: CommandContext,
) => void | Promise<void>;

export interface RegistryActivationOptions {
  /** Override VS Code's registerCommand (primarily for unit testing). */
  readonly registerCommand: CommandRegistrar;
  /** Optional hook to surface uncaught command errors to the user. */
  readonly onError?: CommandErrorReporter;
}

export class CommandRegistry implements DisposableLike {
  private readonly definitions = new Map<string, CommandDefinition>();
  private readonly disposables: DisposableLike[] = [];
  private activated = false;

  get size(): number {
    return this.definitions.size;
  }

  register<TArgs extends unknown[]>(definition: CommandDefinition<TArgs>): this {
    if (this.activated) {
      throw new Error(
        `Cannot register command "${definition.id}" after CommandRegistry has been activated.`,
      );
    }

    const id = definition.id.trim();
    if (!id) {
      throw new Error('Command definition must have a non-empty "id".');
    }

    if (!definition.title.trim()) {
      throw new Error(`Command "${id}" must have a non-empty "title".`);
    }

    if (this.definitions.has(id)) {
      throw new Error(`Duplicate command ID registered: "${id}".`);
    }

    this.definitions.set(id, definition as CommandDefinition);
    return this;
  }

  registerAll(definitions: readonly CommandDefinition[]): this {
    for (const def of definitions) {
      this.register(def);
    }
    return this;
  }

  has(id: string): boolean {
    return this.definitions.has(id);
  }

  get(id: string): CommandDefinition | undefined {
    return this.definitions.get(id);
  }

  list(): readonly CommandDefinition[] {
    return Array.from(this.definitions.values());
  }

  listByTag(tag: string): readonly CommandDefinition[] {
    const needle = tag.toLowerCase();
    return this.list().filter((def) =>
      def.tags?.some((candidate) => candidate.toLowerCase() === needle),
    );
  }

  activate(ctx: CommandContext, options: RegistryActivationOptions): DisposableLike {
    if (this.activated) {
      throw new Error('CommandRegistry has already been activated.');
    }

    this.activated = true;

    for (const def of this.definitions.values()) {
      const disposable = options.registerCommand(def.id, async (...args: unknown[]) => {
        const startedAt = Date.now();
        ctx.output.info(`[${def.id}] Executing "${def.title}"`);
        try {
          await def.execute(ctx, ...args);
          const elapsedMs = Date.now() - startedAt;
          ctx.output.info(`[${def.id}] Finished in ${elapsedMs}ms`);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.stack ?? error.message : String(error);
          ctx.output.error(`[${def.id}] Unhandled error: ${message}`);
          if (options.onError) {
            await options.onError(def, error, ctx);
          }
        }
      });

      this.disposables.push(disposable);
    }

    ctx.output.info(
      `[registry] Registered ${this.definitions.size} command(s): ${this.list()
        .map((d) => d.id)
        .join(', ')}`,
    );

    return {
      dispose: () => this.dispose(),
    };
  }

  dispose(): void {
    while (this.disposables.length > 0) {
      const disposable = this.disposables.pop();
      try {
        disposable?.dispose();
      } catch {
        // Ignore disposal errors during extension teardown
      }
    }

    for (const def of this.definitions.values()) {
      try {
        def.dispose?.();
      } catch {
        // Ignore disposal errors during extension teardown
      }
    }

    this.activated = false;
  }
}
