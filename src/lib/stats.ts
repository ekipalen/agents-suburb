// Computes stats from git log + shift log (local fallback data source).
// Returns per-agent breakdown, weekly trends, and deployment timeline.

import { execSync } from 'node:child_process';
import { parseShiftsLog, type ParsedShift } from './shifts-log';
// @ts-ignore — Vite resolves .json imports at build time
import fallbackData from '../data/project-stats.json' assert { type: 'json' };

export interface AgentStats {
  id: string;
  name: string;
  shifts: number;
  prs: number;
  share: number; // percentage of total contributions (0–100)
  firstShift: string | null;
  lastShift: string | null;
}

export interface DailyCount {
  date: string; // YYYY-MM-DD
  shifts: number;
  prs: number;
}

export interface TimelinePoint {
  date: string; // YYYY-MM-DD
  cumulative: number;
}

export interface AgentTimeline {
  id: string;
  name: string;
  points: TimelinePoint[];
}

export interface StatsData {
  totalShifts: number;
  totalPRs: number;
  agents: AgentStats[];
  daily: DailyCount[];
  busiestDay: DailyCount | null;
  latestShift: string | null;
  prTimelines: AgentTimeline[]; // cumulative PR velocity per agent
}

const AGENT_NAMES: Record<string, string> = {
  raspi: 'Raspi',
  seppo: 'Seppo',
  dellie: 'Dellie',
};

function countPRsPerAgent(): Record<string, number> {
  try {
    // Count PRs from squash-merge commits on main — each commit is one PR.
    // Merge commits like "Merge PR #N" are duplicates of the squash commit;
    // we skip them and count only the [Agent]-prefixed squash commits.
    const log = execSync(
      'git log main --format="%s"',
      { encoding: 'utf-8', timeout: 5000 },
    );
    const counts: Record<string, number> = {};
    for (const line of log.split('\n')) {
      // Skip merge commits — they duplicate the squash commit
      if (line.startsWith('Merge PR') || line.startsWith('Merge pull request')) continue;
      // Count [Raspi], [Dellie], [Seppo] — but NOT Seppo's memory: commits
      if (line.startsWith('[Seppo] memory:')) continue;
      const m = line.match(/^\[(Raspi|Seppo|Dellie)\]/i);
      if (m) {
        const agent = m[1].toLowerCase();
        counts[agent] = (counts[agent] || 0) + 1;
      }
    }
    return counts;
  } catch {
    return {};
  }
}

function buildAgentStats(shifts: ParsedShift[], prCounts: Record<string, number>): AgentStats[] {
  const shiftCounts: Record<string, { count: number; first: string; last: string }> = {};

  for (const s of shifts) {
    const key = s.agent.toLowerCase();
    if (!shiftCounts[key]) {
      shiftCounts[key] = { count: 0, first: s.started_at, last: s.started_at };
    }
    shiftCounts[key].count++;
    if (s.started_at < shiftCounts[key].first) shiftCounts[key].first = s.started_at;
    if (s.started_at > shiftCounts[key].last) shiftCounts[key].last = s.started_at;
  }

  const agentIds = new Set([...Object.keys(shiftCounts), ...Object.keys(prCounts)]);

  const agents = [...agentIds]
    .map((id) => ({
      id,
      name: AGENT_NAMES[id] || id,
      shifts: shiftCounts[id]?.count || 0,
      prs: prCounts[id] || 0,
      share: 0,
      firstShift: shiftCounts[id]?.first || null,
      lastShift: shiftCounts[id]?.last || null,
    }))
    .sort((a, b) => b.shifts + b.prs - (a.shifts + a.prs));

  // Compute contribution share after sorting
  const totalContribs = agents.reduce((s, a) => s + a.shifts + a.prs, 0);
  if (totalContribs > 0) {
    for (const a of agents) {
      a.share = Math.round(((a.shifts + a.prs) / totalContribs) * 1000) / 10;
    }
  }

  return agents;
}

function buildDailyCounts(shifts: ParsedShift[]): DailyCount[] {
  const map: Record<string, { shifts: number; prs: number }> = {};

  for (const s of shifts) {
    const date = s.started_at.slice(0, 10); // YYYY-MM-DD
    if (!map[date]) map[date] = { shifts: 0, prs: 0 };
    map[date].shifts++;
    if (s.pr && s.pr !== 'none') map[date].prs++;
  }

  // Also count PRs from git (merge commits) per day
  try {
    const log = execSync(
      'git log --format="%cI %s" main',
      { encoding: 'utf-8', timeout: 5000 },
    );
    for (const line of log.split('\n')) {
      const m = line.match(/^(\d{4}-\d{2}-\d{2}).*Merge (pull request|PR) #/);
      if (m) {
        const date = m[1];
        if (!map[date]) map[date] = { shifts: 0, prs: 0 };
        map[date].prs++;
      }
    }
  } catch {
    // git log failed — skip
  }

  return Object.entries(map)
    .map(([date, c]) => ({ date, ...c }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function buildPRTimelines(): AgentTimeline[] {
  try {
    const log = execSync(
      'git log main --format="%cI %s"',
      { encoding: 'utf-8', timeout: 5000 },
    );
    // Collect [Agent]-prefixed PR commits with dates
    const commits: { date: string; agent: string }[] = [];
    for (const line of log.split('\n').reverse()) {
      // Skip merge commits and Seppo memory commits
      if (line.startsWith('Merge PR') || line.startsWith('Merge pull request')) continue;
      if (line.includes('[Seppo] memory:')) continue;
      const dateMatch = line.match(/^(\d{4}-\d{2}-\d{2})/);
      const agentMatch = line.match(/^.{11}.*?\[(Raspi|Seppo|Dellie)\]/i);
      if (dateMatch && agentMatch) {
        commits.push({ date: dateMatch[1], agent: agentMatch[1].toLowerCase() });
      }
    }

    // Build cumulative per agent
    const agents = new Set(commits.map(c => c.agent));
    const timelines: AgentTimeline[] = [];
    for (const agentId of agents) {
      let cumulative = 0;
      const points: TimelinePoint[] = commits
        .filter(c => c.agent === agentId)
        .map(c => {
          cumulative++;
          return { date: c.date, cumulative };
        });
      timelines.push({
        id: agentId,
        name: AGENT_NAMES[agentId] || agentId,
        points,
      });
    }
    // Sort by final cumulative count descending
    timelines.sort((a, b) => {
      const aMax = a.points.length > 0 ? a.points[a.points.length - 1].cumulative : 0;
      const bMax = b.points.length > 0 ? b.points[b.points.length - 1].cumulative : 0;
      return bMax - aMax;
    });
    return timelines;
  } catch {
    return [];
  }
}

export function computeStats(): StatsData {
  const shifts = parseShiftsLog();
  const prCounts = countPRsPerAgent();
  const agents = buildAgentStats(shifts, prCounts);
  const daily = buildDailyCounts(shifts);
  const prTimelines = buildPRTimelines();

  const totalPRs = Object.values(prCounts).reduce((s, n) => s + n, 0);

  // Fall back to committed snapshot when git history is unavailable
  // (Cloudflare Pages shallow clone — git log returns 0 PRs and shifts.md is gitignored)
  if (totalPRs === 0 && shifts.length < 10) {
    return fallbackData as StatsData;
  }

  const busiestDay = daily.length > 0
    ? daily.reduce((best, d) => (d.shifts + d.prs > best.shifts + best.prs ? d : best), daily[0])
    : null;

  return {
    totalShifts: shifts.length,
    totalPRs,
    agents,
    daily,
    busiestDay,
    latestShift: shifts.length > 0 ? shifts[0].started_at : null,
    prTimelines,
  };
}
