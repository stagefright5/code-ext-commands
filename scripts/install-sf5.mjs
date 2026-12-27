import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const vsixPath = path.join(rootDir, 'code-ext-commands.vsix');

function resolveSf5Cli() {
  if (process.env.SF5_CODE_BIN) {
    return process.env.SF5_CODE_BIN;
  }
  const macAppCli = '/Applications/Code - SF5.app/Contents/Resources/app/bin/code';
  if (fs.existsSync(macAppCli)) {
    return macAppCli;
  }
  return 'code';
}

console.log('1. Packaging VSIX...');
execFileSync('pnpm', ['run', 'package'], { cwd: rootDir, stdio: 'inherit' });

const cli = resolveSf5Cli();
console.log(`2. Installing ${path.basename(vsixPath)} into Code - SF5 via "${cli}"...`);
execFileSync(cli, ['--install-extension', vsixPath, '--force'], {
  cwd: rootDir,
  stdio: 'inherit',
});

console.log('3. Installed extensions in Code - SF5:');
const list = execFileSync(cli, ['--list-extensions', '--show-versions'], {
  cwd: rootDir,
  encoding: 'utf8',
});
console.log(list.trim());
