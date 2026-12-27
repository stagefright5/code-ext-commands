import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const rootDir = path.resolve(import.meta.dirname, '..');
const pkgPath = path.join(rootDir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

/**
 * In-memory esbuild bundle of src/commands/index.ts with `vscode` stubbed out,
 * so we can inspect the exact runtime command definitions without launching Electron.
 */
const stubVscodePlugin = {
  name: 'stub-vscode',
  setup(build) {
    build.onResolve({ filter: /^vscode$/ }, () => ({
      path: 'vscode',
      namespace: 'vscode-stub',
    }));
    build.onLoad({ filter: /.*/, namespace: 'vscode-stub' }, () => ({
      contents: `
        class ThemeIcon { constructor(id) { this.id = id; } }
        module.exports = {
          ThemeIcon,
          QuickPickItemKind: { Separator: -1, Default: 0 },
          ProgressLocation: { Notification: 15 },
          window: {},
          workspace: {},
          commands: {},
          extensions: {},
        };
      `,
      loader: 'js',
    }));
  },
};

const bundled = await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/commands/index.ts')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  plugins: [stubVscodePlugin],
});

const code = bundled.outputFiles[0].text;
const moduleObj = { exports: {} };
const localRequire = createRequire(import.meta.url);
const fn = new Function('require', 'module', 'exports', code);
fn(localRequire, moduleObj, moduleObj.exports);

const registered = moduleObj.exports.allCommands;
if (!Array.isArray(registered)) {
  console.error('Expected src/commands/index.ts to export `allCommands` array.');
  process.exit(1);
}

const manifestCommands = pkg.contributes?.commands ?? [];
const errors = [];

const regMap = new Map();
for (const cmd of registered) {
  if (regMap.has(cmd.id)) {
    errors.push(`Duplicate command ID in registry: "${cmd.id}"`);
  }
  regMap.set(cmd.id, cmd);
}

const manifestMap = new Map();
for (const entry of manifestCommands) {
  if (manifestMap.has(entry.command)) {
    errors.push(`Duplicate command ID in package.json: "${entry.command}"`);
  }
  manifestMap.set(entry.command, entry);
}

for (const [id, cmd] of regMap) {
  const manifestEntry = manifestMap.get(id);
  if (!manifestEntry) {
    errors.push(
      `Command "${id}" is registered in src/commands/ but missing from package.json contributes.commands.`,
    );
    continue;
  }
  if (manifestEntry.title !== cmd.title) {
    errors.push(
      `Title mismatch for "${id}": registry="${cmd.title}" vs package.json="${manifestEntry.title}".`,
    );
  }
  const expectedCategory = cmd.category ?? 'SF5 Commands';
  if ((manifestEntry.category ?? 'SF5 Commands') !== expectedCategory) {
    errors.push(
      `Category mismatch for "${id}": registry="${expectedCategory}" vs package.json="${manifestEntry.category}".`,
    );
  }
}

for (const [id] of manifestMap) {
  if (!regMap.has(id)) {
    errors.push(
      `Command "${id}" is declared in package.json contributes.commands but not registered in src/commands/.`,
    );
  }
}

if (errors.length > 0) {
  console.error('Manifest verification failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(
  `✓ Manifest verified: ${regMap.size} command(s) in sync (${Array.from(regMap.keys()).join(', ')})`,
);
