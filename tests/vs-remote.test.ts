// runner/scripts/vs-remote.sh, the helper job sessions use to work against a media host. The
// "remote" here is a second local folder: a stand-in ssh runs the command locally after swapping
// the job path for that folder's path, so the real rsync filters and the shell quoting are exercised.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../runner/scripts/vs-remote.sh');

let root: string;
let job: string; // the session's copy
let remoteJob: string; // the media host's copy
let env: NodeJS.ProcessEnv;

const FAKE_SSH = `#!/bin/bash
# Skips ssh options, records the call, then runs the command here with the job path swapped.
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
host="$1"; shift
echo "$host" >> "$FAKE_LOG"
cmd="$*"
exec bash -c "\${cmd//"$FAKE_FROM"/$FAKE_TO}" # (bash 3.2 keeps quotes in the replacement)
`;

function write(file: string, content = 'x') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function vs(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const sshCalls = () => (existsSync(env.FAKE_LOG!) ? readFileSync(env.FAKE_LOG!, 'utf8').trim().split('\n') : []);

function filesUnder(dir: string): string[] {
  const r = spawnSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' });
  return r.stdout.trim().split('\n').filter(Boolean).map((f) => f.slice(2)).sort();
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vs-remote-'))); // /var is a symlink to /private/var on macOS
  // Spaces on purpose: the real runner path has one.
  job = path.join(root, 'session side', 'jobs', 'job 1');
  remoteJob = path.join(root, 'media host', 'jobs', 'job 1');
  mkdirSync(job, { recursive: true });
  mkdirSync(remoteJob, { recursive: true });
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'fake-ssh'), FAKE_SSH);
  chmodSync(path.join(bin, 'fake-ssh'), 0o755);
  const home = path.join(root, 'home');
  write(path.join(home, '.config', 'video-studio', 'runner.env'), 'FROM_RUNNER_ENV=yes\n');
  env = {
    PATH: process.env.PATH,
    HOME: home,
    VS_SSH: path.join(bin, 'fake-ssh'),
    FAKE_FROM: job,
    FAKE_TO: remoteJob,
    FAKE_LOG: path.join(root, 'ssh.log'),
  };
});

describe('vs-remote, single-machine mode', () => {
  it('runs the command here in JOB_DIR with output, env words and exit code intact, and never calls ssh', () => {
    const r = vs(['run', job, '--', 'GREETING=hi there', 'bash', '-c', 'echo "$GREETING from $(pwd)"; echo oops >&2; exit 4']);
    expect(r.code).toBe(4);
    expect(r.stdout).toBe(`hi there from ${job}\n`);
    expect(r.stderr).toBe('oops\n');
    write(path.join(job, 'status.json'), '{}');
    for (const c of ['pull', 'push', 'status', 'done', 'clean']) expect(vs([c, job]).code).toBe(0);
    expect(existsSync(job)).toBe(true); // clean never deletes the only copy
    expect(sshCalls()).toEqual([]);
  });

  it('treats MEDIA_HOST "local" like no media host', () => {
    expect(vs(['run', job, '--', 'pwd'], { VS_MEDIA_HOST: 'local' }).stdout).toBe(`${job}\n`);
    expect(sshCalls()).toEqual([]);
  });
});

describe('vs-remote, with a media host', () => {
  const host = { VS_MEDIA_HOST: 'media-mac' };

  it('pulls only light files: no video/audio in any case, nothing over 25 MB, no node_modules, .cache or .v*-frames', () => {
    for (const f of [
      'BRIEF.md', 'moments.json', 'transcript.txt', 'shorts/contact-v1.jpg', 'work/composition/index.html', 'slides/01.png',
      '.hyperframes/frame-packets/01.md',
      'source/webinar.mp4', 'renders/video-v1.MP4', 'clip.mov', 'a.m4v', 'b.webm', 'c.mkv', 'd.avi', 'audio/01.wav',
      'audio/music.mp3', 'e.m4a', 'f.aac', 'g.flac', 'h.Ogg',
      'node_modules/pkg/index.js', '.cache/x.json', '.v2-frames/0001.png', 'sub/.v10-frames/0001.png',
    ]) write(path.join(remoteJob, f));
    write(path.join(remoteJob, 'huge.png'));
    truncateSync(path.join(remoteJob, 'huge.png'), 26 * 1024 * 1024);
    write(path.join(remoteJob, 'fine.png'));
    truncateSync(path.join(remoteJob, 'fine.png'), 24 * 1024 * 1024);

    const r = vs(['pull', job], host);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('');
    expect(filesUnder(job)).toEqual(
      [
        '.hyperframes/frame-packets/01.md', '.vs-media-host', 'BRIEF.md', 'fine.png', 'moments.json', 'shorts/contact-v1.jpg',
        'slides/01.png', 'transcript.txt', 'work/composition/index.html',
      ].sort(),
    );
    expect(sshCalls()[0]).toBe('media-mac');
  });

  it('never overwrites a newer file on the receiving side, and never deletes there', () => {
    write(path.join(job, 'SCRIPT.md'), 'edited here');
    write(path.join(remoteJob, 'SCRIPT.md'), 'old there');
    utimesSync(path.join(remoteJob, 'SCRIPT.md'), new Date('2020-01-01'), new Date('2020-01-01'));
    write(path.join(remoteJob, 'only-there.json'));
    expect(vs(['pull', job], host).code).toBe(0);
    expect(readFileSync(path.join(job, 'SCRIPT.md'), 'utf8')).toBe('edited here');

    utimesSync(path.join(job, 'SCRIPT.md'), new Date('2019-01-01'), new Date('2019-01-01'));
    write(path.join(remoteJob, 'SCRIPT.md'), 'newer there');
    expect(vs(['push', job], host).code).toBe(0);
    expect(readFileSync(path.join(remoteJob, 'SCRIPT.md'), 'utf8')).toBe('newer there');
    expect(existsSync(path.join(remoteJob, 'only-there.json'))).toBe(true);
  });

  it('run: pushes edits, runs on the media host in the same folder with runner.env, passes output and exit code, pulls light results', () => {
    write(path.join(job, 'moments.json'), '{"moments":[]}');
    const r = vs(
      ['run', job, '--', 'node', '-e', 'const fs=require("fs");fs.writeFileSync("out.json",fs.readFileSync("moments.json"));fs.writeFileSync("cut.mp4","v");console.log(JSON.stringify({ok:true,cwd:process.cwd(),env:process.env.FROM_RUNNER_ENV,quote:"it\'s"}));process.exit(2)'],
      host,
    );
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout)).toEqual({ ok: true, cwd: remoteJob, env: 'yes', quote: "it's" });
    expect(readFileSync(path.join(job, 'out.json'), 'utf8')).toBe('{"moments":[]}');
    expect(existsSync(path.join(remoteJob, 'cut.mp4'))).toBe(true);
    expect(existsSync(path.join(job, 'cut.mp4'))).toBe(false);
  });

  it('status: pushes the light files, then replaces status.json on the media host', () => {
    write(path.join(job, 'status.json'), '{"stage":"selecting"}');
    write(path.join(job, 'moments.json'), '{}');
    write(path.join(remoteJob, 'status.json'), '{"stage":"transcribing"}');
    utimesSync(path.join(job, 'status.json'), new Date('2019-01-01'), new Date('2019-01-01')); // the session's copy always wins
    expect(vs(['status', job], host).code).toBe(0);
    expect(readFileSync(path.join(remoteJob, 'status.json'), 'utf8')).toBe('{"stage":"selecting"}');
    expect(existsSync(path.join(remoteJob, 'moments.json'))).toBe(true);
    expect(filesUnder(remoteJob).some((f) => f.includes('tmp'))).toBe(false);
  });

  it('remembers the media host for later calls, reads MEDIA_HOST from BRIEF.md, and rejects odd host names', () => {
    expect(vs(['pull', job], host).code).toBe(0);
    vs(['run', job, '--', 'true']); // no VS_MEDIA_HOST this time
    expect(sshCalls().filter((h) => h === 'media-mac').length).toBeGreaterThanOrEqual(3);

    const other = path.join(root, 'session side', 'jobs', 'job 2');
    write(path.join(other, 'BRIEF.md'), '---\nMEDIA_HOST: brief-mac\n---\n');
    vs(['push', other]);
    expect(sshCalls()).toContain('brief-mac');

    const bad = vs(['pull', job], { VS_MEDIA_HOST: 'x;rm -rf ~' });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('bad media host');
  });

  it('done: pushes the final status.json, then deletes only this side\'s copy; keeps it if the push fails', () => {
    write(path.join(job, 'status.json'), '{"stage":"done"}');
    write(path.join(job, 'moments.json'), '{}');
    expect(vs(['done', job], host).code).toBe(0);
    expect(readFileSync(path.join(remoteJob, 'status.json'), 'utf8')).toBe('{"stage":"done"}');
    expect(existsSync(path.join(remoteJob, 'moments.json'))).toBe(true);
    expect(existsSync(job)).toBe(false);

    write(path.join(job, 'status.json'), '{"stage":"done"}');
    expect(vs(['done', job], { VS_MEDIA_HOST: 'media-mac', VS_SSH: 'false', VS_RSYNC: 'false' }).code).toBe(1);
    expect(existsSync(path.join(job, 'status.json'))).toBe(true);
  });

  it('pull sweeps finished session-side copies next to the job, and nothing else', () => {
    const jobs = path.dirname(job);
    write(path.join(jobs, 'finished', '.vs-media-host'), 'media-mac');
    write(path.join(jobs, 'finished', 'status.json'), '{"stage": "done"}');
    write(path.join(jobs, 'cancelled', '.vs-media-host'), 'media-mac');
    write(path.join(jobs, 'cancelled', 'status.json'), '{"stage":"cancelled"}');
    write(path.join(jobs, 'stale', '.vs-media-host'), 'media-mac');
    write(path.join(jobs, 'stale', 'status.json'), '{"stage":"rendering"}');
    for (const f of ['stale', 'stale/.vs-media-host', 'stale/status.json']) utimesSync(path.join(jobs, f), new Date('2019-01-01'), new Date('2019-01-01'));
    write(path.join(jobs, 'running', '.vs-media-host'), 'media-mac');
    write(path.join(jobs, 'running', 'status.json'), '{"stage":"rendering"}');
    write(path.join(jobs, 'no-marker', 'status.json'), '{"stage":"done"}'); // not a session-side copy
    expect(vs(['pull', job], host).code).toBe(0);
    expect(existsSync(path.join(jobs, 'finished'))).toBe(false);
    expect(existsSync(path.join(jobs, 'cancelled'))).toBe(false);
    expect(existsSync(path.join(jobs, 'stale'))).toBe(false);
    expect(existsSync(path.join(jobs, 'running'))).toBe(true);
    expect(existsSync(path.join(jobs, 'no-marker'))).toBe(true);
    expect(existsSync(job)).toBe(true);
  });

  it('clean deletes only this side\'s jobs/<id> folder', () => {
    write(path.join(remoteJob, 'BRIEF.md'));
    expect(vs(['pull', job], host).code).toBe(0);
    expect(vs(['clean', path.join(root, 'session side')], host).code).toBe(2);
    expect(vs(['clean', job]).code).toBe(0);
    expect(existsSync(job)).toBe(false);
    expect(existsSync(path.join(remoteJob, 'BRIEF.md'))).toBe(true);
  });
});
