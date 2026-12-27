import { describe, expect, it, vi } from 'vitest';
import {
  CommandRegistry,
  defineCommand,
  type CommandContext,
  type Logger,
} from '../src/core';

function createMockLogger(): Logger & {
  logs: Array<{ level: string; message: string }>;
} {
  const logs: Array<{ level: string; message: string }> = [];
  return {
    logs,
    debug: (message) => logs.push({ level: 'debug', message }),
    info: (message) => logs.push({ level: 'info', message }),
    warn: (message) => logs.push({ level: 'warn', message }),
    error: (error) =>
      logs.push({
        level: 'error',
        message: error instanceof Error ? error.message : error,
      }),
    show: vi.fn(),
  };
}

function createMockContext(registry: CommandRegistry, output = createMockLogger()): CommandContext {
  return {
    extensionContext: {} as CommandContext['extensionContext'],
    output,
    services: {} as CommandContext['services'],
    registry,
  };
}

describe('CommandRegistry', () => {
  it('registers, lists, and filters commands by tag', () => {
    const registry = new CommandRegistry();
    const cmdA = defineCommand({
      id: 'sf5Commands.test.a',
      title: 'Test A',
      description: 'First test command',
      tags: ['git', 'multi-repo'],
      execute: () => undefined,
    });
    const cmdB = defineCommand({
      id: 'sf5Commands.test.b',
      title: 'Test B',
      description: 'Second test command',
      tags: ['workspace'],
      execute: () => undefined,
    });

    registry.registerAll([cmdA, cmdB]);

    expect(registry.size).toBe(2);
    expect(registry.has('sf5Commands.test.a')).toBe(true);
    expect(registry.get('sf5Commands.test.b')).toBe(cmdB);
    expect(registry.list()).toHaveLength(2);
    expect(registry.listByTag('GIT')).toEqual([cmdA]);
    expect(registry.listByTag('workspace')).toEqual([cmdB]);
  });

  it('rejects duplicate IDs, empty IDs, empty titles, and post-activation registration', () => {
    const registry = new CommandRegistry();
    const valid = defineCommand({
      id: 'sf5Commands.test.dup',
      title: 'Dup',
      description: 'Dup test',
      execute: () => undefined,
    });

    registry.register(valid);

    expect(() => registry.register(valid)).toThrow(/Duplicate command ID/);
    expect(() =>
      registry.register(
        defineCommand({
          id: '   ',
          title: 'Empty ID',
          description: 'Bad',
          execute: () => undefined,
        }),
      ),
    ).toThrow(/non-empty "id"/);

    expect(() =>
      registry.register(
        defineCommand({
          id: 'sf5Commands.test.notitle',
          title: '   ',
          description: 'Bad',
          execute: () => undefined,
        }),
      ),
    ).toThrow(/non-empty "title"/);

    const ctx = createMockContext(registry);
    registry.activate(ctx, {
      registerCommand: () => ({ dispose: () => undefined }),
    });

    expect(() =>
      registry.register(
        defineCommand({
          id: 'sf5Commands.test.late',
          title: 'Late',
          description: 'Late registration',
          execute: () => undefined,
        }),
      ),
    ).toThrow(/after CommandRegistry has been activated/);
  });

  it('invokes handlers with context + args, catches errors, and disposes cleanly', async () => {
    const registry = new CommandRegistry();
    const logger = createMockLogger();
    const disposeHook = vi.fn();
    const executedArgs: unknown[] = [];

    registry.register(
      defineCommand<[string]>({
        id: 'sf5Commands.test.ok',
        title: 'OK Command',
        description: 'Succeeds',
        execute: (_ctx, arg) => {
          executedArgs.push(arg);
        },
        dispose: disposeHook,
      }),
    );

    registry.register(
      defineCommand({
        id: 'sf5Commands.test.fail',
        title: 'Fail Command',
        description: 'Throws',
        execute: async () => {
          throw new Error('boom');
        },
      }),
    );

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const disposableSpies = [vi.fn(), vi.fn()];
    let idx = 0;

    const onError = vi.fn();
    const ctx = createMockContext(registry, logger);
    const registration = registry.activate(ctx, {
      registerCommand: (id, cb) => {
        handlers.set(id, cb);
        const dispose = disposableSpies[idx++]!;
        return { dispose };
      },
      onError,
    });

    await handlers.get('sf5Commands.test.ok')?.('hello');
    expect(executedArgs).toEqual(['hello']);

    await handlers.get('sf5Commands.test.fail')?.();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(logger.logs.some((l) => l.level === 'error' && l.message.includes('boom'))).toBe(true);

    registration.dispose();
    expect(disposableSpies[0]).toHaveBeenCalledTimes(1);
    expect(disposableSpies[1]).toHaveBeenCalledTimes(1);
    expect(disposeHook).toHaveBeenCalledTimes(1);
  });
});
