// Bundle the browser wallet crypto for the Chrome extension and Android wallet.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const entropyBrowser = join(root, 'src', 'webwallet', 'entropy-browser.ts');
const outfile = join(root, 'extension', 'wallet-crypto.js');

await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'src', 'webwallet', 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile,
  legalComments: 'none',
  logLevel: 'info',
  plugins: [
    {
      name: 'browser-entropy',
      setup(buildApi) {
        buildApi.onResolve({ filter: /(^|\/)entropy\.ts$/ }, (args) => {
          if (args.path.includes('entropy-browser')) return undefined;
          return { path: entropyBrowser };
        });
      },
    },
  ],
});

const androidWww = join(root, 'android', 'app', 'src', 'main', 'assets', 'www');
mkdirSync(androidWww, { recursive: true });
for (const name of ['wallet-crypto.js', 'engine.js', 'popup.html', 'popup.js', 'popup.css', 'icon.png', 'android-host.js', 'host.html']) {
  copyFileSync(join(root, 'extension', name), join(androidWww, name));
}
