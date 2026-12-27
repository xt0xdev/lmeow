// Bundle the browser wallet crypto. entropy.ts uses node:crypto, so the
// browser build swaps in the Web Crypto source.
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const entropyBrowser = join(root, 'src', 'webwallet', 'entropy-browser.ts');

await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'src', 'webwallet', 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile: join(root, 'src', 'launchpad', 'wallet-crypto.js'),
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
