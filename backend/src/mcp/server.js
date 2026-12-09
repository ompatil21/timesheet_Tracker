// MCP server: lets Claude log, list, edit and delete shifts for the signed-in
// user. Served statelessly over Streamable HTTP at POST /mcp; every request
// builds a fresh server bound to the user from the OAuth access token.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const mongoose = require('mongoose');
const Client = require('../models/Client');
const TimeLog = require('../models/TimeLog');
const { createTimeLogForUser, updateTimeLogForUser, calculateRevenue } = require('../services/timeLogService');

// Time zone used to tell Claude what "today" is for the user.
const TIMEZONE = process.env.APP_TIMEZONE || 'Australia/Sydney';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const dateSchema = z.string().regex(DATE_RE, 'Use YYYY-MM-DD');
const timeSchema = z.string().regex(TIME_RE, 'Use 24-hour HH:MM');

const todayInZone = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const ymd = (date) => new Date(date).toISOString().slice(0, 10);
const weekday = (date) => new Date(date).toLocaleDateString('en-AU', { weekday: 'long', timeZone: 'UTC' });
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

const describeShift = (log) => ({
  id: String(log._id),
  date: ymd(log.date),
  weekday: weekday(log.date),
  employer: log.client && log.client.name ? log.client.name : String(log.client),
  startTime: log.startTime || null,
  finishTime: log.finishTime || null,
  breakMinutes: log.breakMinutes || 0,
  hours: log.hours,
  earned: Number(log.earnedRevenue || 0),
  isPublicHoliday: !!log.isPublicHoliday,
  isSupervisorShift: !!log.isSupervisorShift,
  notes: log.notes || '',
});

const result = (summary, data) => ({
  content: [{ type: 'text', text: data === undefined ? summary : `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
});
const errorResult = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

// Wrap a tool handler so validation errors come back as readable tool errors.
const safe = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (err) {
    if (err.status && err.status < 500) return errorResult(err.message);
    if (err.name === 'ValidationError' || err.name === 'CastError') return errorResult(err.message);
    console.error('[mcp] tool error:', err);
    return errorResult('Something went wrong on the server. Please try again.');
  }
};

// Find the user's employer by id or name. With no hint and a single employer,
// use that one.
const resolveEmployer = async (userId, hint) => {
  const employers = await Client.find({ user: userId }).sort({ name: 1 });
  if (employers.length === 0) {
    const err = new Error('You have no employers yet. Add one in TimeTracker (Profile page) first.');
    err.status = 400;
    throw err;
  }
  const names = employers.map((e) => e.name).join(', ');
  if (!hint) {
    if (employers.length === 1) return employers[0];
    const err = new Error(`Which employer? Options: ${names}`);
    err.status = 400;
    throw err;
  }
  const h = hint.trim().toLowerCase();
  const byId = employers.find((e) => String(e._id) === hint.trim());
  if (byId) return byId;
  const exact = employers.filter((e) => e.name.toLowerCase() === h);
  if (exact.length === 1) return exact[0];
  const partial = employers.filter((e) => e.name.toLowerCase().includes(h) || h.includes(e.name.toLowerCase()));
  if (partial.length === 1) return partial[0];
  const err = new Error(partial.length > 1
    ? `"${hint}" matches more than one employer: ${partial.map((e) => e.name).join(', ')}`
    : `No employer called "${hint}". Your employers: ${names}`);
  err.status = 400;
  throw err;
};

const describeEmployer = (e) => ({
  id: String(e._id),
  name: e.name,
  ordinaryRate: e.ordinaryRate,
  casualLoadingPercent: e.casualLoading || 0,
  supervisorRate: e.supervisorRate ?? null,
  saturdayRate: e.saturdayRate ?? null,
  sundayRate: e.sundayRate ?? null,
  holidayRate: e.holidayRate ?? null,
});

const rate = (what) => z.number().positive().max(1000).describe(what);
const RATE_FIELDS = {
  supervisor_rate: 'supervisorRate',
  saturday_rate: 'saturdayRate',
  sunday_rate: 'sundayRate',
  holiday_rate: 'holidayRate',
};
const rateSchemas = {
  ordinary_rate: rate('Base hourly rate for weekday shifts, before casual loading, e.g. 25.85'),
  casual_loading_percent: z.number().min(0).max(100).describe('Casual loading in percent added to weekday pay, e.g. 25'),
  supervisor_rate: rate('Base hourly rate for supervisor shifts, before casual loading'),
  saturday_rate: rate('Full hourly rate paid on Saturdays (casual loading already included)'),
  sunday_rate: rate('Full hourly rate paid on Sundays (casual loading already included)'),
  holiday_rate: rate('Full hourly rate paid on public holidays (casual loading already included)'),
};
const optionalRates = Object.fromEntries(Object.entries(rateSchemas).map(([k, v]) => [k, v.optional()]));

// Map tool arguments to Client fields, leaving out anything not given.
const rateUpdates = (args) => {
  const out = {};
  if (args.ordinary_rate !== undefined) out.ordinaryRate = args.ordinary_rate;
  if (args.casual_loading_percent !== undefined) out.casualLoading = args.casual_loading_percent;
  for (const [arg, field] of Object.entries(RATE_FIELDS)) {
    if (args[arg] !== undefined) out[field] = args[arg];
  }
  return out;
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const findByName = (userId, name, excludeId) =>
  Client.findOne({
    user: userId,
    name: { $regex: `^${escapeRegex(name.trim())}$`, $options: 'i' },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  });

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

// Shifts on the same day for the same employer whose times overlap (or which
// have no times at all), to stop the same shift being logged twice.
const findDuplicates = async (userId, employerId, date, startTime, finishTime) => {
  const sameDay = await TimeLog.find({ user: userId, client: employerId, date: new Date(date) }).populate('client', ['name']);
  return sameDay.filter((log) => {
    if (!startTime || !finishTime || !log.startTime || !log.finishTime) return true;
    let s1 = toMinutes(startTime); let e1 = toMinutes(finishTime);
    let s2 = toMinutes(log.startTime); let e2 = toMinutes(log.finishTime);
    if (e1 <= s1) e1 += 1440;
    if (e2 <= s2) e2 += 1440;
    return s1 < e2 && s2 < e1;
  });
};

const buildServer = (user) => {
  const userId = String(user._id);
  const server = new McpServer(
    { name: 'timetracker', version: '1.0.0' },
    {
      instructions:
        `TimeTracker logs work shifts and calculates pay. Today's date for the user is ${todayInZone()} (${TIMEZONE}). ` +
        'Resolve words like "today", "yesterday" or "last Saturday" to YYYY-MM-DD dates yourself. Times are 24-hour HH:MM. ' +
        'If the user does not say which employer and has more than one, call list_employers and ask. ' +
        'Use add_employer / update_employer to set up employers and pay rates; when pay changes, ask from which date it applies. ' +
        'Ask about breaks only if the user mentions one. Set is_public_holiday only when the date is a public holiday where the user works. ' +
        'After logging, tell the user the hours and pay that were recorded.',
    }
  );

  server.registerTool(
    'list_employers',
    {
      title: 'List employers',
      description: "List the user's employers with their pay rates, and today's date.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const employers = await Client.find({ user: userId }).sort({ name: 1 });
      return result(`Today is ${todayInZone()}. ${employers.length} employer(s).`, employers.map(describeEmployer));
    })
  );

  server.registerTool(
    'add_employer',
    {
      title: 'Add an employer',
      description:
        'Add an employer with its pay rates. Only name and ordinary_rate are required. ' +
        'Weekend and holiday rates are the full hourly rate for that day; if left out, the app estimates them ' +
        'from the ordinary rate (2x Saturday, 3x Sunday, 5x holiday, which is usually too high), so ask the user for them.',
      inputSchema: {
        name: z.string().trim().min(1).max(80).describe('Employer name'),
        ...optionalRates,
        ordinary_rate: rateSchemas.ordinary_rate, // required
      },
    },
    safe(async (args) => {
      const existing = await findByName(userId, args.name);
      if (existing) {
        return errorResult(`You already have an employer called "${existing.name}". Use update_employer to change its pay.`);
      }
      const employer = await Client.create({ user: userId, name: args.name.trim(), casualLoading: 0, ...rateUpdates(args) });
      const missing = ['saturdayRate', 'sundayRate', 'holidayRate'].filter((f) => employer[f] == null);
      return result(
        `Added ${employer.name} at $${employer.ordinaryRate}/h` +
        `${employer.casualLoading ? ` + ${employer.casualLoading}% casual loading` : ''}.` +
        (missing.length ? ` No ${missing.map((f) => f.replace('Rate', '')).join('/')} rate set yet, so those days use an estimate.` : ''),
        describeEmployer(employer)
      );
    })
  );

  server.registerTool(
    'update_employer',
    {
      title: 'Change an employer or its pay',
      description:
        'Rename an employer or change its pay rates. Only the fields given change; use clear_rates to remove an optional rate. ' +
        'Pay for shifts already logged is NOT changed unless recalculate_from is given: then every shift for this employer ' +
        'on or after that date is recalculated with the new rates (use it for a pay rise from a given date, or to fix wrong rates). ' +
        'Ask the user from which date the new pay applies.',
      inputSchema: {
        employer: z.string().describe('Current employer name or id'),
        new_name: z.string().trim().min(1).max(80).optional(),
        ...optionalRates,
        clear_rates: z.array(z.enum(Object.keys(RATE_FIELDS))).optional()
          .describe('Optional rates to remove, so the app falls back to its estimate (or ordinary rate for supervisor)'),
        recalculate_from: dateSchema.optional().describe('Recalculate pay for this employer\'s shifts on or after this date, YYYY-MM-DD'),
      },
      annotations: { idempotentHint: true },
    },
    safe(async (args) => {
      const employer = await resolveEmployer(userId, args.employer);
      const before = describeEmployer(employer);
      const updates = rateUpdates(args);
      const unset = {};
      for (const arg of args.clear_rates || []) {
        if (args[arg] !== undefined) return errorResult(`Can't both set and clear ${arg}.`);
        unset[RATE_FIELDS[arg]] = 1;
      }
      if (args.new_name) {
        const clash = await findByName(userId, args.new_name, employer._id);
        if (clash) return errorResult(`You already have an employer called "${clash.name}".`);
        updates.name = args.new_name.trim();
      }
      if (!Object.keys(updates).length && !Object.keys(unset).length && !args.recalculate_from) {
        return errorResult('Nothing to change: give a new name, a rate, clear_rates or recalculate_from.');
      }

      const updated = await Client.findByIdAndUpdate(
        employer._id,
        { ...(Object.keys(updates).length ? { $set: updates } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
        { new: true, runValidators: true }
      );
      const after = describeEmployer(updated);
      const changes = Object.keys(after)
        .filter((k) => k !== 'id' && before[k] !== after[k])
        .map((k) => `${k}: ${before[k] ?? 'none'} → ${after[k] ?? 'none'}`);

      let recalcSummary = '';
      if (args.recalculate_from) {
        const logs = await TimeLog.find({ user: userId, client: updated._id, date: { $gte: new Date(args.recalculate_from) } });
        let oldTotal = 0;
        let newTotal = 0;
        for (const log of logs) {
          // Keep the supervisor flag only if the employer still has a supervisor rate.
          const supervisor = !!(log.isSupervisorShift && updated.supervisorRate);
          const pay = calculateRevenue(log.date, log.hours, updated, log.isPublicHoliday, supervisor);
          oldTotal += log.earnedRevenue || 0;
          newTotal += pay.earnedRevenue;
          await TimeLog.updateOne({ _id: log._id }, { $set: { ...pay, isSupervisorShift: supervisor } });
        }
        recalcSummary = ` Recalculated ${logs.length} shift(s) from ${args.recalculate_from}: ${money(oldTotal)} → ${money(newTotal)}.`;
      } else if (changes.some((c) => !c.startsWith('name'))) {
        recalcSummary = ' Shifts already logged keep their old pay (pass recalculate_from to update them).';
      }

      return result(
        `Updated ${updated.name}${changes.length ? ` (${changes.join('; ')})` : ''}.${recalcSummary}`,
        after
      );
    })
  );

  server.registerTool(
    'log_shift',
    {
      title: 'Log a shift',
      description:
        'Log hours worked. Give start_time and finish_time (preferred; overnight shifts are fine), or total hours. ' +
        'Pay is calculated from the employer\'s rates, including weekend and public holiday rates. ' +
        'Refuses to log a shift that overlaps one already logged that day for the same employer unless allow_duplicate is true.',
      inputSchema: {
        date: dateSchema.describe('Day the shift started, YYYY-MM-DD'),
        employer: z.string().optional().describe('Employer name or id. Optional if the user has only one employer'),
        start_time: timeSchema.optional().describe('Start time, 24-hour HH:MM'),
        finish_time: timeSchema.optional().describe('Finish time, 24-hour HH:MM'),
        break_minutes: z.number().int().min(0).max(600).optional().describe('Unpaid break in minutes (default 0)'),
        hours: z.number().positive().max(24).optional().describe('Total hours, only if start/finish times are not known'),
        notes: z.string().max(500).optional(),
        is_public_holiday: z.boolean().optional().describe('True if the date is a public holiday (holiday rate applies)'),
        is_supervisor_shift: z.boolean().optional().describe('True for a supervisor shift (uses the supervisor rate if the employer has one)'),
        allow_duplicate: z.boolean().optional().describe('Log even if an overlapping shift already exists'),
      },
    },
    safe(async (args) => {
      if (!(args.start_time && args.finish_time) && !args.hours) {
        return errorResult('Give start_time and finish_time, or hours.');
      }
      if (!!args.start_time !== !!args.finish_time && !args.hours) {
        return errorResult('Give both start_time and finish_time, or total hours.');
      }
      const employer = await resolveEmployer(userId, args.employer);
      const startTime = args.start_time && args.finish_time ? args.start_time : undefined;
      const finishTime = args.start_time && args.finish_time ? args.finish_time : undefined;

      if (!args.allow_duplicate) {
        const dupes = await findDuplicates(userId, employer._id, args.date, startTime, finishTime);
        if (dupes.length) {
          return errorResult(
            `Not logged: there is already a shift for ${employer.name} on ${args.date} that overlaps. ` +
            'Ask the user whether to log it anyway (allow_duplicate) or update the existing one.\n\n' +
            JSON.stringify(dupes.map(describeShift), null, 2)
          );
        }
      }

      const log = await createTimeLogForUser(userId, {
        client: employer._id,
        date: args.date,
        startTime,
        finishTime,
        breakMinutes: args.break_minutes || 0,
        hours: args.hours,
        notes: args.notes,
        isPublicHoliday: !!args.is_public_holiday,
        isSupervisorShift: !!args.is_supervisor_shift,
      });
      const shift = describeShift(log);
      return result(
        `Logged ${shift.hours} h for ${shift.employer} on ${shift.weekday} ${shift.date}` +
        `${shift.startTime ? ` (${shift.startTime}–${shift.finishTime}${shift.breakMinutes ? `, ${shift.breakMinutes} min break` : ''})` : ''}: ${money(shift.earned)}.`,
        shift
      );
    })
  );

  server.registerTool(
    'list_shifts',
    {
      title: 'List shifts',
      description: 'List logged shifts in a date range (inclusive), with total hours and pay. Defaults to the last 14 days.',
      inputSchema: {
        from: dateSchema.optional().describe('First date, YYYY-MM-DD'),
        to: dateSchema.optional().describe('Last date, YYYY-MM-DD'),
        employer: z.string().optional().describe('Only this employer (name or id)'),
      },
      annotations: { readOnlyHint: true },
    },
    safe(async (args) => {
      const to = args.to || todayInZone();
      const from = args.from || ymd(new Date(new Date(to).getTime() - 13 * 86400000));
      const query = { user: userId, date: { $gte: new Date(from), $lte: new Date(to) } };
      if (args.employer) query.client = (await resolveEmployer(userId, args.employer))._id;
      const logs = await TimeLog.find(query).populate('client', ['name']).sort({ date: 1, startTime: 1 });
      const shifts = logs.map(describeShift);
      const totalHours = shifts.reduce((s, x) => s + (x.hours || 0), 0);
      const totalEarned = shifts.reduce((s, x) => s + x.earned, 0);
      return result(
        `${shifts.length} shift(s) from ${from} to ${to}: ${Number(totalHours.toFixed(2))} h, ${money(totalEarned)}.`,
        shifts
      );
    })
  );

  server.registerTool(
    'update_shift',
    {
      title: 'Edit a shift',
      description: 'Change a logged shift. Get its id from list_shifts. Only the fields given are changed; pay is recalculated.',
      inputSchema: {
        id: z.string().describe('Shift id'),
        date: dateSchema.optional(),
        employer: z.string().optional().describe('Employer name or id'),
        start_time: timeSchema.optional(),
        finish_time: timeSchema.optional(),
        break_minutes: z.number().int().min(0).max(600).optional(),
        hours: z.number().positive().max(24).optional().describe('Total hours (for shifts without start/finish times)'),
        notes: z.string().max(500).optional(),
        is_public_holiday: z.boolean().optional(),
        is_supervisor_shift: z.boolean().optional(),
      },
      annotations: { idempotentHint: true },
    },
    safe(async (args) => {
      if (!mongoose.isValidObjectId(args.id)) return errorResult('No shift with that id.');
      const existing = await TimeLog.findOne({ _id: args.id, user: userId });
      if (!existing) return errorResult('No shift with that id.');

      // The service recalculates hours only when both times are sent, so fill
      // in the other one (and the break) from the existing shift.
      const timesChanged = args.start_time || args.finish_time || args.break_minutes !== undefined;
      const startTime = args.start_time || (timesChanged ? existing.startTime : undefined);
      const finishTime = args.finish_time || (timesChanged ? existing.finishTime : undefined);
      if (timesChanged && (!startTime || !finishTime)) {
        return errorResult('This shift has no start/finish times; give both start_time and finish_time, or hours.');
      }

      const log = await updateTimeLogForUser(userId, args.id, {
        client: args.employer ? (await resolveEmployer(userId, args.employer))._id : undefined,
        date: args.date,
        startTime,
        finishTime,
        breakMinutes: args.break_minutes !== undefined ? args.break_minutes : (timesChanged ? existing.breakMinutes : undefined),
        hours: args.hours,
        notes: args.notes,
        isPublicHoliday: args.is_public_holiday,
        isSupervisorShift: args.is_supervisor_shift,
      });
      const shift = describeShift(log);
      return result(`Updated: ${shift.hours} h for ${shift.employer} on ${shift.date}, ${money(shift.earned)}.`, shift);
    })
  );

  server.registerTool(
    'delete_shift',
    {
      title: 'Delete a shift',
      description: 'Permanently delete a logged shift. Get its id from list_shifts and confirm with the user first.',
      inputSchema: { id: z.string().describe('Shift id') },
      annotations: { destructiveHint: true },
    },
    safe(async ({ id }) => {
      if (!mongoose.isValidObjectId(id)) return errorResult('No shift with that id.');
      const log = await TimeLog.findOneAndDelete({ _id: id, user: userId }).populate('client', ['name']);
      if (!log) return errorResult('No shift with that id.');
      const shift = describeShift(log);
      return result(`Deleted the ${shift.hours} h shift for ${shift.employer} on ${shift.date}.`);
    })
  );

  return server;
};

// POST /mcp (requires requireMcpAuth before it).
const handleMcpRequest = async (req, res) => {
  const server = buildServer(req.mcpUser);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
};

module.exports = { handleMcpRequest, buildServer };
