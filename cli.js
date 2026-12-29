#!/usr/bin/env node
'use strict';

const bili = require('./core/bili');

const USAGE = [
  '用法:',
  '  node cli.js env',
  '  node cli.js validate <链接或BV号>',
  '  node cli.js download <链接或BV号> [--all-pages] [--danmaku] [--subtitle] [--verbose]',
].join('\n');

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function emitError(code, message, exitCode = 2) {
  emit({ ok: false, error: { code, message } });
  process.exitCode = exitCode;
}

async function commandEnv() {
  const info = await bili.getEnvironmentInfo();
  emit({ ok: true, ...info });
}

function commandValidate(args) {
  if (args.length !== 1) {
    emitError('USAGE', 'validate 需要且只接受一个参数：链接或 BV 号');
    return;
  }
  const result = bili.validateInput(args[0]);
  emit(result);
  process.exitCode = result.ok ? 0 : 2;
}

async function commandDownload(args) {
  const options = { allPages: false, danmaku: false, subtitle: false };
  let verbose = false;
  const positional = [];

  for (const arg of args) {
    if (arg === '--all-pages') options.allPages = true;
    else if (arg === '--danmaku') options.danmaku = true;
    else if (arg === '--subtitle') options.subtitle = true;
    else if (arg === '--verbose') verbose = true;
    else if (arg.startsWith('-')) {
      emitError('UNKNOWN_OPTION', `未知选项：${arg}\n${USAGE}`);
      return;
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 1) {
    emitError('USAGE', `download 需要且只接受一个链接或 BV 号\n${USAGE}`);
    return;
  }

  const input = positional[0];
  const validation = bili.validateInput(input);
  if (!validation.ok) {
    emitError('INVALID_INPUT', validation.message);
    return;
  }

  const handle = bili.runDownloadTask(
    { input, ...options },
    verbose
      ? {
        onLog: ({ stream, line }) => {
          process.stderr.write(`[${stream}] ${line}\n`);
        },
      }
      : {},
  );

  let interruptCount = 0;
  const onSigint = () => {
    interruptCount += 1;
    if (interruptCount === 1) {
      if (verbose) process.stderr.write('[cancel] 已请求取消任务，正在结束进程树\n');
      handle.cancel();
    } else {
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);

  try {
    const result = await handle.promise;
    emit(result);
    process.exitCode = result.status === 'succeeded' ? 0 : (result.status === 'canceled' ? 130 : 1);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    emitError('USAGE', USAGE, command ? 0 : 2);
    return;
  }

  if (command === 'env') {
    if (args.length > 0) {
      emitError('USAGE', `env 不接受额外参数\n${USAGE}`);
      return;
    }
    await commandEnv();
    return;
  }
  if (command === 'validate') {
    commandValidate(args);
    return;
  }
  if (command === 'download') {
    await commandDownload(args);
    return;
  }
  emitError('UNKNOWN_COMMAND', `未知命令：${command}\n${USAGE}`);
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
  emitError('UNEXPECTED_ERROR', error && error.message ? error.message : String(error), 1);
});
