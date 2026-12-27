import { execFile } from 'node:child_process';

export interface GitExecOptions {
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string>>;
}

export interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly aborted?: boolean;
}

export interface GitRunner {
  exec(
    cwd: string,
    args: readonly string[],
    options?: GitExecOptions,
  ): Promise<GitExecResult>;
}

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export class NodeGitRunner implements GitRunner {
  constructor(private readonly gitExecutable: string = 'git') {}

  exec(
    cwd: string,
    args: readonly string[],
    options?: GitExecOptions,
  ): Promise<GitExecResult> {
    return new Promise<GitExecResult>((resolve) => {
      if (options?.signal?.aborted) {
        resolve({ stdout: '', stderr: 'Operation cancelled', exitCode: 130, aborted: true });
        return;
      }

      execFile(
        this.gitExecutable,
        [...args],
        {
          cwd,
          maxBuffer: MAX_BUFFER_BYTES,
          signal: options?.signal,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            LC_ALL: 'C',
            ...options?.env,
          },
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout, stderr, exitCode: 0 });
            return;
          }

          const nodeErr = error as NodeJS.ErrnoException & {
            code?: number | string;
            killed?: boolean;
          };

          if (nodeErr.name === 'AbortError' || options?.signal?.aborted) {
            resolve({
              stdout: stdout ?? '',
              stderr: stderr || 'Operation cancelled',
              exitCode: 130,
              aborted: true,
            });
            return;
          }

          const exitCode = typeof nodeErr.code === 'number' ? nodeErr.code : 1;
          resolve({
            stdout: stdout ?? '',
            stderr: stderr || nodeErr.message,
            exitCode,
          });
        },
      );
    });
  }
}
