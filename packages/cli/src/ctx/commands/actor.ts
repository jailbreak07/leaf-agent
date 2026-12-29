import {
  assertAllowedFlags,
  extractGlobalCtxFlags,
  getBoolFlag,
  parseCliArgs,
  requireOptionalStringFlag,
  stripLongFlags,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import { cmdHold, cmdPs, cmdResume } from './work-ps.ts';
import { cmdKill } from './work.ts';

const ACTOR_HELP = `Usage: ctx actor <subcommand> [options]

Subcommands:
  kill <actorId> [actorId...] [--reason TEXT] [--keep-worktree] [--delete-branch] [--force-delete-branch] [--json]
  hold <actorId> [--off] [--reason TEXT] [--json]
  resume <actorId> [--json]
  set <actorId> [--description TEXT] [--status TEXT | --status-line TEXT] [--json]
  list [--all] [--project ID] [--status CSV] [--kind CSV] [--json]
`;

const ACTOR_SET_FLAGS = new Set(['help', 'json', 'description', 'd', 'status', 'status-line']);

async function actorSet(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { shortValueFlags: ['d'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      'Usage: ctx actor set <actorId> [--description TEXT] [--status TEXT | --status-line TEXT] [--json]\n',
    );
    return 0;
  }
  const example = 'ctx actor set root --description "Master coordinator" --status-line "Idle"';
  assertAllowedFlags(parsed, ACTOR_SET_FLAGS, 'ctx actor set', `Example: ${example}`, { inline: true });
  const asJson = getBoolFlag(parsed, 'json');
  const actorRef = parsed.positionals[0]?.trim();
  if (!actorRef) throw new Error(`Missing actor ID for "ctx actor set". Example: ${example}`);
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx actor set". Example: ${example}`);
  }
  const description = requireOptionalStringFlag(parsed, ['description', 'd'], '--description', { allowBlank: true });
  const statusLine = requireOptionalStringFlag(parsed, ['status', 'status-line'], '--status', { allowBlank: true });
  if (description === undefined && statusLine === undefined) {
    throw new Error(`Missing update flag for "ctx actor set". Give --description or --status/--status-line. Example: ${example}`);
  }

  const target = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const byId = db
        .prepare('SELECT id, kind, name, status FROM actors WHERE id = ? LIMIT 1')
        .get(actorRef) as { id: string; kind: string; name: string; status: string } | undefined;
      if (byId) return byId;
      if (actorRef === 'root') {
        const root = db
          .prepare(`SELECT id, kind, name, status FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`)
          .get() as { id: string; kind: string; name: string; status: string } | undefined;
        if (root) return root;
      }
      throw new Error(`Actor not found: ${actorRef}`);
    },
    async (client) => {
      const listed = await client.request<{ actors: Array<{ id: string; kind: string; name: string; status: string }> }>({
        op: 'actor.list',
      });
      const byId = listed.actors.find((a) => a.id === actorRef);
      if (byId) return byId;
      if (actorRef === 'root') {
        const root = listed.actors.find((a) => a.kind === 'root');
        if (root) return root;
      }
      throw new Error(`Actor not found: ${actorRef}`);
    },
  );

  const targetStatus = typeof target.status === 'string' ? target.status.trim().toLowerCase() : '';
  if (targetStatus === 'killed' || targetStatus === 'exited' || targetStatus === 'closed') {
    const err = new Error(
      `Cannot update terminal actor "${target.id}" (status=${targetStatus}).`,
    ) as Error & { code?: string };
    err.code = 'INVALID_STATE';
    throw err;
  }

  const patch = {
    ...(description !== undefined ? { description } : {}),
    ...(statusLine !== undefined ? { statusLine } : {}),
  };
  const patched = await withKernelClient(ctxEnv, (client) =>
    client.request<{ id: string; updatedFields: string[]; seq: number }>({
      op: 'actor.patch',
      actorId: target.id,
      patch,
    }),
  );
  writeOutput(
    { actor: target.id, agent: target.id, name: target.name, ...patch, seq: patched.seq },
    asJson,
    `updated actor ${target.name} (${target.id})`,
  );
  return 0;
}

/**
 * Unified actor lifecycle verb (flat root+worker architecture):
 * routes `kill`, `hold`, `resume`, `set`, and `list` through Kernel RPC handlers so RBAC is enforced identically.
 */
export async function cmdActor(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const leading = extractGlobalCtxFlags(argv);
  const leadingFlags = argv.slice(0, argv.length - leading.argv.length);
  const sub = leading.argv[0];
  const rest = leadingFlags.length > 0 ? [...leadingFlags, ...leading.argv.slice(1)] : leading.argv.slice(1);
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    process.stdout.write(ACTOR_HELP);
    return 0;
  }

  switch (sub) {
    case 'kill':
      return cmdKill(rest, ctxEnv);
    case 'hold': {
      const parsed = parseCliArgs(rest, { booleanFlags: ['off'] });
      if (getBoolFlag(parsed, 'help')) {
        process.stdout.write('Usage: ctx actor hold <actorId> [--off] [--reason TEXT] [--json]\n');
        return 0;
      }
      assertAllowedFlags(
        parsed,
        new Set(['help', 'json', 'off', 'reason']),
        'ctx actor hold',
        'Example: ctx actor hold <actorId> [--off] [--reason TEXT] [--json]',
        { inline: true },
      );
      if (getBoolFlag(parsed, 'off')) {
        if (parsed.flags.has('reason')) {
          throw new Error(
            'Cannot combine --off with --reason on "ctx actor hold" (--off resumes the actor and does not record a hold reason).',
          );
        }
        const target = parsed.positionals[0];
        if (!target) {
          throw new Error('Usage: ctx actor hold <actorId> [--off] [--reason TEXT] [--json]');
        }
        if (parsed.positionals.length > 1) {
          throw new Error(
            `Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx actor hold".`,
          );
        }
        const resumeJsonArg = getBoolFlag(parsed, 'json')
          ? ['--json']
          : parsed.flags.has('json')
            ? ['--json=false']
            : [];
        return cmdResume([target, ...resumeJsonArg], ctxEnv);
      }
      return cmdHold(stripLongFlags(rest, ['off']), ctxEnv);
    }
    case 'resume':
      return cmdResume(rest, ctxEnv);
    case 'create':
      throw new Error(
        'Subcommand "ctx actor create" has been retired; Leaf Agent uses a flat root + worker architecture. Use "ctx delegate" to spawn workers under root.',
      );
    case 'set':
      return actorSet(rest, ctxEnv);
    case 'move':
      throw new Error(
        'Subcommand "ctx actor move" has been retired; Leaf Agent uses a flat root + worker architecture where workers run directly under root.',
      );
    case 'list':
    case 'ls':
      return cmdPs(rest, ctxEnv);
    default:
      throw new Error(
        `Unknown actor subcommand "${sub}". Valid: kill|hold|resume|set|list. Example: ctx actor resume <actorId>`,
      );
  }
}
