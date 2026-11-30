#!/usr/bin/env node
// memory-bench private gateway CLI. Off unless the config says enabled:true.
// Pairing codes are printed only to an interactive terminal, never to redirected output or log files.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { GatewayConfigError, startGateway } from './gateway.js';

const USAGE = `用法: node src/cli.js --config <gateway.config.json>
  启动后在终端按回车生成一次性配对码（旧码作废），输入 r 回车撤销所有会话，Ctrl+C 退出。
  配置示例见 gateway.config.example.json；真实配置、证书和私钥不要放进仓库。`;

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help || !values.config) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new GatewayConfigError('NOT_A_TTY', '只能在交互式终端运行（配对码不写入重定向输出或日志）');
  }
  const config = JSON.parse(readFileSync(values.config, 'utf8'));
  const gw = await startGateway(config);
  process.stdout.write(`私有网关：${gw.origin}/  （转发到 127.0.0.1:${config.upstreamPort ?? 4317}；回车=新配对码，r=撤销会话，Ctrl+C 退出）\n`);

  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (line.trim().toLowerCase() === 'r') {
      gw.revokeAll();
      process.stdout.write('已撤销所有会话和配对码。\n');
      return;
    }
    process.stdout.write(`配对码（单次有效，${config.pairingTtlMinutes ?? 5} 分钟内）：${gw.issuePairingCode()}\n`);
  });
  const stop = () => {
    rl.close();
    gw.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  const msg = err instanceof GatewayConfigError ? `${err.code}: ${err.message}` : String(err?.code ?? err?.message ?? err);
  process.stderr.write(`${msg}\n`);
  process.exitCode = 1;
});
