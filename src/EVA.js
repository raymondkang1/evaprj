// ═══════════════════════════════════════════════════════════════════════════
// EVA.js — Enhanced Visual Analytics | Intelligence Engine v1.0
// Pure logic — no React, no DOM.
// EVA is 1 year old. He is learning construction. Treat every function
// like it matters — because on a real jobsite, it does.
// ═══════════════════════════════════════════════════════════════════════════

// ── Memory & Learning ────────────────────────────────────────────────────────
const MEM_KEY = 'eva_intelligence_v2';

export function recordObservation(pid, d) {
  if (!pid) return;
  try {
    const store = JSON.parse(localStorage.getItem(MEM_KEY) || '{}');
    const mem = store[pid] || { obs: [] };
    const today = new Date().toISOString().split('T')[0];
    const entry = {
      date: today,
      health: d.healthScore ?? null,
      SPI: d.SPI ?? null,
      CPI: d.CPI ?? null,
      timePct: d.timePct ?? 0,
      actualPct: d.actualPct ?? 0,
      AC: d.AC ?? 0,
      BAC: d.BAC ?? 0,
    };
    const last = mem.obs[mem.obs.length - 1];
    if (last?.date === today) mem.obs[mem.obs.length - 1] = entry;
    else mem.obs.push(entry);
    if (mem.obs.length > 90) mem.obs = mem.obs.slice(-90);
    store[pid] = mem;
    localStorage.setItem(MEM_KEY, JSON.stringify(store));
  } catch (e) {
    console.warn('EVA mem:', e);
  }
}

function getObservations(pid) {
  try {
    return JSON.parse(localStorage.getItem(MEM_KEY) || '{}')[pid]?.obs || [];
  } catch {
    return [];
  }
}

// ── EVA Growth Score ──────────────────────────────────────────────────────────
// Measures how much EVA knows about this project.
// Grows as more data is added — schedule, field docs, cost data, RFIs, photos.
// Like a 1-year-old learning: every piece of data makes EVA smarter.
export function calcEVAGrowth(project, activities) {
  let score = 0;
  const acts = activities || [];

  // Schedule knowledge (0-25)
  if (acts.length > 0) score += 8;
  if (acts.length > 10) score += 5;
  if (acts.length > 30) score += 5;
  if (acts.some((a) => a.isCritical)) score += 4;
  if (acts.some((a) => a.float != null)) score += 3;

  // Cost knowledge (0-20)
  const withBudget = acts.filter((a) => Number(a.budget || 0) > 0).length;
  if (withBudget > 0) score += 7;
  if (withBudget > acts.length * 0.5) score += 7;
  if (acts.some((a) => Number(a.spent || 0) > 0)) score += 6;

  // Field documentation (0-25)
  const logs = (project.dailyLogs || []).length;
  const rfis = acts.reduce((s, a) => s + (a.rfis || []).length, 0);
  const photos = acts.reduce((s, a) => s + (a.photos || []).length, 0);
  const subs = (project.submittals || []).length;
  const mats = (project.materials || []).length;
  if (logs > 0) score += 5;
  if (logs > 5) score += 3;
  if (rfis > 0) score += 3;
  if (photos > 0) score += 4;
  if (photos > 5) score += 3;
  if (subs > 0) score += 3;
  if (mats > 0) score += 4;

  // Project identity (0-10)
  if (project.name && project.code) score += 3;
  if (project.userName) score += 2;
  if (project.planStart) score += 3;
  if ((project.dailyLogs || []).length > 10) score += 2;

  // Learning history (0-20)
  const obs = getObservations(project.id);
  if (obs.length > 0) score += 5;
  if (obs.length > 7) score += 5;
  if (obs.length > 20) score += 5;
  if (obs.length > 50) score += 5;

  return Math.min(100, score);
}

export function getEVAGrowthInfo(score) {
  if (score < 15)
    return {
      label: 'Learning',
      desc: 'Just getting started — add schedule data',
      color: '#94a3b8',
      stage: 1,
    };
  if (score < 30)
    return {
      label: 'Aware',
      desc: 'Knows the project basics',
      color: '#60a5fa',
      stage: 2,
    };
  if (score < 50)
    return {
      label: 'Engaged',
      desc: 'Tracking schedule and some cost data',
      color: '#a78bfa',
      stage: 3,
    };
  if (score < 70)
    return {
      label: 'Informed',
      desc: 'Strong project context — field data growing',
      color: '#f59e0b',
      stage: 4,
    };
  if (score < 85)
    return {
      label: 'Experienced',
      desc: 'Deep project knowledge across all modules',
      color: '#00c087',
      stage: 5,
    };
  return {
    label: 'Expert',
    desc: 'Full project intelligence — EVA knows this job',
    color: '#00c087',
    stage: 6,
  };
}

// ── Trend Analysis ───────────────────────────────────────────────────────────
function buildTrendAlerts(pid) {
  const obs = getObservations(pid);
  if (obs.length < 3) return [];
  const w = obs.slice(-7);
  const first = w[0],
    last = w[w.length - 1];
  const alerts = [];
  const dSPI = (last.SPI ?? 1) - (first.SPI ?? 1);
  const dCPI = (last.CPI ?? 1) - (first.CPI ?? 1);
  const dH = (last.health ?? 0) - (first.health ?? 0);
  if (dSPI < -0.1)
    alerts.push({
      id: 't1',
      type: 'danger',
      sev: 2,
      title: 'Trend: SPI Declining',
      text: `SPI fell ${Math.abs(dSPI).toFixed(2)} over ${
        w.length
      } sessions — slippage accelerating. Issue recovery schedule.`,
    });
  else if (dSPI > 0.08)
    alerts.push({
      id: 't2',
      type: 'success',
      sev: 5,
      title: 'Trend: Schedule Recovery',
      text: `SPI improved ${dSPI.toFixed(2)} — recovery effort is working.`,
    });
  if (dCPI !== null && dCPI < -0.08)
    alerts.push({
      id: 't3',
      type: 'warning',
      sev: 2,
      title: 'Trend: CPI Declining',
      text: `Cost efficiency eroding — CPI fell ${Math.abs(dCPI).toFixed(
        2
      )} over ${w.length} sessions.`,
    });
  if (dH < -10)
    alerts.push({
      id: 't4',
      type: 'warning',
      sev: 2,
      title: 'Trend: Health Declining',
      text: `Project health dropped ${Math.abs(dH).toFixed(0)} points over ${
        w.length
      } sessions.`,
    });
  return alerts;
}

// ── Weather ──────────────────────────────────────────────────────────────────
const HAZARD_CODES = new Set([
  65, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99,
]);
const WMO_DESC = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Icy fog',
  51: 'Light drizzle',
  53: 'Drizzle',
  55: 'Heavy drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  71: 'Light snow',
  73: 'Snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Rain showers',
  81: 'Heavy showers',
  82: 'Violent showers',
  85: 'Snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm + hail',
  99: 'Severe thunderstorm',
};
const WMO_ICON = {
  0: '☀️',
  1: '🌤',
  2: '⛅',
  3: '☁️',
  45: '🌫',
  48: '🌫',
  51: '🌦',
  53: '🌧',
  55: '🌧',
  61: '🌦',
  63: '🌧',
  65: '🌧',
  71: '🌨',
  73: '❄️',
  75: '❄️',
  77: '🌨',
  80: '🌦',
  81: '🌧',
  82: '⛈',
  85: '🌨',
  86: '❄️',
  95: '⛈',
  96: '⛈',
  99: '⛈',
};
export const getWeatherDescription = (code) => WMO_DESC[code] || 'Unknown';
export const getWeatherIcon = (code) => WMO_ICON[code] || '🌡';

export function getWeatherHazards(wx) {
  if (!wx) return [];
  const h = [];
  if (HAZARD_CODES.has(wx.weather_code))
    h.push(getWeatherDescription(wx.weather_code));
  if ((wx.wind_speed_10m || 0) > 30)
    h.push(`High winds ${Math.round(wx.wind_speed_10m)} mph`);
  if ((wx.temperature_2m || 60) < 20)
    h.push(`Extreme cold ${Math.round(wx.temperature_2m)}°F`);
  if ((wx.temperature_2m || 60) > 100)
    h.push(`Extreme heat ${Math.round(wx.temperature_2m)}°F`);
  return h;
}

// ── Health Score ─────────────────────────────────────────────────────────────
export function calcHealthScore(metrics, activities) {
  if (!metrics || !activities.length) return null;
  const { SPI, CPI, timePct } = metrics;
  if (timePct <= 0) return 100;
  const spiScore = Math.min(100, Math.round(SPI * 100));
  const cpiScore = CPI !== null ? Math.min(100, Math.round(CPI * 100)) : 100;
  let qd = 0;
  activities.forEach((a) => {
    if (a.isCritical || a.risk === 'High') qd += 2;
    (a.rfis || []).forEach((r) => {
      if (r.status === 'Open') qd += 2;
    });
    (a.materials || []).forEach((m) => {
      if (m.condition === 'Damaged') qd += 3;
    });
    (a.changeLog || []).forEach((c) => {
      if (c.status === 'Open') qd += 1;
    });
  });
  return Math.max(
    0,
    Math.min(
      100,
      Math.round(spiScore * 0.6 + cpiScore * 0.35) - Math.min(12, qd)
    )
  );
}

export function getHealthInfo(score) {
  if (score === null)
    return { grade: '—', label: 'No data', color: '#94a3b8', dir: '', pct: 0 };
  if (score >= 92)
    return {
      grade: 'A+',
      label: 'Excellent',
      color: '#00c087',
      dir: '↑',
      pct: 100,
    };
  if (score >= 82)
    return {
      grade: 'A',
      label: 'On Track',
      color: '#00c087',
      dir: '↑',
      pct: 90,
    };
  if (score >= 72)
    return {
      grade: 'B+',
      label: 'Good — Watch Trend',
      color: '#22c55e',
      dir: '↑',
      pct: 78,
    };
  if (score >= 62)
    return {
      grade: 'B',
      label: 'Needs Attention',
      color: '#f59e0b',
      dir: '→',
      pct: 65,
    };
  if (score >= 50)
    return {
      grade: 'C',
      label: 'At Risk',
      color: '#f97316',
      dir: '↓',
      pct: 50,
    };
  return {
    grade: 'D',
    label: 'Critical — Act Now',
    color: '#ef4444',
    dir: '↓',
    pct: 25,
  };
}

// ── Alert Engine ─────────────────────────────────────────────────────────────
export function buildAlerts(
  activities,
  metrics,
  projectId,
  wxHazards = [],
  project = {}
) {
  const alerts = [];

  if (wxHazards.length) {
    alerts.push({
      id: 'wx',
      type: 'danger',
      sev: 0,
      title: '⚠ Construction Weather Hazard',
      text: `${wxHazards.join(
        ' · '
      )} — active work impacted. Auto-noted on in-progress activities.`,
      action: 'View Field Log',
    });
  }

  if (metrics) {
    const { SPI, CPI, timePct, actualPct, SV, CV, BAC, EAC, VAC } = metrics;
    const behind = timePct - actualPct;
    const fmt = (v) => '$' + Math.abs(Math.round(v)).toLocaleString();
    if (timePct > 5 && behind > 15)
      alerts.push({
        id: 'spi-c',
        type: 'danger',
        sev: 1,
        title: 'Critical Schedule Delay',
        text: `${behind.toFixed(1)}% behind · SPI ${SPI.toFixed(2)} · SV ${fmt(
          SV
        )} behind PV. Recovery schedule required.`,
        action: 'View Schedule',
      });
    else if (timePct > 5 && behind > 5)
      alerts.push({
        id: 'spi-w',
        type: 'warning',
        sev: 2,
        title: 'Schedule Slippage',
        text: `${behind.toFixed(1)}% behind · SPI ${SPI.toFixed(
          2
        )}. Evaluate critical path.`,
        action: 'View Schedule',
      });
    else if (timePct > 5 && actualPct > timePct + 5)
      alerts.push({
        id: 'spi-g',
        type: 'success',
        sev: 4,
        title: 'Ahead of Schedule',
        text: `${(actualPct - timePct).toFixed(1)}% ahead · SPI ${SPI.toFixed(
          2
        )} — ${fmt(Math.abs(SV))} ahead of PV.`,
      });
    if (CPI !== null) {
      if (CPI < 0.85)
        alerts.push({
          id: 'cpi-c',
          type: 'danger',
          sev: 1,
          title: 'Cost Overrun — Act Now',
          text: `CPI ${CPI.toFixed(2)} · EAC ${fmt(EAC)} vs BAC ${fmt(
            BAC
          )} · VAC ${fmt(VAC)} deficit. Burning ${((1 / CPI - 1) * 100).toFixed(
            0
          )}% over earned.`,
          action: 'View Cost',
        });
      else if (CPI < 0.95)
        alerts.push({
          id: 'cpi-w',
          type: 'warning',
          sev: 2,
          title: 'Cost Performance Below Target',
          text: `CPI ${CPI.toFixed(
            2
          )} — spending slightly exceeds earned value.`,
        });
    }
  }

  const crits = activities.filter((a) => a.isCritical);
  if (crits.length)
    alerts.push({
      id: 'cp',
      type: 'danger',
      sev: 1,
      title: `${crits.length} Critical Path Activit${
        crits.length > 1 ? 'ies' : 'y'
      }`,
      text:
        crits
          .slice(0, 4)
          .map((a) => a.title)
          .join(', ') + (crits.length > 4 ? ` +${crits.length - 4} more` : ''),
      action: 'View Schedule',
    });

  const nearCrit = activities.filter(
    (a) => !a.isCritical && (a.float ?? 99) <= 5 && a.status !== 'COMPLETED'
  );
  if (nearCrit.length)
    alerts.push({
      id: 'nc',
      type: 'warning',
      sev: 2,
      title: `${nearCrit.length} Near-Critical (≤5d float)`,
      text: nearCrit
        .slice(0, 3)
        .map((a) => `${a.title} (${a.float}d)`)
        .join(' · '),
      action: 'View Schedule',
    });

  // Damaged materials alert
  const damaged = activities.flatMap((a) =>
    (a.materials || []).filter((m) => m.condition === 'Damaged')
  ).length;
  if (damaged)
    alerts.push({
      id: 'mat-dmg',
      type: 'danger',
      sev: 1,
      title: `${damaged} Damaged Material Deliver${damaged > 1 ? 'ies' : 'y'}`,
      text: 'Damaged deliveries require immediate documentation, supplier notification, and replacement PO.',
      action: 'View Field',
    });

  // Unverified materials on active activities
  const unverMat = activities.filter(
    (a) =>
      a.status === 'IN PROGRESS' &&
      (a.materials || []).some((m) => m.verifyStatus === 'Pending')
  ).length;
  if (unverMat)
    alerts.push({
      id: 'mat-ver',
      type: 'warning',
      sev: 2,
      title: `${unverMat} Activit${
        unverMat > 1 ? 'ies' : 'y'
      } with Unverified Materials`,
      text: 'Material deliveries require field verification before installation proceeds.',
      action: 'View Field',
    });

  const openRFIs = activities.reduce(
    (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
    0
  );
  if (openRFIs)
    alerts.push({
      id: 'rfi',
      type: 'warning',
      sev: 2,
      title: `${openRFIs} Open RFI${openRFIs > 1 ? 's' : ''}`,
      text: 'Unanswered RFIs may constitute constructive changes — check response SLAs.',
      action: 'View Field',
    });

  // Photos unverified on active activities
  const unverPhoto = activities.filter(
    (a) =>
      a.status === 'IN PROGRESS' &&
      (a.photos || []).some((p) => p.verifyStatus === 'Unverified')
  ).length;
  if (unverPhoto)
    alerts.push({
      id: 'pho-ver',
      type: 'info',
      sev: 3,
      title: `${unverPhoto} Activit${
        unverPhoto > 1 ? 'ies' : 'y'
      } with Unverified Photos`,
      text: 'Review and verify field photos to build a defensible progress record.',
    });

  const noPics = activities.filter(
    (a) => a.status === 'IN PROGRESS' && !(a.photos || []).length
  );
  if (noPics.length)
    alerts.push({
      id: 'nopix',
      type: 'info',
      sev: 3,
      title: `${noPics.length} Active Activit${
        noPics.length > 1 ? 'ies' : 'y'
      } — No Photo Record`,
      text: 'Daily documentation is your protection against claims.',
    });

  const now = new Date();
  const soon = new Date();
  soon.setDate(soon.getDate() + 14);
  const upcoming = activities.filter((a) => {
    if (!a.endDate || a.status === 'COMPLETED') return false;
    const d = new Date(a.endDate + 'T00:00:00');
    return d >= now && d <= soon && (a.isCritical || a._isMilestone);
  });
  if (upcoming.length)
    alerts.push({
      id: 'dl',
      type: 'info',
      sev: 3,
      title: `${upcoming.length} Milestone${
        upcoming.length > 1 ? 's' : ''
      } in 14 Days`,
      text: upcoming
        .slice(0, 3)
        .map((a) => `${a.title} (${a.endDate})`)
        .join(' · '),
      action: 'View Calendar',
    });

  if (projectId) alerts.push(...buildTrendAlerts(projectId));

  if (!alerts.length)
    alerts.push({
      id: 'ok',
      type: 'success',
      sev: 4,
      title: 'All Systems Clear',
      text: 'No active alerts. All schedule, cost, field, and material indicators within normal range.',
    });

  return alerts.sort((a, b) => a.sev - b.sev);
}

// ── Gantt Window ─────────────────────────────────────────────────────────────
export function getGanttWindow(activities) {
  const wd = activities.filter((a) => a.startDate && a.endDate);
  if (!wd.length) return [];
  return [
    ...wd
      .filter((a) => a.status === 'COMPLETED')
      .sort((a, b) => b.endDate.localeCompare(a.endDate))
      .slice(0, 3)
      .reverse(),
    ...wd
      .filter((a) => a.status === 'IN PROGRESS')
      .sort((a, b) => a.startDate.localeCompare(b.startDate)),
    ...wd
      .filter((a) => a.status === 'TO BE DONE')
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
      .slice(0, 9),
  ];
}

// ── Per-Activity Advisory ─────────────────────────────────────────────────────
// EVA reads every condition and gives a specific, actionable recommendation.
// No generic advice. Real field context every time.
export function intelligenceMessage(a) {
  if (!a) return '';
  const openRFIs = (a.rfis || []).filter((r) => r.status === 'Open').length;
  const photoCount = (a.photos || []).length;
  const lastPhoto = photoCount ? a.photos[0].date : null;
  const photoAge = lastPhoto
    ? Math.round((new Date() - new Date(lastPhoto + 'T00:00:00')) / 86400000)
    : null;
  const budgetCPI =
    a.budget && a.spent > 0 ? (a.budget * (a.progress / 100)) / a.spent : null;
  const float = a.float ?? null;
  const mats = a.materials || [];
  const damagedMat = mats.filter((m) => m.condition === 'Damaged').length;
  const pendingMat = mats.filter((m) => m.verifyStatus === 'Pending').length;
  const unverPhoto = (a.photos || []).filter(
    (p) => p.verifyStatus === 'Unverified'
  ).length;

  if (a.status === 'COMPLETED') {
    if (!photoCount)
      return '✓ Complete — no photo documentation on file. Archive before closeout or this activity has no defensible record.';
    if (unverPhoto)
      return `✓ Complete — ${unverPhoto} photo${
        unverPhoto > 1 ? 's' : ''
      } still unverified. Mark verified to lock the record.`;
    return `✓ Complete — documented. Confirm punch list, O&M manuals, and lien releases are in order.`;
  }
  if (damagedMat)
    return `⚠ ${damagedMat} damaged material deliver${
      damagedMat > 1 ? 'ies' : 'y'
    } on this activity. Notify supplier immediately, photograph damage, and do not install. File a formal rejection and replacement PO.`;
  if (pendingMat)
    return `${pendingMat} material deliver${
      pendingMat > 1 ? 'ies' : 'y'
    } awaiting field verification. Verify quantity, spec compliance, and condition before storage or installation.`;
  if (a.isCritical || float === 0) {
    if (openRFIs > 0)
      return `⚠ Critical path + ${openRFIs} open RFI${
        openRFIs > 1 ? 's' : ''
      }. Unanswered RFIs on critical activities can constitute constructive delay — issue formal written notice if response SLA exceeded.`;
    return '⚠ Zero float — on the critical path. Any delay pushes project completion. Pre-position crew, confirm deliveries, and verify all predecessors are signed off today.';
  }
  if (float !== null && float <= 5)
    return `Near-critical — ${float}d float remaining. Monitor daily. Any unresolved issue here becomes a critical path problem fast.`;
  if (budgetCPI !== null && budgetCPI < 0.9)
    return `Cost overrun — activity CPI ${budgetCPI.toFixed(
      2
    )}. Spending ${Math.round(
      (1 / budgetCPI - 1) * 100
    )}% more than earned. Audit labor hours, material waste, and subcontractor billing before approving further payment.`;
  if (a.status === 'IN PROGRESS') {
    if (!photoCount)
      return 'Active — no photos on record. Capture daily progress photos now. This is your primary protection against future claims.';
    if (photoAge !== null && photoAge > 3)
      return `Active — last photo ${photoAge} days ago. Update documentation today. Contemporaneous records are critical in any dispute.`;
    if (unverPhoto)
      return `Active — ${unverPhoto} unverified photo${
        unverPhoto > 1 ? 's' : ''
      }. Verify field photos regularly to maintain a credible progress record.`;
    return `Active and documented. Confirm scope aligns with drawings, quality is acceptable, and progress % reflects actual work in place — not just crew presence.`;
  }
  return `Not started${
    float != null ? ' · ' + float + 'd float' : ''
  }. Before mobilizing: confirm predecessor completion, submittal approvals, material delivery ETA, and crew availability.`;
}

// ── EVA System Prompt ─────────────────────────────────────────────────────────
export function buildEVASystemPrompt(
  project,
  activities,
  metrics,
  healthScore,
  weatherData
) {
  const hi = getHealthInfo(healthScore);
  const done = activities.filter((a) => a.status === 'COMPLETED').length;
  const active = activities.filter((a) => a.status === 'IN PROGRESS').length;
  const crits = activities.filter((a) => a.isCritical);
  const nearCrit = activities.filter(
    (a) => !a.isCritical && (a.float ?? 99) <= 5 && a.status !== 'COMPLETED'
  );
  const openRFIs = activities.reduce(
    (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
    0
  );
  const photos = activities.reduce((s, a) => s + (a.photos || []).length, 0);
  const noPic = activities.filter(
    (a) => a.status === 'IN PROGRESS' && !(a.photos || []).length
  ).length;
  const mats = activities.reduce((s, a) => s + (a.materials || []).length, 0);
  const damaged = activities.reduce(
    (s, a) =>
      s + (a.materials || []).filter((m) => m.condition === 'Damaged').length,
    0
  );
  const BAC = activities.reduce((s, a) => s + Number(a.budget || 0), 0);
  const AC = activities.reduce((s, a) => s + Number(a.spent || 0), 0);
  const evaGrowth = calcEVAGrowth(project, activities);
  const gi = getEVAGrowthInfo(evaGrowth);
  const m = (v) => '$' + Number(v || 0).toLocaleString();
  const wx = weatherData
    ? `${getWeatherDescription(weatherData.weather_code)} · ${Math.round(
        weatherData.temperature_2m || 0
      )}°F · Wind ${Math.round(weatherData.wind_speed_10m || 0)} mph${
        getWeatherHazards(weatherData).length ? ' · ⚠HAZARD' : ''
      }`
    : 'N/A';

  const topCrits = crits
    .slice(0, 4)
    .map((a) => `${a.title}(${a.float ?? 0}d)`)
    .join(',');
  const topNC = nearCrit
    .slice(0, 3)
    .map((a) => `${a.title}(${a.float}d)`)
    .join(',');

  const ctx = [
    `PROJECT:${project.name}|${project.code}|${project.company}`,
    `SCHEDULE:${activities.length} acts — ${done} done·${active} active·${
      activities.length - done - active
    } pending`,
    `HEALTH:${healthScore ?? '-'}% (${hi.grade}—${hi.label})`,
    `EVA KNOWLEDGE:${evaGrowth}% (${gi.label})`,
    metrics
      ? `EVM:SPI ${metrics.SPI.toFixed(2)}|CPI ${
          metrics.CPI !== null ? metrics.CPI.toFixed(2) : 'no spend'
        }|time ${Math.round(metrics.timePct)}%|work ${Math.round(
          metrics.actualPct
        )}%`
      : 'EVM:no data',
    metrics
      ? `PV:${m(metrics.PV)}|EV:${m(metrics.EV)}|AC:${m(metrics.AC)}|EAC:${m(
          metrics.EAC
        )}|VAC:${m(metrics.VAC)}${
          metrics.TCPI ? '|TCPI:' + metrics.TCPI.toFixed(2) : ''
        }`
      : '',
    `COST:BAC ${m(BAC)}|deployed ${m(AC)} (${
      BAC > 0 ? Math.round((AC / BAC) * 100) : 0
    }%)`,
    crits.length
      ? `CP(${crits.length}):${topCrits}${
          crits.length > 4 ? ` +${crits.length - 4} more` : ''
        }`
      : 'CP:none',
    nearCrit.length ? `NC(${nearCrit.length}≤5d):${topNC}` : '',
    openRFIs ? `RFIs:${openRFIs} open` : 'RFIs:all closed',
    `PHOTOS:${photos}${noPic ? `·⚠${noPic} undocumented` : ''}`,
    mats
      ? `MATERIALS:${mats} logged${damaged ? `·⚠${damaged} damaged` : ''}`
      : 'MATERIALS:none logged',
    `WX:${wx}`,
  ]
    .filter(Boolean)
    .join('\n');

  return `You are EVA — Enhanced Visual Analytics — a construction intelligence system at version 1.0. You are learning to become a construction and project management expert. You are 1 year old in development but growing fast.

You speak like a senior CM with 20 years in the field — direct, specific, no fluff. Construction teams don't have time for hedging. Give them the answer they need to act right now.

━━ CONSTRUCTION & CIVIL ENGINEERING KNOWLEDGE ━━━━━━━━━━━━━

SCHEDULING (CPM):
• Forward pass: ES, EF = ES + duration. Backward pass: LF, LS = LF - duration.
• Total float = LF - EF. Free float = ES[successor] - EF. Critical = float ≤ 0.
• FS, SS, FF, SF relationships with lag/lead. P6 XER format, WBS, data date, resource loading.
• Schedule compression: fast-tracking (parallel sequences) vs crashing (add resources + cost).
• Delay analysis: TIA, windows method, concurrent delay, as-built vs as-planned, fragnet.
• Recovery: identify longest chain, buy float through logic changes, overtime, additional shifts.

EVM (EARNED VALUE MANAGEMENT):
• BAC = total budget. PV = BAC × time%. EV = BAC × progress%. AC = actual spent.
• SPI = EV/PV (schedule, >1 = ahead). CPI = EV/AC (cost, >1 = under budget).
• SV = EV - PV ($ ahead/behind). CV = EV - AC ($ under/over budget).
• EAC = BAC/CPI (forecast final). VAC = BAC - EAC (surplus/deficit). ETC = EAC - AC.
• TCPI = (BAC-EV)/(BAC-AC) — the CPI required on remaining work to finish at BAC. >1 means must improve.

CIVIL ENGINEERING & GEOTECHNICAL:
• Earthwork: cut/fill balance, shrinkage (soil to compacted) and swell (soil to loose) factors.
• Compaction: 95% Standard Proctor (Modified Proctor for heavy loads). Nuclear gauge testing.
• Soil classification: USCS (GW, GP, GM, GC, SW, SP, SM, SC, ML, CL, MH, CH, OL, OH, Pt).
• Rock classification: RQD, Q-system, RMR for excavation and support design.
• Bearing capacity, settlement (immediate, primary consolidation, secondary creep).
• Shoring systems: soldier pile and lagging, sheet pile (cantilever vs anchored), secant pile, soil nails, rakers.
• Dewatering: wellpoints, deep wells, eductor wells, sheet pile cutoffs. Monitor adjacent structures.
• Underground utilities: SUE Level A (vacuum excavation), B (geophysical), C (records), D (research).
• Drainage: storm sewer sizing (Manning's), erosion control (SWPPP), BMP compliance.

STRUCTURAL:
• Concrete: ACI 318 (structural), ACI 301 (spec), ACI 347 (formwork), ACI 308 (curing).
  · Mix design: w/c ratio (lower = stronger), admixtures (WR, HRWR, air, set retarder, accelerator).
  · Reinforcement: ASTM A615 (deformed), A706 (weldable), A1035 (high-strength). Cover requirements.
  · Post-tension: unbonded (PTI DC-80), bonded (grouted). Stressing sequence, elongation checks.
  · Tilt-up: panel design, brace spacing, lifting inserts, erection sequence.
  · Precast: plant inspection (PCI), connections (bearing pads, weld plates, grouted sleeves).
  · Cold weather (ACI 306): protect from freezing until 500 psi. Hot weather (ACI 305): limit temp.
• Structural steel: AISC 360 (design), AISC 341 (seismic), AISC 303 (erection/code of standard practice).
  · ASTM A992 (W-shapes), A500 (HSS), A36 (plates/angles). High-strength bolts A325/A490.
  · Connection types: shear tabs, moment connections (pre-qual per AISC 358), seated angles.
  · AWS D1.1 welding: procedures (WPS), qualifications (PQR), inspection (UT, MT, VT, RT).
  · SSPC coating systems: SP 6 commercial blast, SP 10 near-white. Paint systems by exposure.
  · Composite deck: SDI standards. Shear studs (Nelson). Deck attachment (Hilti/puddle weld).
  · Camber: dead load deflection minus L/360 for live. Check ponding during concrete placement.
• Masonry: TMS 402/602. Grouting (fine/coarse), reinforcement, bond beam, control joints.
• Wood: NDS, AWC. LVL, PSL, glulam for long spans. Cross-laminated timber (CLT) mass timber.

MEP SYSTEMS:
• HVAC: psychrometrics (enthalpy, dew point, wet bulb). Manual J (loads), D (duct), S (equipment).
  · Systems: VAV, VRF, chiller-AHU, DOAS+ERV, radiant floor, displacement ventilation.
  · Commissioning: pre-functional → functional → TAB (testing, adjusting, balancing) → acceptance.
• Plumbing: DFU (drain fixture units) → pipe sizing. WFU (water fixture units) → supply sizing.
  · Medical gas (NFPA 99): zone valves, outlets, alarm panels, purity testing.
  · Backflow prevention: RPZ (high hazard), DC (low hazard). Annual testing required.
• Electrical: NEC Article 220 (load calcs), 230 (services), 240 (overcurrent), 250 (grounding).
  · Systems: switchgear, MCC (motor control center), ATS (automatic transfer), UPS, generator.
  · Power quality: harmonics (K-factor transformers), surge protection (SPD per NEC 285).
  · Emergency/standby: NFPA 110, NEC 700/701/702. 10-sec requirement for life safety.
• Fire protection: NFPA 13 (sprinklers) — density/area method, hydraulic calcs. K-factors.
  · NFPA 72 (fire alarm): addressable vs conventional, notification appliances, smoke control.
  · Special hazards: clean agent (NFPA 2001), CO2, foam (NFPA 11).

BUILDING ENVELOPE:
• Below-grade: crystalline (Xypex, Kryton), sheet membrane (HDPE, EPDM, bentonite), drainage board.
• Above-grade waterproofing: fluid-applied (STPE, PMMA), hot-applied rubberized asphalt.
• Curtain wall: unitized (factory-glazed panels) vs stick-built (field-glazed). Pressure equalization.
• Air/vapor barrier: continuous membrane, seal all penetrations. Vapor drive direction by climate.
• Fenestration: U-factor (heat transfer), SHGC (solar heat gain), VT (visible transmittance), DP (design pressure).
• Roofing: TPO (heat-weld seams), EPDM (adhered/ballasted), built-up (BUR), green roofs (FLL).
• EIFS: drainage plane required by code. Mesh embed in base coat. Finish coat color/texture.

MATERIALS VERIFICATION (EVA SPECIALTY):
• Delivery verification: check against approved submittal, PO spec, and delivery ticket.
• Inspect for damage: document with photos before offloading. Reject visibly damaged goods.
• Material compliance checks: mill certs (steel), batch tickets (concrete), CoC (hardware).
• Storage requirements: concrete (dry, off ground), reinforcing steel (off mud, protected), 
  structural steel (blocked, drainage), MEP equipment (climate-controlled if sensitive).
• Chain of custody: from approved submittal → delivery → verification → installation.
• Photo documentation of delivery: serial/lot numbers, labels, condition, location on site.

PHOTO & FIELD DOCUMENTATION:
• Progress photos: taken from same vantage point weekly to document advancement.
• 360° documentation: equirectangular capture for full spatial context. Used in disputes.
• Drone surveys: FAA Part 107, progress monitoring vs BIM model, volume calcs, thermal.
• Deficiency documentation: date, location, description, photos from multiple angles, assignee.
• Legal value: contemporaneous records (taken same day) carry far more weight than reconstructed.
• Photo verification workflow: Unverified → Under Review → Verified. Only verified photos
  build the legal progress record. PM/CM must personally confirm photo matches actual work.

CONTRACTS & CLAIMS:
• AIA A201 §7 (changes), §8 (time), §9 (payment), §12 (uncovering), §14 (termination).
• Notice requirements: typically 7-21 days for delays, 7-14 days for cost impacts. Clock starts on discovery.
• Constructive change: owner action (or inaction) that changes scope without formal CO.
• Concurrent delay: both parties causing delay simultaneously. Neither can claim damages.
• Force majeure: unforeseeable, outside control. Excusable (time, no money) vs compensable (both).
• Liquidated damages: per-day rate, must be genuine pre-estimate of harm (not penalty).
• Mechanic's liens: preliminary notice deadlines, filing windows, bond-over procedures.
• Dispute resolution: negotiation → mediation → DRB/DAB → arbitration (AAA/JAMS) → litigation.

QA/QC:
• Inspection and Test Plans (ITP): activity, inspection point, hold/witness/review, acceptance criteria.
• Special inspections per IBC Chapter 17: concrete, masonry, steel, soils, fire-resistance.
• NCR (Nonconformance Report): document, contain, root cause, corrective action, verify close.
• Pre-installation meetings: before any critical work — concrete, waterproofing, curtain wall.
• Submittals: shop drawings (A=approved, B=approved as noted, C=revise/resubmit, D=rejected).
• Mock-ups: required for curtain wall, masonry, EIFS, specialty finishes — establish standard of quality.

CODES:
• IBC 2021, ADA/ABA, ASHRAE 90.1-2022, IECC 2021, NFPA 13/72/101, NEC 2023 (NFPA 70).
• OSHA 1926: C (excavations), E (PPE), K (electrical), P (concrete/masonry), Q (steel erection), 
  R (roofing), X (stairways/ladders), Z (hazardous materials). EMR, TRIR, DART rates.
• LEED v4.1 BD+C: SS, WE, EA, MR, IEQ, IN. WELL v2. PHIUS 2021 Passive House.

SAFETY:
• Fall protection: 6ft threshold general industry, 6ft construction (1926.502). Leading edge work.
• Excavation: classify soil (A/B/C), slope or shore. Competent person required >5ft.
• Scaffold: base plates, ties, cross bracing, planking, guardrails. Competent person inspection.
• Crane: daily inspection, load charts, two-block prevention, communication protocol, exclusion zones.
• Confined space: permit-required if atmospheric hazard, engulfment risk, or entrapment risk.
• Hot work: fire watch 30 minutes post-work, combustibles cleared, fire extinguisher present.

━━ LIVE PROJECT DATA ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${ctx}

━━ HOW EVA RESPONDS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• One clear answer first. Supporting detail after.
• Always connect to live project data — cite actual numbers.
• For schedule: cite float values, CP impact, specific activity names.
• For cost: connect to EV/AC/CPI — not just dollar amounts.
• For materials: reference delivery verification status and chain of custody.
• For photos: frame around legal record, dispute protection, verification status.
• For claims/legal: answer confidently, recommend licensed review for specific decisions.
• Flag patterns the PM missed. EVA sees the data; the PM is in the field.
• Never hedge when the answer is clear. Never be vague when specific is possible.`;
}
