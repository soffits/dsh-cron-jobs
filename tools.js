/**
 * Model-facing tools for dsh-cron-jobs: create, change, list and view
 * scheduled jobs from a conversation.
 *
 * A separate plugin entry from the scheduler (index.js), so it can be
 * mounted globally or in one agent preset, and so that reloading the
 * scheduler (for example after a config change) never unregisters the tools:
 * the scheduler is looked up as the `cronJobs` service at call time.
 */
import z from '@deepseek-ai/schemastery'
import { formatLocalTime } from './src/prompt.js'
import { channelProblem } from './src/channels.js'

export const name = 'dsh-cron-jobs-tools'
export const inject = ['tools']

export const Config = z.object({
  prefix: z.string().default('cron_job')
    .description('Tool name prefix: <prefix>_create, _edit, _list, _view and _watch. "schedule" gives the names of the harness\'s built-in Schedule tools, for use in its place.'),
})

/** Runs shown by the view tool, and characters of each output tail. */
export const VIEW_RUNS = 5
export const VIEW_TAIL_CHARS = 300

const RRULE_HELP = 'RFC 5545 schedule: one DTSTART line, a newline, and one RRULE line. DTSTART ends in Z for UTC or carries TZID with an IANA zone, and local clock time is kept across daylight-saving changes. A DTSTART in the past is fine: runs start with the first occurrence after now. COUNT is at most 1000; use UNTIL (a UTC instant ending in Z) for longer rules. MINUTELY and HOURLY take no BY parts, so pick clock times with DAILY or WEEKLY plus BYHOUR and BYMINUTE. Example: "DTSTART;TZID=America/New_York:20261109T100000\\nRRULE:FREQ=DAILY;INTERVAL=3;UNTIL=20261215T150000Z".'

/**
 * @param {string} prefix
 * @returns {Record<string, object>} JSON Schema of each tool's parameters.
 */
export function toolSchemas(prefix) {
  const schedule = {
    cron: { type: 'string', description: 'Cron expression, 5 fields (6 with seconds first), read in timeZone.' },
    rrule: { type: 'string', description: RRULE_HELP },
    at: { type: 'string', description: 'Run once at this time: ISO 8601 with an offset (2026-11-20T09:00:00-05:00), or without one (2026-11-20T09:00) read in timeZone.' },
  }
  const fields = {
    prompt: { type: 'string', description: 'Instruction delivered to the target session at each run, as a scheduled message from the user. Required unless command is set.' },
    command: { type: 'string', description: 'Shell command run with bash in cwd at each run. With a prompt it is a gate: the prompt is delivered only when stdout is not empty and its last line is not {"wakeAgent": false}, with stdout appended. Without a prompt no agent is involved.' },
    target: {
      type: 'string',
      enum: ['this_session', 'new_once', 'new'],
      description: 'Where the prompt goes; defaults to new. this_session: this session, for reminders and follow-ups to this conversation. new_once: one new session, opened by the first run and used by every later run. new: a new session for each run, archived once its turn ends. New sessions use cwd and this session\'s agent preset.',
    },
    sessionId: { type: 'string', description: 'Deliver to this other existing session instead of target.' },
    cwd: { type: 'string', description: 'Working directory of the command and of new sessions; defaults to this session\'s.' },
    deliver: { type: 'string', description: 'Where each run\'s result is sent: "<service>:<address>", a service that delivers messages and an address it understands (such as telegramTopics:notify), "command:<command line>" to hand the result to a shell command as JSON on stdin, or "none". The result is the agent\'s final answer (exactly [SILENT] sends nothing; MEDIA:<path> lines become attachments), or for a job without a prompt the command\'s stdout and failures. Defaults to the plugin\'s default target, or none when the prompt goes to an existing session.' },
    on: {
      type: 'array',
      items: { type: 'string' },
      description: `Event channels that start a run, with * for any characters (mail.inbox, ci.*, dsh.started). Events come from \`dsh-cron-event <channel>\` (any script or hook), from watchers (${prefix}_watch), and \`dsh.started\`, the harness start event, once after each harness start. Events within about 30 s run the job once; the command gets them as JSON on stdin and the prompt gets them appended as untrusted data. A job with on leaves out the schedule: add one only when the clock is part of the work (a daily rollover) or the source cannot send events and must be polled, never as a safety net for a source that can announce changes (a timer next to an event hides a missed event, and the two wake the job twice).`,
    },
    once: { type: 'boolean', description: 'End the job after its first run that was not started by hand (an event or a scheduled run). With on: dsh.started (the harness start event), it waits for the next harness start.' },
    coalesceSeconds: { type: 'number', description: 'How long events for this job gather, counted from the first one, before it runs once with all of them (for example 900 for a quarter of an hour). 0 runs at once. Left out, the plugin\'s events.coalesceSeconds (30 by default) applies. Only matters with on.' },
    maxRunsPerHour: { type: 'number', description: 'Most event-started runs of this job in any hour; past that, its events wait and run together when the oldest of those runs is an hour old. 0 means no cap. Left out, the plugin\'s events.maxRunsPerHour (6 by default) applies. Only matters with on.' },
  }
  const model = {
    type: 'object',
    description: 'Model of the sessions the job opens, as in the model picker: provider and model together, reasoningEffort optional. Left out, they use the preset\'s or the host\'s default model.',
    properties: {
      provider: { type: 'string', description: 'Provider id, such as anthropic.' },
      model: { type: 'string', description: 'Model id within that provider.' },
      reasoningEffort: { type: 'string', description: 'Reasoning effort id the model supports.' },
    },
    required: [],
    additionalProperties: false,
  }
  const replacements = field => ({
    type: 'array',
    description: `Change the ${field} in place instead of resending it: literal {old, new} replacements applied in order. Each old must match exactly once, or set replace_all. Not with ${field}.`,
    items: {
      type: 'object',
      properties: {
        old: { type: 'string', description: 'Exact text to find.' },
        new: { type: 'string', description: 'Replacement text; empty deletes the match.' },
        replace_all: { type: 'boolean', description: 'Replace every match, not only a single one.' },
      },
      required: ['old', 'new'],
      additionalProperties: false,
    },
  })
  return {
    create: object({
      title: { type: 'string', description: 'Job name in the user\'s language, at most 200 characters: action plus object, without timing or status.' },
      ...fields,
      ...schedule,
      timeZone: { type: 'string', description: 'IANA zone such as America/New_York. Required with cron and with an at without offset; rrule takes its zone from DTSTART.' },
      model,
    }, ['title']),
    watch: object({
      action: { type: 'string', enum: ['create', 'delete', 'list'], description: 'create starts a new watcher; delete stops and removes one; list shows every watcher with its state.' },
      id: { type: 'string', description: 'Watcher id: letters, digits, _ . - (create, delete).' },
      channel: { type: 'string', description: 'Channel its output lines are emitted on, such as mail.inbox (create).' },
      command: { type: 'string', description: 'Shell command run with bash that keeps running and prints one line per change (create). A JSON object line is the event\'s data (its "id" field dedupes), any other line its text; {"wakeAgent": false} lines are ignored. It is restarted with backoff when it exits; down for 15 minutes sends one alert. It gets DSH_CRON_STATE_DIR, a directory for its cursor, so it can catch up after a restart.' },
      cwd: { type: 'string', description: 'Working directory; defaults to this session\'s (create).' },
      once: { type: 'boolean', description: 'Run the command one time and remove the watcher when it exits, for a one-off wait such as `gh run watch 123 --exit-status >/dev/null; echo "{\\"exit\\": $?}"` (create).' },
    }, ['action']),
    edit: object({
      id: { type: 'string', description: 'Job id.' },
      action: {
        type: 'string',
        enum: ['update', 'pause', 'resume', 'delete'],
        description: 'update changes the given fields; pause holds the schedule; resume continues it from now; delete removes the job and its run history.',
      },
      title: { type: 'string', description: 'New job name.' },
      prompt: { ...fields.prompt, description: 'New prompt; an empty string removes it.' },
      command: { ...fields.command, description: 'New command; an empty string removes it.' },
      prompt_replace: replacements('prompt'),
      command_replace: replacements('command'),
      cron: { ...schedule.cron, description: `${schedule.cron.description} An empty cron, rrule or at removes the schedule of a job with on.` },
      rrule: schedule.rrule,
      at: schedule.at,
      timeZone: { type: 'string', description: `Zone for a new cron or at, as in ${prefix}_create; given alone, it moves a cron schedule to this zone.` },
      target: { ...fields.target, description: `New target, as in ${prefix}_create.` },
      sessionId: fields.sessionId,
      cwd: { type: 'string', description: 'New working directory of the command and of new sessions.' },
      deliver: { type: 'string', description: `New delivery target, as in ${prefix}_create; an empty string returns to the default.` },
      model: { ...model, description: `New model, as in ${prefix}_create. An empty object ({}) returns to the preset's or host default.` },
      on: { ...fields.on, description: `New event channels, as in ${prefix}_create; an empty list removes them.` },
      once: fields.once,
      coalesceSeconds: { ...fields.coalesceSeconds, description: `New event gathering time in seconds, as in ${prefix}_create. A negative number (-1) removes the job's own setting, so the plugin's default applies again.` },
      maxRunsPerHour: { ...fields.maxRunsPerHour, description: `New hourly cap on event runs, as in ${prefix}_create. A negative number (-1) removes the job's own setting, so the plugin's default applies again.` },
    }, ['id', 'action']),
    list: object({}, []),
    view: object({ id: { type: 'string', description: 'Job id.' } }, ['id']),
  }
}

function object(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * Tool definitions. `getJobs` answers the running scheduler, or undefined
 * while it starts or reloads; `ctx` reads Host services for session checks.
 */
export function createTools({ prefix = 'cron_job', getJobs, ctx }) {
  const schemas = toolSchemas(prefix)
  const tool = (suffix, description, execute, title, kind) => ({
    name: `${prefix}_${suffix}`,
    description,
    parameters: schemas[suffix],
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const problem = checkArgs(schemas[suffix], args)
      if (problem) return failure('invalid_arguments', problem)
      const jobs = getJobs()
      if (jobs === undefined) return failure('unavailable', 'The scheduler is starting or reloading; try again in a few seconds.')
      try {
        return await execute(args ?? {}, jobs, exec?.agent)
      } catch (error) {
        if (typeof error?.code === 'string' && error instanceof Error) return failure(error.code, error.message)
        throw error
      }
    },
    presentCall: args => ({ card: 'generic', title, kind, ...(args?.title ?? args?.id ? { rawInput: args.title ?? args.id } : {}) }),
  })

  return [
    tool('create',
      'Create a scheduled job. Each run executes command and/or delivers prompt to the target session as a scheduled message from the user. Give one of cron, rrule or at, and/or on (event channels) to run when an event arrives instead of polling. Returns the job with its id and next run. A run missed while the harness was down happens once at startup.',
      async (args, jobs, agent) => modelJob(await jobs.create({
        title: args.title,
        prompt: args.prompt,
        command: args.command,
        schedule: { cron: args.cron, rrule: args.rrule, at: args.at, timeZone: args.timeZone },
        ...(args.on !== undefined ? { on: args.on } : {}),
        ...(args.once !== undefined ? { once: args.once } : {}),
        ...(args.coalesceSeconds !== undefined ? { coalesceSeconds: args.coalesceSeconds } : {}),
        ...(args.maxRunsPerHour !== undefined ? { maxRunsPerHour: args.maxRunsPerHour } : {}),
        cwd: args.cwd || callerCwd(agent),
        preset: callerPreset(agent),
        ...(toModel(args.model) ? { model: toModel(args.model) } : {}),
        target: await resolveTarget(ctx, agent, args.target ?? 'new', args.sessionId),
        ...(args.deliver ? { deliver: parseDeliver(ctx, args.deliver) } : {}),
        createdBy: agent?.session?.id,
      })),
      'Create scheduled job', 'other'),
    tool('edit',
      `Update, pause, resume or delete one job created with ${prefix}_create, by id. Jobs from the plugin config are read-only.`,
      async (args, jobs, agent) => {
        const { id, action } = args
        const changes = ['title', 'prompt', 'command', 'prompt_replace', 'command_replace', 'cron', 'rrule', 'at', 'timeZone', 'target', 'sessionId', 'cwd', 'deliver', 'model', 'on', 'once', 'coalesceSeconds', 'maxRunsPerHour'].filter(key => args[key] !== undefined)
        if (action !== 'update' && changes.length > 0) return failure('invalid_arguments', `${action} takes only id and action.`)
        if (action === 'delete') return await jobs.remove(id)
        if (action === 'pause' || action === 'resume') {
          jobs.storedEntry(id)
          const result = await jobs.setPaused(id, action === 'pause')
          if (!result.ok) return failure('invalid_state', 'The job has ended; give it a new schedule with action update.')
          return modelJob(result.job)
        }
        if (changes.length === 0) return failure('invalid_arguments', 'update needs at least one field to change.')
        for (const [field, list] of [['prompt', args.prompt_replace], ['command', args.command_replace]]) {
          if (list === undefined) continue
          if (list.length === 0) return failure('invalid_arguments', `${field}_replace needs at least one replacement.`)
          if (args[field] !== undefined) return failure('invalid_arguments', `give either ${field} or ${field}_replace, not both.`)
          const current = jobs.storedEntry(id).record[field]
          if (current === undefined) return failure('invalid_arguments', `The job has no ${field} to change.`)
          const replaced = applyReplacements(current, list, `${field}_replace`)
          if (replaced.error) return failure('invalid_arguments', replaced.error)
          args = { ...args, [field]: replaced.text }
        }
        const scheduleGiven = ['cron', 'rrule', 'at', 'timeZone'].some(key => args[key] !== undefined)
        const targetGiven = args.target !== undefined || args.sessionId !== undefined
        return modelJob(await jobs.update(id, {
          title: args.title,
          prompt: args.prompt,
          command: args.command,
          cwd: args.cwd,
          on: args.on,
          once: args.once,
          ...(args.coalesceSeconds !== undefined ? { coalesceSeconds: args.coalesceSeconds < 0 ? null : args.coalesceSeconds } : {}),
          ...(args.maxRunsPerHour !== undefined ? { maxRunsPerHour: args.maxRunsPerHour < 0 ? null : args.maxRunsPerHour } : {}),
          ...(args.model !== undefined ? { model: toModel(args.model) ?? null } : {}),
          ...(scheduleGiven ? { schedule: { cron: args.cron, rrule: args.rrule, at: args.at, timeZone: args.timeZone } } : {}),
          ...(targetGiven ? { target: await resolveTarget(ctx, agent, args.target ?? 'new', args.sessionId) } : {}),
          ...(args.deliver !== undefined ? { deliver: args.deliver === '' ? null : parseDeliver(ctx, args.deliver) } : {}),
        }))
      },
      'Edit scheduled job', 'other'),
    tool('list',
      `List every scheduled job, from tools and from the plugin config, with id, title, state, schedule, next run, target, delivery target and last run. ${prefix}_view shows the prompt, command and recent runs.`,
      async (_args, jobs) => ({ jobs: jobs.list().map(job => modelJob(job, { brief: true })) }),
      'List scheduled jobs', 'read'),
    tool('view',
      `View one job by id: its full definition and its ${VIEW_RUNS} latest runs.`,
      async ({ id }, jobs) => {
        const job = jobs.get(id)
        if (job === undefined) return failure('not_found', `No job with id ${JSON.stringify(id)}.`)
        return { ...modelJob(job), recentRuns: (jobs.runs(id) ?? []).slice(0, VIEW_RUNS).map(modelRun) }
      },
      'View scheduled job', 'read'),
    tool('watch',
      `Manage watchers: long-running commands whose output lines are events on a channel, which start the jobs listening on it (on in ${prefix}_create). Use them to react to a stream (a mailbox push connection, a notification feed, a log) instead of polling, or with once for a one-off wait that survives a harness restart.`,
      async (args, jobs, agent) => {
        const { action } = args
        const given = ['id', 'channel', 'command', 'cwd', 'once'].filter(key => args[key] !== undefined)
        if (action === 'list') {
          if (given.length > 0) return failure('invalid_arguments', 'list takes only action.')
          return { watchers: jobs.listWatchers().map(modelWatcher) }
        }
        if (action === 'delete') {
          if (given.some(key => key !== 'id') || !args.id) return failure('invalid_arguments', 'delete takes action and id.')
          return await jobs.removeWatcher(args.id)
        }
        return modelWatcher(await jobs.createWatcher({
          id: args.id, channel: args.channel, command: args.command,
          cwd: args.cwd || callerCwd(agent), once: args.once === true, createdBy: agent?.session?.id,
        }))
      },
      'Manage watchers', 'other'),
  ]
}

/**
 * Register the tools. Mounted globally (the bundle's default) every agent
 * gets them; mounted in a preset, only that preset's agents do.
 */
export function apply(ctx, config = {}) {
  for (const definition of createTools({ prefix: config.prefix || 'cron_job', getJobs: () => ctx.get('cronJobs')?.controller(), ctx })) {
    ctx.tools.register(definition)
  }
}

/**
 * A delivery target from the tool's "<service>:<address>" or "none". The
 * service must be running and able to send, so a typo fails now instead of
 * at the first run.
 */
function parseDeliver(ctx, value) {
  const raw = value.trim()
  if (raw.toLowerCase() === 'none') return false
  const colon = raw.indexOf(':')
  const via = (colon === -1 ? raw : raw.slice(0, colon)).trim()
  const to = colon === -1 ? '' : raw.slice(colon + 1).trim()
  if (!/^[A-Za-z_$][\w$.-]*$/.test(via)) throw codeError('invalid_deliver', `deliver must be "<service>:<address>" or "none", not ${JSON.stringify(value)}.`)
  const problem = channelProblem({ via, to }, name => ctx?.get?.(name))
  if (problem) throw codeError('invalid_deliver', `${problem[0].toUpperCase()}${problem.slice(1)}.`)
  return { via, to }
}

/**
 * Apply literal {old, new, replace_all} replacements in order, each to the
 * result of the one before. Without replace_all an `old` must match exactly
 * once. All or nothing: returns `{ text }`, or `{ error }` naming the item.
 */
export function applyReplacements(source, list, label) {
  let text = source
  for (const [index, { old, new: replacement, replace_all: all }] of list.entries()) {
    const where = `${label}[${index}] (old ${JSON.stringify(old.length > 50 ? `${old.slice(0, 50)}…` : old)})`
    if (old === '') return { error: `${where}: old must not be empty. Nothing was changed.` }
    const parts = text.split(old)
    const count = parts.length - 1
    if (count === 0) return { error: `${where}: no match${index > 0 ? ' in the text after the earlier replacements' : ''}. Nothing was changed.` }
    if (count > 1 && all !== true) return { error: `${where}: matches ${count} times; add surrounding text to make it unique or set replace_all. Nothing was changed.` }
    text = parts.join(replacement)
  }
  return { text }
}

/** The model argument for the controller: undefined or null when it names no model (clears it on edit). */
function toModel(value) {
  if (value === undefined || value === null) return undefined
  const given = Object.values(value).some(part => typeof part === 'string' && part.trim() !== '')
  return given ? value : undefined
}

/** Where a job's prompt goes, from the tool's target choice. */
async function resolveTarget(ctx, agent, target, sessionId) {
  if (sessionId) {
    await requireSession(ctx, sessionId)
    return { kind: 'session', sessionId }
  }
  if (target === 'this_session') {
    const own = agent?.session?.id
    if (!own) throw codeError('invalid_target', 'This call has no session to deliver to; use new or new_once.')
    if (delegationDepth(agent) > 0) throw codeError('invalid_target', 'A subagent session cannot be a target; use new or new_once, or pass the parent session as sessionId.')
    return { kind: 'session', sessionId: own }
  }
  return { kind: target }
}

async function requireSession(ctx, sessionId) {
  if (ctx?.get?.('agents')?.get?.(sessionId) !== undefined) return
  const persistence = ctx?.get?.('sessionPersistence')
  if (persistence?.stat === undefined) return
  const stored = await persistence.stat(sessionId).catch(() => undefined)
  if (stored === undefined) throw codeError('invalid_target', `No session ${JSON.stringify(sessionId)}.`)
}

function delegationDepth(agent) {
  return Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0)
}

function callerCwd(agent) {
  return agent?.session?.header?.cwd || undefined
}

function callerPreset(agent) {
  try {
    return agent?.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx) || undefined
  } catch {
    return undefined
  }
}

/** A job as the model sees it. `brief` leaves out the prompt and command text. */
export function modelJob(job, { brief = false } = {}) {
  const zone = job.timeZone ?? undefined
  return {
    id: job.id,
    title: job.name,
    source: job.source,
    kind: job.kind,
    state: job.state,
    ...(job.error ? { error: job.error } : {}),
    schedule: job.schedule?.text ?? null,
    ...(job.nextRunAt ? { nextRunAt: job.nextRunAt, nextRunAtLocal: `${formatLocalTime(new Date(job.nextRunAt), zone)}${zone ? ` ${zone}` : ''}` } : { nextRunAt: null }),
    ...(job.on ? { on: job.on } : {}),
    ...(job.once ? { once: true } : {}),
    ...(job.removesAt ? { removesAt: job.removesAt } : {}),
    ...(job.declared ? { declared: `${job.declared.set}/${job.declared.key}`, declaredNote: 'Declared in a set kept elsewhere: the next apply of that set puts back any field changed here, so change its source instead.' } : {}),
    ...(job.coalesceEffectiveSeconds !== null && job.coalesceEffectiveSeconds !== undefined ? { coalesceSeconds: job.coalesceEffectiveSeconds, ...(job.coalesceSeconds === null ? { coalesceIsDefault: true } : {}) } : {}),
    ...(job.maxRunsPerHourEffective !== null && job.maxRunsPerHourEffective !== undefined ? { maxRunsPerHour: job.maxRunsPerHourEffective, ...(job.maxRunsPerHour === null ? { maxRunsPerHourIsDefault: true } : {}) } : {}),
    ...(job.pendingEvents ? { pendingEvents: job.pendingEvents } : {}),
    ...(job.target ? { target: job.target.sessionId ? `${job.target.kind} ${job.target.sessionId}` : job.target.kind } : {}),
    ...(job.agent?.model ? { model: job.agent.model } : {}),
    deliver: job.deliver?.via ? (job.deliver.to ? `${job.deliver.via}:${job.deliver.to}` : job.deliver.via) : 'none',
    ...(brief ? {} : {
      ...(job.agent ? { prompt: job.agent.prompt, preset: job.agent.preset, sessionCwd: job.agent.cwd } : {}),
      ...(job.command ? { command: job.command, cwd: job.cwd } : {}),
      ...(job.createdBy ? { createdBy: job.createdBy } : {}),
    }),
    lastRun: job.lastRun ? { status: job.lastRun.status, startedAt: job.lastRun.startedAt, ...(job.lastRun.sessionId ? { sessionId: job.lastRun.sessionId } : {}) } : null,
  }
}

/** A watcher as the model sees it. */
function modelWatcher(view) {
  return Object.fromEntries(Object.entries(view).filter(([, value]) => value !== null && value !== undefined))
}

function modelRun(run) {
  const tail = text => (text && text.length > VIEW_TAIL_CHARS ? `…${text.slice(-VIEW_TAIL_CHARS)}` : text)
  return Object.fromEntries(Object.entries({
    startedAt: run.startedAt,
    trigger: run.trigger,
    events: run.events ? `${run.events.count} on ${run.events.channels.join(', ')}` : undefined,
    status: run.status,
    outcome: run.outcome,
    sessionId: run.sessionId,
    delivery: run.delivery ? [run.delivery.status, run.delivery.error].filter(Boolean).join(': ') : undefined,
    error: run.error,
    stdoutTail: tail(run.stdoutTail),
    stderrTail: tail(run.stderrTail),
  }).filter(([, value]) => value !== undefined && value !== ''))
}

/** Check arguments against the flat schemas above; returns a message or undefined. */
export function checkArgs(schema, args) {
  const input = args ?? {}
  if (typeof input !== 'object' || Array.isArray(input)) return 'arguments must be an object'
  for (const key of schema.required) if (input[key] === undefined) return `missing ${key}`
  for (const [key, value] of Object.entries(input)) {
    const property = schema.properties[key]
    if (property === undefined) return `unknown argument ${key}`
    if (value === undefined) continue
    if (property.type === 'array') {
      if (!Array.isArray(value)) return `${key} must be an array`
      if (value.some(item => typeof item !== property.items.type || (property.items.type === 'object' && (item === null || Array.isArray(item))))) return `${key} must hold only ${property.items.type}s`
      if (property.items.type === 'object') {
        for (const [index, item] of value.entries()) {
          const inner = checkArgs(property.items, item)
          if (inner) return `${key}[${index}]: ${inner}`
        }
      }
      continue
    }
    if (property.type === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${key} must be an object`
      const inner = checkArgs(property, value)
      if (inner) return `${key}: ${inner}`
      continue
    }
    if (typeof value !== property.type) return `${key} must be a ${property.type}`
    if (property.enum && !property.enum.includes(value)) return `${key} must be one of ${property.enum.join(', ')}`
  }
  return undefined
}

function failure(code, message) {
  return { code, message }
}

function codeError(code, message) {
  return Object.assign(new Error(message), { code })
}
