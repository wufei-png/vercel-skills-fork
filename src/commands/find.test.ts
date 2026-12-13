import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as detectAgent from '../agents/detect.ts';
import * as parser from '../sources/parser.ts';
import * as add from './add/add.ts';
import { parseFindOptions, runFind, searchSkills, searchSkillsAPI } from './find.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const demos = Array.from({ length: 10 }, (_, i) => `demo${i + 1}`);

async function startPrompt(query: string, names = demos) {
  vi.useFakeTimers();
  vi.stubEnv('DISABLE_TELEMETRY', '1');
  vi.spyOn(detectAgent, 'isRunningInAgent').mockResolvedValue(false);
  vi.spyOn(parser, 'isRepoPrivate').mockResolvedValue(false);
  const runAdd = vi.spyOn(add, 'runAdd').mockResolvedValue(undefined);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      skills: names.map((name) => ({ id: `a/b/${name}`, name, source: 'a/b', installs: 1 })),
    }),
  });
  vi.stubGlobal('fetch', fetchMock);

  function press(name: string, ctrl = false) {
    write.mockClear();
    stdin.emit('keypress', name, { name, sequence: name, ctrl });
  }

  function frame() {
    return stripVTControlCharacters(write.mock.calls.at(-1)![0].toString());
  }

  const prompt = runFind([]);
  await vi.advanceTimersByTimeAsync(0);
  for (const name of query) press(name);
  await vi.advanceTimersByTimeAsync(300);
  expect(new URL(fetchMock.mock.calls[0]![0]).searchParams.get('q')).toBe(query);

  async function finish(key: 'return' | 'escape') {
    press(key);
    await prompt;
    expect(stdin.listenerCount('keypress')).toBe(0);
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(stdin.isPaused()).toBe(true);
    expect(write).toHaveBeenCalledWith('\x1b[?25h');
  }

  return { press, frame, finish, fetchMock, runAdd, log };
}

it('navigates search results with Ctrl+P/Ctrl+N while plain p/n still search', async () => {
  const { press, frame, finish, fetchMock, log, runAdd } = await startPrompt('pn', [
    'one',
    'two',
    'three',
  ]);
  for (const [name, expected] of [
    ['p', 'one'],
    ['n', 'two'],
    ['n', 'three'],
    ['n', 'three'],
    ['p', 'two'],
  ] as const) {
    press(name, true);
    expect(frame()).toContain(`> ${expected} `);
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await finish('escape');
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Search cancelled'));
  expect(runAdd).not.toHaveBeenCalled();
});

it('keeps one selection visible while navigating past eight rows and back', async () => {
  const { press, frame, finish, fetchMock } = await startPrompt('de');

  function checkFrame(selected: number) {
    const output = frame();
    const start = Math.max(0, selected - 8);
    expect(output.match(/demo\d+/g)).toEqual(demos.slice(start, start + 8));
    expect(output.match(/> \S+/g)).toEqual([`> demo${selected}`]);
  }

  checkFrame(1);
  press('up');
  checkFrame(1);
  for (let i = 2; i <= 10; i++) {
    press('down');
    checkFrame(i);
  }
  press('down');
  checkFrame(10);
  press('up');
  checkFrame(9);
  press('up');
  checkFrame(8);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  press('n', true);
  checkFrame(9);
  press('p', true);
  checkFrame(8);
  press('down');
  press('m');
  checkFrame(9);
  expect(frame().split('\n')[2]).toContain('demo2 a/b 1 install …');
  await vi.advanceTimersByTimeAsync(300);
  expect(new URL(fetchMock.mock.calls[1]![0]).searchParams.get('q')).toBe('dem');
  checkFrame(1);
  await finish('escape');
});

it('installs the highlighted ninth result on Enter', async () => {
  const { press, frame, finish, runAdd, fetchMock } = await startPrompt('de');
  for (let i = 1; i < 9; i++) press('down');
  const highlighted = frame().match(/> (\S+)/)?.[1];
  await finish('return');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(runAdd).toHaveBeenCalledWith(['a/b'], expect.objectContaining({ skill: ['demo9'] }));
  expect(highlighted).toBe(runAdd.mock.calls[0]![1]?.skill?.[0]);
});

describe('parseFindOptions', () => {
  it('rejects missing and invalid owners', () => {
    expect(parseFindOptions(['react', '--owner']).errors.map((e) => e.message)).toEqual([
      '--owner requires a GitHub owner',
    ]);
    expect(
      parseFindOptions(['react', '--owner', 'not/an/owner']).errors.map((e) => e.message)
    ).toEqual(['--owner must be a valid GitHub owner']);
  });
});

describe('searchSkillsAPI', () => {
  it('sends the owner as an API query parameter', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await searchSkillsAPI('react native', 'vercel');

    const url = new URL(fetchMock.mock.calls[0]![0] as string);
    expect(url.pathname).toBe('/api/search');
    expect(url.searchParams.get('q')).toBe('react native');
    expect(url.searchParams.get('owner')).toBe('vercel');
    expect(url.searchParams.has('limit')).toBe(false);
  });
});

describe('searchSkills', () => {
  const skill = (name: string, installs = 1) => ({
    id: `owner/repo/${name}`,
    name,
    installs,
    source: 'owner/repo',
  });

  function stubSearch(byQuery: Record<string, ReturnType<typeof skill>[]>) {
    const fetchMock = vi.fn(async (input: string) => {
      const q = new URL(input).searchParams.get('q') ?? '';
      return { ok: true, json: async () => ({ skills: byQuery[q] ?? [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('appends partial matches when an extra term hides a relevant skill', async () => {
    const fetchMock = stubSearch({
      'next bundle analyzer': [skill('next-bundle-analyzer')],
      'bundle analyzer': [skill('bundle-analyzer'), skill('next-bundle-analyzer')],
      'next analyzer': [skill('next-bundle-analyzer')],
      'next bundle': [skill('next-bundle-optimizer', 3700), skill('next-perf')],
    });

    const result = await searchSkills('next bundle analyzer');

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result.exactCount).toBe(1);
    expect(result.skills.map((s) => s.name)).toEqual([
      'next-bundle-analyzer',
      'next-bundle-optimizer',
      'bundle-analyzer',
      'next-perf',
    ]);
  });

  it('labels partial matches in non-interactive output', async () => {
    stubSearch({ 'next bundle': [skill('next-bundle-optimizer')] });
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runFind(['next', 'bundle', 'analyzer']);

    const output = log.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain('No skills matched every term');
    expect(output).toContain('owner/repo@next-bundle-optimizer');
  });
});
