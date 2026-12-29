import { scanCliHistoryImport } from '../../node/src/index.ts';
import { cliErrorWriter, parseStrictCliArgs } from './cli-output.ts';

export async function runCliHistoryImport(
  argv: string[],
  io: { stdout: (s: string) => void; stderr: (s: string) => void; env?: NodeJS.ProcessEnv },
): Promise<number> {
  const env = io.env ?? process.env;
  const stderr = cliErrorWriter(argv, io.stderr);
  const command = 'leaf setup import-history';
  const parsed = parseStrictCliArgs(argv, command, stderr, {
    json: { type: 'boolean' },
    apply: { type: 'boolean' },
    clear: { type: 'boolean' },
    source: { type: 'string' },
    project: { type: 'string', multiple: true },
    'gateway-url': { type: 'string' },
  });
  if (!parsed) return 2;
  const { json, apply, clear, source, project, 'gateway-url': url } = parsed.values;
  const projects = (project ?? []) as string[];
  if (source !== undefined && source !== 'claude' && source !== 'codex') {
    stderr(`${command}: --source must be claude or codex\n`);
    return 2;
  }
  if (projects.some(p => !p.trim()) || (clear && (apply || projects.length > 1))) {
    stderr(`${command}: use non-empty project paths and clear at most one project at a time without --apply\n`);
    return 2;
  }
  if (clear || (apply && projects.length)) {
    const gateway = typeof url === 'string' ? url : env.LEAF_GATEWAY_URL ?? 'http://127.0.0.1:3140';
    const endpoint = new URL(gateway.replace(/\/+$/, '') + '/api/onboarding/cli-history');
    if (clear) {
      if (source) endpoint.searchParams.set('source', source);
      if (projects[0]) endpoint.searchParams.set('projectPath', projects[0]);
    } else {
      endpoint.pathname += '/import';
    }
    const response = await fetch(endpoint, clear ? { method: 'DELETE' } : {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projects: source ? projects.map(projectPath => ({ projectPath, source })) : projects }),
    });
    if (!response.ok) { stderr(`${command}: Gateway returned ${response.status}\n`); return 2; }
    io.stdout(`${await response.text()}\n`);
    return 0;
  }
  const preview = await scanCliHistoryImport({ env, projects: projects.length ? projects : undefined });
  io.stdout(json ? `${JSON.stringify({ ...preview, selectedProjects: projects }, null, 2)}\n`
    : preview.projects.map(p => `${p.projectName}\t${p.projectPath}\t${p.segmentCount} segments`).join('\n') + '\n');
  return 0;
}
