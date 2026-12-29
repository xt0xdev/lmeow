const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = __dirname;
const data = join(root, 'data', 'testnet');
const faucet = JSON.parse(readFileSync(join(data, 'faucet.json'), 'utf8'));
const nodeBin = process.execPath;

const common = {
  cwd: root,
  interpreter: nodeBin,
  instances: 1,
  exec_mode: 'fork',
  watch: false,
  autorestart: true,
  max_restarts: 20,
  min_uptime: '5s',
  kill_timeout: 10000,
  env: {
    NODE_ENV: 'production',
  },
};

module.exports = {
  apps: [
    {
      ...common,
      name: 'lmeow-node',
      script: 'src/node/main.ts',
      args: `--network regtest --data ${join(data, 'node')} --rpc-port 29332 --rpc-host 127.0.0.1 --p2p-port 29333 --no-p2p`,
      error_file: join(data, 'logs', 'pm2-node-error.log'),
      out_file: join(data, 'logs', 'pm2-node-out.log'),
    },
    {
      ...common,
      name: 'lmeow-miner',
      script: 'src/miner/main.ts',
      args: `--network regtest --node http://127.0.0.1:29332 --address ${faucet.address} --threads 1 --pace 60`,
      error_file: join(data, 'logs', 'pm2-miner-error.log'),
      out_file: join(data, 'logs', 'pm2-miner-out.log'),
    },
    {
      ...common,
      name: 'lmeow-launchpad',
      script: 'src/launchpad/main.ts',
      args: `--network regtest --node http://127.0.0.1:29332 --host 127.0.0.1 --port 8080 --faucet-file ${join(data, 'faucet.json')}`,
      error_file: join(data, 'logs', 'pm2-launchpad-error.log'),
      out_file: join(data, 'logs', 'pm2-launchpad-out.log'),
    },
    {
      ...common,
      name: 'lmeow-oracle',
      script: 'src/oracle/main.ts',
      args: `--network regtest --node http://127.0.0.1:29332 --faucet-file ${join(data, 'faucet.json')} --solana-env /home/xtdev/Legendary/.env`,
      error_file: join(data, 'logs', 'pm2-oracle-error.log'),
      out_file: join(data, 'logs', 'pm2-oracle-out.log'),
    },
  ],
};
