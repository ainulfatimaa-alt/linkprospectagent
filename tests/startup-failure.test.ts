import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { abortStartup, runStartup } from '../src/main/startup-failure';

const deps = (showMessage: () => Promise<unknown>, timeoutMs = 60_000) => ({ log: vi.fn(), showMessage: vi.fn(showMessage), exit: vi.fn(), timeoutMs });

describe('failed startup', () => {
  it('waits for the message, then exits once with code 1', async () => {
    let close!: () => void;
    const d = deps(() => new Promise<void>((r) => (close = r)));
    const done = abortStartup('Startup failed', 'hold', d);
    expect(d.log).toHaveBeenCalledWith('[FATAL] Startup failed: hold');
    await Promise.resolve();
    expect(d.exit).not.toHaveBeenCalled();
    close();
    await done;
    expect(d.exit.mock.calls).toEqual([[1]]);
  });

  it('exits with code 1 when nobody closes the message, when it cannot be shown, and when logging fails', async () => {
    const ignored = deps(() => new Promise(() => undefined), 10);
    await abortStartup('t', 'm', ignored);
    expect(ignored.exit.mock.calls).toEqual([[1]]);

    const rejected = deps(() => Promise.reject(new Error('no display')));
    await abortStartup('t', 'm', rejected);
    expect(rejected.exit.mock.calls).toEqual([[1]]);

    const thrown = deps(() => {
      throw new Error('no display');
    });
    thrown.log.mockImplementation(() => {
      throw new Error('closed pipe');
    });
    await abortStartup('t', 'm', thrown);
    expect(thrown.exit.mock.calls).toEqual([[1]]);
  });

  it('never starts anything when the hold (bootstrap) fails, not even while the message is open', async () => {
    const start = vi.fn();
    let close!: () => void;
    const fail = vi.fn(() => new Promise<void>((r) => (close = r)));
    const hold = new Error('The startup safety hold could not be verified; the application will not start.');
    const run = runStartup(() => {
      throw hold;
    }, start, fail);
    expect(fail).toHaveBeenCalledWith(hold);
    await new Promise((r) => setTimeout(r, 20));
    expect(start).not.toHaveBeenCalled();
    close();
    expect(await run).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('starts with the created context when bootstrap succeeds', async () => {
    const start = vi.fn();
    const fail = vi.fn(async () => undefined);
    expect(await runStartup(() => 'ctx', start, fail)).toBe(true);
    expect(start).toHaveBeenCalledWith('ctx');
    expect(fail).not.toHaveBeenCalled();
  });

  it('main.ts uses this path, starts the schedulers only inside start(), and never opens a blocking error box', () => {
    const src = readFileSync(join(__dirname, '../src/main/main.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).not.toMatch(/showErrorBox|showMessageBoxSync/);
    expect(code).toContain('await runStartup(bootstrap, start, failStartup)');
    const startBody = code.slice(code.indexOf('function start('), code.indexOf('app.whenReady()'));
    expect(startBody).toContain('ctx.scheduler.start()');
    expect(code.match(/cheduler\.start\(\)/g)).toHaveLength(startBody.match(/cheduler\.start\(\)/g)!.length);
  });
});
