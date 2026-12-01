#!/usr/bin/env node
// Prints an ADMIN_PASSWORD_HASH for AUTH_MODE=password:
//
//   npm run -s hash-password                     (prompts twice, without echo)
//   printf %s "$PASSWORD" | npm run -s hash-password   (reads stdin; one trailing newline is dropped)
//
// Format: scrypt$N$r$p$salt_b64$hash_b64. Keep in step with src/auth/password.ts.
import { randomBytes, scrypt } from 'node:crypto';
import process from 'node:process';

const N = 32768;
const r = 8;
const p = 1;

function hash(password) {
  const salt = randomBytes(16);
  return new Promise((resolve, reject) =>
    scrypt(password.normalize('NFC'), salt, 32, { N, r, p, maxmem: 128 * N * r + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(`scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`),
    ),
  );
}

/** Read one line from the TTY with echo off. */
function prompt(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const done = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stderr.write('\n');
      if (err) reject(err);
      else resolve(buf);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done();
        if (ch === '\u0003') return done(new Error('cancelled'));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function main() {
  let password;
  if (process.stdin.isTTY) {
    password = await prompt('Password: ');
    const again = await prompt('Repeat: ');
    if (password !== again) throw new Error('the passwords do not match');
  } else {
    password = await readStdin();
  }
  if (password.length < 12) throw new Error('use at least 12 characters');
  if (password.length > 1024) throw new Error('use at most 1024 characters');
  process.stdout.write(`${await hash(password)}\n`);
}

main().catch((err) => {
  process.stderr.write(`hash-password: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
