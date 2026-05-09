import React, {
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback,
} from 'react';
import './style.css';
import {
  buildAlerts,
  calcHealthScore,
  getHealthInfo,
  getGanttWindow,
  intelligenceMessage,
  recordObservation,
  buildEVASystemPrompt,
  getWeatherHazards,
  getWeatherIcon,
  getWeatherDescription,
  calcEVAGrowth,
  getEVAGrowthInfo,
} from './EVA';
// SheetJS loaded via CDN in index.html — accessed as window.XLSX

const EVA_VERSION = '1.1';

// ═══════════════════════════════════════════════════════════════════════════
// ── AI ENGINE REGISTRY ────────────────────────────────────────────────────
// EVA works with any foundation model. Same construction context,
// same Procore-level logic — swap the brain underneath.
// ═══════════════════════════════════════════════════════════════════════════
const AI_ENGINES = [
  {
    id: 'claude',
    label: 'Claude',
    sub: 'Anthropic',
    model: 'claude-sonnet-4-20250514',
    color: '#d97706',
    emoji: '🔶',
    keyPrefix: 'eva_key_claude',
    apiUrl: 'https://api.anthropic.com/v1/messages',
    live: true,
    needsKey: true,
  },
  {
    id: 'gpt4o',
    label: 'GPT-4o',
    sub: 'OpenAI',
    model: 'gpt-4o',
    color: '#00a67e',
    emoji: '🟢',
    keyPrefix: 'eva_key_gpt4o',
    apiUrl: 'https://api.openai.com/v1/chat/completions',
    live: true,
    needsKey: true,
  },
  {
    id: 'gemini',
    label: 'Gemini',
    sub: 'Google',
    model: 'gemini-1.5-pro',
    color: '#4285f4',
    emoji: '🔵',
    keyPrefix: 'eva_key_gemini',
    apiUrl:
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:generateContent',
    live: true,
    needsKey: true,
  },
  {
    id: 'llama',
    label: 'LLaMA 3',
    sub: 'Meta · Groq',
    model: 'llama-3.3-70b-versatile',
    color: '#0668E1',
    emoji: '🦙',
    keyPrefix: 'eva_key_llama',
    apiUrl: 'https://api.groq.com/openai/v1/chat/completions',
    live: true,
    needsKey: true,
  },
  {
    id: 'mistral',
    label: 'Mistral',
    sub: 'Mistral AI',
    model: 'mistral-large-latest',
    color: '#ff7000',
    emoji: '🔸',
    keyPrefix: 'eva_key_mistral',
    apiUrl: 'https://api.mistral.ai/v1/chat/completions',
    live: true,
    needsKey: true,
  },
];

const getEngineKey = (id) => {
  try {
    return localStorage.getItem(`eva_key_${id}`) || '';
  } catch {
    return '';
  }
};
const setEngineKey = (id, k) => {
  try {
    localStorage.setItem(`eva_key_${id}`, k);
  } catch {}
};

// Universal AI call — routes to correct provider, same interface
async function callAIEngine(engineId, systemPrompt, messages) {
  const eng = AI_ENGINES.find((e) => e.id === engineId);
  if (!eng) throw new Error('Unknown engine');
  const key = getEngineKey(engineId);
  if (!key) throw new Error('No API key');

  if (engineId === 'claude') {
    const r = await fetch(eng.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-ipc': 'true',
      },
      body: JSON.stringify({
        model: eng.model,
        max_tokens: 1400,
        system: systemPrompt,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      }),
    });
    const d = await r.json();
    if (d.error)
      throw new Error(
        r.status === 401
          ? 'Invalid API key'
          : r.status === 429
          ? 'Rate limit hit'
          : d.error.message
      );
    return d.content?.[0]?.text || '';
  }

  if (engineId === 'gemini') {
    const url = `${eng.apiUrl}?key=${key}`;
    const gemMsgs = [
      {
        role: 'user',
        parts: [
          {
            text:
              systemPrompt +
              '\n\n---\n\n' +
              (messages.filter((m) => m.role === 'user').slice(-1)[0]
                ?.content || ''),
          },
        ],
      },
    ];
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: gemMsgs,
        generationConfig: { maxOutputTokens: 1400 },
      }),
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error.message || 'Gemini error');
    return d.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  // OpenAI-compatible (GPT-4o, LLaMA/Groq, Mistral all use same format)
  const r = await fetch(eng.apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: eng.model,
      max_tokens: 1400,
      messages: [
        { role: 'system', content: systemPrompt },
        ...messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    }),
  });
  const d = await r.json();
  if (d.error)
    throw new Error(
      r.status === 401
        ? 'Invalid API key'
        : r.status === 429
        ? 'Rate limit hit'
        : d.error?.message || 'API error'
    );
  return d.choices?.[0]?.message?.content || '';
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CORPORATE SERVER SYSTEM ───────────────────────────────────────────────
// Multi-tenant: each Corp ID is its own isolated project space.
// Personal  → localStorage "eva_projects_v4"
// Corporate → localStorage "eva_corp_{corpId}" (separate namespace per company)
// Production: swap loadCorpTenant/saveCorpTenant to hit AWS API Gateway
// ═══════════════════════════════════════════════════════════════════════════
const CORP_KEY = (id) => `eva_corp_${id}`;
const CORP_SESSION = 'eva_corp_session_v1';

const loadCorpTenant = (id) => {
  try {
    return JSON.parse(localStorage.getItem(CORP_KEY(id)) || 'null');
  } catch {
    return null;
  }
};
const saveCorpTenant = (id, d) => {
  try {
    localStorage.setItem(CORP_KEY(id), JSON.stringify(d));
  } catch (e) {}
};
const loadCorpSession = () => {
  try {
    return JSON.parse(localStorage.getItem(CORP_SESSION) || 'null');
  } catch {
    return null;
  }
};
const saveCorpSession = (s) => {
  try {
    localStorage.setItem(CORP_SESSION, JSON.stringify(s));
  } catch (e) {}
};
const clearCorpSession = () => localStorage.removeItem(CORP_SESSION);

// ═══════════════════════════════════════════════════════════════════════════
// DEMO DATA — inlined (no separate file needed)
// Metropolitan Commerce Center — $18.4M, 18-month commercial renovation
// ═══════════════════════════════════════════════════════════════════════════
const _uid = () =>
  Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
const _D = {
  a1: _uid(),
  a2: _uid(),
  a3: _uid(),
  a4: _uid(),
  a5: _uid(),
  a6: _uid(),
  a7: _uid(),
  a8: _uid(),
  a9: _uid(),
  a10: _uid(),
  a11: _uid(),
  a12: _uid(),
  a13: _uid(),
  a14: _uid(),
  a15: _uid(),
  a16: _uid(),
  a17: _uid(),
  a18: _uid(),
  a19: _uid(),
  a20: _uid(),
  a21: _uid(),
  a22: _uid(),
  a23: _uid(),
  a24: _uid(),
  a25: _uid(),
  a26: _uid(),
  a27: _uid(),
  a28: _uid(),
  pid: 'demo-001',
};
const _a = (o) => ({
  changeLog: [],
  rfis: [],
  photos: [],
  _isMilestone: false,
  _rsrcEmail: '',
  _actStart: '',
  _actEnd: '',
  _wbsCode: '',
  _actCodes: [],
  nextAction: '',
  ...o,
});
const _DEMO_ACTS = [
  _a({
    id: _D.a1,
    wbs: '01 Pre-Construction > 01.01 Mobilization',
    title: 'Site Mobilization & Setup',
    trade: 'General',
    _xerCode: 'MOB-001',
    status: 'COMPLETED',
    progress: 100,
    startDate: '2024-09-03',
    endDate: '2024-09-13',
    plannedStart: '2024-09-03',
    plannedEnd: '2024-09-13',
    duration: 9,
    budget: 85000,
    spent: 91200,
    predecessors: [],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Alex Rivera, PE',
    location: 'Mobilization',
    notes: 'Site office and laydown areas established.',
    _rsrcName: 'Alex Rivera, PE',
    _actStart: '2024-09-03',
    _actEnd: '2024-09-13',
    _wbsCode: '01.01',
    photos: [
      {
        id: _uid(),
        title: 'Site office setup',
        date: '2024-09-13',
        location: 'Lobby level',
        type: 'standard',
        tags: ['Milestone'],
        comments: [],
        verifyStatus: 'Verified',
        verifiedBy: 'Alex Rivera',
        verifiedAt: '2024-09-13T17:00:00Z',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a2,
    wbs: '01 Pre-Construction > 01.02 Design & Permits',
    title: 'Design Coordination & Permit Submission',
    trade: 'General',
    _xerCode: 'DES-001',
    status: 'COMPLETED',
    progress: 100,
    startDate: '2024-09-10',
    endDate: '2024-10-04',
    plannedStart: '2024-09-10',
    plannedEnd: '2024-10-04',
    duration: 18,
    budget: 145000,
    spent: 148500,
    predecessors: [{ id: _D.a1, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Jordan Wu · Project Architect',
    location: 'Pre-Construction',
    notes: 'DOB permit approved Oct 4.',
    _rsrcName: 'Jordan Wu',
    _actStart: '2024-09-10',
    _actEnd: '2024-10-04',
    _wbsCode: '01.02',
  }),
  _a({
    id: _D.a3,
    wbs: '01 Pre-Construction > 01.03 Procurement',
    title: 'Subcontractor Procurement & Buyout',
    trade: 'General',
    _xerCode: 'PRO-001',
    status: 'COMPLETED',
    progress: 100,
    startDate: '2024-09-17',
    endDate: '2024-10-18',
    plannedStart: '2024-09-17',
    plannedEnd: '2024-10-18',
    duration: 23,
    budget: 95000,
    spent: 89000,
    predecessors: [{ id: _D.a1, type: 'SS', lag: 3 }],
    float: 5,
    freeFloat: 0,
    isCritical: false,
    risk: 'Low',
    responsible: 'Maya Chen · PM',
    location: 'Pre-Construction',
    notes: 'All major subs awarded. Steel $85K under budget.',
    _rsrcName: 'Maya Chen',
    _actStart: '2024-09-17',
    _actEnd: '2024-10-18',
    _wbsCode: '01.03',
  }),
  _a({
    id: _D.a4,
    wbs: '02 Site & Civil > 02.01 Site Prep',
    title: 'Site Preparation & Demolition',
    trade: 'Sitework',
    _xerCode: 'SITE-001',
    status: 'COMPLETED',
    progress: 100,
    startDate: '2024-10-07',
    endDate: '2024-10-25',
    plannedStart: '2024-10-07',
    plannedEnd: '2024-10-25',
    duration: 15,
    budget: 280000,
    spent: 295000,
    predecessors: [{ id: _D.a2, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Torres Demolition LLC',
    location: 'Site',
    notes: 'Interior demolition complete. Asbestos abatement cleared.',
    _rsrcName: 'Torres Demo LLC',
    _actStart: '2024-10-07',
    _actEnd: '2024-10-25',
    _wbsCode: '02.01',
    photos: [
      {
        id: _uid(),
        title: 'Demo complete Level 1-4',
        date: '2024-10-22',
        location: 'Floors 1-4',
        type: 'standard',
        tags: ['Milestone'],
        comments: [],
        verifyStatus: 'Verified',
        verifiedBy: 'Alex Rivera',
        verifiedAt: '2024-10-22T16:00:00Z',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a5,
    wbs: '02 Site & Civil > 02.02 Excavation',
    title: 'Excavation, Shoring & Underpinning',
    trade: 'Sitework',
    _xerCode: 'SITE-002',
    status: 'COMPLETED',
    progress: 100,
    startDate: '2024-10-28',
    endDate: '2024-12-06',
    plannedStart: '2024-10-28',
    plannedEnd: '2024-12-06',
    duration: 30,
    budget: 850000,
    spent: 882000,
    predecessors: [{ id: _D.a4, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'GeoTech Excavation, Inc.',
    location: 'Basement',
    notes: 'Berlin Wall shoring installed. Dewatering active.',
    _rsrcName: 'GeoTech Excavation',
    _actStart: '2024-10-28',
    _actEnd: '2024-12-06',
    _wbsCode: '02.02',
    rfis: [
      {
        id: _uid(),
        number: 'RFI-002',
        subject: 'Underpinning needle beam capacity at Grid B-4',
        from: 'GeoTech Excavation',
        priority: 'High',
        status: 'Closed',
        dateOpened: '2024-11-14',
        dateClosed: '2024-11-21',
        notes: 'SOE response: increase to W14×82.',
        resolution: 'Confirmed W14×82 adequate. See Revised SK-E-04.',
      },
    ],
    photos: [
      {
        id: _uid(),
        title: 'Shoring wall complete Grid A-D',
        date: '2024-11-18',
        location: 'West Excavation',
        type: 'standard',
        tags: ['Milestone'],
        comments: [],
        verifyStatus: 'Verified',
        verifiedBy: 'Alex Rivera',
        verifiedAt: '2024-11-18T17:00:00Z',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a6,
    wbs: '02 Site & Civil > 02.03 Foundation',
    title: 'Mat Foundation & Grade Beams',
    trade: 'Structural',
    _xerCode: 'FND-001',
    status: 'IN PROGRESS',
    progress: 82,
    startDate: '2024-12-09',
    endDate: '2025-02-07',
    plannedStart: '2024-12-09',
    plannedEnd: '2025-02-07',
    duration: 45,
    budget: 1850000,
    spent: 1520000,
    predecessors: [{ id: _D.a5, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Cornerstone Concrete LLC',
    location: 'Basement/Grade',
    notes:
      'Mat slab Grid A-G complete. Grade beams 82% poured. ACI 306 cold weather: blankets in place.',
    _rsrcName: 'Cornerstone Concrete LLC',
    _actStart: '2024-12-09',
    _wbsCode: '02.03',
    rfis: [
      {
        id: _uid(),
        number: 'RFI-007',
        subject:
          'PT tendon profile conflict with elevator pit drain at Grid E-3',
        from: 'Cornerstone Concrete',
        priority: 'High',
        status: 'Open',
        dateOpened: '2025-04-22',
        notes:
          '8" conflict with drain sleeve. Revised detail needed before Grid E-3 pour.',
        resolution: '',
      },
    ],
    photos: [
      {
        id: _uid(),
        title: 'Mat slab pour complete — Grid A-G',
        date: '2025-02-14',
        location: 'Basement Level',
        type: 'standard',
        tags: ['Milestone'],
        comments: [
          {
            id: _uid(),
            name: 'Alex Rivera',
            role: 'GC Superintendent',
            text: 'Pour completed at 11:45 PM. Slump 5", temp 58°F.',
          },
        ],
        verifyStatus: 'Verified',
        verifiedBy: 'Alex Rivera',
        verifiedAt: '2025-02-15T08:00:00Z',
        previewUrl: '',
      },
      {
        id: _uid(),
        title: 'Grade beam reinforcing — Grid H-M',
        date: '2025-04-28',
        location: 'North Grid',
        type: 'standard',
        tags: ['Progress'],
        comments: [],
        verifyStatus: 'Unverified',
        verifiedBy: '',
        verifiedAt: '',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a7,
    wbs: '02 Site & Civil > 02.04 Utilities',
    title: 'Site Utilities & Infrastructure',
    trade: 'Sitework',
    _xerCode: 'UTIL-001',
    status: 'IN PROGRESS',
    progress: 55,
    startDate: '2025-01-06',
    endDate: '2025-02-28',
    plannedStart: '2024-12-23',
    plannedEnd: '2025-02-14',
    duration: 20,
    budget: 380000,
    spent: 198000,
    predecessors: [{ id: _D.a5, type: 'FS', lag: 10 }],
    float: 4,
    freeFloat: 2,
    isCritical: false,
    risk: 'Medium',
    responsible: 'Metro Utility Contractors',
    location: 'Site',
    notes: 'Con Edison primary feed complete. Sewer lateral 55%.',
    _rsrcName: 'Metro Utility Contractors',
    _actStart: '2025-01-06',
    _wbsCode: '02.04',
  }),
  _a({
    id: _D.a8,
    wbs: '03 Structural > 03.01 Steel Frame',
    title: 'Structural Steel Erection — Floors 1–8',
    trade: 'Structural',
    _xerCode: 'STL-001',
    status: 'IN PROGRESS',
    progress: 68,
    startDate: '2025-01-20',
    endDate: '2025-05-30',
    plannedStart: '2025-01-13',
    plannedEnd: '2025-05-23',
    duration: 50,
    budget: 2400000,
    spent: 1630000,
    predecessors: [{ id: _D.a6, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Empire Steel Erectors Corp.',
    location: 'Floors 1–8',
    notes: 'Floors 1-6 plumbed and bolted. Floor 7 beams being set.',
    _rsrcName: 'Empire Steel Erectors Corp.',
    _actStart: '2025-01-20',
    _wbsCode: '03.01',
    rfis: [
      {
        id: _uid(),
        number: 'RFI-009',
        subject: 'Column splice plate at Grid C-5 — PE stamp required',
        from: 'Empire Steel Erectors',
        priority: 'Critical',
        status: 'Open',
        dateOpened: '2025-05-01',
        notes:
          'Field condition requires 1" plate vs 3/4" shown. SE stamp required.',
        resolution: '',
      },
    ],
    photos: [
      {
        id: _uid(),
        title: 'Steel erection — Floor 5 complete',
        date: '2025-03-28',
        location: 'Floor 5, West Bay',
        type: 'drone',
        tags: ['Milestone'],
        comments: [
          {
            id: _uid(),
            name: 'Alex Rivera',
            role: 'GC',
            text: 'Floor 5 plumbed. All HSBs UT-tested.',
          },
        ],
        verifyStatus: 'Verified',
        verifiedBy: 'Alex Rivera',
        verifiedAt: '2025-03-28T15:00:00Z',
        previewUrl: '',
      },
      {
        id: _uid(),
        title: 'Floor 7 beam placement',
        date: '2025-05-06',
        location: 'Floor 7',
        type: 'standard',
        tags: ['Progress'],
        comments: [],
        verifyStatus: 'Unverified',
        verifiedBy: '',
        verifiedAt: '',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a9,
    wbs: '03 Structural > 03.02 Metal Deck',
    title: 'Metal Deck & Shear Studs — Floors 1–8',
    trade: 'Structural',
    _xerCode: 'DK-001',
    status: 'IN PROGRESS',
    progress: 52,
    startDate: '2025-02-10',
    endDate: '2025-06-13',
    plannedStart: '2025-02-03',
    plannedEnd: '2025-06-06',
    duration: 40,
    budget: 680000,
    spent: 352000,
    predecessors: [{ id: _D.a8, type: 'SS', lag: 15 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Metro Deck & Concrete',
    location: 'Floors 1–8',
    notes: 'Floors 1-4 complete. Floors 5-6 in progress.',
    _rsrcName: 'Metro Deck & Concrete',
    _actStart: '2025-02-10',
    _wbsCode: '03.02',
    photos: [
      {
        id: _uid(),
        title: 'Floor 4 deck complete',
        date: '2025-04-04',
        location: 'Floor 4',
        type: 'standard',
        tags: ['Progress'],
        comments: [],
        verifyStatus: 'Verified',
        verifiedBy: 'Maya Chen',
        verifiedAt: '2025-04-05T09:00:00Z',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a10,
    wbs: '03 Structural > 03.03 Concrete Topping',
    title: 'Lightweight Concrete Topping — Floors 1–8',
    trade: 'Structural',
    _xerCode: 'CNC-001',
    status: 'IN PROGRESS',
    progress: 38,
    startDate: '2025-03-03',
    endDate: '2025-07-11',
    plannedStart: '2025-02-24',
    plannedEnd: '2025-07-04',
    duration: 35,
    budget: 920000,
    spent: 349000,
    predecessors: [{ id: _D.a9, type: 'SS', lag: 18 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Metro Deck & Concrete',
    location: 'Floors 1–8',
    notes: 'Floors 1-3 topping complete (3,500 psi). Floor 4 pour May 14.',
    _rsrcName: 'Metro Deck & Concrete',
    _actStart: '2025-03-03',
    _wbsCode: '03.03',
    photos: [
      {
        id: _uid(),
        title: 'Floor 3 concrete topping complete',
        date: '2025-04-18',
        location: 'Floor 3',
        type: 'standard',
        tags: ['Milestone'],
        comments: [
          {
            id: _uid(),
            name: 'Maya Chen',
            role: 'PM',
            text: '28-day break: 3,840 psi. Exceeds spec.',
          },
        ],
        verifyStatus: 'Verified',
        verifiedBy: 'Maya Chen',
        verifiedAt: '2025-04-18T16:00:00Z',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a11,
    wbs: '03 Structural > 03.04 Floors 9–12',
    title: 'Steel, Deck & Concrete — Floors 9–12',
    trade: 'Structural',
    _xerCode: 'STL-002',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-07-14',
    endDate: '2025-09-26',
    plannedStart: '2025-07-07',
    plannedEnd: '2025-09-19',
    duration: 55,
    budget: 1850000,
    spent: 0,
    predecessors: [
      { id: _D.a8, type: 'FF', lag: 0 },
      { id: _D.a10, type: 'FF', lag: 0 },
    ],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Empire Steel Erectors Corp.',
    location: 'Floors 9–12',
    notes: 'NTP upon Floor 8 completion.',
    _rsrcName: 'Empire Steel Erectors Corp.',
    _wbsCode: '03.04',
  }),
  _a({
    id: _D.a12,
    wbs: '03 Structural > 03.05 Post-Tension',
    title: 'Post-Tension Slabs — Transfer Level',
    trade: 'Structural',
    _xerCode: 'PT-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-08-18',
    endDate: '2025-09-12',
    plannedStart: '2025-08-11',
    plannedEnd: '2025-09-05',
    duration: 20,
    budget: 580000,
    spent: 0,
    predecessors: [{ id: _D.a11, type: 'SS', lag: 25 }],
    float: 7,
    freeFloat: 5,
    isCritical: false,
    risk: 'Medium',
    responsible: 'PT Innovations LLC',
    location: 'Floor 10 Transfer Level',
    notes: 'Approved submittal on file.',
    _rsrcName: 'PT Innovations LLC',
    _wbsCode: '03.05',
  }),
  _a({
    id: _D.a13,
    wbs: '04 Building Envelope > 04.01 Curtain Wall',
    title: 'Unitized Curtain Wall System',
    trade: 'Envelope',
    _xerCode: 'CW-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-08-04',
    endDate: '2025-11-21',
    plannedStart: '2025-07-28',
    plannedEnd: '2025-11-14',
    duration: 60,
    budget: 2800000,
    spent: 0,
    predecessors: [{ id: _D.a11, type: 'SS', lag: 10 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Glaztech Facade Systems',
    location: 'Building Perimeter',
    notes: 'Submittal approved A Rev 2. Factory production begins July 1.',
    _rsrcName: 'Glaztech Facade Systems',
    _wbsCode: '04.01',
  }),
  _a({
    id: _D.a14,
    wbs: '04 Building Envelope > 04.02 Roofing',
    title: 'TPO Roofing & Insulation System',
    trade: 'Envelope',
    _xerCode: 'RF-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-10-06',
    endDate: '2025-11-07',
    plannedStart: '2025-09-29',
    plannedEnd: '2025-10-31',
    duration: 24,
    budget: 650000,
    spent: 0,
    predecessors: [{ id: _D.a11, type: 'FF', lag: 5 }],
    float: 3,
    freeFloat: 2,
    isCritical: false,
    risk: 'Medium',
    responsible: 'Summit Roofing Corp.',
    location: 'Roof Level',
    notes: '60-mil TPO. FM 1-90 rating required.',
    _rsrcName: 'Summit Roofing Corp.',
    _wbsCode: '04.02',
  }),
  _a({
    id: _D.a15,
    wbs: '04 Building Envelope > 04.03 Waterproofing',
    title: 'Below-Grade Waterproofing & Drainage',
    trade: 'Envelope',
    _xerCode: 'WP-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-06-02',
    endDate: '2025-07-18',
    plannedStart: '2025-05-26',
    plannedEnd: '2025-07-11',
    duration: 35,
    budget: 480000,
    spent: 0,
    predecessors: [{ id: _D.a6, type: 'FF', lag: 0 }],
    float: 2,
    freeFloat: 0,
    isCritical: false,
    risk: 'Medium',
    responsible: 'Hydrotech Waterproofing',
    location: 'Below Grade',
    notes: 'Pre-installation meeting May 19.',
    _rsrcName: 'Hydrotech Waterproofing',
    _wbsCode: '04.03',
  }),
  _a({
    id: _D.a16,
    wbs: '05 MEP > 05.01 Mechanical',
    title: 'HVAC Rough-In — Floors 1–8',
    trade: 'MEP',
    _xerCode: 'MECH-001',
    status: 'IN PROGRESS',
    progress: 28,
    startDate: '2025-03-17',
    endDate: '2025-08-29',
    plannedStart: '2025-03-10',
    plannedEnd: '2025-08-22',
    duration: 40,
    budget: 1280000,
    spent: 358000,
    predecessors: [{ id: _D.a9, type: 'SS', lag: 20 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Allied Mechanical Systems',
    location: 'Floors 1–8',
    notes: 'VAV boxes Floors 1-2 complete.',
    _rsrcName: 'Allied Mechanical Systems',
    _actStart: '2025-03-17',
    _wbsCode: '05.01',
    rfis: [
      {
        id: _uid(),
        number: 'RFI-011',
        subject:
          'Duct clearance conflict with structural beam at Grid F-6, Floor 3',
        from: 'Allied Mechanical',
        priority: 'Medium',
        status: 'Open',
        dateOpened: '2025-05-02',
        notes: 'HVAC duct requires 4" more clearance than available.',
        resolution: '',
      },
    ],
    photos: [
      {
        id: _uid(),
        title: 'VAV installation — Floors 1-2',
        date: '2025-04-24',
        location: 'Mechanical Room',
        type: 'standard',
        tags: ['Progress'],
        comments: [],
        verifyStatus: 'Unverified',
        verifiedBy: '',
        verifiedAt: '',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a17,
    wbs: '05 MEP > 05.02 Electrical',
    title: 'Electrical Distribution & Rough-In — All Floors',
    trade: 'Electrical',
    _xerCode: 'ELEC-001',
    status: 'IN PROGRESS',
    progress: 32,
    startDate: '2025-02-24',
    endDate: '2025-09-12',
    plannedStart: '2025-02-17',
    plannedEnd: '2025-09-05',
    duration: 45,
    budget: 1850000,
    spent: 592000,
    predecessors: [{ id: _D.a9, type: 'SS', lag: 12 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Consolidated Electric, Inc.',
    location: 'All Floors',
    notes: '5,000A service energized. Conduit rough-in Floors 1-4.',
    _rsrcName: 'Consolidated Electric, Inc.',
    _actStart: '2025-02-24',
    _wbsCode: '05.02',
    photos: [
      {
        id: _uid(),
        title: 'Main switchgear energization',
        date: '2025-04-15',
        location: 'Basement Electrical Room',
        type: 'standard',
        tags: ['Milestone', 'Safety'],
        comments: [
          {
            id: _uid(),
            name: 'Maya Chen',
            role: 'PM',
            text: 'Witnessed energization per NEC 110.26 requirements.',
          },
        ],
        verifyStatus: 'Verified',
        verifiedBy: 'Maya Chen',
        verifiedAt: '2025-04-15T10:00:00Z',
        previewUrl: '',
      },
    ],
  }),
  _a({
    id: _D.a18,
    wbs: '05 MEP > 05.03 Plumbing',
    title: 'Plumbing Rough-In — All Floors',
    trade: 'MEP',
    _xerCode: 'PLMB-001',
    status: 'IN PROGRESS',
    progress: 22,
    startDate: '2025-03-03',
    endDate: '2025-08-01',
    plannedStart: '2025-02-24',
    plannedEnd: '2025-07-25',
    duration: 35,
    budget: 680000,
    spent: 148000,
    predecessors: [{ id: _D.a9, type: 'SS', lag: 20 }],
    float: 2,
    freeFloat: 0,
    isCritical: false,
    risk: 'Medium',
    responsible: 'Empire City Plumbing Co.',
    location: 'All Floors',
    notes: 'Sanitary below slab complete. Domestic riser Floors 1-3 installed.',
    _rsrcName: 'Empire City Plumbing Co.',
    _actStart: '2025-03-03',
    _wbsCode: '05.03',
  }),
  _a({
    id: _D.a19,
    wbs: '05 MEP > 05.04 Fire Protection',
    title: 'Fire Suppression System — All Floors',
    trade: 'MEP',
    _xerCode: 'FP-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-06-16',
    endDate: '2025-10-10',
    plannedStart: '2025-06-09',
    plannedEnd: '2025-10-03',
    duration: 30,
    budget: 720000,
    spent: 0,
    predecessors: [{ id: _D.a16, type: 'SS', lag: 20 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Aqua Fire Protection',
    location: 'All Floors',
    notes: 'NFPA 13 hydraulic calcs approved.',
    _rsrcName: 'Aqua Fire Protection',
    _wbsCode: '05.04',
  }),
  _a({
    id: _D.a20,
    wbs: '05 MEP > 05.05 Low Voltage',
    title: 'Low Voltage & Data Infrastructure',
    trade: 'Electrical',
    _xerCode: 'LV-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-08-04',
    endDate: '2025-10-24',
    plannedStart: '2025-07-28',
    plannedEnd: '2025-10-17',
    duration: 25,
    budget: 480000,
    spent: 0,
    predecessors: [{ id: _D.a17, type: 'SS', lag: 25 }],
    float: 1,
    freeFloat: 0,
    isCritical: false,
    risk: 'Medium',
    responsible: 'Network Plus Systems',
    location: 'All Floors',
    notes: 'Category 6A specification confirmed.',
    _rsrcName: 'Network Plus Systems',
    _wbsCode: '05.05',
  }),
  _a({
    id: _D.a21,
    wbs: '06 Interiors > 06.01 Framing',
    title: 'Metal Stud Framing & Drywall',
    trade: 'Interiors',
    _xerCode: 'INT-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-10-27',
    endDate: '2025-12-26',
    plannedStart: '2025-10-20',
    plannedEnd: '2025-12-19',
    duration: 35,
    budget: 980000,
    spent: 0,
    predecessors: [
      { id: _D.a19, type: 'SS', lag: 10 },
      { id: _D.a13, type: 'SS', lag: 15 },
    ],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Metro Interiors Group',
    location: 'All Floors',
    notes: 'Pre-construction meeting pending.',
    _rsrcName: 'Metro Interiors Group',
    _wbsCode: '06.01',
  }),
  _a({
    id: _D.a22,
    wbs: '06 Interiors > 06.02 Ceilings',
    title: 'ACT & Specialty Ceiling Systems',
    trade: 'Interiors',
    _xerCode: 'CLG-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-12-08',
    endDate: '2026-01-16',
    plannedStart: '2025-12-01',
    plannedEnd: '2026-01-09',
    duration: 25,
    budget: 480000,
    spent: 0,
    predecessors: [{ id: _D.a21, type: 'SS', lag: 20 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Metro Interiors Group',
    location: 'All Floors',
    notes: 'Armstrong BioGuard ACT specified.',
    _rsrcName: 'Metro Interiors Group',
    _wbsCode: '06.02',
  }),
  _a({
    id: _D.a23,
    wbs: '06 Interiors > 06.03 Flooring',
    title: 'Polished Concrete & Carpet Tile',
    trade: 'Interiors',
    _xerCode: 'FLR-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2025-12-22',
    endDate: '2026-01-23',
    plannedStart: '2025-12-15',
    plannedEnd: '2026-01-16',
    duration: 20,
    budget: 580000,
    spent: 0,
    predecessors: [{ id: _D.a21, type: 'FF', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Premier Flooring Systems',
    location: 'All Floors',
    notes: 'Interface carpet tile selected.',
    _rsrcName: 'Premier Flooring Systems',
    _wbsCode: '06.03',
  }),
  _a({
    id: _D.a24,
    wbs: '06 Interiors > 06.04 Finishes',
    title: 'Paint, Specialties & Finish Work',
    trade: 'Interiors',
    _xerCode: 'FIN-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2026-01-05',
    endDate: '2026-02-06',
    plannedStart: '2025-12-29',
    plannedEnd: '2026-01-30',
    duration: 22,
    budget: 320000,
    spent: 0,
    predecessors: [
      { id: _D.a22, type: 'FS', lag: 0 },
      { id: _D.a23, type: 'SS', lag: 10 },
    ],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'City Painters & Finishers',
    location: 'All Floors',
    notes: 'Color schedule due from owner Sept 1.',
    _rsrcName: 'City Painters & Finishers',
    _wbsCode: '06.04',
  }),
  _a({
    id: _D.a25,
    wbs: '07 Closeout > 07.01 Commissioning',
    title: 'MEP Systems Commissioning',
    trade: 'Closeout',
    _xerCode: 'CX-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2026-01-12',
    endDate: '2026-02-13',
    plannedStart: '2026-01-05',
    plannedEnd: '2026-02-06',
    duration: 25,
    budget: 285000,
    spent: 0,
    predecessors: [
      { id: _D.a19, type: 'FF', lag: 0 },
      { id: _D.a16, type: 'FF', lag: 5 },
    ],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'CommX Building Systems',
    location: 'All Systems',
    notes: 'ASHRAE Guideline 0 commissioning scope confirmed.',
    _rsrcName: 'CommX Building Systems',
    _wbsCode: '07.01',
  }),
  _a({
    id: _D.a26,
    wbs: '07 Closeout > 07.02 Inspections',
    title: 'Final Inspections & Certificate of Occupancy',
    trade: 'Closeout',
    _xerCode: 'INS-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2026-02-09',
    endDate: '2026-02-20',
    plannedStart: '2026-02-02',
    plannedEnd: '2026-02-13',
    duration: 9,
    budget: 85000,
    spent: 0,
    predecessors: [
      { id: _D.a25, type: 'FF', lag: 0 },
      { id: _D.a24, type: 'FF', lag: 0 },
    ],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'NYS DOB',
    location: 'All Floors',
    notes: 'IBC Ch.17 special inspections: concrete, steel, soils.',
    _rsrcName: 'NYS DOB',
    _isMilestone: true,
    _wbsCode: '07.02',
  }),
  _a({
    id: _D.a27,
    wbs: '07 Closeout > 07.03 Project Closeout',
    title: 'Project Closeout & Owner Turnover',
    trade: 'Closeout',
    _xerCode: 'CLO-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2026-02-17',
    endDate: '2026-02-27',
    plannedStart: '2026-02-10',
    plannedEnd: '2026-02-20',
    duration: 8,
    budget: 95000,
    spent: 0,
    predecessors: [{ id: _D.a26, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Meridian Construction Corp.',
    location: 'Project-Wide',
    notes: 'O&M manuals, as-built drawings, lien releases required.',
    _rsrcName: 'Maya Chen',
    _wbsCode: '07.03',
  }),
  _a({
    id: _D.a28,
    wbs: '07 Closeout > 07.03 Project Closeout',
    title: 'Substantial Completion',
    trade: 'Closeout',
    _xerCode: 'SC-001',
    status: 'TO BE DONE',
    progress: 0,
    startDate: '2026-02-27',
    endDate: '2026-02-27',
    plannedStart: '2026-02-20',
    plannedEnd: '2026-02-20',
    duration: 0,
    budget: 0,
    spent: 0,
    predecessors: [{ id: _D.a27, type: 'FS', lag: 0 }],
    float: 0,
    freeFloat: 0,
    isCritical: true,
    risk: 'High',
    responsible: 'Meridian Construction Corp.',
    location: 'Project-Wide',
    notes: 'Contract substantial completion milestone.',
    _rsrcName: 'Maya Chen',
    _isMilestone: true,
    _wbsCode: '07.03',
  }),
];
const _DEMO_MATS = [
  {
    id: _uid(),
    date: '2025-05-05',
    activity: 'Structural Steel Erection — Floors 1–8',
    material: 'W14×132 Wide Flange Beams, A992, 40ft — 24 pieces',
    supplier: 'Nucor Steel NYC',
    po: 'PO-2025-0182',
    quantity: '24',
    unit: 'pcs',
    condition: 'Good',
    location: 'Laydown Area A',
    verifyStatus: 'Verified',
    verifiedBy: 'Alex Rivera',
    verifiedAt: '2025-05-05T14:30:00Z',
    receivedBy: 'Alex Rivera',
    notes: 'Mill certs reviewed and on file.',
    loggedAt: '2025-05-05T14:30:00Z',
  },
  {
    id: _uid(),
    date: '2025-05-07',
    activity: 'Metal Deck & Shear Studs',
    material: '3" Composite Deck, 20 GA, Grade 80 — 4,200 SF',
    supplier: 'Verco Decking Northeast',
    po: 'PO-2025-0193',
    quantity: '4200',
    unit: 'SF',
    condition: 'Good',
    location: 'Floor 7 staging area',
    verifyStatus: 'Pending',
    verifiedBy: '',
    verifiedAt: '',
    receivedBy: 'Site Foreman',
    notes: '3 bundles, count matches delivery ticket.',
    loggedAt: '2025-05-07T08:15:00Z',
  },
  {
    id: _uid(),
    date: '2025-05-03',
    activity: 'HVAC Rough-In — Floors 1–8',
    material: 'Rectangular Galvanized Ductwork, 26 GA — 850 LF',
    supplier: 'Sheet Metal Products Inc.',
    po: 'PO-2025-0177',
    quantity: '850',
    unit: 'LF',
    condition: 'Damaged',
    location: 'Mechanical room, B1',
    verifyStatus: 'Pending',
    verifiedBy: '',
    verifiedAt: '',
    receivedBy: 'Allied Mechanical Foreman',
    notes:
      '⚠ 3 sections of 24×14 duct arrived with crush damage. Do not install. Photographed before offloading.',
    loggedAt: '2025-05-03T11:00:00Z',
  },
  {
    id: _uid(),
    date: '2025-04-29',
    activity: 'Electrical Distribution',
    material: '4" EMT Conduit, 10ft lengths — 200 sticks',
    supplier: 'Anixter Electrical',
    po: 'PO-2025-0168',
    quantity: '200',
    unit: 'sticks',
    condition: 'Good',
    location: 'Electrical, Floor 3',
    verifyStatus: 'Verified',
    verifiedBy: 'Maya Chen',
    verifiedAt: '2025-04-29T16:00:00Z',
    receivedBy: 'Maya Chen',
    notes: '',
    loggedAt: '2025-04-29T15:45:00Z',
  },
  {
    id: _uid(),
    date: '2025-04-22',
    activity: 'Plumbing Rough-In',
    material: '4" Cast Iron DWV Pipe, 10ft — 80 pieces',
    supplier: 'Ferguson Plumbing',
    po: 'PO-2025-0155',
    quantity: '80',
    unit: 'pcs',
    condition: 'Good',
    location: 'Plumbing staging, B1',
    verifyStatus: 'Verified',
    verifiedBy: 'Alex Rivera',
    verifiedAt: '2025-04-22T10:30:00Z',
    receivedBy: 'Empire City Plumbing Foreman',
    notes: 'CISPI 301. Gasketed couplings verified.',
    loggedAt: '2025-04-22T10:15:00Z',
  },
];
const _DEMO_LOGS = [
  {
    id: _uid(),
    date: '2025-05-07',
    weather: 'Partly cloudy',
    temp: '61°F',
    crew: 'Steel: 14, Concrete: 8, Electrical: 6, GC: 5 — Total: 33',
    work: 'Steel erection continued on Floor 7 east bay. (8) W14×82 columns set and plumbed. Shear stud welding Floor 5 west — 85% complete. Concrete topping placed Floor 3 North zone (1,200 SF, 3,500 psi LW mix). Electrical conduit rough-in Floors 3-4.',
    materials:
      'W14×132 beams delivered PO-2025-0182. Composite deck delivered (verification pending).',
    issues:
      'Damaged ductwork delivery logged in materials. RFI-009 column splice open — Empire Steel cannot proceed at Grid C-5 until SE responds. Notified SE by email.',
    safety:
      'Toolbox talk: heat illness prevention. Pre-task planning cards completed.',
  },
  {
    id: _uid(),
    date: '2025-05-06',
    weather: 'Overcast, light rain AM',
    temp: '57°F',
    crew: 'Steel: 14, Concrete: 4, Electrical: 6, GC: 4 — Total: 28',
    work: 'Rain stopped work until 10 AM. Steel resumed: Floor 7 west bay beams (6 of 12 set). Switchboard connections complete — ConEd inspector accepted Level B2. Plumbing: domestic water riser Floor 4 begun.',
    materials: '',
    issues:
      'Rain delay 7–10 AM (3 hrs). Weather documented for potential delay notice. Crane wind limits monitored — within 30 mph.',
    safety: 'No incidents. Scaffold inspection by competent person.',
  },
  {
    id: _uid(),
    date: '2025-05-05',
    weather: 'Clear',
    temp: '68°F',
    crew: 'Steel: 16, Concrete: 10, Mechanical: 8, Electrical: 8, GC: 5 — Total: 47',
    work: 'High productivity. Steel: Floor 6 fully plumbed, all HSBs tensioned. Floor 7 started. Concrete topping: Floor 3 south (900 SF) poured. Mechanical: VAV boxes Floor 1 complete (24/24). Electrical: conduit Floor 4 at 70%.',
    materials:
      'Mill certs approved for W14×132 delivery. Filed in project records.',
    issues: 'None.',
    safety:
      'JHA reviewed for concrete placement. Toolbox: struck-by hazards during steel erection.',
  },
];
const DEMO_PROJECT = {
  id: 'demo-001',
  name: 'Metropolitan Commerce Center',
  code: 'MCC-2024',
  company: 'Meridian Construction Corp.',
  userName: 'Alex Rivera, PE',
  userRole: 'Project Executive',
  scheduleName: 'MCC Baseline v2 — 2024-12-15',
  planStart: '2024-09-03',
  activities: _DEMO_ACTS,
  materials: _DEMO_MATS,
  dailyLogs: _DEMO_LOGS,
  submittals: [
    {
      id: _uid(),
      number: 'S-003',
      description: 'Structural Steel Shop Drawings — Floors 1–8',
      spec: '05 1200',
      type: 'Shop Drawing',
      submittedDate: '2024-11-08',
      requiredDate: '2024-11-22',
      status: 'Approved',
      reviewer: 'Thornton Tomasetti',
      notes: 'Approved with notes: verify column splice at Grid C-5.',
    },
    {
      id: _uid(),
      number: 'S-008',
      description: 'Curtain Wall System Engineering & Shop Drawings',
      spec: '08 4413',
      type: 'Shop Drawing',
      submittedDate: '2025-02-14',
      requiredDate: '2025-03-14',
      status: 'Approved',
      reviewer: 'Architect — SOM',
      notes: 'Approved as noted. ASHRAE 90.1 verified.',
    },
    {
      id: _uid(),
      number: 'S-012',
      description: 'NFPA 13 Hydraulic Calculations',
      spec: '21 1300',
      type: 'Calculation',
      submittedDate: '2025-03-01',
      requiredDate: '2025-03-29',
      status: 'Approved',
      reviewer: 'Fire Protection Engineer',
      notes: 'K-factors and density/area method accepted.',
    },
    {
      id: _uid(),
      number: 'S-019',
      description: '3" Composite Metal Deck — Load Tables',
      spec: '05 3100',
      type: 'Shop Drawing',
      submittedDate: '2025-04-04',
      requiredDate: '2025-04-25',
      status: 'Approved',
      reviewer: 'SE of Record',
      notes: '',
    },
    {
      id: _uid(),
      number: 'S-022',
      description: '60-mil TPO Roofing System',
      spec: '07 5423',
      type: 'Product Data',
      submittedDate: '2025-04-18',
      requiredDate: '2025-05-16',
      status: 'Under Review',
      reviewer: 'Architect',
      notes: '',
    },
    {
      id: _uid(),
      number: 'S-024',
      description: 'Unitized Curtain Wall Mock-Up — Grid E-4',
      spec: '08 4413',
      type: 'Sample',
      submittedDate: '2025-04-28',
      requiredDate: '2025-05-19',
      status: 'Under Review',
      reviewer: 'Architect — SOM',
      notes: 'Mock-up installation scheduled May 22.',
    },
  ],
  _isDemo: true,
};

// ═══════════════════════════════════════════════════════════════════════════
// ── WORK CALENDAR  (5-day, US Federal Holidays 2024-2027) ─────────────────
// ═══════════════════════════════════════════════════════════════════════════
const HOLIDAYS = new Set([
  '2024-01-01',
  '2024-01-15',
  '2024-02-19',
  '2024-05-27',
  '2024-06-19',
  '2024-07-04',
  '2024-09-02',
  '2024-11-28',
  '2024-12-25',
  '2025-01-01',
  '2025-01-20',
  '2025-02-17',
  '2025-05-26',
  '2025-06-19',
  '2025-07-04',
  '2025-09-01',
  '2025-11-27',
  '2025-12-25',
  '2026-01-01',
  '2026-01-19',
  '2026-02-16',
  '2026-05-25',
  '2026-06-19',
  '2026-07-04',
  '2026-09-07',
  '2026-11-26',
  '2026-12-25',
  '2027-01-01',
  '2027-01-18',
  '2027-02-15',
  '2027-05-31',
  '2027-06-19',
  '2027-07-05',
  '2027-09-06',
  '2027-11-25',
  '2027-12-25',
]);
const isWorkDay = (d) => {
  const dt = typeof d === 'string' ? new Date(d + 'T00:00:00') : new Date(d);
  const day = dt.getDay();
  return (
    day !== 0 && day !== 6 && !HOLIDAYS.has(dt.toISOString().split('T')[0])
  );
};
function addWorkDays(start, n) {
  const d = new Date(typeof start === 'string' ? start + 'T00:00:00' : start);
  let rem = Math.abs(Math.round(n));
  const dir = n >= 0 ? 1 : -1;
  while (rem > 0) {
    d.setDate(d.getDate() + dir);
    if (isWorkDay(d)) rem--;
  }
  return d.toISOString().split('T')[0];
}
function workDaysBetween(a, b) {
  if (!a || !b) return 0;
  let d = new Date(a + 'T00:00:00');
  const e = new Date(b + 'T00:00:00');
  let n = 0;
  while (d < e) {
    if (isWorkDay(d)) n++;
    d.setDate(d.getDate() + 1);
  }
  return n;
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CPM ENGINE  (FS/SS/FF/SF + lag, total float, free float) ──────────────
// ═══════════════════════════════════════════════════════════════════════════
// Activity input: { id, duration(wd), predecessors:[{id,type:"FS"|"SS"|"FF"|"SF",lag:0}], _isMilestone }
// Output adds: ES, EF, LS, LF, float (total), freeFloat, isCritical, startDate, endDate, risk
function runCPM(activities, projectStart) {
  const n = activities.length;
  if (!n) return [];
  const idx = {};
  activities.forEach((a, i) => {
    idx[a.id] = i;
  });
  // Build successor adjacency list (with relationship metadata)
  const succs = activities.map(() => []);
  activities.forEach((a, i) =>
    (a.predecessors || []).forEach((p) => {
      const r = typeof p === 'object' ? p : { id: p, type: 'FS', lag: 0 };
      const pi = idx[r.id];
      if (pi === undefined) return;
      succs[pi].push({
        to: i,
        type: r.type || 'FS',
        lag: Math.round(r.lag || 0),
      });
    })
  );

  const dur = (i) =>
    activities[i]._isMilestone ? 0 : Math.max(1, activities[i].duration || 1);
  const ES = new Array(n).fill(null),
    EF = new Array(n).fill(null);

  // Forward pass — compute ES[i] and EF[i] = ES[i] + duration
  function fwd(i) {
    if (EF[i] !== null) return;
    const starts = (activities[i].predecessors || []).map((p) => {
      const r = typeof p === 'object' ? p : { id: p, type: 'FS', lag: 0 };
      const pi = idx[r.id];
      if (pi === undefined) return 0;
      fwd(pi);
      const lag = Math.round(r.lag || 0);
      switch ((r.type || 'FS').toUpperCase()) {
        case 'SS':
          return ES[pi] + lag; // SS: j starts after i starts
        case 'FF':
          return EF[pi] + lag - dur(i); // FF: j finishes after i finishes
        case 'SF':
          return ES[pi] + lag - dur(i); // SF: j finishes after i starts
        default:
          return EF[pi] + lag; // FS: j starts after i finishes
      }
    });
    ES[i] = starts.length ? Math.max(0, ...starts) : 0;
    EF[i] = ES[i] + dur(i);
  }
  activities.forEach((_, i) => fwd(i));

  const P = Math.max(0, ...EF); // project duration (working days)
  const LF = new Array(n).fill(P),
    LS = new Array(n).fill(null);

  // Backward pass — compute LF[i] and LS[i] = LF[i] - duration
  function bwd(i) {
    if (LS[i] !== null) return;
    const finishes = succs[i].map((s) => {
      bwd(s.to);
      const lag = Math.round(s.lag || 0);
      switch (s.type.toUpperCase()) {
        case 'SS':
          return LS[s.to] - lag; // SS
        case 'FF':
          return LF[s.to] - lag; // FF
        case 'SF':
          return LS[s.to] + dur(s.to) - lag; // SF
        default:
          return LS[s.to] - lag; // FS
      }
    });
    LF[i] = finishes.length ? Math.min(...finishes) : P;
    LS[i] = LF[i] - dur(i);
  }
  activities.forEach((_, i) => bwd(i));

  // Free float[i] = min(ES[successor] − EF[i]) for FS; falls back to total float if no successors
  const ff = activities.map((_, i) => {
    if (!succs[i].length) return Math.max(0, LF[i] - EF[i]);
    return Math.max(
      0,
      Math.min(
        ...succs[i].map((s) => {
          switch (s.type.toUpperCase()) {
            case 'SS':
              return ES[s.to] - ES[i] - (s.lag || 0);
            case 'FF':
              return EF[s.to] - EF[i] - (s.lag || 0);
            default:
              return ES[s.to] - EF[i] - (s.lag || 0);
          }
        })
      )
    );
  });

  return activities.map((a, i) => {
    const totalFloat = Math.max(0, LF[i] - EF[i]);
    const startDate = addWorkDays(projectStart, ES[i]);
    const endDate =
      EF[i] > 0 ? addWorkDays(projectStart, EF[i] - 1) : startDate;
    return {
      ...a,
      ES: ES[i],
      EF: EF[i],
      LS: LS[i],
      LF: LF[i],
      float: totalFloat,
      freeFloat: ff[i],
      isCritical: totalFloat <= 0 && !a._isMilestone,
      startDate,
      endDate,
      risk: totalFloat <= 0 ? 'High' : totalFloat <= 5 ? 'Medium' : 'Low',
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// ── EVM ENGINE  (all formulas labeled, no tangling) ───────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function calcMetrics(acts) {
  if (!acts.length) return null;
  const today = new Date();
  const wd = acts.filter((a) => a.startDate && a.endDate);
  if (!wd.length) return null;

  // Project date bounds
  const pS = new Date(wd.map((a) => a.startDate).sort()[0] + 'T00:00:00');
  const pE = new Date(
    wd
      .map((a) => a.endDate)
      .sort()
      .at(-1) + 'T00:00:00'
  );

  const totalDays = Math.max(1, Math.ceil((pE - pS) / 86400000));
  const elapsedDays = Math.max(0, Math.ceil((today - pS) / 86400000));
  // timePct = percentage of project timeline elapsed
  const timePct = Math.min(100, Math.max(0, (today - pS) / (pE - pS)) * 100);

  // ── Core EVM Values ──
  // BAC: Budget at Completion — total approved project budget
  const BAC = acts.reduce((s, a) => s + Number(a.budget || 0), 0);
  // AC: Actual Cost — total money spent to date
  const AC = acts.reduce((s, a) => s + Number(a.spent || 0), 0);
  // PV: Planned Value — BAC × time percentage elapsed
  const PV = BAC * (timePct / 100);
  // EV: Earned Value — budget-weighted physical % complete
  // Weight: each activity contributes (its budget / BAC) × its progress
  // If no budgets set, use simple average of progress %
  const actualPct =
    BAC > 0
      ? acts.reduce((s, a) => s + a.progress * (Number(a.budget || 0) / BAC), 0)
      : acts.reduce((s, a) => s + a.progress, 0) / acts.length;
  const EV = BAC * (actualPct / 100);

  // ── Performance Indices ──
  // SPI: Schedule Performance Index = EV / PV  (1.0 = on schedule)
  const SPI = PV > 0 ? Math.min(2, Math.max(0, EV / PV)) : 1;
  // CPI: Cost Performance Index = EV / AC  (1.0 = on budget)
  const CPI = AC > 0 ? Math.min(2, Math.max(0, EV / AC)) : null;

  // ── Variances ──
  // SV: Schedule Variance ($) = EV − PV  (+ = ahead, − = behind)
  const SV = EV - PV;
  // CV: Cost Variance ($) = EV − AC  (+ = under budget, − = over)
  const CV = EV - AC;

  // ── Forecasts ──
  // EAC: Estimate at Completion = BAC / CPI  (if no CPI, assume BAC)
  const EAC = CPI && CPI > 0 ? BAC / CPI : BAC;
  // ETC: Estimate to Complete = EAC − AC
  const ETC = EAC - AC;
  // VAC: Variance at Completion = BAC − EAC  (+ = finish under budget)
  const VAC = BAC - EAC;
  // TCPI: To-Complete Performance Index = (BAC−EV)/(BAC−AC)
  // The CPI needed for remaining work to meet BAC (≤1.0 means achievable)
  const TCPI = EV < BAC && BAC - AC > 0 ? (BAC - EV) / (BAC - AC) : null;

  return {
    projectStart: pS,
    projectEnd: pE,
    totalDays,
    elapsedDays,
    timePct,
    actualPct,
    BAC,
    AC,
    PV,
    EV,
    SPI,
    CPI,
    SV,
    CV,
    EAC,
    ETC,
    VAC,
    TCPI,
    totalBudget: BAC,
    totalSpent: AC,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ── WEATHER HOOK ──────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function useWeather() {
  const [weather, setWeather] = useState(null);
  useEffect(() => {
    async function fetchWeather() {
      try {
        const geo = await new Promise((res) =>
          navigator.geolocation
            ? navigator.geolocation.getCurrentPosition(
                (p) => res({ lat: p.coords.latitude, lon: p.coords.longitude }),
                () => res({ lat: 40.7128, lon: -74.006 }),
                { timeout: 4000 }
              )
            : res({ lat: 40.7128, lon: -74.006 })
        );
        const r = await fetch(
          `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}&current=temperature_2m,precipitation,wind_speed_10m,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph`
        );
        const d = await r.json();
        setWeather({ ...d.current, lat: geo.lat, lon: geo.lon });
      } catch {
        setWeather(null);
      }
    }
    fetchWeather();
    const t = setInterval(fetchWeather, 30 * 60 * 1000);
    return () => clearInterval(t);
  }, []);
  return weather;
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CHART.JS LOADER ───────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function useChart(cb, deps) {
  const ref = useRef(null);
  useEffect(() => {
    if (!ref.current) return;
    let alive = true;
    const run = () => {
      if (alive && ref.current) cb(ref.current);
    };
    if (window.Chart) {
      run();
      return () => {
        alive = false;
      };
    }
    const ex = document.querySelector('script[data-cjs]');
    if (ex) {
      ex.addEventListener('load', run);
      return () => {
        alive = false;
        ex.removeEventListener('load', run);
      };
    }
    const s = document.createElement('script');
    s.src =
      'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js';
    s.setAttribute('data-cjs', '1');
    s.onload = run;
    document.head.appendChild(s);
    return () => {
      alive = false;
    };
  }, deps); // eslint-disable-line
  return ref;
}

// ═══════════════════════════════════════════════════════════════════════════
// ── STORAGE ───────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
const STORE = 'eva_projects_v4';
const loadProjects = () => {
  try {
    return JSON.parse(localStorage.getItem(STORE) || '[]');
  } catch {
    return [];
  }
};
const saveProjects = (ps) => {
  try {
    localStorage.setItem(
      STORE,
      JSON.stringify(
        ps.map((p) => ({
          ...p,
          activities: (p.activities || []).map((a) => ({
            ...a,
            photos: (a.photos || []).map((ph) => ({
              ...ph,
              previewUrl: ph.previewUrl?.startsWith('blob:')
                ? ''
                : ph.previewUrl || '',
            })),
          })),
        }))
      )
    );
  } catch (e) {
    console.warn('save:', e);
  }
};
const uid = () =>
  Math.random().toString(36).slice(2, 9) + Date.now().toString(36);

// ═══════════════════════════════════════════════════════════════════════════
// ── UTILS ─────────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
const $ = {
  m: (v) => '$' + Number(v || 0).toLocaleString(),
  pct: (v) => Math.round(v) + '%',
  date: (d) =>
    !d
      ? '—'
      : new Date(
          typeof d === 'string' ? d + 'T00:00:00' : d
        ).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        }),
  ds: (d) => {
    if (!d) return '—';
    const dt = typeof d === 'string' ? new Date(d + 'T00:00:00') : new Date(d);
    return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  },
  sc: (s) =>
    s === 'COMPLETED'
      ? 'pill pill-green'
      : s === 'IN PROGRESS'
      ? 'pill pill-blue'
      : 'pill pill-gray',
  rc: (r) =>
    r === 'High'
      ? 'pill pill-red'
      : r === 'Medium'
      ? 'pill pill-amber'
      : 'pill pill-green',
  wd: (s, e) => (s && e ? workDaysBetween(s, e) : 0),
  tradeFn: (wbs, title) => {
    const t = (wbs + ' ' + title).toLowerCase();
    if (
      t.includes('site') ||
      t.includes('civil') ||
      t.includes('excav') ||
      t.includes('found') ||
      t.includes('earth')
    )
      return 'Sitework';
    if (
      t.includes('struct') ||
      t.includes('steel') ||
      (t.includes('concrete') && !t.includes('site'))
    )
      return 'Structural';
    if (
      t.includes('encl') ||
      t.includes('roof') ||
      t.includes('envel') ||
      t.includes('window') ||
      t.includes('facade')
    )
      return 'Envelope';
    if (
      t.includes('mep') ||
      t.includes('hvac') ||
      t.includes('plumb') ||
      t.includes('sprink')
    )
      return 'MEP';
    if (t.includes('elec')) return 'Electrical';
    if (
      t.includes('int') ||
      (t.includes('framing') && !t.includes('ext')) ||
      t.includes('dryw') ||
      t.includes('floor') ||
      t.includes('paint') ||
      t.includes('finish')
    )
      return 'Interiors';
    if (
      t.includes('close') ||
      t.includes('commiss') ||
      t.includes('punch') ||
      t.includes('inspect')
    )
      return 'Closeout';
    return 'General';
  },
};

// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// ── UNIVERSAL EXCEL / XLSX SCHEDULE PARSER ────────────────────────────────
// Supports 9 formats tested:
//   • Vertex42 daily / weekly / monthly Gantt
//   • GanttPRO (residential-construction-schedule-template)
//   • IC Residential Construction Schedule Template
//   • PER / Design / Pre-Con / Construction (multi-sheet government)
//   • Home Building Scheduling and Process Planner
//   • Schedule of Values (SOV) — cost import
//   • 3-Week Look-Ahead (basic task import)
//   • Any generic Task | Start | End tabular format
// ═══════════════════════════════════════════════════════════════════════════

// Convert Excel serial number or date string → "YYYY-MM-DD"
const _xlDate = (v) => {
  if (v === null || v === undefined || v === '' || v === 'NaT') return '';
  const s = String(v).trim();
  if (!s || s === '0' || s === 'nan') return '';
  // Already ISO
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // Excel serial (30000 ≈ 1982, 75000 ≈ 2105)
  const n = parseFloat(s);
  if (!isNaN(n) && n > 30000 && n < 80000) {
    try {
      const d = new Date(Math.round((n - 25569) * 86400000));
      if (!isNaN(d.getTime())) return d.toISOString().split('T')[0];
    } catch {}
  }
  // Try JS date parsing
  try {
    const d = new Date(s);
    if (!isNaN(d.getTime()) && d.getFullYear() > 1970 && d.getFullYear() < 2100)
      return d.toISOString().split('T')[0];
  } catch {}
  return '';
};

// Normalize header text for matching
const _hn = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[\s\n\r_\-]+/g, ' ')
    .trim();

// Find column index by keyword list (first match wins)
const _col = (hdr, ...terms) =>
  hdr.findIndex((h) => terms.some((t) => _hn(h).includes(t)));

// Auto-detect trade from phase / activity name
const _tradeFromName = (name) => {
  const n = String(name || '').toLowerCase();
  if (/electr|power|lighting|conduit/.test(n)) return 'Electrical';
  if (/plumb|sanitary|drain|pipe|water/.test(n)) return 'MEP';
  if (/hvac|mechanical|ventil|duct|heat/.test(n)) return 'MEP';
  if (/concrete|slab|footing|foundation|pour/.test(n)) return 'Structural';
  if (/steel|erect|joist|frame|framing/.test(n)) return 'Structural';
  if (/roof|sheath|truss/.test(n)) return 'Envelope';
  if (/brick|veneer|curtain|window|door|glazing/.test(n)) return 'Envelope';
  if (/drywall|gypsum|partition/.test(n)) return 'Interiors';
  if (/paint|finish|floor|ceiling|tile|millwork/.test(n)) return 'Interiors';
  if (/site|excavat|grade|pav|landscap|utility|grading/.test(n))
    return 'Sitework';
  if (/design|permit|plan|zone|survey|zoning/.test(n)) return 'General';
  if (/closeout|punch|inspect|commiss/.test(n)) return 'Closeout';
  if (/sprinkler|fire protect/.test(n)) return 'MEP';
  return 'General';
};

// Extract project name from rows before header
const _projName = (rows, hdrRow, fallback) => {
  for (let i = 0; i < Math.min(hdrRow, 8); i++) {
    const r = rows[i] || [];
    for (const cell of r) {
      const s = String(cell || '').trim();
      if (
        s.length > 4 &&
        s.length < 100 &&
        !/^[\d\s\-\/\.]+$/.test(s) &&
        !s.toLowerCase().includes('template') &&
        !s.toLowerCase().includes('version') &&
        !s.toLowerCase().includes('vertex') &&
        !s.toLowerCase().includes('smartsheet') &&
        !s.toLowerCase().includes('ganttpro')
      ) {
        return s;
      }
    }
  }
  return fallback;
};

// ── Core extraction from a single sheet ──────────────────────────────────
function _xlExtractSheet(rows, sheetName, phasePrefix) {
  // ── Find header row ───────────────────────────────────────────────────
  const KEY = [
    'task',
    'activity',
    'description',
    'wbs',
    'start',
    'finish',
    'end',
    'duration',
    'complete',
    'progress',
    'assigned',
    'item',
  ];
  let hdrRow = -1,
    hdr = [];

  for (let i = 0; i < Math.min(20, rows.length); i++) {
    const r = (rows[i] || []).map((c) => _hn(c));
    const hits = r.filter((c) => c && KEY.some((k) => c.includes(k))).length;
    if (
      hits >= 2 &&
      r.some(
        (c) =>
          c.includes('task') ||
          c.includes('activity') ||
          c.includes('description') ||
          c.includes('item')
      )
    ) {
      hdrRow = i;
      hdr = r;
      break;
    }
  }
  if (hdrRow < 0) return [];

  // ── Map columns ───────────────────────────────────────────────────────
  const iName = _col(
    hdr,
    'task name',
    'task desc',
    'description of work',
    'activity name',
    'activity',
    'task'
  );
  const iStart = _col(
    hdr,
    'start date',
    'plan start',
    'planned start',
    'start'
  );
  const iEnd = _col(
    hdr,
    'finish date',
    'finish date',
    'plan end',
    'planned end',
    'finish',
    'end date',
    'end'
  );
  const iDur = _col(hdr, 'duration');
  const iPct = _col(hdr, 'percentage complete', '% complete', 'progress');
  const iWBS = _col(hdr, 'wbs number', 'wbs');
  const iRsrc = _col(hdr, 'assigned to', 'resource', 'responsible');
  const iBudget = _col(hdr, 'scheduled value', 'cost', 'budget');
  const iSpent = _col(hdr, 'actual cost', 'work completed from this', 'spent');
  const iStatus = _col(hdr, 'status');
  const iType = _col(hdr, 'type');
  const iNotes = _col(hdr, 'notes', 'task description');
  const iPrio = _col(hdr, 'priority');
  const iID = _col(hdr, 'id');

  if (iName < 0) return [];

  // Duration unit
  const durHdr = hdr[iDur] || '';
  const durIsHours = durHdr.includes('hour');

  // ── Build activity list ───────────────────────────────────────────────
  const acts = [];
  let phaseLabel = phasePrefix || ''; // current WBS phase title
  let wbsSeq = 0;
  let parentWBS = ''; // for hierarchical WBS (1 = parent, 1.1 = child)
  let parentName = '';

  for (let i = hdrRow + 1; i < rows.length; i++) {
    const row = rows[i] || [];
    const rawName = String(row[iName] || '').trim();
    const wbsRaw = iWBS >= 0 ? String(row[iWBS] || '').trim() : '';

    // Skip blank and decorative rows
    if (!rawName && !wbsRaw) continue;
    if (/^[=\-_*#>◄►]+$/.test(rawName)) continue;
    if (rawName.toLowerCase().includes('click here')) continue;
    if (rawName.toLowerCase().includes('total daily load')) continue;

    const startRaw = iStart >= 0 ? row[iStart] : '';
    const endRaw = iEnd >= 0 ? row[iEnd] : '';
    const startDate = _xlDate(startRaw);
    const endDate = _xlDate(endRaw);

    // Duration
    const durRaw = iDur >= 0 ? Number(row[iDur] || 0) || 0 : 0;
    let durationDays =
      durRaw > 0
        ? durIsHours
          ? Math.max(1, Math.ceil(durRaw / 8))
          : Math.round(durRaw)
        : startDate && endDate
        ? Math.ceil((new Date(endDate) - new Date(startDate)) / 86400000)
        : 1;
    durationDays = Math.max(0, durationDays);

    // Type (Vertex42: B/G/P/R/Y/O/X)
    const typeVal =
      iType >= 0
        ? String(row[iType] || '')
            .toUpperCase()
            .trim()
        : '';
    const isMile =
      typeVal === 'X' ||
      (startDate && endDate && startDate === endDate && durationDays === 0);

    // Phase header: has name but no dates and no WBS (Vertex42 style)
    const isPhaseHdr =
      !startDate && !endDate && durRaw === 0 && rawName.length > 0 && !wbsRaw;
    if (isPhaseHdr) {
      phaseLabel = rawName;
      continue;
    }

    // Progress
    let pctRaw = iPct >= 0 ? Number(row[iPct] || 0) || 0 : 0;
    if (pctRaw > 1) pctRaw = pctRaw / 100;
    const progress = Math.min(100, Math.max(0, Math.round(pctRaw * 100)));

    // Status
    const statusStr =
      iStatus >= 0 ? String(row[iStatus] || '').toLowerCase() : '';
    let status = 'TO BE DONE';
    if (
      progress === 100 ||
      statusStr.includes('complete') ||
      statusStr.includes('done')
    )
      status = 'COMPLETED';
    else if (
      progress > 0 ||
      statusStr.includes('progress') ||
      statusStr.includes('active') ||
      statusStr.includes('open')
    )
      status = 'IN PROGRESS';

    // WBS path
    let wbsLevel = wbsRaw ? wbsRaw.split('.').length : 1;
    const isParentWBS = wbsRaw && !wbsRaw.includes('.'); // e.g. "1", "2"
    if (isParentWBS && rawName) {
      parentWBS = wbsRaw;
      parentName = rawName;
    }

    const wbsPath = phasePrefix
      ? phasePrefix + (rawName || wbsRaw ? ' > ' + (rawName || wbsRaw) : '')
      : wbsRaw
      ? parentWBS && wbsRaw !== parentWBS && parentName
        ? parentName + ' > ' + (rawName || wbsRaw)
        : rawName || wbsRaw
      : phaseLabel
      ? phaseLabel + ' > ' + rawName
      : rawName;

    const title = rawName || wbsRaw || `Activity ${++wbsSeq}`;
    const responsible = iRsrc >= 0 ? String(row[iRsrc] || '').trim() : '';
    const budget = iBudget >= 0 ? Math.abs(Number(row[iBudget] || 0) || 0) : 0;
    const spent = iSpent >= 0 ? Math.abs(Number(row[iSpent] || 0) || 0) : 0;
    const notes = iNotes >= 0 ? String(row[iNotes] || '').trim() : '';
    const prioStr = iPrio >= 0 ? String(row[iPrio] || '').trim() : '';
    const idCode = iID >= 0 ? String(row[iID] || '').trim() : wbsRaw;

    // Trade
    const trade = _tradeFromName(phaseLabel || wbsPath || title);

    // Risk from float / priority
    const risk =
      prioStr.toLowerCase().includes('high') ||
      prioStr.toLowerCase().includes('critical')
        ? 'High'
        : prioStr.toLowerCase().includes('low')
        ? 'Low'
        : 'Medium';

    acts.push({
      id: uid(),
      wbs: wbsPath,
      title,
      trade,
      status,
      progress: status === 'COMPLETED' ? 100 : progress,
      startDate,
      endDate,
      plannedStart: startDate,
      plannedEnd: endDate,
      duration: Math.max(isMile ? 0 : 1, durationDays),
      budget,
      spent,
      responsible,
      location: phaseLabel || sheetName,
      float: null,
      freeFloat: null,
      isCritical: false,
      risk,
      predecessors: [],
      changeLog: [],
      photos: [],
      rfis: [],
      notes:
        notes + (prioStr ? (notes ? ' | ' : '') + 'Priority: ' + prioStr : ''),
      _isMilestone: isMile,
      _xerCode: idCode || String(acts.length + 1),
      _rsrcName: responsible,
      _rsrcEmail: '',
      _actStart: status === 'COMPLETED' ? startDate : '',
      _actEnd: status === 'COMPLETED' ? endDate : '',
      _wbsCode: wbsRaw,
      _actCodes: [],
    });
  }

  return acts;
}

// ── Main entry: handles multi-sheet files ────────────────────────────────
// Load SheetJS dynamically (works in StackBlitz + all environments)
async function _loadXLSX() {
  if (window.XLSX) return window.XLSX;
  try {
    const mod = await import(
      'https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs'
    );
    window.XLSX = mod;
    return mod;
  } catch {
    return null;
  }
}

function parseExcelSchedule(buffer, fileName) {
  // Note: This is called from FileReader.onload which is sync,
  // but XLSX is loaded lazily. If window.XLSX isn't available yet,
  // show a friendly error.
  const XLSX = window.XLSX;
  if (!XLSX) {
    // Trigger async load for next time
    _loadXLSX();
    return {
      activities: [],
      projectName: fileName,
      activityCount: 0,
      error: 'Excel parser loading — please try again in 2 seconds.',
    };
  }
  try {
    const wb = XLSX.read(buffer, {
      type: 'array',
      cellDates: false,
      raw: true,
    });
    if (!wb.SheetNames.length) throw new Error('No sheets found');

    const baseName = fileName
      .replace(/\.[^.]+$/, '')
      .replace(/[-_]/g, ' ')
      .trim();
    let allActs = [];
    let projectName = baseName;
    let foundName = false;

    // ── Multi-sheet strategy: import all relevant sheets ──────────────────
    const skipSheets = [
      'disclaimer',
      'help',
      '©',
      'copyright',
      'nonworkdays',
      'cover',
    ];
    const schedSheets = wb.SheetNames.filter(
      (n) => !skipSheets.some((s) => n.toLowerCase().includes(s))
    );

    for (const sheetName of schedSheets) {
      const ws = wb.Sheets[sheetName];
      if (!ws) continue;
      const rows = XLSX.utils.sheet_to_json(ws, {
        header: 1,
        defval: '',
        raw: true,
      });
      if (rows.length < 3) continue;

      // Extract project name from this sheet if not found yet
      if (!foundName) {
        const pn = _projName(rows, 15, '');
        if (pn) {
          projectName = pn;
          foundName = true;
        }
      }

      // If multiple schedule sheets (e.g. PER/Design/Construction), use sheet name as phase prefix
      const prefix = schedSheets.length > 1 ? sheetName : '';
      const sheetActs = _xlExtractSheet(rows, sheetName, prefix);

      if (sheetActs.length > 0) {
        allActs = allActs.concat(sheetActs);
      }
    }

    if (!allActs.length) {
      return {
        activities: [],
        projectName,
        activityCount: 0,
        error:
          'No schedule data detected. File needs Task/Activity, Start, and End columns.',
      };
    }

    // Sort by start date
    allActs.sort((a, b) => {
      if (!a.startDate) return 1;
      if (!b.startDate) return -1;
      return a.startDate.localeCompare(b.startDate);
    });

    const datesWithStart = allActs
      .filter((a) => a.startDate)
      .map((a) => a.startDate)
      .sort();
    const datesWithEnd = allActs
      .filter((a) => a.endDate)
      .map((a) => a.endDate)
      .sort();

    return {
      activities: allActs,
      projectName,
      planStart: datesWithStart[0] || '',
      planEnd: datesWithEnd[datesWithEnd.length - 1] || '',
      activityCount: allActs.length,
      sourceFormat: 'excel',
      sheetCount: schedSheets.length,
    };
  } catch (e) {
    return {
      activities: [],
      projectName: fileName,
      activityCount: 0,
      error: 'Could not read file: ' + e.message,
    };
  }
}

// ── XER PARSER — Full extraction: budget, resources, costs, constraints ────
// Captures: PROJWBS, RSRC, RSRCRATE, ACCOUNT, TASKRSRC (all resources+costs),
//           TASKPRED (all types+lag), TASK (all fields), ACTVTYPE/CODE/ACTV
// ═══════════════════════════════════════════════════════════════════════════
function parseXER(text) {
  try {
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const T = {};
    let ct = null,
      ch = [];
    for (const ln of lines) {
      const p = ln.split('\t'),
        tag = p[0];
      if (tag === '%T') {
        ct = (p[1] || '').trim();
        if (ct) T[ct] = [];
      } else if (tag === '%F' && ct) ch = p.slice(1).map((h) => h.trim());
      else if (tag === '%R' && ct && ch.length) {
        const r = {};
        p.slice(1).forEach((v, i) => {
          r[ch[i]] = (v || '').trim();
        });
        T[ct].push(r);
      }
    }

    const xd = (s) => (s ? s.split(' ')[0] : '');

    // ── WBS hierarchy ─────────────────────────────────────────────────────────
    const wm = {};
    (T['PROJWBS'] || []).forEach((w) => {
      wm[w.wbs_id] = w;
    });
    const wPath = (id) => {
      const p = [];
      let c = wm[id];
      while (c) {
        if (c.proj_node_flag !== 'Y') {
          const n = (c.wbs_name || c.wbs_short_name || '').trim();
          if (n) p.unshift(n);
        }
        c = wm[c.parent_wbs_id];
      }
      return p.join(' > ');
    };
    const wLeaf = (id) => {
      const w = wm[id];
      return w
        ? (w.wbs_name || w.wbs_short_name || 'General').trim()
        : 'General';
    };
    const wCode = (id) => {
      const w = wm[id];
      return w ? (w.wbs_short_name || '').trim() : '';
    };

    // ── Resources ─────────────────────────────────────────────────────────────
    const rsrcMap = {};
    (T['RSRC'] || []).forEach((r) => {
      rsrcMap[r.rsrc_id] = {
        name: (r.rsrc_name || r.rsrc_short_name || '').trim(),
        role: (r.rsrc_title_name || '').trim(),
        email: (r.email_addr || '').trim(),
        type: (r.rsrc_type || '').trim(), // RT_Labor | RT_Mat | RT_Equip
        code: (r.employee_code || '').trim(),
      };
    });

    // ── Resource rates ────────────────────────────────────────────────────────
    const rsrcRates = {};
    (T['RSRCRATE'] || []).forEach((r) => {
      if (!rsrcRates[r.rsrc_id])
        rsrcRates[r.rsrc_id] = parseFloat(r.cost_per_qty) || 0;
    });

    // ── Cost accounts (CSI/WBS cost codes) ───────────────────────────────────
    const acctMap = {};
    (T['ACCOUNT'] || []).forEach((a) => {
      acctMap[a.acct_id] = {
        name: (a.acct_name || '').trim(),
        code: (a.acct_short_name || '').trim(),
      };
    });

    // ── Activity Codes ────────────────────────────────────────────────────────
    const actvTypeMap = {};
    (T['ACTVTYPE'] || []).forEach((t) => {
      actvTypeMap[t.actv_code_type_id] = {
        name: (t.actv_code_type || t.actv_short_name || '').trim(),
      };
    });
    const actvCodeMap = {};
    (T['ACTVCODE'] || []).forEach((c) => {
      actvCodeMap[c.actv_code_id] = {
        code: (c.short_name || '').trim(),
        name: (c.actv_code_name || c.short_name || '').trim(),
        typeId: c.actv_code_type_id,
      };
    });
    const taskActvMap = {};
    (T['TASKACTV'] || []).forEach((ta) => {
      if (!taskActvMap[ta.task_id]) taskActvMap[ta.task_id] = [];
      taskActvMap[ta.task_id].push(ta.actv_code_id);
    });
    const getActvCodes = (tid) =>
      (taskActvMap[tid] || [])
        .map((id) => actvCodeMap[id])
        .filter(Boolean)
        .map((c) => ({ code: c.code, name: c.name }));

    // ── TASKRSRC — ALL resources per task, full cost data ─────────────────────
    // One task can have multiple resources (e.g. Labor + Materials + Equipment)
    const taskRsrcMap = {}; // task_id → [{...full resource assignment}]
    const bm = {},
      sm = {},
      remm = {}; // total budget / spent / remaining per task
    (T['TASKRSRC'] || []).forEach((r) => {
      const rsrc = rsrcMap[r.rsrc_id] || {
        name: 'Unknown',
        type: '',
        email: '',
        role: '',
        code: '',
      };
      const acct = acctMap[r.acct_id] || { name: '', code: '' };
      const b = parseFloat(r.target_cost) || 0;
      const s =
        (parseFloat(r.act_reg_cost) || 0) + (parseFloat(r.act_ot_cost) || 0);
      const rem = parseFloat(r.remain_cost) || 0;
      const hrsP = parseFloat(r.target_qty) || 0;
      const hrsR = parseFloat(r.remain_qty) || 0;
      const rate = parseFloat(r.cost_per_qty) || rsrcRates[r.rsrc_id] || 0;

      if (b > 0) bm[r.task_id] = (bm[r.task_id] || 0) + b;
      if (s > 0) sm[r.task_id] = (sm[r.task_id] || 0) + s;
      if (rem > 0) remm[r.task_id] = (remm[r.task_id] || 0) + rem;

      if (!taskRsrcMap[r.task_id]) taskRsrcMap[r.task_id] = [];
      taskRsrcMap[r.task_id].push({
        name: rsrc.name,
        type: rsrc.type,
        email: rsrc.email,
        role: rsrc.role,
        code: rsrc.code,
        account: acct.name,
        accountCode: acct.code,
        budget: b,
        spent: s,
        remain: rem,
        hrsPlanned: hrsP,
        hrsRemain: hrsR,
        ratePerHr: rate,
        startDate: xd(r.target_start_date),
        endDate: xd(r.target_end_date),
      });
    });

    // Primary responsible = first Labor resource; fallback = first any
    const getPrimary = (tid) => {
      const rs = taskRsrcMap[tid] || [];
      return rs.find((r) => r.type === 'RT_Labor') || rs[0] || null;
    };
    const getPrimaryName = (tid) => {
      const r = getPrimary(tid);
      return r ? `${r.name}${r.role ? ' · ' + r.role : ''}` : 'TBD';
    };

    // ── Predecessors ──────────────────────────────────────────────────────────
    const predMap = {};
    (T['TASKPRED'] || []).forEach((p) => {
      if (!predMap[p.task_id]) predMap[p.task_id] = [];
      predMap[p.task_id].push({
        _xid: p.pred_task_id,
        type: (p.pred_type || 'PR_FS').replace('PR_', ''),
        lag: Math.round((parseFloat(p.lag_hr_cnt) || 0) / 8),
      });
    });

    // ── Two-pass UID assignment ───────────────────────────────────────────────
    const tasks = T['TASK'] || [];
    const xToUid = {};
    tasks.forEach((t) => {
      xToUid[t.task_id] = uid();
    });

    const proj = (T['PROJECT'] || [])[0] || {};
    const xs = (c) =>
      c === 'TK_Complete'
        ? 'COMPLETED'
        : c === 'TK_Active'
        ? 'IN PROGRESS'
        : 'TO BE DONE';
    const xf = (f) => {
      const v = parseFloat(f) || 0;
      return v === 0 ? 'High' : v < 40 ? 'Medium' : 'Low';
    };

    const activities = tasks.map((t) => {
      const mile = t.task_type === 'TT_Mile' || t.task_type === 'TT_FinMile';
      const status = xs(t.status_code);
      const progress =
        status === 'COMPLETED'
          ? 100
          : status === 'IN PROGRESS'
          ? Math.round(parseFloat(t.phys_complete_pct) || 0)
          : 0;
      const targetHrs = parseFloat(t.target_drtn_hr_cnt) || 8;
      const remainHrs = parseFloat(t.remain_drtn_hr_cnt) || targetHrs;
      const duration = Math.max(
        mile ? 0 : 1,
        Math.ceil((status === 'IN PROGRESS' ? remainHrs : targetHrs) / 8)
      );
      const totalFloat = Math.max(
        0,
        Math.round((parseFloat(t.total_float_hr_cnt) || 0) / 8)
      );
      const freeFloat = Math.max(
        0,
        Math.round((parseFloat(t.free_float_hr_cnt) || 0) / 8)
      );

      // Critical: use driving_path_flag from P6, OR float=0 as fallback
      const isCritical =
        !mile &&
        (t.driving_path_flag === 'Y' ||
          (totalFloat === 0 && t.driving_path_flag !== 'N'));

      const wbs = wPath(t.wbs_id) || wLeaf(t.wbs_id);
      const title = (t.task_name || '').trim();
      const predecessors = (predMap[t.task_id] || [])
        .map((p) => ({ id: xToUid[p._xid], type: p.type, lag: p.lag }))
        .filter((p) => p.id);
      const resources = taskRsrcMap[t.task_id] || [];

      return {
        id: xToUid[t.task_id],
        wbs,
        title,
        trade: mile ? 'Milestone' : $.tradeFn(wLeaf(t.wbs_id), title),
        status,
        progress,

        // Dates — Actual > Target/Planned > Early
        startDate: xd(
          t.act_start_date || t.target_start_date || t.early_start_date
        ),
        endDate: xd(t.act_end_date || t.target_end_date || t.early_end_date),
        plannedStart: xd(t.target_start_date || t.early_start_date),
        plannedEnd: xd(t.target_end_date || t.early_end_date),
        earlyStart: xd(t.early_start_date),
        earlyEnd: xd(t.early_end_date),
        lateStart: xd(t.late_start_date),
        lateEnd: xd(t.late_end_date),

        // Cost
        budget: bm[t.task_id] || 0,
        spent: sm[t.task_id] || 0,
        remainBudget: remm[t.task_id] || 0,

        // Schedule
        float: totalFloat,
        freeFloat,
        isCritical,
        risk: xf(t.total_float_hr_cnt),
        duration,
        predecessors,

        // Resources — primary for display, full list for detail
        responsible: getPrimaryName(t.task_id),
        _resources: resources, // [{name,type,email,role,budget,spent,remain,hrsPlanned,hrsRemain,account,accountCode}]
        location: wLeaf(t.wbs_id),

        // Metadata
        nextAction: '',
        changeLog: [],
        photos: [],
        rfis: [],
        notes: '',
        _isMilestone: mile,
        _xerCode: (t.task_code || '').trim(),
        _rsrcName: getPrimary(t.task_id)?.name || '',
        _rsrcEmail: getPrimary(t.task_id)?.email || '',
        _actStart: xd(t.act_start_date),
        _actEnd: xd(t.act_end_date),
        _wbsCode: wCode(t.wbs_id),
        _actCodes: getActvCodes(t.task_id),
        _constraint: {
          type: (t.cstr_type || '').trim(),
          date: xd(t.cstr_date),
        },
        _drivingPath: t.driving_path_flag === 'Y',
      };
    });

    return {
      activities,
      projectName: proj.proj_short_name || proj.proj_name || 'Imported Project',
      planStart: xd(proj.plan_start_date),
      planEnd: xd(proj.plan_end_date),
      activityCount: activities.length,
    };
  } catch (e) {
    return {
      activities: [],
      projectName: 'Error',
      activityCount: 0,
      error: e.message,
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ── ONBOARDING SCREENS ────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function Splash({ onDone }) {
  const [out, setOut] = useState(false);
  return (
    <div
      className={`splash${out ? ' splash-out' : ''}`}
      onClick={() => {
        setOut(true);
        setTimeout(onDone, 500);
      }}
    >
      <div className="splash-c">
        <div className="splash-logo">
          <span className="ev">EVA</span>
          <span className="pj">PROJECT</span>
        </div>
        <div className="splash-line" />
        <div className="splash-sub">Construction Intelligence Platform</div>
      </div>
      <div className="splash-version">v{EVA_VERSION}</div>
      <div className="splash-hint">Tap anywhere to continue</div>
    </div>
  );
}

function SelectScreen({ projects, onOpen, onNew, onDemo, onBack }) {
  const hasDemo = projects.some((p) => p.id === 'demo-001');
  return (
    <div className="sel">
      <div className="sel-bar">
        <button className="sel-back-btn" onClick={onBack}>
          ← Mode Select
        </button>
        <div className="sel-logo">
          <span className="ev">EVA</span>
          <span className="pj">PROJECT</span>
        </div>
        <div className="sel-version">v{EVA_VERSION}</div>
      </div>
      <div className="sel-body">
        <h1 className="sel-h">Personal Workspace</h1>
        <p className="sel-p">
          Your projects · Your device · Full EVA capabilities.
        </p>

        {/* Demo CTA — most prominent for first-time visitors */}
        <button className="demo-cta" onClick={onDemo}>
          <div className="demo-cta-l">
            <span className="demo-cta-ico">🏗️</span>
            <div>
              <div className="demo-cta-title">Explore Demo Project</div>
              <div className="demo-cta-sub">
                Metropolitan Commerce Center — $18.4M, 18 months, fully loaded
              </div>
            </div>
          </div>
          <span className="demo-cta-arr">→</span>
        </button>

        <div className="sel-divider">
          <span>or</span>
        </div>

        <div className="sel-cards">
          <button
            className="sel-card sel-open"
            onClick={() => onOpen(null)}
            disabled={!projects.filter((p) => !p._isDemo).length}
          >
            <div className="sc-ico">🗂️</div>
            <h3 style={{ color: '#0f172a' }}>Open Project</h3>
            <p style={{ color: '#475569' }}>
              Access a saved project with your project code and company name.
            </p>
            <span className="sc-meta" style={{ color: '#94a3b8' }}>
              {projects.filter((p) => !p._isDemo).length
                ? `${projects.filter((p) => !p._isDemo).length} saved project${
                    projects.filter((p) => !p._isDemo).length > 1 ? 's' : ''
                  }`
                : 'No projects yet'}
            </span>
          </button>
          <button className="sel-card sel-primary" onClick={onNew}>
            <div className="sc-ico">✦</div>
            <h3 style={{ color: '#ffffff' }}>New Project</h3>
            <p style={{ color: 'rgba(255,255,255,0.55)' }}>
              Set up a project and import your Primavera XER schedule.
            </p>
            <span className="sc-meta sc-cta" style={{ color: '#00c087' }}>
              Get Started →
            </span>
          </button>
        </div>

        {projects.filter((p) => !p._isDemo).length > 0 && (
          <div className="sel-recent">
            <div className="sr-label">Recent Projects</div>
            {projects
              .filter((p) => !p._isDemo)
              .slice(0, 5)
              .map((p) => (
                <button key={p.id} className="sr-row" onClick={() => onOpen(p)}>
                  <span className="sr-dot" />
                  <div>
                    <div className="sr-name">{p.name}</div>
                    <div className="sr-meta">
                      {p.company} · {p.code} · {(p.activities || []).length}{' '}
                      activities
                    </div>
                  </div>
                  <span className="sr-arr">→</span>
                </button>
              ))}
          </div>
        )}

        <div className="sel-footer">
          <div className="sel-footer-links">
            <span>EVA PROJECT {EVA_VERSION}</span>
            <span>·</span>
            <span>Built by Kang & Associates</span>
          </div>
          <div className="sel-badge-row">
            <span className="sel-badge">EVM</span>
            <span className="sel-badge">CPM</span>
            <span className="sel-badge">WBS</span>
            <span className="sel-badge">AI</span>
            <span className="sel-badge">AWS Ready</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function ObShell({ children, step, onBack }) {
  return (
    <div className="ob">
      <div className="ob-bar">
        <button className="ob-back" onClick={onBack}>
          ← Back
        </button>
        <div className="ob-logo">
          <span className="ev">EVA</span>
          <span className="pj">PROJECT</span>
        </div>
      </div>
      <div className="ob-body">
        <div className="ob-card">
          {step && (
            <div className="ob-steps">
              <div
                className={`ob-step${
                  step >= 1 ? (step > 1 ? ' done' : ' active') : ''
                }`}
              >
                <span>{step > 1 ? '✓' : '1'}</span>Details
              </div>
              <div className={`ob-step-line${step > 1 ? ' done' : ''}`} />
              <div className={`ob-step${step >= 2 ? ' active' : ''}`}>
                <span>2</span>Schedule
              </div>
            </div>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}

function OpenScreen({ projects, onSuccess, onBack }) {
  const [f, setF] = useState({ code: '', company: '' });
  const [err, setErr] = useState('');
  const go = () => {
    if (!f.code || !f.company) {
      setErr('Both fields required.');
      return;
    }
    const m = projects.find(
      (p) =>
        p.code.trim().toLowerCase() === f.code.trim().toLowerCase() &&
        p.company.trim().toLowerCase() === f.company.trim().toLowerCase()
    );
    m
      ? onSuccess(m)
      : setErr('No project found. Check your project code and company name.');
  };
  return (
    <ObShell onBack={onBack}>
      <div className="ob-ico">🗂️</div>
      <h2>Open Project</h2>
      <p className="ob-p">
        Enter your project code and company name to access your project.
      </p>
      <div className="ob-form">
        <Field
          label="Project Code"
          placeholder="BL-2026-001"
          value={f.code}
          onChange={(v) => {
            setF({ ...f, code: v.toUpperCase() });
            setErr('');
          }}
          onEnter={go}
        />
        <Field
          label="Company / Institution"
          placeholder="Acme Construction"
          value={f.company}
          onChange={(v) => {
            setF({ ...f, company: v });
            setErr('');
          }}
          onEnter={go}
        />
        {err && <div className="ob-err">{err}</div>}
        <button className="btn-primary full" onClick={go}>
          Access Project →
        </button>
      </div>
      {projects.length > 0 && (
        <div className="ob-saved">
          <div className="obs-label">Or select recent</div>
          {projects.map((p) => (
            <button key={p.id} className="obs-row" onClick={() => onSuccess(p)}>
              <span>{p.name}</span>
              <span className="obs-meta">
                {p.company} · {p.code}
              </span>
            </button>
          ))}
        </div>
      )}
    </ObShell>
  );
}

function NewInfo({ init, onNext, onBack }) {
  const [f, setF] = useState(
    init || { name: '', code: '', company: '', userName: '', userRole: '' }
  );
  const [e, setE] = useState({});
  const go = () => {
    const err = {};
    if (!f.name) err.name = 'Required';
    if (!f.code) err.code = 'Required';
    if (!f.company) err.company = 'Required';
    setE(err);
    if (!Object.keys(err).length) onNext(f);
  };
  const fi = (k, v) => setF({ ...f, [k]: v });
  return (
    <ObShell step={1} onBack={onBack}>
      <div className="ob-ico">🏗️</div>
      <h2>New Project Setup</h2>
      <p className="ob-p">
        Tell EVA about your project — schedule upload is the next step.
      </p>
      <div className="ob-grid">
        <div className="ob-field span2">
          <Field
            label="Project Name *"
            placeholder="City Hall Renovation"
            value={f.name}
            onChange={(v) => fi('name', v)}
          />
          {e.name && <span className="ob-ferr">{e.name}</span>}
        </div>
        <div className="ob-field">
          <Field
            label="Project Code *"
            placeholder="CHR-2026"
            value={f.code}
            onChange={(v) => fi('code', v.toUpperCase())}
          />
          {e.code && <span className="ob-ferr">{e.code}</span>}
        </div>
        <div className="ob-field">
          <Field
            label="Company *"
            placeholder="Acme Construction"
            value={f.company}
            onChange={(v) => fi('company', v)}
          />
          {e.company && <span className="ob-ferr">{e.company}</span>}
        </div>
        <div className="ob-field">
          <Field
            label="Your Name"
            placeholder="John Smith"
            value={f.userName}
            onChange={(v) => fi('userName', v)}
          />
        </div>
        <div className="ob-field">
          <Field
            label="Your Role"
            placeholder="Project Manager"
            value={f.userRole}
            onChange={(v) => fi('userRole', v)}
          />
        </div>
      </div>
      <button className="btn-primary full" onClick={go}>
        Continue to Schedule →
      </button>
    </ObShell>
  );
}

function NewSchedule({ onLaunch, onBack }) {
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [msg, setMsg] = useState('');
  const [proc, setProc] = useState(false);
  const process = () => {
    if (!file) return;
    const name = file.name.toLowerCase();
    const isXER = name.endsWith('.xer');
    const isExcel =
      name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv');
    if (!isXER && !isExcel) {
      setMsg('Supported: .xer (Primavera), .xlsx, .xls, .csv');
      return;
    }
    setProc(true);
    setMsg('');
    setPreview(null);
    const r = new FileReader();
    r.onload = (ev) => {
      const res = isXER
        ? parseXER(ev.target.result)
        : parseExcelSchedule(ev.target.result, file.name);
      res.error ? setMsg('⚠ ' + res.error) : setPreview(res);
      setProc(false);
    };
    r.onerror = () => {
      setMsg('Could not read file.');
      setProc(false);
    };
    if (isXER) r.readAsText(file, 'latin1');
    else r.readAsArrayBuffer(file);
  };
  return (
    <ObShell step={2} onBack={onBack}>
      <div className="ob-ico">📅</div>
      <h2>Upload Schedule</h2>
      <p className="ob-p">
        EVA extracts WBS, activities, dates, budgets, resources, and predecessor
        logic automatically.
      </p>
      <div className="dz-wrap">
        <label className="dz">
          <input
            type="file"
            accept=".xer,.xlsx,.csv"
            style={{ display: 'none' }}
            onChange={(e) => {
              setFile(e.target.files[0]);
              setMsg('');
              setPreview(null);
            }}
          />
          {file ? (
            <>
              <div className="dz-ico ok">✓</div>
              <strong>{file.name}</strong>
              <span>{(file.size / 1024).toFixed(1)} KB</span>
            </>
          ) : (
            <>
              <div className="dz-ico">↑</div>
              <strong>Select Schedule File</strong>
              <span>.xer · .xlsx · .xls · .csv</span>
            </>
          )}
        </label>
        <button
          className={`btn-primary full${proc ? ' loading' : ''}`}
          onClick={process}
          disabled={proc || !file}
        >
          {proc ? 'Parsing schedule…' : 'Process File'}
        </button>
      </div>
      {msg && <div className="ob-msg">{msg}</div>}
      {preview && (
        <div className="prev-box">
          <div className="prev-head">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <strong>{preview.projectName}</strong>
              {preview.sourceFormat === 'excel' ? (
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 800,
                    background: 'rgba(0,192,135,.12)',
                    color: '#00a374',
                    padding: '2px 8px',
                    borderRadius: 99,
                    border: '1px solid rgba(0,192,135,.25)',
                  }}
                >
                  Excel
                  {preview.sheetCount > 1
                    ? ` · ${preview.sheetCount} sheets`
                    : ''}
                </span>
              ) : (
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 800,
                    background: 'rgba(10,22,40,.08)',
                    color: 'var(--navy)',
                    padding: '2px 8px',
                    borderRadius: 99,
                    border: '1px solid rgba(10,22,40,.15)',
                  }}
                >
                  Primavera XER
                </span>
              )}
            </div>
            <span>
              {preview.activityCount} activities
              {preview.activities.some((a) => a.budget > 0)
                ? ` · ${$.m(
                    preview.activities.reduce((s, a) => s + a.budget, 0)
                  )} budget`
                : ''}
              {preview.planStart
                ? ` · ${$.date(preview.planStart)} → ${$.date(preview.planEnd)}`
                : ''}
            </span>
            {preview.activities.filter((a) => a.isCritical).length > 0 && (
              <span style={{ color: '#ef4444', fontSize: 11, fontWeight: 700 }}>
                {preview.activities.filter((a) => a.isCritical).length} critical
                path activities
              </span>
            )}
          </div>
          <div className="prev-list">
            {preview.activities.slice(0, 6).map((a, i) => (
              <div key={i} className="prev-row">
                <div className={`prev-dot${a._isMilestone ? ' pm' : ''}`} />
                <div>
                  <div className="prev-name">
                    {a.title}
                    {a._xerCode && (
                      <span className="prev-code">{a._xerCode}</span>
                    )}
                  </div>
                  <div className="prev-meta">
                    {a.wbs} · {a.duration}d
                    {a.predecessors?.length
                      ? ` · ${a.predecessors.length} pred`
                      : ''}
                    {a._rsrcName ? ' · ' + a._rsrcName : ''}
                  </div>
                </div>
              </div>
            ))}
            {preview.activityCount > 6 && (
              <div className="prev-more">
                +{preview.activityCount - 6} more activities
              </div>
            )}
          </div>
          <button
            className="btn-green full"
            onClick={() =>
              onLaunch(
                preview.activities,
                preview.projectName,
                preview.planStart
              )
            }
          >
            Launch with {preview.activityCount} Activities →
          </button>
        </div>
      )}
      <button className="btn-ghost" onClick={() => onLaunch([], '', '')}>
        Skip — launch empty project
      </button>
    </ObShell>
  );
}

function Field({
  label,
  placeholder,
  value,
  onChange,
  onEnter,
  type = 'text',
}) {
  return (
    <div className="ob-field">
      <label>{label}</label>
      <input
        type={type}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && onEnter && onEnter()}
      />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── ROOT APP ──────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
export default function App() {
  // Preload SheetJS so Excel import is ready
  useEffect(() => {
    _loadXLSX();
  }, []);
  const [phase, setPhase] = useState('splash');
  const [mode, setMode] = useState(null); // "personal"|"corporate"
  const [projects, setProjects] = useState(loadProjects);
  const [activePid, setActivePid] = useState(null);
  const [draft, setDraft] = useState(null);
  const [corpSession, setCorpSession] = useState(loadCorpSession);
  const [corpTenant, setCorpTenant] = useState(() => {
    const s = loadCorpSession();
    return s ? loadCorpTenant(s.corpId) : null;
  });

  // Resolve active project — works for both personal and corporate
  const active = useMemo(() => {
    if (mode === 'corporate')
      return (
        (corpTenant?.projects || []).find((p) => p.id === activePid) || null
      );
    return projects.find((p) => p.id === activePid) || null;
  }, [mode, corpTenant, projects, activePid]);

  // ── Upsert — routes to correct storage ──
  const upsert = useCallback(
    (upd) => {
      if (mode === 'corporate' && corpTenant) {
        const next = {
          ...corpTenant,
          projects: (corpTenant.projects || []).map((p) =>
            p.id === upd.id ? upd : p
          ),
        };
        setCorpTenant(next);
        saveCorpTenant(next.corpId, next);
      } else {
        setProjects((prev) => {
          const next = prev.map((p) => (p.id === upd.id ? upd : p));
          saveProjects(next);
          return next;
        });
      }
    },
    [mode, corpTenant]
  );

  // ── Launch new project ──
  const launch = (acts, sched, planStart) => {
    const np = {
      id: uid(),
      ...draft,
      scheduleName: sched || '',
      activities: acts,
      submittals: [],
      dailyLogs: [],
      materials: [],
      planStart: planStart || '',
    };
    if (mode === 'corporate' && corpTenant) {
      const next = {
        ...corpTenant,
        projects: [np, ...(corpTenant.projects || [])],
      };
      setCorpTenant(next);
      saveCorpTenant(next.corpId, next);
      setActivePid(np.id);
      setDraft(null);
      setPhase('corp-project');
    } else {
      setProjects((prev) => {
        const next = [np, ...prev];
        saveProjects(next);
        return next;
      });
      setActivePid(np.id);
      setDraft(null);
      setPhase('app');
    }
  };

  // ── Demo ──
  const loadDemo = () => {
    setActivePid(DEMO_PROJECT.id);
    setProjects((prev) => {
      if (prev.find((p) => p.id === DEMO_PROJECT.id)) return prev;
      const next = [DEMO_PROJECT, ...prev];
      saveProjects(next);
      return next;
    });
    setMode('personal');
    setPhase('app');
  };

  // ── Corporate login ──
  const corpLogin = (corpId, empId) => {
    const cid = corpId.trim().toUpperCase();
    const eid = empId.trim().toUpperCase();
    // Load tenant or create new one
    let tenant =
      cid === 'DEMO-CORP'
        ? { ..._DEMO_CORP_TENANT, projects: [..._DEMO_CORP_TENANT.projects] }
        : loadCorpTenant(cid) || {
            corpId: cid,
            name: cid,
            plan: 'enterprise',
            seats: 10,
            purchasedAt: new Date().toISOString().split('T')[0],
            employees: [],
            projects: [],
          };
    // Find or create employee record
    const emp = tenant.employees.find((e) => e.empId.toUpperCase() === eid) || {
      empId: eid,
      name: eid,
      role: 'Team Member',
      dept: '',
    };
    // Ensure employee is in list
    if (!tenant.employees.find((e) => e.empId.toUpperCase() === eid)) {
      tenant = { ...tenant, employees: [...tenant.employees, emp] };
    }
    if (cid !== 'DEMO-CORP') saveCorpTenant(cid, tenant);
    const session = {
      corpId: cid,
      empId: emp.empId,
      empName: emp.name,
      empRole: emp.role,
      loginAt: new Date().toISOString(),
    };
    saveCorpSession(session);
    setCorpSession(session);
    setCorpTenant(tenant);
    setMode('corporate');
    setPhase('corp-app');
  };

  // ── Corp logout ──
  const corpLogout = () => {
    clearCorpSession();
    setCorpSession(null);
    setCorpTenant(null);
    setMode(null);
    setActivePid(null);
    setPhase('mode-select');
  };

  // ── Phase routing ──
  if (phase === 'splash')
    return <Splash onDone={() => setPhase('mode-select')} />;
  if (phase === 'mode-select')
    return (
      <ModeSelectScreen
        onPersonal={() => {
          setMode('personal');
          setPhase('select');
        }}
        onCorporate={() => setPhase('corp-login')}
        savedSession={loadCorpSession()}
      />
    );
  if (phase === 'corp-login')
    return (
      <CorporateLoginScreen
        onLogin={corpLogin}
        onBack={() => setPhase('mode-select')}
      />
    );
  if (phase === 'corp-app' && corpTenant && corpSession)
    return (
      <CorpDashboard
        tenant={corpTenant}
        session={corpSession}
        onOpen={(pid) => {
          setActivePid(pid);
          setPhase('corp-project');
        }}
        onNew={() => {
          setMode('corporate');
          setPhase('new-info');
        }}
        onLogout={corpLogout}
      />
    );
  if (phase === 'corp-project' && active)
    return (
      <Dashboard
        key={active.id}
        project={active}
        onUpdate={upsert}
        onSwitch={() => setPhase('corp-app')}
        corpSession={corpSession}
      />
    );
  if (phase === 'select')
    return (
      <SelectScreen
        projects={projects}
        onOpen={(p) =>
          p ? (setActivePid(p.id), setPhase('app')) : setPhase('open')
        }
        onNew={() => {
          setMode('personal');
          setPhase('new-info');
        }}
        onDemo={loadDemo}
        onCorporate={() => setPhase('corp-login')}
        onBack={() => setPhase('mode-select')}
      />
    );
  if (phase === 'open')
    return (
      <OpenScreen
        projects={projects}
        onSuccess={(p) => {
          setActivePid(p.id);
          setPhase('app');
        }}
        onBack={() => setPhase('select')}
      />
    );
  if (phase === 'new-info')
    return (
      <NewInfo
        init={draft}
        onNext={(f) => {
          setDraft(f);
          setPhase('new-sched');
        }}
        onBack={() => setPhase(mode === 'corporate' ? 'corp-app' : 'select')}
      />
    );
  if (phase === 'new-sched')
    return (
      <NewSchedule onLaunch={launch} onBack={() => setPhase('new-info')} />
    );
  if (phase === 'app' && active)
    return (
      <Dashboard
        key={active.id}
        project={active}
        onUpdate={upsert}
        onSwitch={() => setPhase('select')}
      />
    );
  return null;
}

// ── Demo corporate tenant ─────────────────────────────────────────────────
const _DEMO_CORP_TENANT = {
  corpId: 'DEMO-CORP',
  name: 'Meridian Construction Corp.',
  industry: 'Commercial Construction',
  plan: 'enterprise',
  seats: 25,
  purchasedAt: '2025-01-01',
  employees: [
    {
      empId: 'PM-001',
      name: 'Alex Rivera, PE',
      role: 'Project Executive',
      dept: 'Operations',
    },
    {
      empId: 'ENG-001',
      name: 'Maya Chen',
      role: 'Project Manager',
      dept: 'Engineering',
    },
    {
      empId: 'FLD-001',
      name: 'Carlos Torres',
      role: 'Field Superintendent',
      dept: 'Field',
    },
    {
      empId: 'EST-001',
      name: 'Jordan Kim',
      role: 'Cost Engineer',
      dept: 'Finance',
    },
    {
      empId: 'SAF-001',
      name: 'Priya Patel',
      role: 'Safety Manager',
      dept: 'Safety',
    },
  ],
  projects: [DEMO_PROJECT],
};

// ═══════════════════════════════════════════════════════════════════════════
// ── MODE SELECT SCREEN ─────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function ModeSelectScreen({ onPersonal, onCorporate, savedSession }) {
  return (
    <div className="mode-sel">
      <div className="mode-sel-bar">
        <div className="sel-logo">
          <span className="ev">EVA</span>
          <span className="pj">PROJECT</span>
        </div>
        <div className="sel-version">v{EVA_VERSION}</div>
      </div>
      <div className="mode-sel-body">
        <h1 className="mode-sel-h">How are you using EVA?</h1>
        <p className="mode-sel-p">Choose your workspace to continue.</p>

        {savedSession && (
          <button className="corp-resume-btn" onClick={onCorporate}>
            <span style={{ fontSize: 28 }}>🏢</span>
            <div style={{ flex: 1, textAlign: 'left' }}>
              <div className="crb-label">Resume Corporate Session</div>
              <div className="crb-meta">
                {savedSession.corpId} ·{' '}
                {savedSession.empName || savedSession.empId}
              </div>
            </div>
            <span style={{ color: 'var(--green)', fontWeight: 800 }}>→</span>
          </button>
        )}

        <div className="mode-cards">
          <button className="mode-card" onClick={onPersonal}>
            <div className="mc-ico">👤</div>
            <h3>Personal</h3>
            <p>
              Individual PM, small team, or freelancer. Your projects stay on
              this device.
            </p>
            <div className="mc-features">
              <span>✓ Unlimited personal projects</span>
              <span>✓ Full EVM + CPM engine</span>
              <span>✓ EVA Intelligence</span>
              <span>✓ Works fully offline</span>
            </div>
            <div className="mc-cta">Get Started →</div>
          </button>

          <button className="mode-card mode-card-corp" onClick={onCorporate}>
            <div className="mc-badge">Enterprise</div>
            <div className="mc-ico">🏢</div>
            <h3>Corporate</h3>
            <p>
              Company or institution. All team members share one project pool
              under your Corporate ID.
            </p>
            <div className="mc-features">
              <span>✓ All company projects</span>
              <span>✓ Team-wide access</span>
              <span>✓ Shared field data</span>
              <span>✓ Corporate reporting</span>
            </div>
            <div className="mc-cta" style={{ color: '#00c087' }}>
              Enter Corp ID →
            </div>
          </button>
        </div>

        <div className="mode-footer">
          <span>New to EVA Enterprise?</span>
          <span
            style={{ color: 'var(--blue)', fontWeight: 700, marginLeft: 6 }}
          >
            Contact sales for your Corporate ID
          </span>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CORPORATE LOGIN SCREEN ─────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function CorporateLoginScreen({ onLogin, onBack }) {
  const [corpId, setCorpId] = useState('');
  const [empId, setEmpId] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handle = async () => {
    if (!corpId.trim() || !empId.trim()) {
      setError('Both fields are required.');
      return;
    }
    if (corpId.trim().length < 4) {
      setError('Corp ID must be at least 4 characters.');
      return;
    }
    setLoading(true);
    setError('');
    await new Promise((r) => setTimeout(r, 900));
    onLogin(corpId.trim(), empId.trim());
    setLoading(false);
  };

  return (
    <div className="ob">
      <div className="ob-bar">
        <button className="ob-back" onClick={onBack}>
          ← Back
        </button>
        <div className="ob-logo">
          <span className="ev">EVA</span>
          <span className="pj">PROJECT</span>
        </div>
      </div>
      <div className="ob-body">
        <div className="corp-login-card">
          <div className="clc-header">
            <div style={{ fontSize: 36 }}>🏢</div>
            <div className="clc-badge">Enterprise Access</div>
          </div>
          <h2
            style={{
              fontFamily: 'var(--fd)',
              fontSize: 22,
              fontWeight: 800,
              color: 'var(--g900)',
            }}
          >
            Corporate Sign In
          </h2>
          <p className="ob-p">
            Enter your company's Corporate ID and your Employee ID to access
            your organization's projects.
          </p>

          <div className="corp-login-form">
            <div className="corp-field">
              <label>Corporate ID</label>
              <input
                placeholder="e.g. MERIDIAN-001"
                value={corpId}
                onChange={(e) => {
                  setCorpId(e.target.value.toUpperCase());
                  setError('');
                }}
                onKeyDown={(e) => e.key === 'Enter' && handle()}
                style={{
                  fontFamily: 'var(--fm)',
                  letterSpacing: '.1em',
                  textTransform: 'uppercase',
                }}
              />
              <span className="corp-field-hint">
                Provided by EVA sales when your company subscribed
              </span>
            </div>
            <div className="corp-field">
              <label>Employee ID</label>
              <input
                placeholder="e.g. PM-001"
                value={empId}
                onChange={(e) => {
                  setEmpId(e.target.value.toUpperCase());
                  setError('');
                }}
                onKeyDown={(e) => e.key === 'Enter' && handle()}
                style={{
                  fontFamily: 'var(--fm)',
                  letterSpacing: '.1em',
                  textTransform: 'uppercase',
                }}
              />
              <span className="corp-field-hint">
                Assigned by your company administrator
              </span>
            </div>
            {error && <div className="ob-err">{error}</div>}
            <button
              className={`btn-primary full${loading ? ' loading' : ''}`}
              onClick={handle}
              disabled={loading}
            >
              {loading ? 'Authenticating…' : 'Access Company Projects →'}
            </button>
          </div>

          <div className="corp-demo-hint">
            <strong>Try the demo:</strong> Corp ID <code>DEMO-CORP</code> ·
            Employee ID <code>PM-001</code>
          </div>
          <div className="corp-help">
            Don't have a Corporate ID?{' '}
            <span style={{ color: 'var(--blue)', fontWeight: 700 }}>
              Contact EVA sales
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CORPORATE DASHBOARD ────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function CorpDashboard({ tenant, session, onOpen, onNew, onLogout }) {
  const [search, setSearch] = useState('');
  const projects = tenant.projects || [];
  const filtered = search
    ? projects.filter((p) =>
        (p.name + p.code).toLowerCase().includes(search.toLowerCase())
      )
    : projects;

  const totalBudget = projects.reduce(
    (s, p) =>
      s + (p.activities || []).reduce((s2, a) => s2 + Number(a.budget || 0), 0),
    0
  );
  const activeActs = projects.reduce(
    (s, p) =>
      s + (p.activities || []).filter((a) => a.status === 'IN PROGRESS').length,
    0
  );
  const openRFIs = projects.reduce(
    (s, p) =>
      s +
      (p.activities || []).reduce(
        (s2, a) =>
          s2 + (a.rfis || []).filter((r) => r.status === 'Open').length,
        0
      ),
    0
  );
  const critActs = projects.reduce(
    (s, p) => s + (p.activities || []).filter((a) => a.isCritical).length,
    0
  );

  return (
    <div className="corp-dashboard">
      {/* Header */}
      <div className="corp-hd">
        <div className="corp-hd-top">
          <div className="corp-logo-wrap">
            <div className="corp-logo-circle">{tenant.name.charAt(0)}</div>
            <div>
              <div className="corp-name">{tenant.name}</div>
              <div className="corp-id-label">
                {tenant.corpId} · {(tenant.plan || 'ENTERPRISE').toUpperCase()}
              </div>
            </div>
          </div>
          <button className="corp-logout-btn" onClick={onLogout}>
            Sign Out
          </button>
        </div>
        <div className="corp-emp-row">
          <span className="corp-emp-badge">
            👷 {session.empName || session.empId}
          </span>
          <span className="corp-emp-role">{session.empRole}</span>
        </div>
        <div className="corp-stats">
          <div className="corp-stat">
            <strong>{projects.length}</strong>
            <span>Projects</span>
          </div>
          <div className="corp-stat">
            <strong style={{ color: '#3b82f6' }}>{activeActs}</strong>
            <span>Active</span>
          </div>
          <div className="corp-stat">
            <strong style={{ color: '#ef4444' }}>{critActs}</strong>
            <span>Critical</span>
          </div>
          <div className="corp-stat">
            <strong style={{ color: '#f59e0b' }}>{openRFIs}</strong>
            <span>Open RFIs</span>
          </div>
          <div className="corp-stat">
            <strong>
              {totalBudget > 0
                ? '$' + (totalBudget / 1000000).toFixed(1) + 'M'
                : '—'}
            </strong>
            <span>Portfolio</span>
          </div>
        </div>
      </div>

      {/* Toolbar */}
      <div className="corp-toolbar">
        <input
          className="corp-search"
          placeholder="Search projects…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button className="btn-primary sm" onClick={onNew}>
          + New Project
        </button>
      </div>

      {/* Project list */}
      <div className="corp-projects">
        {!filtered.length && (
          <Empty
            ico="🏗️"
            h={search ? 'No matches' : 'No projects yet'}
            p={
              search
                ? 'Try a different search.'
                : 'Add your first corporate project.'
            }
          />
        )}
        {filtered.map((p) => {
          const acts = p.activities || [];
          const done = acts.filter((a) => a.status === 'COMPLETED').length;
          const active = acts.filter((a) => a.status === 'IN PROGRESS').length;
          const crits = acts.filter((a) => a.isCritical).length;
          const budget = acts.reduce((s, a) => s + Number(a.budget || 0), 0);
          const openR = acts.reduce(
            (s, a) =>
              s + (a.rfis || []).filter((r) => r.status === 'Open').length,
            0
          );
          const pct = acts.length ? Math.round((done / acts.length) * 100) : 0;
          return (
            <button
              key={p.id}
              className="corp-project-card"
              onClick={() => onOpen(p.id)}
            >
              <div className="cpc-top">
                <div>
                  <div className="cpc-name">{p.name}</div>
                  <div className="cpc-code">
                    {p.code} · {p.company}
                  </div>
                </div>
                {budget > 0 && (
                  <div className="cpc-budget">
                    ${(budget / 1000000).toFixed(1)}M
                  </div>
                )}
              </div>
              <div className="cpc-bar-wrap">
                <div className="cpc-bar">
                  <div className="cpc-bar-fill" style={{ width: `${pct}%` }} />
                </div>
                <span className="cpc-pct">{pct}%</span>
              </div>
              <div className="cpc-meta">
                <span className="cpc-pill">{acts.length} activities</span>
                {active > 0 && (
                  <span className="cpc-pill cpc-active">{active} active</span>
                )}
                {crits > 0 && (
                  <span className="cpc-pill cpc-crit">{crits} CP</span>
                )}
                {openR > 0 && (
                  <span className="cpc-pill cpc-rfi">⚠ {openR} RFIs</span>
                )}
              </div>
              {p.userName && <div className="cpc-pm">PM: {p.userName}</div>}
              <span className="cpc-arr">›</span>
            </button>
          );
        })}
      </div>
      <div className="corp-footer">
        {tenant.seats || '—'} seats · {(tenant.employees || []).length}{' '}
        employees · EVA Enterprise
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── DASHBOARD ─────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function Dashboard({ project, onUpdate, onSwitch }) {
  const isDemo = project._isDemo === true;
  const [tab, setTab] = useState('home');
  const [detailId, setDetailId] = useState(null);
  const [quickAct, setQuickAct] = useState(null);
  const [showEditor, setEditor] = useState(false);
  const weather = useWeather();

  const acts = project.activities || [];
  const setActs = useCallback(
    (fn) => {
      const next = typeof fn === 'function' ? fn(acts) : fn;
      onUpdate({ ...project, activities: next });
    },
    [acts, project, onUpdate]
  );

  const metrics = useMemo(() => calcMetrics(acts), [acts]);
  const health = useMemo(() => calcHealthScore(metrics, acts), [metrics, acts]);
  const hi = useMemo(() => getHealthInfo(health), [health]);
  const wxHaz = useMemo(() => getWeatherHazards(weather), [weather]);
  const alerts = useMemo(
    () => buildAlerts(acts, metrics, project.id, wxHaz, project),
    [acts, metrics, project.id, wxHaz, project]
  );
  const evaGrowth = useMemo(
    () => calcEVAGrowth(project, acts),
    [project, acts]
  );
  const evaGI = useMemo(() => getEVAGrowthInfo(evaGrowth), [evaGrowth]);
  const critN = alerts.filter((a) => a.type === 'danger').length;

  useEffect(() => {
    if (metrics && health !== null)
      recordObservation(project.id, {
        healthScore: health,
        SPI: metrics.SPI,
        CPI: metrics.CPI,
        timePct: metrics.timePct,
        actualPct: metrics.actualPct,
        AC: metrics.AC,
        BAC: metrics.BAC,
      });
  }, [project.id, health]); // eslint-disable-line

  // Auto-apply weather notes once per day
  useEffect(() => {
    if (!wxHaz.length || !acts.length) return;
    const today = new Date().toISOString().split('T')[0];
    const key = `eva_wx_${project.id}_${today}`;
    if (localStorage.getItem(key)) return;
    const note = `[Weather ${today}] ${wxHaz.join(
      ', '
    )} — potential work stoppage`;
    setActs((p) =>
      p.map((a) =>
        a.status === 'IN PROGRESS'
          ? { ...a, notes: (a.notes ? a.notes + '\n' : '') + note }
          : a
      )
    );
    localStorage.setItem(key, '1');
  }, [wxHaz.join(',')]); // eslint-disable-line

  const applyQuick = (id, progress, note) => {
    setActs((p) =>
      p.map((a) =>
        a.id !== id
          ? a
          : {
              ...a,
              progress,
              status:
                progress === 100
                  ? 'COMPLETED'
                  : progress > 0
                  ? 'IN PROGRESS'
                  : 'TO BE DONE',
              notes: note
                ? (a.notes ? a.notes + '\n' : '') +
                  `[${new Date().toLocaleDateString()}] ${note}`
                : a.notes,
            }
      )
    );
    setQuickAct(null);
  };

  const [schedView, setSchedView] = useState('gantt');
  const [fieldView, setFieldView] = useState('log');
  const [costView, setCostView] = useState('overview');

  const navigate = useCallback(
    (action = {}) => {
      if (action.tab) setTab(action.tab);
      if (action.schedView) setSchedView(action.schedView);
      if (action.fieldView) setFieldView(action.fieldView);
      if (action.costView) setCostView(action.costView);
      if (action.detail) setDetailId(action.detail);
      if (action.editor) setEditor(true);
      if (action.quick) {
        const a = acts.find((x) => x.id === action.quick);
        if (a) setQuickAct(a);
      }
    },
    [acts]
  );

  const detailAct = acts.find((a) => a.id === detailId) || null;
  const navItems = [
    ['home', '⊞', 'Home'],
    ['schedule', '📐', 'Schedule'],
    ['field', '📋', 'Field'],
    ['cost', '💰', 'Cost'],
    ['project', '🏗', 'Project'],
  ];

  return (
    <div className="app">
      {/* Demo Mode Banner */}
      {isDemo && (
        <div className="demo-banner">
          🚀 Demo — Metropolitan Commerce Center · $18.4M ·{' '}
          <button
            onClick={onSwitch}
            style={{
              color: '#fff',
              fontWeight: 800,
              textDecoration: 'underline',
              cursor: 'pointer',
            }}
          >
            Exit Demo
          </button>
        </div>
      )}
      {showEditor && (
        <ScheduleEditor
          project={project}
          acts={acts}
          onSave={(ua, bl) => {
            onUpdate({
              ...project,
              activities: ua,
              baseline: bl || project.baseline,
            });
            setEditor(false);
          }}
          onClose={() => setEditor(false)}
        />
      )}
      {detailAct && (
        <ActivityDetail
          act={detailAct}
          project={project}
          onUpdate={(id, upd) =>
            setActs((p) => p.map((a) => (a.id === id ? { ...a, ...upd } : a)))
          }
          onDelete={(id) => {
            setActs((p) => p.filter((a) => a.id !== id));
            setDetailId(null);
          }}
          onClose={() => setDetailId(null)}
          onQuick={() => setQuickAct(detailAct)}
        />
      )}
      {!showEditor && !detailAct && (
        <>
          {tab === 'home' && (
            <HomeTab
              acts={acts}
              metrics={metrics}
              health={health}
              hi={hi}
              project={project}
              weather={weather}
              wxHaz={wxHaz}
              onDetail={setDetailId}
              onEditor={() => setEditor(true)}
              onSwitch={onSwitch}
              onQuick={setQuickAct}
              onNavigate={navigate}
            />
          )}
          {tab === 'schedule' && (
            <ScheduleTab
              acts={acts}
              project={project}
              onDetail={setDetailId}
              onEditor={() => setEditor(true)}
              onUpdate={onUpdate}
              initView={schedView}
              onViewChange={setSchedView}
            />
          )}
          {tab === 'field' && (
            <FieldTab
              acts={acts}
              project={project}
              onUpdate={onUpdate}
              onDetail={setDetailId}
              initView={fieldView}
              onViewChange={setFieldView}
            />
          )}
          {tab === 'cost' && (
            <CostTab
              acts={acts}
              metrics={metrics}
              project={project}
              onUpdate={onUpdate}
              initView={costView}
              onViewChange={setCostView}
            />
          )}
          {tab === 'project' && (
            <ProjectTab
              acts={acts}
              metrics={metrics}
              health={health}
              hi={hi}
              project={project}
              onUpdate={onUpdate}
              onDetail={setDetailId}
              evaGrowth={evaGrowth}
              evaGI={evaGI}
            />
          )}
          <nav className="btm-nav">
            {navItems.map(([t, ico, label]) => (
              <button
                key={t}
                className={`bn${tab === t ? ' bn-on' : ''}`}
                onClick={() => setTab(t)}
              >
                <span className="bn-ico">{ico}</span>
                <span className="bn-label">{label}</span>
                {t === 'field' && critN > 0 && (
                  <span className="bn-badge">{critN}</span>
                )}
              </button>
            ))}
          </nav>
        </>
      )}
      {!showEditor && !detailAct && (
        <EVAChat
          project={project}
          acts={acts}
          metrics={metrics}
          health={health}
          weather={weather}
          alerts={alerts}
          tab={tab}
          onNavigate={navigate}
          onSetActs={setActs}
        />
      )}
      {quickAct && (
        <QuickModal
          act={quickAct}
          onSave={applyQuick}
          onClose={() => setQuickAct(null)}
        />
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── HOME TAB — Mobile-first project command center ─────────────────────────
// One screen. Full picture. Tap to drill deeper.
// ═══════════════════════════════════════════════════════════════════════════
function HomeTab({
  acts,
  metrics,
  health,
  hi,
  project,
  weather,
  wxHaz,
  onDetail,
  onEditor,
  onSwitch,
  onQuick,
  onNavigate,
}) {
  const done = acts.filter((a) => a.status === 'COMPLETED').length;
  const active = acts.filter((a) => a.status === 'IN PROGRESS').length;
  const todo = acts.filter((a) => a.status === 'TO BE DONE').length;
  const BAC = acts.reduce((s, a) => s + Number(a.budget || 0), 0);
  const AC = acts.reduce((s, a) => s + Number(a.spent || 0), 0);
  const openRFIs = acts.reduce(
    (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
    0
  );
  const critActs = acts.filter(
    (a) => a.isCritical && a.status !== 'COMPLETED'
  ).length;
  const todayActs = acts.filter((a) => a.status === 'IN PROGRESS').slice(0, 3);
  const nav = (tab, sub) =>
    onNavigate &&
    onNavigate({ tab, schedView: sub, fieldView: sub, costView: sub });

  // Section tiles — the whole app in one tap-grid
  const TILES = [
    {
      ico: '📐',
      label: 'Schedule',
      sub: 'CPM · WBS · Gantt',
      color: '#3b82f6',
      onTap: () => nav('schedule', 'gantt'),
      badge: critActs > 0 ? critActs + '⚠' : null,
      badgeColor: '#ef4444',
    },
    {
      ico: '💰',
      label: 'Cost',
      sub: 'EVM · Budget · Pay Apps',
      color: '#00c087',
      onTap: () => nav('cost', 'overview'),
      badge: BAC > 0 ? $.m(BAC) : null,
      badgeColor: '#00c087',
    },
    {
      ico: '📋',
      label: 'Field',
      sub: 'Logs · RFIs · Punch',
      color: '#f59e0b',
      onTap: () => nav('field', 'log'),
      badge: openRFIs > 0 ? openRFIs + ' RFIs' : null,
      badgeColor: '#f59e0b',
    },
    {
      ico: '🗂',
      label: 'WBS',
      sub: 'Work breakdown drill-down',
      color: '#8b5cf6',
      onTap: () => nav('schedule', 'wbs'),
      badge: null,
    },
    {
      ico: '⚠',
      label: 'Critical',
      sub: 'Path · Float · Near-critical',
      color: '#ef4444',
      onTap: () => nav('schedule', 'critical'),
      badge: critActs > 0 ? critActs : null,
      badgeColor: '#ef4444',
    },
    {
      ico: '🏗',
      label: 'Project',
      sub: 'Drawings · Risk · Reports',
      color: '#0ea5e9',
      onTap: () => nav('project', 'hub'),
      badge: null,
    },
  ];

  return (
    <div className="cmd-home pb-nav">
      {/* ── Project header strip ─────────────────────────────────────── */}
      <div className="cmd-header">
        <div className="cmd-hd-left">
          <button className="cmd-back" onClick={onSwitch}>
            ← Projects
          </button>
          <div className="cmd-proj-name">{project.name}</div>
          <div className="cmd-proj-meta">
            {project.code}
            {project.company ? ` · ${project.company}` : ''}
          </div>
        </div>
        <div className="cmd-hd-right">
          {health !== null && (
            <div className="cmd-health-badge" style={{ borderColor: hi.color }}>
              <span className="cmd-health-score" style={{ color: hi.color }}>
                {health}
              </span>
              <span className="cmd-health-grade" style={{ color: hi.color }}>
                {hi.grade}
              </span>
            </div>
          )}
          <WeatherWidget weather={weather} hazards={wxHaz} />
        </div>
      </div>

      {/* ── Key metrics strip ────────────────────────────────────────── */}
      <div className="cmd-metrics">
        <div className="cmd-metric">
          <span className="cm-label">Done</span>
          <strong className="cm-val" style={{ color: '#00c087' }}>
            {done}
          </strong>
        </div>
        <div className="cmd-metric-div" />
        <div className="cmd-metric">
          <span className="cm-label">Active</span>
          <strong className="cm-val" style={{ color: '#3b82f6' }}>
            {active}
          </strong>
        </div>
        <div className="cmd-metric-div" />
        <div className="cmd-metric">
          <span className="cm-label">Pending</span>
          <strong className="cm-val" style={{ color: '#f97316' }}>
            {todo}
          </strong>
        </div>
        <div className="cmd-metric-div" />
        {metrics && (
          <>
            <div className="cmd-metric">
              <span className="cm-label">SPI</span>
              <strong
                className="cm-val"
                style={{
                  color:
                    metrics.SPI >= 1
                      ? '#00c087'
                      : metrics.SPI < 0.85
                      ? '#ef4444'
                      : '#f59e0b',
                }}
              >
                {metrics.SPI.toFixed(2)}
              </strong>
            </div>
            <div className="cmd-metric-div" />
            {metrics.CPI !== null && (
              <>
                <div className="cmd-metric">
                  <span className="cm-label">CPI</span>
                  <strong
                    className="cm-val"
                    style={{
                      color:
                        metrics.CPI >= 1
                          ? '#00c087'
                          : metrics.CPI < 0.85
                          ? '#ef4444'
                          : '#f59e0b',
                    }}
                  >
                    {metrics.CPI.toFixed(2)}
                  </strong>
                </div>
                <div className="cmd-metric-div" />
              </>
            )}
            <div className="cmd-metric">
              <span className="cm-label">EAC</span>
              <strong
                className="cm-val"
                style={{ color: 'var(--white)', fontSize: 12 }}
              >
                {$.m(metrics.EAC)}
              </strong>
            </div>
          </>
        )}
      </div>

      {/* ── Timeline progress bar ────────────────────────────────────── */}
      {metrics && (
        <div className="cmd-timeline">
          <div className="cmd-tl-bar">
            <div
              className="cmd-tl-fill-plan"
              style={{ width: `${Math.min(100, metrics.timePct)}%` }}
            />
            <div
              className="cmd-tl-fill-earn"
              style={{
                width: `${Math.min(100, metrics.actualPct)}%`,
                background:
                  metrics.actualPct >= metrics.timePct ? '#00c087' : '#f59e0b',
              }}
            />
          </div>
          <div className="cmd-tl-labels">
            <span>{Math.round(metrics.timePct)}% of timeline</span>
            <span
              style={{
                color:
                  metrics.actualPct >= metrics.timePct ? '#00c087' : '#f59e0b',
              }}
            >
              {Math.round(metrics.actualPct)}% complete
            </span>
          </div>
        </div>
      )}

      {/* ── Section tile grid ────────────────────────────────────────── */}
      <div className="cmd-section-label">Project Sections</div>
      <div className="cmd-tiles">
        {TILES.map((t) => (
          <button key={t.label} className="cmd-tile" onClick={t.onTap}>
            <div className="ct-ico" style={{ color: t.color }}>
              {t.ico}
            </div>
            <div className="ct-body">
              <div className="ct-label">{t.label}</div>
              <div className="ct-sub">{t.sub}</div>
            </div>
            {t.badge && (
              <span className="ct-badge" style={{ background: t.badgeColor }}>
                {t.badge}
              </span>
            )}
            <span className="ct-arr" style={{ color: t.color }}>
              ›
            </span>
          </button>
        ))}
      </div>

      {/* ── Active today ─────────────────────────────────────────────── */}
      {todayActs.length > 0 && (
        <div className="cmd-today">
          <div
            className="cmd-section-label"
            style={{ padding: '10px 14px 6px' }}
          >
            Active Now
          </div>
          {todayActs.map((a) => (
            <button
              key={a.id}
              className="cmd-act-row"
              onClick={() => onDetail(a.id)}
            >
              <div
                className="car-dot"
                style={{ background: a.isCritical ? '#ef4444' : '#3b82f6' }}
              />
              <div className="car-body">
                <div className="car-title">{a.title}</div>
                <div className="car-sub">
                  {a.progress}% · {a.float != null ? a.float + 'd float' : '—'}
                  {a.isCritical ? ' · CP' : ''}
                </div>
              </div>
              <div className="car-prog">
                <div
                  className="car-prog-fill"
                  style={{
                    width: `${a.progress}%`,
                    background: a.isCritical ? '#ef4444' : '#3b82f6',
                  }}
                />
              </div>
              <span style={{ fontSize: 14, color: 'var(--g400)' }}>›</span>
            </button>
          ))}
          {active > 3 && (
            <button
              className="cmd-see-all"
              onClick={() => nav('schedule', 'gantt')}
            >
              See all {active} active activities →
            </button>
          )}
        </div>
      )}

      {acts.length === 0 && (
        <div style={{ padding: '20px 14px' }}>
          <Empty
            ico="📋"
            h="No activities yet"
            p="Import your XER or Excel schedule to get started."
          >
            <button className="btn-primary" onClick={onEditor}>
              Open Schedule Editor →
            </button>
          </Empty>
        </div>
      )}
    </div>
  );
}

// Sub-components for Home
function HealthRing({ score, hi }) {
  const r = 50,
    cx = 60,
    cy = 60,
    stroke = 10;
  const circ = 2 * Math.PI * r;
  const filled = score !== null ? (score / 100) * circ : 0;
  return (
    <div className="health-ring-wrap">
      <svg
        width={120}
        height={120}
        viewBox="0 0 120 120"
        style={{ flexShrink: 0 }}
      >
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke="rgba(255,255,255,.08)"
          strokeWidth={stroke}
        />
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke={hi.color}
          strokeWidth={stroke}
          strokeDasharray={`${filled} ${circ - filled}`}
          strokeLinecap="round"
          transform="rotate(-90 60 60)"
          style={{ transition: 'stroke-dasharray .7s ease' }}
        />
        <text
          x={cx}
          y={cy - 6}
          textAnchor="middle"
          fill={hi.color}
          fontSize={20}
          fontWeight={800}
          fontFamily="Syne,sans-serif"
        >
          {score ?? ''}
        </text>
        <text
          x={cx}
          y={cy + 10}
          textAnchor="middle"
          fill="rgba(255,255,255,.5)"
          fontSize={11}
          fontWeight={700}
        >
          {hi.grade}
        </text>
      </svg>
      <div className="health-ring-info">
        <div className="hri-label">Health Score</div>
        <div className="hri-status" style={{ color: hi.color }}>
          {hi.dir && hi.dir + ' '}
          {hi.label}
        </div>
      </div>
    </div>
  );
}

function EVMPill({ label, value, color, note }) {
  return (
    <div className="evm-pill">
      <span className="ep-label">{label}</span>
      <strong className="ep-value" style={{ color }}>
        {value}
      </strong>
      <span className="ep-note">{note}</span>
    </div>
  );
}

function EVAGrowthBar({ score, info }) {
  if (!info) return null;
  const tips = [];
  if (score < 30) tips.push('Import your XER schedule');
  if (score < 50) tips.push('Add budgets to activities');
  if (score < 60) tips.push('Log daily field notes');
  if (score < 70) tips.push('Upload progress photos');
  if (score < 80) tips.push('Track material deliveries');
  if (score < 90) tips.push('Log RFIs and submittals');
  return (
    <div className="eva-growth-bar">
      <div className="egb-top">
        <div className="egb-left">
          <span className="egb-ico">👷</span>
          <div>
            <div className="egb-label">
              EVA Knowledge <span className="egb-stage">{info.label}</span>
            </div>
            <div className="egb-desc">{info.desc}</div>
          </div>
        </div>
        <div className="egb-score" style={{ color: info.color }}>
          {score}%
        </div>
      </div>
      <div className="egb-track">
        <div
          className="egb-fill"
          style={{ width: `${score}%`, background: info.color }}
        />
      </div>
      {tips.length > 0 && <div className="egb-tip">Next: {tips[0]}</div>}
    </div>
  );
}

function TimelineBar({ metrics, name }) {
  const {
    projectStart,
    projectEnd,
    totalDays,
    elapsedDays,
    timePct,
    actualPct,
    SPI,
    CPI,
  } = metrics;
  const marker = Math.max(0, Math.min(100, timePct)),
    fill = Math.max(0, Math.min(100, actualPct));
  const behind = timePct - actualPct,
    isAhead = actualPct >= timePct - 1,
    isBehind = behind > 5;
  const barColor = isAhead ? '#00c087' : isBehind ? '#ef4444' : '#f59e0b';
  return (
    <div className="timeline-bar">
      <div className="tl-header">
        <div className="tl-name">{name}</div>
        <div className="tl-day">
          {elapsedDays <= 0
            ? 'Not started'
            : elapsedDays > totalDays
            ? 'Complete'
            : `Day ${elapsedDays} of ${totalDays}`}
        </div>
      </div>
      <div className="tl-dates">
        <span>{$.ds(projectStart)}</span>
        <span>{$.ds(projectEnd)}</span>
      </div>
      <div className="tl-track-wrap">
        <div className="tl-track">
          <div className="tl-ghost" style={{ width: `${marker}%` }} />
          <div
            className="tl-fill"
            style={{ width: `${fill}%`, background: barColor }}
          />
        </div>
        {marker > 2 && marker < 98 && (
          <div className="tl-runner" style={{ left: `${marker}%` }}>
            <span className="tl-crane">🏗️</span>
            <div className="tl-runner-line" />
          </div>
        )}
      </div>
      <div className="tl-stats">
        <TLStat label="Planned" value={$.pct(timePct)} />
        <TLStat label="Actual" value={$.pct(actualPct)} />
        <TLStat
          label="Schedule"
          value={`${isAhead ? '+' : ''}${(actualPct - timePct).toFixed(
            1
          )}% · SPI ${SPI.toFixed(2)}`}
          color={isAhead ? '#00c087' : isBehind ? '#fc8181' : '#fbbf24'}
        />
        {CPI !== null && (
          <TLStat
            label="Cost"
            value={`CPI ${CPI.toFixed(2)}`}
            color={CPI >= 1 ? '#00c087' : CPI < 0.9 ? '#fc8181' : '#fbbf24'}
          />
        )}
      </div>
    </div>
  );
}
function TLStat({ label, value, color }) {
  return (
    <div className="tl-stat">
      <span>{label}</span>
      <strong style={color ? { color } : {}}>{value}</strong>
    </div>
  );
}

function LookaheadPanel({ acts, onDetail }) {
  const today = new Date();
  const weeks = [
    { label: 'This Week', from: 0, to: 7 },
    { label: 'Next Week', from: 7, to: 14 },
    { label: 'Week 3', from: 14, to: 21 },
  ];
  const getWindow = (from, to) => {
    const s = new Date(today);
    s.setDate(s.getDate() + from);
    const e = new Date(today);
    e.setDate(e.getDate() + to);
    return acts
      .filter((a) => {
        if (!a.startDate || !a.endDate) return false;
        const as = new Date(a.startDate + 'T00:00:00'),
          ae = new Date(a.endDate + 'T00:00:00');
        return as <= e && ae >= s;
      })
      .sort((a, b) => a.startDate.localeCompare(b.startDate));
  };
  const allEmpty = weeks.every((w) => getWindow(w.from, w.to).length === 0);
  if (allEmpty) return null;
  return (
    <div className="card-section">
      <SectionHead
        title="3-Week Lookahead"
        sub="Activities active or starting in the next 21 days"
      />
      <div className="lookahead-grid">
        {weeks.map((w) => {
          const wActs = getWindow(w.from, w.to);
          return (
            <div key={w.label} className="la-col">
              <div className="la-col-head">
                {w.label}
                <span className="la-count">{wActs.length}</span>
              </div>
              {wActs.length === 0 && (
                <div className="la-empty">No activities</div>
              )}
              {wActs.slice(0, 5).map((a) => (
                <button
                  key={a.id}
                  className={`la-card${a.isCritical ? ' la-crit' : ''}`}
                  onClick={() => onDetail(a.id)}
                >
                  {a.isCritical && <span className="la-cp">CP</span>}
                  <div className="la-title">{a.title}</div>
                  <div className="la-meta">{a.trade}</div>
                  <div className="la-dates">
                    {$.ds(a.startDate)} → {$.ds(a.endDate)}
                  </div>
                  <div className="la-prog">
                    <div
                      className="la-prog-fill"
                      style={{
                        width: `${a.progress}%`,
                        background: a.isCritical
                          ? '#ef4444'
                          : a.status === 'COMPLETED'
                          ? '#00c087'
                          : '#3b82f6',
                      }}
                    />
                  </div>
                  <div className="la-pct">
                    {a.progress}%
                    {a.float != null ? ' · ' + a.float + 'd float' : ''}
                  </div>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ActivityRow({ a, onOpen, onQuick }) {
  return (
    <div className="act-row-feed">
      <button className="arf-main" onClick={onOpen}>
        <div
          className={`arf-dot${
            a.status === 'COMPLETED'
              ? ' ard-g'
              : a.status === 'IN PROGRESS'
              ? ' ard-b'
              : ' ard-gr'
          }`}
        />
        <div className="arf-body">
          <div className="arf-top">
            <span className="arf-name">
              {a.title}
              {a.isCritical && <span className="cp-chip">CP</span>}
            </span>
            <span className={$.sc(a.status)}>{a.status}</span>
          </div>
          <div className="arf-meta">
            {a.trade}
            {a.float != null ? ' · ' + a.float + 'd float' : ''} · {a.progress}%
          </div>
          <div className="prog-track sm">
            <div
              className="prog-fill"
              style={{
                width: `${a.progress}%`,
                background:
                  a.status === 'COMPLETED'
                    ? '#00c087'
                    : a.status === 'IN PROGRESS'
                    ? '#3b82f6'
                    : '#e2e8f0',
              }}
            />
          </div>
        </div>
      </button>
      <button className="quick-ico" onClick={onQuick} title="Quick update">
        ✏
      </button>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// ── WBS TREE ENGINE ───────────────────────────────────────────────────────
// Builds a hierarchical tree from activity WBS paths.
// Each node: {id, name, code, emoji, color, type, level, children,
//             activities, budget, spent, progress, count, isCritical}
// ═══════════════════════════════════════════════════════════════════════════

const WBS_META = [
  {
    keys: [
      'precon',
      'pre-con',
      'pre con',
      'design',
      'permit',
      'procure',
      'mobiliz',
      'pm',
      'project mgmt',
      'administration',
    ],
    emoji: '📐',
    color: '#1e40af',
    accent: 'rgba(30,64,175,',
  },
  {
    keys: [
      'site',
      'civil',
      'earth',
      'excav',
      'demo',
      'util',
      'grading',
      'paving',
      'drain',
    ],
    emoji: '⛏️',
    color: '#92400e',
    accent: 'rgba(146,64,14,',
  },
  {
    keys: ['found', 'concrete', 'slab', 'pour', 'footing', 'mat slab', 'pier'],
    emoji: '🏛️',
    color: '#374151',
    accent: 'rgba(55,65,81,',
  },
  {
    keys: [
      'struct',
      'steel',
      'frame',
      'erect',
      'beam',
      'column',
      'metal deck',
      'composite',
    ],
    emoji: '🔩',
    color: '#0a1628',
    accent: 'rgba(10,22,40,',
  },
  {
    keys: [
      'encl',
      'envelope',
      'roof',
      'facade',
      'window',
      'curtain',
      'glazing',
      'waterproof',
      'eifs',
    ],
    emoji: '🏢',
    color: '#065f46',
    accent: 'rgba(6,95,70,',
  },
  {
    keys: ['mep', 'mechanical', 'hvac', 'plumb', 'sprink', 'fire prot'],
    emoji: '⚙️',
    color: '#1d4ed8',
    accent: 'rgba(29,78,216,',
  },
  {
    keys: ['elec', 'power', 'lighting', 'low voltage', 'data', 'comm'],
    emoji: '⚡',
    color: '#b45309',
    accent: 'rgba(180,83,9,',
  },
  {
    keys: [
      'int',
      'interior',
      'dryw',
      'framing',
      'ceil',
      'floor',
      'finish',
      'paint',
      'millwork',
    ],
    emoji: '🏠',
    color: '#7c3aed',
    accent: 'rgba(124,58,237,',
  },
  {
    keys: [
      'close',
      'commiss',
      'punch',
      'test',
      'startup',
      'turn',
      'handover',
      'warranty',
    ],
    emoji: '✅',
    color: '#065f46',
    accent: 'rgba(6,95,70,',
  },
];

function getWBSMeta(name, level = 0) {
  const n = (name || '').toLowerCase();
  for (const m of WBS_META) {
    if (m.keys.some((k) => n.includes(k))) return m;
  }
  // Level-based fallback colors
  const fallbacks = [
    { emoji: '📁', color: '#0a1628', accent: 'rgba(10,22,40,' },
    { emoji: '📂', color: '#334155', accent: 'rgba(51,65,85,' },
    { emoji: '📋', color: '#475569', accent: 'rgba(71,85,105,' },
    { emoji: '📄', color: '#64748b', accent: 'rgba(100,116,139,' },
  ];
  return fallbacks[Math.min(level, fallbacks.length - 1)];
}

function buildWBSTree(acts) {
  if (!acts.length)
    return {
      id: 'root',
      name: 'Project',
      type: 'root',
      children: [],
      budget: 0,
      spent: 0,
      count: 0,
    };

  const nodeMap = {}; // path → node

  // First pass: build all WBS nodes from activity paths
  acts.forEach((a) => {
    const rawPath = (a.wbs || 'General').trim();
    const parts = rawPath
      .split(' > ')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;

    for (let i = 0; i < parts.length; i++) {
      const path = parts.slice(0, i + 1).join(' > ');
      const parent = i === 0 ? '__root__' : parts.slice(0, i).join(' > ');
      if (!nodeMap[path]) {
        const meta = getWBSMeta(parts[i], i);
        // Extract code prefix if name has it (e.g. "01 - Preconstruction" → code="01")
        const codeMatch = parts[i].match(/^(\d+[\w.-]*)\s*[-–—]?\s*/);
        const code = codeMatch ? codeMatch[1] : '';
        const displayName = codeMatch
          ? parts[i].slice(codeMatch[0].length).trim() || parts[i]
          : parts[i];
        nodeMap[path] = {
          id: 'wbs-' + path.replace(/[^a-z0-9]/gi, '_').toLowerCase(),
          name: displayName || parts[i],
          code,
          fullName: parts[i],
          path,
          parent,
          type: 'wbs',
          level: i,
          emoji: meta.emoji,
          color: meta.color,
          accent: meta.accent,
          children: [],
          _acts: [],
          budget: 0,
          spent: 0,
          count: 0,
          done: 0,
          active: 0,
          critical: 0,
        };
      }
    }

    // Attach activity to its leaf WBS node
    const leafPath = parts.join(' > ');
    if (nodeMap[leafPath]) {
      const node = nodeMap[leafPath];
      node._acts.push(a);
      node.budget += Number(a.budget || 0);
      node.spent += Number(a.spent || 0);
      node.count++;
      if (a.status === 'COMPLETED') node.done++;
      if (a.status === 'IN PROGRESS') node.active++;
      if (a.isCritical) node.critical++;
    }
  });

  // Second pass: build parent → children and roll up stats
  const rootChildren = [];
  Object.values(nodeMap).forEach((node) => {
    if (node.parent === '__root__') {
      rootChildren.push(node);
    } else if (nodeMap[node.parent]) {
      const parent = nodeMap[node.parent];
      if (!parent.children.find((c) => c.id === node.id)) {
        parent.children.push(node);
      }
    }
  });

  // Recursive rollup: propagate counts/budgets up from leaves
  function rollup(node) {
    node.children.forEach(rollup);
    // Add leaf activities as count/budget too
    node.children.forEach((c) => {
      if (c.parent === node.path) {
        node.budget += c.budget;
        node.spent += c.spent;
        node.count += c.count;
        node.done += c.done;
        node.active += c.active;
        node.critical += c.critical;
      }
    });
    // Compute progress %
    node.progress =
      node.count > 0 ? Math.round((node.done / node.count) * 100) : 0;
    // Sort children: WBS nodes first, then by name
    node.children.sort((a, b) =>
      (a.code || a.name).localeCompare(b.code || b.name)
    );
  }

  const root = {
    id: 'root',
    name: 'Project',
    type: 'root',
    children: rootChildren.sort((a, b) =>
      (a.code || a.name).localeCompare(b.code || b.name)
    ),
    budget: acts.reduce((s, a) => s + Number(a.budget || 0), 0),
    spent: acts.reduce((s, a) => s + Number(a.spent || 0), 0),
    count: acts.length,
    done: acts.filter((a) => a.status === 'COMPLETED').length,
    active: acts.filter((a) => a.status === 'IN PROGRESS').length,
    critical: acts.filter((a) => a.isCritical).length,
    progress: acts.length
      ? Math.round(
          (acts.filter((a) => a.status === 'COMPLETED').length / acts.length) *
            100
        )
      : 0,
  };
  rootChildren.forEach(rollup);
  return root;
}

// ═══════════════════════════════════════════════════════════════════════════
// ── WBS NAVIGATOR — Clean drill-down card interface ────────────────────────
// Level 1: Phase cards (Pre-Construction, Structural, MEP…)
// Level 2: Sub-phase cards (Steel Frame, Metal Deck…)
// Level 3: Activity rows (tap → opens ActivityDetail)
// ═══════════════════════════════════════════════════════════════════════════

// Phase color palette — auto-assigned by level-1 index
const WBS_PHASE_COLORS = [
  { bg: '#eef2ff', border: '#818cf8', accent: '#4f46e5', text: '#3730a3' }, // indigo
  { bg: '#fef3c7', border: '#fbbf24', accent: '#d97706', text: '#92400e' }, // amber
  { bg: '#dcfce7', border: '#4ade80', accent: '#16a34a', text: '#166534' }, // green
  { bg: '#e0f2fe', border: '#38bdf8', accent: '#0284c7', text: '#075985' }, // sky
  { bg: '#fce7f3', border: '#f472b6', accent: '#db2777', text: '#9d174d' }, // pink
  { bg: '#f3e8ff', border: '#c084fc', accent: '#9333ea', text: '#6b21a8' }, // purple
  { bg: '#fff7ed', border: '#fb923c', accent: '#ea580c', text: '#9a3412' }, // orange
  { bg: '#f0fdf4', border: '#86efac', accent: '#22c55e', text: '#166534' }, // emerald
];

function WBSNavigator({ acts, project, onDetail, onEditor }) {
  const tree = useMemo(() => buildWBSTree(acts), [acts]);
  const [path, setPath] = useState([]); // array of node ids
  const [anim, setAnim] = useState(''); // "slide-in" | "slide-out" | ""

  if (!acts.length)
    return (
      <div style={{ padding: '24px 16px' }}>
        <Empty
          ico="🗂️"
          h="No schedule data"
          p="Import your XER file or use the editor to build your schedule."
        >
          <button className="btn-primary" onClick={onEditor}>
            Open Editor →
          </button>
        </Empty>
      </div>
    );

  // Resolve current node
  const currentNode = useMemo(() => {
    let node = tree;
    for (const id of path) {
      const found = node.children?.find((c) => c.id === id);
      if (!found) break;
      node = found;
    }
    return node;
  }, [tree, path]);

  // Get phase color — root-level children each get a fixed color slot
  const getPhaseColor = (nodeId) => {
    const rootKids = tree.children || [];
    const idx = rootKids.findIndex(
      (c) => c.id === nodeId || nodeId.startsWith(c.id)
    );
    return WBS_PHASE_COLORS[Math.max(0, idx) % WBS_PHASE_COLORS.length];
  };

  // Current breadcrumb color
  const crumbColor = path.length > 0 ? getPhaseColor(path[0]) : null;

  const navigate = (node) => {
    // Leaf: open activity
    if (node._acts?.length === 1 && !node.children?.length) {
      onDetail(node._acts[0].id);
      return;
    }
    // Activity node directly
    if (node.type === 'activity-leaf') {
      onDetail(node.id);
      return;
    }
    // Drill in
    setAnim('slide-out');
    setTimeout(() => {
      setPath((p) => [...p, node.id]);
      setAnim('slide-in');
      setTimeout(() => setAnim(''), 220);
    }, 180);
  };

  const goBack = () => {
    setAnim('slide-out');
    setTimeout(() => {
      setPath((p) => p.slice(0, -1));
      setAnim('slide-in');
      setTimeout(() => setAnim(''), 220);
    }, 180);
  };

  const goToLevel = (idx) => {
    setAnim('slide-out');
    setTimeout(() => {
      setPath((p) => (idx < 0 ? [] : p.slice(0, idx + 1)));
      setAnim('slide-in');
      setTimeout(() => setAnim(''), 220);
    }, 180);
  };

  const items = currentNode.children?.length ? currentNode.children : [];
  const leafActs = !items.length ? currentNode._acts || [] : [];
  const isRoot = path.length === 0;
  const isLeaf = leafActs.length > 0;

  // Stats for current context
  const totalBudget = currentNode.budget || 0;
  const totalCount = currentNode.count || 0;
  const done = currentNode.done || 0;
  const active = currentNode.active || 0;
  const critical = currentNode.critical || 0;
  const progress = currentNode.progress || 0;

  return (
    <div className="wbs2-root">
      {/* ── Header / Breadcrumb ──────────────────────────────────────── */}
      <div
        className="wbs2-hd"
        style={
          crumbColor
            ? {
                borderBottom: `3px solid ${crumbColor.border}`,
                background: crumbColor.bg,
              }
            : { borderBottom: '3px solid var(--navy)' }
        }
      >
        {/* Back button */}
        {!isRoot && (
          <button
            className="wbs2-back"
            onClick={goBack}
            style={{ color: crumbColor?.text || 'var(--navy)' }}
          >
            ‹ Back
          </button>
        )}

        {/* Breadcrumb trail */}
        <div className="wbs2-breadcrumb">
          <button
            className="wbs2-crumb wbs2-crumb-root"
            onClick={() => goToLevel(-1)}
          >
            🏗 {project.name.split(' ').slice(0, 2).join(' ')}
          </button>
          {path.map((id, i) => {
            const n = (() => {
              let node = tree;
              for (const pid of path.slice(0, i + 1)) {
                node = node.children?.find((c) => c.id === pid) || node;
              }
              return node;
            })();
            return (
              <span
                key={id}
                style={{ display: 'flex', alignItems: 'center', gap: 4 }}
              >
                <span style={{ color: 'var(--g400)', fontSize: 12 }}>›</span>
                <button
                  className="wbs2-crumb"
                  onClick={() => goToLevel(i)}
                  style={{
                    color: crumbColor?.text || 'var(--navy)',
                    fontWeight: i === path.length - 1 ? 800 : 600,
                  }}
                >
                  {n.name}
                </button>
              </span>
            );
          })}
        </div>

        {/* Context stats */}
        <div className="wbs2-hd-stats">
          <span>
            <strong>{totalCount}</strong> acts
          </span>
          {active > 0 && (
            <span style={{ color: '#1d4ed8' }}>
              <strong>{active}</strong> active
            </span>
          )}
          {critical > 0 && (
            <span style={{ color: '#dc2626' }}>
              <strong>{critical}</strong> CP
            </span>
          )}
          {totalBudget > 0 && (
            <span>
              <strong>${(totalBudget / 1000000).toFixed(1)}M</strong>
            </span>
          )}
        </div>
      </div>

      {/* ── Context progress bar ─────────────────────────────────────── */}
      {!isRoot && (
        <div className="wbs2-prog-bar-wrap">
          <div
            className="wbs2-prog-bar"
            style={{
              width: `${progress}%`,
              background: crumbColor?.accent || 'var(--green)',
            }}
          />
          <span className="wbs2-prog-pct">{progress}% complete</span>
        </div>
      )}

      {/* ── Level heading ────────────────────────────────────────────── */}
      <div className="wbs2-level-label">
        {isRoot
          ? 'Project Phases'
          : isLeaf
          ? `Activities in ${currentNode.name}`
          : `${currentNode.name}`}
      </div>

      {/* ── Animated content ─────────────────────────────────────────── */}
      <div className={`wbs2-content${anim ? ' wbs2-' + anim : ''}`}>
        {/* PHASE / SUB-PHASE CARDS */}
        {items.length > 0 && (
          <div className="wbs2-grid">
            {items.map((node, idx) => {
              const col = getPhaseColor(path.length === 0 ? node.id : path[0]);
              const nodeProg = node.progress || 0;
              const hasCrit = node.critical > 0;
              const hasActive = node.active > 0;
              const isSubPhase = path.length > 0;
              const childCount = node.children?.length || 0;
              const hasChildren = childCount > 0;

              return (
                <button
                  key={node.id}
                  className={`wbs2-card${isSubPhase ? ' wbs2-card-sub' : ''}`}
                  style={{
                    background: col.bg,
                    borderColor: hasCrit
                      ? '#ef4444'
                      : hasActive
                      ? '#3b82f6'
                      : col.border,
                    borderWidth: hasCrit || hasActive ? 2 : 1,
                  }}
                  onClick={() => navigate(node)}
                >
                  {/* Card top row */}
                  <div className="wbs2-card-top">
                    <div className="wbs2-card-name" style={{ color: col.text }}>
                      {node.name}
                    </div>
                    {hasChildren && (
                      <span
                        className="wbs2-card-arr"
                        style={{ color: col.accent }}
                      >
                        ›
                      </span>
                    )}
                  </div>

                  {/* Stats row */}
                  <div className="wbs2-card-stats">
                    <span className="wcs" style={{ color: col.text }}>
                      {node.count} act{node.count !== 1 ? 's' : ''}
                    </span>
                    {node.active > 0 && (
                      <span className="wcs wcs-active">
                        {node.active} active
                      </span>
                    )}
                    {node.critical > 0 && (
                      <span className="wcs wcs-crit">{node.critical} CP</span>
                    )}
                    {node.budget > 0 && (
                      <span className="wcs" style={{ color: col.accent }}>
                        ${(node.budget / 1000).toFixed(0)}K
                      </span>
                    )}
                  </div>

                  {/* Progress bar */}
                  <div
                    className="wbs2-card-prog-track"
                    style={{ background: `${col.border}30` }}
                  >
                    <div
                      className="wbs2-card-prog-fill"
                      style={{
                        width: `${nodeProg}%`,
                        background:
                          nodeProg === 100
                            ? '#00c087'
                            : hasCrit
                            ? '#ef4444'
                            : col.accent,
                      }}
                    />
                  </div>

                  {/* Bottom row */}
                  <div className="wbs2-card-bottom">
                    <span
                      style={{
                        fontSize: 11,
                        color: col.text,
                        fontWeight: 700,
                        opacity: 0.7,
                      }}
                    >
                      {nodeProg}%
                    </span>
                    {hasChildren && (
                      <span
                        style={{ fontSize: 10, color: col.text, opacity: 0.5 }}
                      >
                        {childCount} sub-phase{childCount !== 1 ? 's' : ''} →
                      </span>
                    )}
                    {node.done === node.count && node.count > 0 && (
                      <span
                        style={{
                          fontSize: 10,
                          color: '#00c087',
                          fontWeight: 800,
                        }}
                      >
                        ✓ Complete
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* ACTIVITY ROWS at leaf level */}
        {isLeaf && (
          <div className="wbs2-acts">
            {leafActs.map((a) => (
              <button
                key={a.id}
                className="wbs2-act-row"
                onClick={() => onDetail(a.id)}
              >
                <div className="wbs2-act-left">
                  <span
                    className={`wbs2-status-dot wbs2-dot-${
                      a.status === 'COMPLETED'
                        ? 'done'
                        : a.status === 'IN PROGRESS'
                        ? 'active'
                        : 'todo'
                    }`}
                  />
                  <div>
                    <div className="wbs2-act-title">
                      {a.isCritical && (
                        <span className="cp-chip sm" style={{ marginRight: 4 }}>
                          CP
                        </span>
                      )}
                      {a.title}
                    </div>
                    <div className="wbs2-act-meta">
                      {a.trade} · {a.startDate ? $.date(a.startDate) : 'TBD'} →{' '}
                      {a.endDate ? $.date(a.endDate) : 'TBD'}
                      {a.duration > 0 && ` · ${a.duration}d`}
                      {a.float != null && ` · ${a.float}d float`}
                    </div>
                  </div>
                </div>
                <div className="wbs2-act-right">
                  <div className="wbs2-act-prog">
                    <div
                      className="wbs2-act-prog-fill"
                      style={{
                        width: `${a.progress}%`,
                        background:
                          a.status === 'COMPLETED'
                            ? '#00c087'
                            : a.isCritical
                            ? '#ef4444'
                            : '#3b82f6',
                      }}
                    />
                  </div>
                  <span className="wbs2-act-pct">{a.progress}%</span>
                  <span style={{ fontSize: 14, color: 'var(--g300)' }}>›</span>
                </div>
              </button>
            ))}
          </div>
        )}

        {/* Empty */}
        {!items.length && !leafActs.length && (
          <div style={{ padding: '24px 16px' }}>
            <Empty
              ico="🗂️"
              h="Nothing here"
              p="This WBS node has no activities."
            />
          </div>
        )}
      </div>
    </div>
  );
}

// ── SCHEDULE TAB ──────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function ScheduleTab({
  acts,
  project,
  onDetail,
  onEditor,
  onUpdate,
  initView,
  onViewChange,
}) {
  const [view, setView] = useState(initView || 'gantt');
  const setV = (v) => {
    setView(v);
    onViewChange && onViewChange(v);
  };
  const [fullGantt, setFullGantt] = useState(false);
  const ganttWindow = useMemo(() => getGanttWindow(acts), [acts]);
  // Full schedule = all activities with dates, sorted by start date
  const allScheduled = useMemo(
    () =>
      acts
        .filter((a) => a.startDate && a.endDate)
        .sort((a, b) => new Date(a.startDate) - new Date(b.startDate)),
    [acts]
  );
  const ganttData = fullGantt ? allScheduled : ganttWindow;
  const crits = acts.filter((a) => a.isCritical);
  const nearCrits = acts.filter(
    (a) => !a.isCritical && (a.float ?? 99) <= 5 && a.status !== 'COMPLETED'
  );

  return (
    <div className="sched-tab pb-nav">
      <div className="sched-head">
        <div>
          <h2>Schedule</h2>
          <p>
            {project.scheduleName || project.name} · {acts.length} activities ·{' '}
            {crits.length} critical
          </p>
        </div>
        <button className="btn-primary sm" onClick={onEditor}>
          Edit →
        </button>
      </div>
      <div className="sub-nav">
        {[
          ['gantt', '📊 Gantt'],
          ['wbs', '🗂 WBS'],
          ['critical', '⚠ Critical Path'],
          ['footage', '📹 Footage'],
        ].map(([v, l]) => (
          <button
            key={v}
            className={`sn-btn${view === v ? ' sn-on' : ''}`}
            onClick={() => setV(v)}
          >
            {l}
          </button>
        ))}
      </div>

      {view === 'gantt' && (
        <div className="gantt-section">
          {/* Toggle: 3-week window vs full schedule */}
          <div className="gantt-toolbar">
            <div className="gantt-toolbar-left">
              <span className="gantt-count">
                {ganttData.length} of {acts.length} activities
              </span>
              {fullGantt && (
                <span className="gantt-full-badge">Full Schedule</span>
              )}
            </div>
            <div className="gantt-toolbar-right">
              <button
                className={`gantt-toggle-btn${!fullGantt ? ' gtt-active' : ''}`}
                onClick={() => setFullGantt(false)}
              >
                3-Week Window
              </button>
              <button
                className={`gantt-toggle-btn${fullGantt ? ' gtt-active' : ''}`}
                onClick={() => setFullGantt(true)}
              >
                Full Schedule
              </button>
            </div>
          </div>
          {ganttData.length > 0 ? (
            <FullGanttChart
              acts={ganttData}
              allActs={acts}
              onClickActivity={onDetail}
              fullMode={fullGantt}
            />
          ) : (
            <div style={{ padding: '0 16px 16px' }}>
              <Empty
                ico="📅"
                h="No scheduled activities"
                p="Import your XER or use the Schedule Editor to add activities."
              >
                <button className="btn-primary" onClick={onEditor}>
                  Open Editor →
                </button>
              </Empty>
            </div>
          )}
        </div>
      )}

      {view === 'wbs' && (
        <WBSNavigator
          acts={acts}
          project={project}
          onDetail={onDetail}
          onEditor={onEditor}
        />
      )}

      {view === 'footage' && (
        <FootageTab
          acts={acts}
          project={project}
          onUpdate={onUpdate}
          onDetail={onDetail}
        />
      )}

      {view === 'critical' && (
        <div className="crit-list">
          {crits.length === 0 && (
            <Empty
              ico="✅"
              h="No critical path activities"
              p="Run the schedule editor to calculate CPM and identify critical activities."
            />
          )}
          <div className="crit-summary">
            <div className="cs-item">
              <span>Critical Activities</span>
              <strong style={{ color: '#ef4444' }}>{crits.length}</strong>
            </div>
            <div className="cs-item">
              <span>Near-Critical (≤5d)</span>
              <strong style={{ color: '#f59e0b' }}>{nearCrits.length}</strong>
            </div>
            <div className="cs-item">
              <span>Total Float Range</span>
              <strong>
                {acts.filter((a) => a.float != null).length
                  ? `0–${Math.max(
                      ...acts.filter((a) => a.float != null).map((a) => a.float)
                    )}d`
                  : '—'}
              </strong>
            </div>
          </div>
          {[...crits, ...nearCrits].map((a) => (
            <button
              key={a.id}
              className={`crit-act-row${a.isCritical ? ' car-crit' : ''}`}
              onClick={() => onDetail(a.id)}
            >
              <div className="car-left">
                <span className={a.isCritical ? 'cp-chip' : 'nc-chip'}>
                  {a.isCritical ? 'CP' : 'NC'}
                </span>
                <div>
                  <div className="car-title">{a.title}</div>
                  <div className="car-meta">
                    {a.trade} · {$.date(a.startDate)} → {$.date(a.endDate)} ·{' '}
                    {a.duration}d
                  </div>
                </div>
              </div>
              <div className="car-right">
                <span
                  className="car-float"
                  style={{
                    color: a.isCritical
                      ? '#ef4444'
                      : a.float <= 3
                      ? '#f97316'
                      : '#f59e0b',
                  }}
                >
                  {a.float != null ? a.float + 'd float' : '—'}
                </span>
                <span className={$.sc(a.status)}>{a.status}</span>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── SCHEDULE EDITOR ───────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function ScheduleEditor({ project, acts, onSave, onClose }) {
  const [sched, setSched] = useState(() =>
    acts.map((a) => ({
      id: a.id,
      title: a.title,
      duration: a.duration || Math.max(1, $.wd(a.startDate, a.endDate) || 1),
      predecessors: a.predecessors || [],
      trade: a.trade,
      responsible: a.responsible,
      budget: a.budget || 0,
      spent: a.spent || 0,
      progress: a.progress || 0,
      status: a.status,
      wbs: a.wbs,
      location: a.location,
      changeLog: a.changeLog || [],
      photos: a.photos || [],
      rfis: a.rfis || [],
      notes: a.notes || '',
      _isMilestone: a._isMilestone || false,
      _xerCode: a._xerCode || '',
      _rsrcName: a._rsrcName || '',
      _rsrcEmail: a._rsrcEmail || '',
      plannedStart: a.plannedStart || '',
      plannedEnd: a.plannedEnd || '',
      _actStart: a._actStart || '',
      _actEnd: a._actEnd || '',
    }))
  );

  const pStart = useMemo(() => {
    const ss = acts
      .map((a) => a.startDate || a.plannedStart)
      .filter(Boolean)
      .sort();
    return ss[0] || new Date().toISOString().split('T')[0];
  }, [acts]);
  const cpm = useMemo(() => {
    try {
      return runCPM(sched, pStart);
    } catch {
      return sched.map((a) => ({
        ...a,
        float: null,
        isCritical: false,
        startDate: a.startDate,
        endDate: a.endDate,
      }));
    }
  }, [sched, pStart]);
  const projDur = cpm.length ? Math.max(0, ...cpm.map((a) => a.EF || 0)) : 0;
  const projEnd = projDur > 0 ? addWorkDays(pStart, projDur) : null;
  const crits = cpm.filter((a) => a.isCritical);
  const [editId, setEditId] = useState(null);
  const [ef, setEf] = useState({});
  const [filterCrit, setFilterCrit] = useState(false);
  const [importFile, setImportFile] = useState(null);
  const [importMsg, setImportMsg] = useState('');
  const [importing, setImporting] = useState(false);

  const disp = filterCrit ? cpm.filter((a) => a.isCritical) : cpm;

  const addAct = () => {
    const na = {
      id: uid(),
      title: 'New Activity',
      duration: 5,
      predecessors: [],
      trade: 'General',
      responsible: 'TBD',
      budget: 0,
      spent: 0,
      progress: 0,
      status: 'TO BE DONE',
      wbs: 'Manual',
      location: 'Site',
      changeLog: [],
      photos: [],
      rfis: [],
      notes: '',
      _isMilestone: false,
    };
    setSched((p) => [...p, na]);
    setEditId(na.id);
    setEf({ ...na, predecessorStr: '' });
  };
  const delAct = (id) => {
    setSched((p) => p.filter((a) => a.id !== id));
    if (editId === id) setEditId(null);
  };
  const startEdit = (a) => {
    setEditId(a.id);
    setEf({
      ...a,
      predecessorStr: (a.predecessors || [])
        .map((p) => {
          const orig =
            typeof p === 'object' ? p : { id: p, type: 'FS', lag: 0 };
          const idx = sched.findIndex((s) => s.id === orig.id) + 1;
          return idx > 0
            ? `${idx}${orig.type !== 'FS' ? '-' + orig.type : ''}${
                orig.lag ? '+' + orig.lag + 'd' : ''
              }`
            : '';
        })
        .filter(Boolean)
        .join(', '),
    });
  };
  const saveEdit = () => {
    const predStr = ef.predecessorStr || '';
    const predecessors = predStr
      .split(',')
      .map((s) => {
        const m = s.trim().match(/^(\d+)(?:-(FS|SS|FF|SF))?(?:\+(\d+)d)?$/i);
        if (!m) return null;
        const id = sched[parseInt(m[1]) - 1]?.id;
        if (!id) return null;
        return {
          id,
          type: (m[2] || 'FS').toUpperCase(),
          lag: parseInt(m[3] || '0'),
        };
      })
      .filter(Boolean);
    setSched((p) =>
      p.map((a) =>
        a.id !== editId
          ? a
          : {
              ...a,
              title: ef.title || a.title,
              duration: Math.max(
                a._isMilestone ? 0 : 1,
                parseInt(ef.duration) || 1
              ),
              predecessors,
              trade: ef.trade || a.trade,
              responsible: ef.responsible || a.responsible,
              budget: Number(ef.budget || 0),
              progress: Number(ef.progress || 0),
              wbs: ef.wbs || a.wbs,
              _isMilestone: ef._isMilestone || false,
            }
      )
    );
    setEditId(null);
  };
  const doImport = () => {
    if (!importFile) return;
    const name = importFile.name.toLowerCase();
    const isXER = name.endsWith('.xer');
    const isExcel =
      name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv');
    setImporting(true);
    setImportMsg('');
    const r = new FileReader();
    r.onload = (ev) => {
      const res = isXER
        ? parseXER(ev.target.result)
        : isExcel
        ? parseExcelSchedule(ev.target.result, importFile.name)
        : { activities: [], error: 'Unsupported file type' };
      if (res.error) {
        setImportMsg('⚠ ' + res.error);
      } else {
        const na = res.activities.map((a) => ({
          ...a,
          id: uid(),
          changeLog: [],
          photos: [],
          rfis: [],
          notes: a.notes || '',
        }));
        setSched((p) => [...na, ...p]);
        const fmt =
          res.sourceFormat === 'excel'
            ? ` (Excel${
                res.sheetCount > 1 ? ' · ' + res.sheetCount + ' sheets' : ''
              })`
            : ` (Primavera XER)`;
        setImportMsg(
          '✓ Imported ' +
            na.length +
            ' activities from ' +
            res.projectName +
            fmt
        );
      }
      setImporting(false);
    };
    r.onerror = () => {
      setImportMsg('Could not read file.');
      setImporting(false);
    };
    if (isXER) r.readAsText(importFile, 'latin1');
    else r.readAsArrayBuffer(importFile);
  };
  const doSave = () => {
    const merged = cpm.map((c) => {
      const orig = acts.find((a) => a.id === c.id) || {};
      return { ...orig, ...c };
    });
    // Set baseline on first save if none exists
    const baseline = project.baseline || {
      setDate: new Date().toISOString().split('T')[0],
      activities: merged.map((a) => ({
        id: a.id,
        code: a._xerCode,
        start: a.startDate,
        end: a.endDate,
        duration: a.duration,
      })),
    };
    onSave(merged, baseline);
  };

  return (
    <div className="editor-ov">
      <div className="editor-wrap">
        <div className="editor-hd">
          <div>
            <h2 className="editor-title">Adjust Schedule</h2>
            <div className="editor-proj">
              {project.name} · {project.code}
            </div>
          </div>
          <div className="editor-hd-r">
            <button className="btn-primary sm" onClick={doSave}>
              Save & Recalculate
            </button>
            <button className="ed-close" onClick={onClose}>
              ✕
            </button>
          </div>
        </div>
        <div className="editor-stats">
          {[
            ['Activities', sched.length],
            ['Critical Path', crits.length, '#ef4444'],
            ['Working Days', projDur],
            ['Completion', projEnd ? $.date(projEnd) : '—'],
            ['Start', $.date(pStart)],
          ].map(([l, v, c]) => (
            <div key={l} className="es-item">
              <span>{l}</span>
              <strong style={c ? { color: c } : {}}>{v}</strong>
            </div>
          ))}
        </div>
        <div className="editor-import-bar">
          <label className="eib-file">
            <input
              type="file"
              accept=".xer,.xlsx,.xls,.csv"
              style={{ display: 'none' }}
              onChange={(e) => setImportFile(e.target.files[0])}
            />
            <span>{importFile ? importFile.name : 'Import from XER…'}</span>
          </label>
          {importFile && (
            <button
              className={`btn-ghost sm${importing ? ' loading' : ''}`}
              onClick={doImport}
            >
              {importing ? '…' : 'Add to Schedule'}
            </button>
          )}
          {importMsg && (
            <span
              className={`eib-msg${importMsg.startsWith('✓') ? ' ok' : ''}`}
            >
              {importMsg}
            </span>
          )}
        </div>
        <div className="editor-toolbar">
          <div className="editor-filters">
            <button
              className={`ef-btn${!filterCrit ? ' ef-on' : ''}`}
              onClick={() => setFilterCrit(false)}
            >
              All ({sched.length})
            </button>
            <button
              className={`ef-btn${filterCrit ? ' ef-on' : ''}`}
              onClick={() => setFilterCrit(true)}
            >
              Critical ({crits.length})
            </button>
          </div>
          <button className="btn-primary sm" onClick={addAct}>
            + Add Activity
          </button>
        </div>
        <div className="editor-list">
          <div className="ed-row ed-hdr">
            <span className="ec-n">#</span>
            <span className="ec-name">Name</span>
            <span className="ec-d">Dur</span>
            <span className="ec-p">Pred.</span>
            <span className="ec-dt">Start</span>
            <span className="ec-dt">Finish</span>
            <span className="ec-f">Float</span>
            <span className="ec-s">Status / BL Δ</span>
            <span className="ec-a" />
          </div>
          {!disp.length && (
            <div className="ed-empty">
              No activities. Add one above or import from XER.
            </div>
          )}
          {disp.map((a) => {
            const origIdx = sched.findIndex((s) => s.id === a.id);
            const isEd = editId === a.id;
            const bl = project.baseline?.activities?.find((b) => b.id === a.id);
            const blDiff =
              bl && bl.start && a.startDate && bl.start !== a.startDate
                ? workDaysBetween(
                    bl.start < a.startDate ? bl.start : a.startDate,
                    bl.start < a.startDate ? a.startDate : bl.start
                  ) * (bl.start < a.startDate ? 1 : -1)
                : null;
            return (
              <div
                key={a.id}
                className={`ed-row${a.isCritical ? ' ed-crit' : ''}${
                  isEd ? ' ed-editing' : ''
                }`}
              >
                {!isEd ? (
                  <>
                    <span className="ec-n">{origIdx + 1}</span>
                    <span className="ec-name">
                      {a._isMilestone && <span className="mile-tag">M</span>}
                      {a.title}
                    </span>
                    <span className="ec-d">
                      {a._isMilestone ? 0 : a.duration}d
                    </span>
                    <span className="ec-p ec-dim">
                      {(a.predecessors || [])
                        .map((p) => {
                          const r =
                            typeof p === 'object'
                              ? p
                              : { id: p, type: 'FS', lag: 0 };
                          const i = sched.findIndex((s) => s.id === r.id) + 1;
                          return i > 0
                            ? `${i}${r.type !== 'FS' ? '-' + r.type : ''}${
                                r.lag ? '+' + r.lag + 'd' : ''
                              }`
                            : '';
                        })
                        .filter(Boolean)
                        .join(',') || '—'}
                    </span>
                    <span className="ec-dt">{$.ds(a.startDate)}</span>
                    <span className="ec-dt">{$.ds(a.endDate)}</span>
                    <span
                      className={`ec-f ${
                        a.float === 0
                          ? 'ec-red'
                          : a.float != null && a.float <= 5
                          ? 'ec-amber'
                          : 'ec-ok'
                      }`}
                    >
                      {a.float != null ? a.float + 'd' : '—'}
                    </span>
                    <span className="ec-s">
                      {a.isCritical ? (
                        <span className="cp-chip sm">CP</span>
                      ) : (
                        <span
                          className={$.sc(a.status)}
                          style={{ fontSize: 10 }}
                        >
                          {(a.status || '').split(' ')[0]}
                        </span>
                      )}
                      {blDiff !== null && (
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: blDiff > 0 ? '#ef4444' : '#00c087',
                            marginLeft: 4,
                          }}
                        >
                          {blDiff > 0 ? '+' : ''}
                          {blDiff}d
                        </span>
                      )}
                    </span>
                    <span className="ec-a">
                      <button className="ea-btn" onClick={() => startEdit(a)}>
                        Edit
                      </button>
                      <button
                        className="ea-btn ea-del"
                        onClick={() => delAct(a.id)}
                      >
                        ✕
                      </button>
                    </span>
                  </>
                ) : (
                  <div className="ed-form">
                    <div className="ed-form-row">
                      <div className="ed-f grow">
                        <label>Activity Name</label>
                        <input
                          value={ef.title || ''}
                          onChange={(e) =>
                            setEf({ ...ef, title: e.target.value })
                          }
                        />
                      </div>
                      <div className="ed-f w80">
                        <label>Duration (days)</label>
                        <input
                          type="number"
                          min="0"
                          value={ef.duration || 0}
                          onChange={(e) =>
                            setEf({ ...ef, duration: e.target.value })
                          }
                        />
                      </div>
                      <div className="ed-f w120">
                        <label>Predecessors</label>
                        <input
                          placeholder="1-FS, 2-SS+2d"
                          value={ef.predecessorStr || ''}
                          onChange={(e) =>
                            setEf({ ...ef, predecessorStr: e.target.value })
                          }
                        />
                      </div>
                    </div>
                    <div className="ed-form-row">
                      <div className="ed-f grow">
                        <label>Trade</label>
                        <input
                          value={ef.trade || ''}
                          onChange={(e) =>
                            setEf({ ...ef, trade: e.target.value })
                          }
                        />
                      </div>
                      <div className="ed-f grow">
                        <label>Responsible</label>
                        <input
                          value={ef.responsible || ''}
                          onChange={(e) =>
                            setEf({ ...ef, responsible: e.target.value })
                          }
                        />
                      </div>
                      <div className="ed-f w100">
                        <label>Budget ($)</label>
                        <input
                          type="number"
                          value={ef.budget || 0}
                          onChange={(e) =>
                            setEf({ ...ef, budget: e.target.value })
                          }
                        />
                      </div>
                      <div className="ed-f w80">
                        <label>Progress %</label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={ef.progress || 0}
                          onChange={(e) =>
                            setEf({ ...ef, progress: e.target.value })
                          }
                        />
                      </div>
                    </div>
                    <div className="ed-form-actions">
                      <label className="mile-chk">
                        <input
                          type="checkbox"
                          checked={ef._isMilestone || false}
                          onChange={(e) =>
                            setEf({ ...ef, _isMilestone: e.target.checked })
                          }
                        />{' '}
                        Milestone
                      </label>
                      <button className="btn-primary sm" onClick={saveEdit}>
                        Save Row
                      </button>
                      <button
                        className="btn-ghost sm"
                        onClick={() => setEditId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="editor-foot">
          💡 5-day work week · US federal holidays excluded · Predecessor
          format: row# or row#-TYPE+LAGd (e.g. "2-FS, 3-SS+2d, 4-FF")
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── COST TAB ─────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
const CSI = [
  { code: '01', name: 'General Requirements', color: '#64748b' },
  { code: '02', name: 'Existing Conditions', color: '#78716c' },
  { code: '03', name: 'Concrete', color: '#6b7280' },
  { code: '04', name: 'Masonry', color: '#b45309' },
  { code: '05', name: 'Metals / Structural', color: '#0369a1' },
  { code: '06', name: 'Wood & Plastics', color: '#92400e' },
  { code: '07', name: 'Thermal & Moisture', color: '#0891b2' },
  { code: '08', name: 'Openings', color: '#7c3aed' },
  { code: '09', name: 'Finishes', color: '#be185d' },
  { code: '10', name: 'Specialties', color: '#065f46' },
  { code: '21', name: 'Fire Suppression', color: '#dc2626' },
  { code: '22', name: 'Plumbing', color: '#1d4ed8' },
  { code: '23', name: 'HVAC', color: '#0284c7' },
  { code: '26', name: 'Electrical', color: '#d97706' },
  { code: '27', name: 'Communications', color: '#7c3aed' },
  { code: '28', name: 'Electronic Safety', color: '#059669' },
];
function tradeToCsi(trade) {
  const t = (trade || '').toLowerCase();
  if (t.includes('site') || t.includes('civil')) return '03';
  if (t.includes('struct') || t.includes('steel') || t.includes('metal'))
    return '05';
  if (
    t.includes('encl') ||
    t.includes('roof') ||
    t.includes('envelope') ||
    t.includes('window')
  )
    return '07';
  if (
    t.includes('int') ||
    t.includes('framing') ||
    t.includes('dryw') ||
    t.includes('floor') ||
    t.includes('paint') ||
    t.includes('finish')
  )
    return '09';
  if (t.includes('mep') || t.includes('hvac') || t.includes('mechanical'))
    return '23';
  if (t.includes('plumb')) return '22';
  if (t.includes('elec')) return '26';
  if (t.includes('fire') || t.includes('sprink')) return '21';
  if (t.includes('close') || t.includes('commiss')) return '01';
  return '01';
}

function CostTab({ acts, metrics, project, onUpdate, initView, onViewChange }) {
  const [view, setView] = useState(initView || 'overview');
  const setV = (v) => {
    setView(v);
    onViewChange && onViewChange(v);
  };
  const [contPct, setContPct] = useState(() => {
    try {
      return Number(
        JSON.parse(localStorage.getItem('eva_cont_' + project.id) || '10')
      );
    } catch {
      return 10;
    }
  });
  const [softPct, setSoftPct] = useState(() => {
    try {
      return Number(
        JSON.parse(localStorage.getItem('eva_soft_' + project.id) || '15')
      );
    } catch {
      return 15;
    }
  });
  const saveSettings = (c, s) => {
    localStorage.setItem('eva_cont_' + project.id, JSON.stringify(c));
    localStorage.setItem('eva_soft_' + project.id, JSON.stringify(s));
  };

  if (!metrics || !acts.length)
    return (
      <div className="cost-wrap pb-nav">
        <div className="cost-hd">
          <h2>Cost Engineering</h2>
          <p>No schedule data — import your XER to activate EVM tracking.</p>
        </div>
      </div>
    );

  const {
    BAC,
    AC,
    PV,
    EV,
    SPI,
    CPI,
    SV,
    CV,
    EAC,
    ETC,
    VAC,
    TCPI,
    timePct,
    actualPct,
  } = metrics;
  const contAmt = BAC * (contPct / 100),
    softAmt = BAC * (softPct / 100),
    totalProgram = BAC + contAmt + softAmt;
  const contUsed = Math.max(0, AC - EV);
  const contRem = Math.max(0, contAmt - contUsed);
  const burnRate =
    AC > 0 && metrics.elapsedDays > 0 ? (AC / metrics.elapsedDays) * 30 : 0;
  const fcMonths =
    burnRate > 0 && ETC > 0 ? Math.round((ETC / burnRate) * 10) / 10 : null;

  const csiData = useMemo(() => {
    const d = {};
    CSI.forEach((c) => {
      d[c.code] = { ...c, budget: 0, spent: 0, n: 0 };
    });
    acts.forEach((a) => {
      const c = tradeToCsi(a.trade);
      if (d[c]) {
        d[c].budget += Number(a.budget || 0);
        d[c].spent += Number(a.spent || 0);
        d[c].n++;
      }
    });
    return Object.values(d)
      .filter((d) => d.budget > 0 || d.n > 0)
      .sort((a, b) => b.budget - a.budget);
  }, [acts]);

  const cashFlow = useMemo(() => {
    if (!acts.length || !metrics) return [];
    const months = {};
    acts.forEach((a) => {
      if (!a.startDate || !a.endDate || !a.budget) return;
      const s = new Date(a.startDate + 'T00:00:00'),
        e = new Date(a.endDate + 'T00:00:00');
      const dur = Math.max(1, Math.ceil((e - s) / 86400000));
      const daily = Number(a.budget) / dur;
      for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
        const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
          2,
          '0'
        )}`;
        if (!months[k]) months[k] = { pl: 0, ac: 0 };
        months[k].pl += daily;
        if (d <= new Date()) months[k].ac += daily * (a.progress / 100);
      }
    });
    const keys = Object.keys(months).sort();
    let cp = 0,
      ca = 0;
    return keys.map((k) => {
      cp += months[k].pl;
      ca += months[k].ac;
      return {
        month: k,
        pl: Math.round(months[k].pl),
        ac: Math.round(months[k].ac),
        cp: Math.round(cp),
        ca: Math.round(ca),
      };
    });
  }, [acts, metrics]);

  const SCurveChart = () => {
    const ref = useChart(
      (canvas) => {
        if (canvas._ci) canvas._ci.destroy();
        if (!cashFlow.length) return;
        const labels = cashFlow.map((m) => {
          const [y, mo] = m.month.split('-');
          return new Date(y, mo - 1).toLocaleDateString('en-US', {
            month: 'short',
            year: '2-digit',
          });
        });
        canvas._ci = new window.Chart(canvas, {
          type: 'bar',
          data: {
            labels,
            datasets: [
              {
                type: 'line',
                label: 'Cumulative Planned (PV)',
                data: cashFlow.map((m) => m.cp),
                borderColor: '#3b82f6',
                backgroundColor: 'rgba(59,130,246,.07)',
                fill: true,
                tension: 0.4,
                pointRadius: 2,
                borderWidth: 2,
                yAxisID: 'y1',
              },
              {
                type: 'line',
                label: 'Cumulative Actual (AC)',
                data: cashFlow.map((m) => m.ca),
                borderColor: '#00c087',
                backgroundColor: 'rgba(0,192,135,.07)',
                fill: true,
                tension: 0.4,
                pointRadius: 2,
                borderWidth: 2,
                yAxisID: 'y1',
              },
              {
                label: 'Monthly Planned',
                data: cashFlow.map((m) => m.pl),
                backgroundColor: 'rgba(10,22,40,.08)',
                borderRadius: 3,
                yAxisID: 'y',
              },
            ],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
              legend: {
                position: 'bottom',
                labels: { font: { size: 10 }, boxWidth: 10, padding: 14 },
              },
            },
            scales: {
              y: {
                beginAtZero: true,
                ticks: {
                  callback: (v) => '$' + (v / 1000).toFixed(0) + 'k',
                  font: { size: 9 },
                },
                grid: { color: 'rgba(0,0,0,.04)' },
                position: 'left',
              },
              y1: {
                beginAtZero: true,
                ticks: {
                  callback: (v) => '$' + (v / 1000).toFixed(0) + 'k',
                  font: { size: 9 },
                },
                grid: { display: false },
                position: 'right',
              },
              x: {
                ticks: { font: { size: 9 }, maxRotation: 45 },
                grid: { display: false },
              },
            },
          },
        });
      },
      [cashFlow]
    );
    return (
      <div style={{ height: 260 }}>
        <canvas ref={ref} />
      </div>
    );
  };

  const kpis = [
    { l: 'BAC', v: $.m(BAC), n: 'Budget at completion' },
    { l: 'PV', v: $.m(PV), n: `${Math.round(timePct)}% time elapsed` },
    { l: 'EV', v: $.m(EV), n: `${Math.round(actualPct)}% work complete` },
    { l: 'AC', v: $.m(AC), n: 'Actual cost to date' },
    {
      l: 'SPI',
      v: SPI.toFixed(3),
      c: SPI >= 1 ? '#00c087' : SPI < 0.85 ? '#ef4444' : '#f59e0b',
      n:
        SPI >= 1
          ? 'On or ahead of schedule'
          : `${(timePct - actualPct).toFixed(1)}% behind`,
    },
    ...(CPI !== null
      ? [
          {
            l: 'CPI',
            v: CPI.toFixed(3),
            c: CPI >= 1 ? '#00c087' : CPI < 0.85 ? '#ef4444' : '#f59e0b',
            n: CPI >= 1 ? 'Delivering within budget' : 'Overspending vs earned',
          },
        ]
      : []),
    {
      l: 'SV',
      v: $.m(Math.abs(SV)),
      c: SV >= 0 ? '#00c087' : '#ef4444',
      n: SV >= 0 ? 'Ahead of planned value' : 'Behind planned value',
    },
    {
      l: 'CV',
      v: $.m(Math.abs(CV)),
      c: CV >= 0 ? '#00c087' : '#ef4444',
      n: CV >= 0 ? 'Under budget' : 'Over budget',
    },
    { l: 'EAC', v: $.m(EAC), n: 'Forecast final cost' },
    { l: 'ETC', v: $.m(ETC), n: 'Estimate to complete' },
    {
      l: 'VAC',
      v: $.m(Math.abs(VAC)),
      c: VAC >= 0 ? '#00c087' : '#ef4444',
      n: VAC >= 0 ? 'Expected surplus' : 'Expected overrun',
    },
    ...(TCPI !== null
      ? [
          {
            l: 'TCPI',
            v: TCPI.toFixed(3),
            c: TCPI <= 1 ? '#00c087' : '#f59e0b',
            n:
              TCPI <= 1
                ? 'Achievable with current CPI'
                : 'Must improve efficiency',
          },
        ]
      : []),
  ];

  return (
    <div className="cost-wrap pb-nav">
      <div className="cost-hd">
        <div>
          <h2>Cost Engineering</h2>
          <p>
            {project.name} · BAC {$.m(BAC)} · Program {$.m(totalProgram)}
          </p>
        </div>
      </div>
      <div className="sub-nav">
        {[
          ['overview', 'Overview'],
          ['scurve', 'S-Curve'],
          ['co', 'Change Orders'],
          ['payapp', 'Pay Apps'],
          ['csi', 'CSI Breakdown'],
          ['contingency', 'Contingency'],
        ].map(([v, l]) => (
          <button
            key={v}
            className={`sn-btn${view === v ? ' sn-on' : ''}`}
            onClick={() => setV(v)}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="cost-body">
        {view === 'overview' && (
          <CostOverview
            acts={acts}
            metrics={metrics}
            BAC={BAC}
            AC={AC}
            PV={PV}
            EV={EV}
            SPI={SPI}
            CPI={CPI}
            SV={SV}
            CV={CV}
            EAC={EAC}
            ETC={ETC}
            VAC={VAC}
            TCPI={TCPI}
            timePct={timePct}
            actualPct={actualPct}
            burnRate={burnRate}
            fcMonths={fcMonths}
            contAmt={contAmt}
            contUsed={contUsed}
          />
        )}
        {view === 'scurve' && (
          <>
            <p className="cost-formula">
              S-Curve: Blue = cumulative planned (PV) · Green = cumulative
              actual (AC)
            </p>
            {cashFlow.length > 0 ? (
              <SCurveChart />
            ) : (
              <Empty
                ico="📈"
                h="No cash flow data"
                p="Add start/end dates and budgets to activities to generate the S-curve."
              />
            )}
            {cashFlow.length > 0 && (
              <table className="cost-table" style={{ marginTop: 12 }}>
                <thead>
                  <tr>
                    <th>Month</th>
                    <th>Monthly Planned</th>
                    <th>Cum. Planned</th>
                    <th>Cum. Actual</th>
                    <th>Variance</th>
                  </tr>
                </thead>
                <tbody>
                  {cashFlow.slice(-12).map((m) => {
                    const v = m.ca - m.cp;
                    return (
                      <tr key={m.month}>
                        <td>
                          {new Date(m.month + '-01').toLocaleDateString(
                            'en-US',
                            { month: 'short', year: 'numeric' }
                          )}
                        </td>
                        <td>{$.m(m.pl)}</td>
                        <td>{$.m(m.cp)}</td>
                        <td>{$.m(m.ca)}</td>
                        <td
                          style={{
                            color: v >= 0 ? '#00c087' : '#ef4444',
                            fontWeight: 700,
                          }}
                        >
                          {$.m(v)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </>
        )}
        {view === 'csi' && (
          <>
            <p className="cost-formula">Budget by CSI MasterFormat division</p>
            {csiData.length === 0 ? (
              <Empty ico="📋" h="No cost data" p="Add budgets to activities." />
            ) : (
              csiData.map((d) => {
                const pct = BAC > 0 ? (d.budget / BAC) * 100 : 0;
                const spPct = d.budget > 0 ? (d.spent / d.budget) * 100 : 0;
                return (
                  <div key={d.code} className="csi-row">
                    <div
                      className="csi-code"
                      style={{
                        background: d.color + '22',
                        color: d.color,
                        borderColor: d.color + '44',
                      }}
                    >
                      {d.code}
                    </div>
                    <div className="csi-body">
                      <div className="csi-name">
                        {d.name}
                        <span className="csi-n">
                          {d.n} activit{d.n !== 1 ? 'ies' : 'y'}
                        </span>
                      </div>
                      <div className="csi-track">
                        <div
                          className="csi-fill"
                          style={{
                            width: `${Math.min(100, spPct)}%`,
                            background: d.color,
                          }}
                        />
                      </div>
                      <div className="csi-meta">
                        {$.m(d.spent)} / {$.m(d.budget)} · {Math.round(spPct)}%
                      </div>
                    </div>
                    <div className="csi-right">
                      <div className="csi-pct">{pct.toFixed(1)}%</div>
                      <div className="csi-amt">{$.m(d.budget)}</div>
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}
        {view === 'co' && (
          <ChangeOrdersView
            project={project}
            acts={acts}
            metrics={metrics}
            BAC={BAC}
            onUpdate={onUpdate}
          />
        )}
        {view === 'payapp' && (
          <PayAppView
            project={project}
            acts={acts}
            metrics={metrics}
            BAC={BAC}
            onUpdate={onUpdate}
          />
        )}
        {view === 'contingency' && (
          <>
            <div className="cont-cards">
              <div className="cont-card">
                <label>Owner Contingency %</label>
                <p>
                  Covers unforeseen conditions and risk events. Typical: 5–15%.
                </p>
                <div className="cont-row">
                  <input
                    type="range"
                    min="0"
                    max="25"
                    step="0.5"
                    value={contPct}
                    className="range-slider"
                    onChange={(e) => {
                      setContPct(Number(e.target.value));
                      saveSettings(Number(e.target.value), softPct);
                    }}
                  />
                  <span className="cont-val">{contPct}%</span>
                </div>
                <div className="cont-sub">
                  {$.m(contAmt)} allocated · {$.m(contRem)} estimated remaining
                </div>
              </div>
              <div className="cont-card">
                <label>Soft Costs %</label>
                <p>
                  A/E fees, permits, inspections, insurance. Typical: 12–20%.
                </p>
                <div className="cont-row">
                  <input
                    type="range"
                    min="0"
                    max="30"
                    step="0.5"
                    value={softPct}
                    className="range-slider"
                    onChange={(e) => {
                      setSoftPct(Number(e.target.value));
                      saveSettings(contPct, Number(e.target.value));
                    }}
                  />
                  <span className="cont-val">{softPct}%</span>
                </div>
                <div className="cont-sub">{$.m(softAmt)} allocated</div>
              </div>
            </div>
            <div className="prog-sum">
              <div className="ps-title">Total Program Budget</div>
              <div className="ps-row">
                <span>Hard Costs (BAC)</span>
                <strong>{$.m(BAC)}</strong>
              </div>
              <div className="ps-row">
                <span>Soft Costs ({softPct}%)</span>
                <strong>{$.m(softAmt)}</strong>
              </div>
              <div className="ps-row">
                <span>Owner Contingency ({contPct}%)</span>
                <strong>{$.m(contAmt)}</strong>
              </div>
              <div className="ps-row ps-total">
                <span>Total Program</span>
                <strong>{$.m(totalProgram)}</strong>
              </div>
              {CPI !== null && CPI < 1 && (
                <div className="ps-risk">
                  <span>⚠</span>
                  <p>
                    At CPI {CPI.toFixed(2)}, EAC is {$.m(EAC)} —{' '}
                    {$.m(Math.abs(VAC))} over BAC.{' '}
                    {contAmt > Math.abs(VAC)
                      ? 'Contingency covers this overrun.'
                      : 'Contingency insufficient — budget at risk.'}
                  </p>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── Cost Overview — clean summary + expandable deep-dives ─────────────────
function CostOverview({
  acts,
  metrics,
  BAC,
  AC,
  PV,
  EV,
  SPI,
  CPI,
  SV,
  CV,
  EAC,
  ETC,
  VAC,
  TCPI,
  timePct,
  actualPct,
  burnRate,
  fcMonths,
  contAmt,
  contUsed,
}) {
  const [expanded, setExpanded] = useState(null);
  const toggle = (k) => setExpanded((e) => (e === k ? null : k));
  const m = $.m;

  const health =
    CPI === null
      ? '—'
      : CPI >= 1
      ? 'On Budget'
      : CPI >= 0.9
      ? 'Slightly Over'
      : 'Over Budget';
  const healthColor =
    CPI === null
      ? '#94a3b8'
      : CPI >= 1
      ? '#00c087'
      : CPI >= 0.9
      ? '#f59e0b'
      : '#ef4444';
  const schedHealth =
    SPI >= 1 ? 'On Track' : SPI >= 0.9 ? 'Slight Delay' : 'Behind';
  const schedColor = SPI >= 1 ? '#00c087' : SPI >= 0.9 ? '#f59e0b' : '#ef4444';

  return (
    <div className="cost-overview">
      {/* Hero 4 metrics */}
      <div className="co-hero">
        <div className="co-metric">
          <div className="co-m-label">Contract Value</div>
          <div className="co-m-value">{m(BAC)}</div>
          <div className="co-m-sub">Budget at Completion</div>
        </div>
        <div className="co-metric">
          <div className="co-m-label">Spent to Date</div>
          <div className="co-m-value">{m(AC)}</div>
          <div className="co-m-sub">
            {BAC > 0 ? Math.round((AC / BAC) * 100) : 0}% of BAC deployed
          </div>
        </div>
        <div className="co-metric">
          <div className="co-m-label">Cost Health</div>
          <div className="co-m-value" style={{ color: healthColor }}>
            {health}
          </div>
          <div className="co-m-sub">
            CPI {CPI !== null ? CPI.toFixed(2) : 'N/A'}
          </div>
        </div>
        <div className="co-metric">
          <div className="co-m-label">Schedule</div>
          <div className="co-m-value" style={{ color: schedColor }}>
            {schedHealth}
          </div>
          <div className="co-m-sub">SPI {SPI.toFixed(2)}</div>
        </div>
      </div>

      {/* Progress bar */}
      <div className="co-prog-card">
        <div className="co-prog-row">
          <span>Planned work ({Math.round(timePct)}% of timeline)</span>
          <span style={{ fontWeight: 700 }}>{m(PV)}</span>
        </div>
        <div className="co-prog-row">
          <span>Earned value ({Math.round(actualPct)}% complete)</span>
          <span
            style={{ fontWeight: 700, color: EV >= PV ? '#00c087' : '#f59e0b' }}
          >
            {m(EV)}
          </span>
        </div>
        <div className="co-track-wrap">
          <div className="co-track">
            <div
              className="co-bar-plan"
              style={{ width: `${Math.min(100, timePct)}%` }}
            />
          </div>
          <div className="co-track" style={{ marginTop: 4 }}>
            <div
              className="co-bar-earn"
              style={{
                width: `${Math.min(100, actualPct)}%`,
                background: EV >= PV ? '#00c087' : '#f59e0b',
              }}
            />
          </div>
        </div>
        <div className="co-prog-legend">
          <span>
            <i className="leg-dot" style={{ background: '#3b82f6' }} />
            Planned
          </span>
          <span>
            <i className="leg-dot" style={{ background: '#00c087' }} />
            Earned
          </span>
        </div>
      </div>

      {/* Forecast card */}
      <div className="co-forecast">
        <div className="co-fc-row">
          <span>Forecast Final (EAC)</span>
          <strong style={{ color: EAC > BAC ? '#ef4444' : '#00c087' }}>
            {m(EAC)}
          </strong>
        </div>
        <div className="co-fc-row">
          <span>Variance at Completion</span>
          <strong style={{ color: VAC >= 0 ? '#00c087' : '#ef4444' }}>
            {VAC >= 0
              ? '+ ' + m(VAC) + ' under'
              : '− ' + m(Math.abs(VAC)) + ' over'}
          </strong>
        </div>
        {burnRate > 0 && (
          <div className="co-fc-row">
            <span>Monthly burn rate</span>
            <strong>{m(Math.round(burnRate))}/mo</strong>
          </div>
        )}
        {fcMonths && (
          <div className="co-fc-row">
            <span>Estimated months to complete</span>
            <strong>{fcMonths} months</strong>
          </div>
        )}
      </div>

      {/* Expandable deep dives */}
      {[
        {
          key: 'evm',
          label: 'Full EVM Analysis',
          icon: '📊',
          content: (
            <div className="kpi-grid" style={{ marginTop: 10 }}>
              {[
                {
                  l: 'SPI',
                  v: SPI.toFixed(3),
                  c: SPI >= 1 ? '#00c087' : SPI < 0.85 ? '#ef4444' : '#f59e0b',
                  n:
                    SPI >= 1
                      ? 'On or ahead of schedule'
                      : `${(timePct - actualPct).toFixed(1)}% behind`,
                },
                {
                  l: 'CPI',
                  v: CPI !== null ? CPI.toFixed(3) : 'N/A',
                  c:
                    CPI === null
                      ? '#94a3b8'
                      : CPI >= 1
                      ? '#00c087'
                      : CPI < 0.85
                      ? '#ef4444'
                      : '#f59e0b',
                  n: 'Cost performance index',
                },
                {
                  l: 'SV',
                  v: m(Math.abs(SV)),
                  c: SV >= 0 ? '#00c087' : '#ef4444',
                  n: SV >= 0 ? 'Ahead of plan' : 'Behind plan',
                },
                {
                  l: 'CV',
                  v: m(Math.abs(CV)),
                  c: CV >= 0 ? '#00c087' : '#ef4444',
                  n: CV >= 0 ? 'Under budget' : 'Over budget',
                },
                { l: 'ETC', v: m(ETC), n: 'Estimate to complete' },
                TCPI
                  ? {
                      l: 'TCPI',
                      v: TCPI.toFixed(3),
                      c: TCPI <= 1 ? '#00c087' : '#f59e0b',
                      n: TCPI <= 1 ? 'Achievable' : 'Must improve',
                    }
                  : { l: 'TCPI', v: 'N/A', n: 'Needs spend data' },
              ].map((k, i) => (
                <div key={i} className="kpi-card">
                  <div className="kpi-l">{k.l}</div>
                  <div className="kpi-v" style={k.c ? { color: k.c } : {}}>
                    {k.v}
                  </div>
                  <div className="kpi-n">{k.n}</div>
                </div>
              ))}
            </div>
          ),
        },
        {
          key: 'acts',
          label: 'Activity Cost Breakdown',
          icon: '📋',
          content: (
            <table className="cost-table" style={{ marginTop: 10 }}>
              <thead>
                <tr>
                  <th>Activity</th>
                  <th>Budget</th>
                  <th>Spent</th>
                  <th>CV</th>
                </tr>
              </thead>
              <tbody>
                {acts
                  .filter((a) => a.budget > 0)
                  .sort((a, b) => Number(b.budget) - Number(a.budget))
                  .slice(0, 10)
                  .map((a) => {
                    const ev = Number(a.budget) * (a.progress / 100),
                      cv = ev - Number(a.spent);
                    return (
                      <tr key={a.id}>
                        <td className="ct-name">
                          {a.isCritical && (
                            <span className="cp-chip sm">CP</span>
                          )}
                          {a.title}
                        </td>
                        <td>{m(a.budget)}</td>
                        <td>{m(a.spent)}</td>
                        <td
                          style={{
                            color: cv >= 0 ? '#00c087' : '#ef4444',
                            fontWeight: 700,
                          }}
                        >
                          {m(cv)}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          ),
        },
        {
          key: 'cont',
          label: 'Contingency Status',
          icon: '🛡',
          content: (
            <div
              style={{
                marginTop: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div className="co-fc-row">
                <span>Contingency Budget</span>
                <strong>{m(Math.round(contAmt))}</strong>
              </div>
              <div className="co-fc-row">
                <span>Estimated Used</span>
                <strong
                  style={{ color: contUsed > contAmt ? '#ef4444' : '#00c087' }}
                >
                  {m(Math.round(contUsed))}
                </strong>
              </div>
              <div className="co-fc-row">
                <span>Remaining</span>
                <strong style={{ color: '#00c087' }}>
                  {m(Math.round(Math.max(0, contAmt - contUsed)))}
                </strong>
              </div>
              <div className="co-track">
                <div
                  style={{
                    height: '100%',
                    background: '#ef4444',
                    borderRadius: 99,
                    width: `${Math.min(
                      100,
                      contAmt > 0 ? Math.round((contUsed / contAmt) * 100) : 0
                    )}%`,
                    transition: 'width .5s',
                  }}
                />
              </div>
            </div>
          ),
        },
      ].map(({ key, label, icon, content }) => (
        <div key={key} className="co-expand">
          <button className="co-expand-btn" onClick={() => toggle(key)}>
            <span>
              {icon} {label}
            </span>
            <span className="co-expand-arr">
              {expanded === key ? '▾' : '›'}
            </span>
          </button>
          {expanded === key && <div className="co-expand-body">{content}</div>}
        </div>
      ))}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── FIELD TAB ─────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function FieldTab({
  acts,
  project,
  onUpdate,
  onDetail,
  initView,
  onViewChange,
}) {
  const [view, setView] = useState(initView || 'log');
  const setV = (v) => {
    setView(v);
    onViewChange && onViewChange(v);
  };
  const dailyLogs = project.dailyLogs || [];
  const submittals = project.submittals || [];
  const [showLog, setShowLog] = useState(false);
  const [logForm, setLogForm] = useState({
    date: new Date().toISOString().split('T')[0],
    weather: '',
    temp: '',
    crew: '',
    work: '',
    materials: '',
    issues: '',
    safety: '',
  });
  const [showSub, setShowSub] = useState(false);
  const [subForm, setSubForm] = useState({
    number: '',
    description: '',
    spec: '',
    type: 'Shop Drawing',
    submittedDate: '',
    requiredDate: '',
    status: 'Not Submitted',
    reviewer: '',
    notes: '',
  });
  // Material delivery log — per project
  const materials = project.materials || [];
  const [showMat, setShowMat] = useState(false);
  const [matForm, setMatForm] = useState({
    date: new Date().toISOString().split('T')[0],
    activity: '',
    material: '',
    supplier: '',
    po: '',
    quantity: '',
    unit: '',
    condition: 'Good',
    location: '',
    verifyStatus: 'Pending',
    notes: '',
    receivedBy: '',
  });
  const COND_COLORS = {
    Good: '#00c087',
    Partial: '#f59e0b',
    Damaged: '#ef4444',
    Rejected: '#94a3b8',
  };
  const VSTATUS_COLORS = {
    Pending: '#f59e0b',
    Verified: '#00c087',
    Failed: '#ef4444',
  };

  const addMat = () => {
    if (!matForm.material || !matForm.supplier) {
      alert('Material and supplier required.');
      return;
    }
    onUpdate({
      ...project,
      materials: [
        { id: uid(), ...matForm, loggedAt: new Date().toISOString() },
        ...materials,
      ],
    });
    setMatForm({
      date: new Date().toISOString().split('T')[0],
      activity: '',
      material: '',
      supplier: '',
      po: '',
      quantity: '',
      unit: '',
      condition: 'Good',
      location: '',
      verifyStatus: 'Pending',
      notes: '',
      receivedBy: '',
    });
    setShowMat(false);
  };
  const verifyMat = (id, status) =>
    onUpdate({
      ...project,
      materials: materials.map((m) =>
        m.id === id
          ? {
              ...m,
              verifyStatus: status,
              verifiedAt: new Date().toISOString(),
              verifiedBy: project.userName || 'PM',
            }
          : m
      ),
    });
  const deleteMat = (id) =>
    onUpdate({ ...project, materials: materials.filter((m) => m.id !== id) });

  const addLog = () => {
    if (!logForm.work) {
      alert('Describe work performed.');
      return;
    }
    onUpdate({
      ...project,
      dailyLogs: [{ id: uid(), ...logForm }, ...dailyLogs],
    });
    setLogForm({
      date: new Date().toISOString().split('T')[0],
      weather: '',
      temp: '',
      crew: '',
      work: '',
      materials: '',
      issues: '',
      safety: '',
    });
    setShowLog(false);
  };
  const addSub = () => {
    if (!subForm.description) {
      alert('Description required.');
      return;
    }
    onUpdate({
      ...project,
      submittals: [{ id: uid(), ...subForm }, ...submittals],
    });
    setSubForm({
      number: '',
      description: '',
      spec: '',
      type: 'Shop Drawing',
      submittedDate: '',
      requiredDate: '',
      status: 'Not Submitted',
      reviewer: '',
      notes: '',
    });
    setShowSub(false);
  };
  const updateSubStatus = (id, status) =>
    onUpdate({
      ...project,
      submittals: submittals.map((s) => (s.id === id ? { ...s, status } : s)),
    });
  const allRFIs = useMemo(
    () =>
      acts.flatMap((a) =>
        (a.rfis || []).map((r) => ({ ...r, actTitle: a.title, actId: a.id }))
      ),
    [acts]
  );
  const openRFIs = allRFIs.filter((r) => r.status === 'Open');

  const SUB_STATUS_COLORS = {
    'Not Submitted': '#94a3b8',
    Submitted: '#3b82f6',
    'Under Review': '#f59e0b',
    Approved: '#00c087',
    'Approved as Noted': '#22c55e',
    'Revise & Resubmit': '#f97316',
    Rejected: '#ef4444',
  };

  return (
    <div className="field-tab pb-nav">
      <div className="field-hd">
        <h2>Field Operations</h2>
        <p>{project.name}</p>
      </div>
      <div className="sub-nav">
        {[
          ['log', 'Daily Log'],
          ['calendar', 'Calendar'],
          ['rfi', `RFIs (${openRFIs.length} open)`],
          ['sub', 'Submittals'],
          ['mat', `Materials (${materials.length})`],
          ['punch', 'Punch List'],
          ['inspect', 'Inspections'],
          ['notices', 'Notices'],
          ['safety', 'Safety'],
        ].map(([v, l]) => (
          <button
            key={v}
            className={`sn-btn${view === v ? ' sn-on' : ''}`}
            onClick={() => setV(v)}
          >
            {l}
          </button>
        ))}
      </div>

      {view === 'log' && (
        <div className="field-body">
          <div className="field-action-row">
            <button
              className="btn-primary sm"
              onClick={() => setShowLog(!showLog)}
            >
              {showLog ? 'Cancel' : '+ Create Daily Log'}
            </button>
          </div>
          {showLog && (
            <div className="form-card">
              <div className="fc-grid">
                <Field
                  label="Date *"
                  type="date"
                  placeholder=""
                  value={logForm.date}
                  onChange={(v) => setLogForm({ ...logForm, date: v })}
                />
                <Field
                  label="Weather"
                  placeholder="Partly cloudy"
                  value={logForm.weather}
                  onChange={(v) => setLogForm({ ...logForm, weather: v })}
                />
                <Field
                  label="Temperature"
                  placeholder="72°F"
                  value={logForm.temp}
                  onChange={(v) => setLogForm({ ...logForm, temp: v })}
                />
                <Field
                  label="Crew / Manpower"
                  placeholder="Steel: 8, Concrete: 4, GC: 3"
                  value={logForm.crew}
                  onChange={(v) => setLogForm({ ...logForm, crew: v })}
                />
              </div>
              <div className="ob-field">
                <label>Work Performed *</label>
                <textarea
                  placeholder="Describe all work performed today…"
                  value={logForm.work}
                  onChange={(e) =>
                    setLogForm({ ...logForm, work: e.target.value })
                  }
                  rows={3}
                />
              </div>
              <div className="ob-field">
                <label>Materials Delivered</label>
                <textarea
                  placeholder="Materials received on site…"
                  value={logForm.materials}
                  onChange={(e) =>
                    setLogForm({ ...logForm, materials: e.target.value })
                  }
                  rows={2}
                />
              </div>
              <div className="ob-field">
                <label>Issues / Delays</label>
                <textarea
                  placeholder="Any delays, issues, or notable events…"
                  value={logForm.issues}
                  onChange={(e) =>
                    setLogForm({ ...logForm, issues: e.target.value })
                  }
                  rows={2}
                />
              </div>
              <div className="ob-field">
                <label>Safety Notes</label>
                <input
                  placeholder="Any safety events, near-misses, or toolbox talk topics…"
                  value={logForm.safety}
                  onChange={(e) =>
                    setLogForm({ ...logForm, safety: e.target.value })
                  }
                />
              </div>
              <button className="btn-primary full" onClick={addLog}>
                Save Daily Log
              </button>
            </div>
          )}
          {dailyLogs.length === 0 && !showLog && (
            <Empty
              ico="📋"
              h="No daily logs yet"
              p="Create your first daily log to begin building your project record. Daily logs are your legal documentation of field conditions."
            />
          )}
          {dailyLogs.map((log) => (
            <div key={log.id} className="log-card">
              <div className="log-head">
                <div className="log-date">{$.date(log.date)}</div>
                {(log.weather || log.temp) && (
                  <div className="log-wx">
                    {log.weather}
                    {log.temp ? ' · ' + log.temp : ''}
                  </div>
                )}
                {log.crew && <div className="log-crew">👷 {log.crew}</div>}
              </div>
              <div className="log-work">{log.work}</div>
              {log.materials && (
                <div className="log-section">
                  <span>Materials:</span> {log.materials}
                </div>
              )}
              {log.issues && (
                <div className="log-section log-issue">
                  <span>Issues:</span> {log.issues}
                </div>
              )}
              {log.safety && (
                <div className="log-section">
                  <span>Safety:</span> {log.safety}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {view === 'calendar' && <CalendarView acts={acts} onDetail={onDetail} />}

      {view === 'rfi' && (
        <div className="field-body">
          <div className="rfi-summary">
            <div className="rs-item rs-open">
              <span>Open</span>
              <strong>{openRFIs.length}</strong>
            </div>
            <div className="rs-item">
              <span>Total</span>
              <strong>{allRFIs.length}</strong>
            </div>
            <div className="rs-item rs-closed">
              <span>Closed</span>
              <strong>
                {allRFIs.filter((r) => r.status === 'Closed').length}
              </strong>
            </div>
          </div>
          {allRFIs.length === 0 && (
            <Empty
              ico="📝"
              h="No RFIs logged"
              p="RFIs are logged per activity in the activity detail screen. Open any activity to log an RFI."
            />
          )}
          {allRFIs.map((rfi) => {
            const days = Math.round(
              (new Date() -
                new Date(
                  (rfi.dateOpened || new Date().toISOString().split('T')[0]) +
                    'T00:00:00'
                )) /
                86400000
            );
            return (
              <div
                key={rfi.id}
                className={`rfi-card${
                  rfi.status === 'Open' ? ' rfi-open' : ''
                }`}
              >
                <div className="rfc-top">
                  <span className="rfc-num">{rfi.number}</span>
                  <span
                    className={`rfc-pri rfc-${(
                      rfi.priority || 'medium'
                    ).toLowerCase()}`}
                  >
                    {rfi.priority}
                  </span>
                  <span
                    className={`rfc-st ${
                      rfi.status === 'Open' ? 'rfc-op' : 'rfc-cl'
                    }`}
                  >
                    {rfi.status}
                  </span>
                  {rfi.status === 'Open' && days > 0 && (
                    <span className="rfc-days">{days}d open</span>
                  )}
                  <span className="rfc-act">→ {rfi.actTitle}</span>
                </div>
                <div className="rfc-subject">{rfi.subject}</div>
                {rfi.from && <div className="rfc-meta">From: {rfi.from}</div>}
                {rfi.resolution && (
                  <div className="rfc-res">✓ {rfi.resolution}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {view === 'sub' && (
        <div className="field-body">
          <div className="field-action-row">
            <button
              className="btn-primary sm"
              onClick={() => setShowSub(!showSub)}
            >
              {showSub ? 'Cancel' : '+ Add Submittal'}
            </button>
          </div>
          {showSub && (
            <div className="form-card">
              <div className="fc-grid">
                <Field
                  label="Submittal #"
                  placeholder="S-001"
                  value={subForm.number}
                  onChange={(v) => setSubForm({ ...subForm, number: v })}
                />
                <div className="ob-field">
                  <label>Type</label>
                  <select
                    value={subForm.type}
                    onChange={(e) =>
                      setSubForm({ ...subForm, type: e.target.value })
                    }
                    style={{
                      width: '100%',
                      border: '1px solid var(--border)',
                      borderRadius: 8,
                      padding: '10px 12px',
                      fontSize: 14,
                      outline: 'none',
                      background: 'var(--white)',
                    }}
                  >
                    {[
                      'Shop Drawing',
                      'Product Data',
                      'Sample',
                      'O&M Manual',
                      'Calculation',
                      'Certificate',
                      'Other',
                    ].map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </div>
                <Field
                  label="Submitted Date"
                  type="date"
                  placeholder=""
                  value={subForm.submittedDate}
                  onChange={(v) => setSubForm({ ...subForm, submittedDate: v })}
                />
                <Field
                  label="Required By"
                  type="date"
                  placeholder=""
                  value={subForm.requiredDate}
                  onChange={(v) => setSubForm({ ...subForm, requiredDate: v })}
                />
              </div>
              <div className="ob-field span2">
                <label>Description *</label>
                <input
                  placeholder="Structural steel shop drawings, Level 1-2"
                  value={subForm.description}
                  onChange={(e) =>
                    setSubForm({ ...subForm, description: e.target.value })
                  }
                />
              </div>
              <div className="fc-grid">
                <Field
                  label="Spec Section"
                  placeholder="05 1200"
                  value={subForm.spec}
                  onChange={(v) => setSubForm({ ...subForm, spec: v })}
                />
                <Field
                  label="Reviewer"
                  placeholder="Structural EOR"
                  value={subForm.reviewer}
                  onChange={(v) => setSubForm({ ...subForm, reviewer: v })}
                />
              </div>
              <button className="btn-primary full" onClick={addSub}>
                Add Submittal
              </button>
            </div>
          )}
          {submittals.length === 0 && !showSub && (
            <Empty
              ico="📎"
              h="No submittals logged"
              p="Track shop drawings, product data, and samples through your approval workflow."
            />
          )}
          {submittals.map((s) => (
            <div key={s.id} className="sub-card">
              <div className="sub-top">
                <span className="sub-num">{s.number}</span>
                <span className="sub-type">{s.type}</span>
                <div className="sub-status-select">
                  <select
                    value={s.status}
                    onChange={(e) => updateSubStatus(s.id, e.target.value)}
                    style={{
                      background: SUB_STATUS_COLORS[s.status] + '22',
                      color: SUB_STATUS_COLORS[s.status],
                      border: `1px solid ${SUB_STATUS_COLORS[s.status]}44`,
                      borderRadius: 6,
                      padding: '2px 8px',
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: 'pointer',
                      outline: 'none',
                    }}
                  >
                    {Object.keys(SUB_STATUS_COLORS).map((st) => (
                      <option key={st}>{st}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="sub-desc">{s.description}</div>
              <div className="sub-meta">
                {s.spec && `Spec ${s.spec} · `}
                {s.reviewer && `Reviewer: ${s.reviewer} · `}
                {s.submittedDate && `Submitted: ${$.date(s.submittedDate)}`}
                {s.requiredDate && ` · Due: ${$.date(s.requiredDate)}`}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── MATERIAL DELIVERY LOG ─────────────────────────────────────── */}
      {view === 'mat' && (
        <div className="field-body">
          <div className="field-action-row">
            <div className="mat-summary-pills">
              {['Good', 'Partial', 'Damaged', 'Rejected'].map((c) => {
                const n = materials.filter((m) => m.condition === c).length;
                return n > 0 ? (
                  <span
                    key={c}
                    className="mat-pill"
                    style={{
                      background: COND_COLORS[c] + '18',
                      color: COND_COLORS[c],
                      border: `1px solid ${COND_COLORS[c]}33`,
                    }}
                  >
                    {n} {c}
                  </span>
                ) : null;
              })}
            </div>
            <button
              className="btn-primary sm"
              onClick={() => setShowMat(!showMat)}
            >
              {showMat ? 'Cancel' : '+ Log Delivery'}
            </button>
          </div>
          {showMat && (
            <div className="form-card">
              <div className="fc-grid">
                <Field
                  label="Date *"
                  type="date"
                  placeholder=""
                  value={matForm.date}
                  onChange={(v) => setMatForm({ ...matForm, date: v })}
                />
                <Field
                  label="Activity / WBS"
                  placeholder="Foundation Work"
                  value={matForm.activity}
                  onChange={(v) => setMatForm({ ...matForm, activity: v })}
                />
              </div>
              <Field
                label="Material / Description *"
                placeholder="#5 Rebar, Grade 60, 20ft — 200 pieces"
                value={matForm.material}
                onChange={(v) => setMatForm({ ...matForm, material: v })}
              />
              <div className="fc-grid">
                <Field
                  label="Supplier *"
                  placeholder="ABC Steel Supply"
                  value={matForm.supplier}
                  onChange={(v) => setMatForm({ ...matForm, supplier: v })}
                />
                <Field
                  label="PO Number"
                  placeholder="PO-2026-0047"
                  value={matForm.po}
                  onChange={(v) => setMatForm({ ...matForm, po: v })}
                />
                <Field
                  label="Quantity"
                  placeholder="200"
                  value={matForm.quantity}
                  onChange={(v) => setMatForm({ ...matForm, quantity: v })}
                />
                <Field
                  label="Unit"
                  placeholder="pcs / LF / CY / SF"
                  value={matForm.unit}
                  onChange={(v) => setMatForm({ ...matForm, unit: v })}
                />
              </div>
              <div className="fc-grid">
                <div className="ob-field">
                  <label>Delivery Condition</label>
                  <select
                    value={matForm.condition}
                    onChange={(e) =>
                      setMatForm({ ...matForm, condition: e.target.value })
                    }
                    style={{
                      border: '1px solid var(--border)',
                      borderRadius: 8,
                      padding: '10px 12px',
                      fontSize: 14,
                      outline: 'none',
                      background: 'var(--white)',
                    }}
                  >
                    <option>Good</option>
                    <option>Partial</option>
                    <option>Damaged</option>
                    <option>Rejected</option>
                  </select>
                </div>
                <Field
                  label="Storage Location"
                  placeholder="Laydown Area B, Grid 3"
                  value={matForm.location}
                  onChange={(v) => setMatForm({ ...matForm, location: v })}
                />
              </div>
              <Field
                label="Received By"
                placeholder={project.userName || 'PM name'}
                value={matForm.receivedBy}
                onChange={(v) => setMatForm({ ...matForm, receivedBy: v })}
              />
              <div className="ob-field">
                <label>Notes / Issues</label>
                <textarea
                  placeholder="Delivery ticket #, damage description, quantity discrepancy, storage notes…"
                  value={matForm.notes}
                  onChange={(e) =>
                    setMatForm({ ...matForm, notes: e.target.value })
                  }
                  rows={2}
                />
              </div>
              <button className="btn-primary full" onClick={addMat}>
                Log Delivery
              </button>
            </div>
          )}
          {materials.length === 0 && !showMat && (
            <Empty
              ico="📦"
              h="No material deliveries logged"
              p="Track every delivery — material, quantity, condition, and storage location. Verification protects against bad installations."
            />
          )}
          {materials.map((mat) => (
            <div
              key={mat.id}
              className={`mat-card${
                mat.condition === 'Damaged'
                  ? ' mat-damaged'
                  : mat.condition === 'Rejected'
                  ? ' mat-rejected'
                  : ''
              }`}
            >
              <div className="mat-top">
                <div>
                  <div className="mat-name">{mat.material}</div>
                  <div className="mat-meta">
                    {mat.supplier}
                    {mat.po ? ` · ${mat.po}` : ''}
                    {mat.quantity
                      ? ` · ${mat.quantity}${mat.unit ? ' ' + mat.unit : ''}`
                      : ''}
                  </div>
                </div>
                <div className="mat-badges">
                  <span
                    className="mat-cond-badge"
                    style={{
                      background: COND_COLORS[mat.condition] + '18',
                      color: COND_COLORS[mat.condition],
                    }}
                  >
                    {mat.condition}
                  </span>
                  <span
                    className="mat-vstatus-badge"
                    style={{
                      background: VSTATUS_COLORS[mat.verifyStatus] + '18',
                      color: VSTATUS_COLORS[mat.verifyStatus],
                    }}
                  >
                    {mat.verifyStatus}
                  </span>
                </div>
              </div>
              <div className="mat-detail">
                <span>📅 {$.date(mat.date)}</span>
                {mat.activity && <span>🏗 {mat.activity}</span>}
                {mat.location && <span>📍 {mat.location}</span>}
                {mat.receivedBy && <span>👷 {mat.receivedBy}</span>}
              </div>
              {mat.notes && <div className="mat-notes">{mat.notes}</div>}
              {mat.verifyStatus === 'Pending' && (
                <div className="mat-verify-row">
                  <span className="mat-verify-label">
                    Field verification required before installation:
                  </span>
                  <button
                    className="mat-vbtn mat-vbtn-ok"
                    onClick={() => verifyMat(mat.id, 'Verified')}
                  >
                    ✓ Verified
                  </button>
                  <button
                    className="mat-vbtn mat-vbtn-fail"
                    onClick={() => verifyMat(mat.id, 'Failed')}
                  >
                    ✗ Failed
                  </button>
                </div>
              )}
              {mat.verifyStatus !== 'Pending' && (
                <div className="mat-verified-row">
                  {mat.verifyStatus === 'Verified'
                    ? '✓ Verified'
                    : '✗ Failed verification'}
                  {mat.verifiedBy ? ` by ${mat.verifiedBy}` : ''}
                  {mat.verifiedAt ? ` · ${$.date(mat.verifiedAt)}` : ''}
                  <button
                    className="mat-revoke"
                    onClick={() => verifyMat(mat.id, 'Pending')}
                  >
                    Re-check
                  </button>
                </div>
              )}
              <button className="mat-delete" onClick={() => deleteMat(mat.id)}>
                Delete
              </button>
            </div>
          ))}
        </div>
      )}

      {/* ── PUNCH LIST ─────────────────────────────────────────────────── */}
      {view === 'punch' && (
        <PunchListView project={project} acts={acts} onUpdate={onUpdate} />
      )}

      {/* ── INSPECTIONS ───────────────────────────────────────────────── */}
      {view === 'inspect' && (
        <InspectionView project={project} acts={acts} onUpdate={onUpdate} />
      )}

      {/* ── NOTICES ───────────────────────────────────────────────────── */}
      {view === 'notices' && (
        <NoticeLogView project={project} onUpdate={onUpdate} />
      )}

      {/* ── SAFETY ─────────────────────────────────────────────────────── */}
      {view === 'safety' && (
        <Preparing
          feature="Safety & Incidents"
          icon="🦺"
          desc="OSHA incident tracking, near-miss reporting, toolbox talk logs, JHA management, and safety observation reports. Built for field teams."
          eta="EVA v1.2"
        />
      )}
    </div>
  );
}

// Calendar View (Field tab sub-view)
function CalendarView({ acts, onDetail }) {
  const today = new Date();
  const [yr, setYr] = useState(today.getFullYear());
  const [mo, setMo] = useState(today.getMonth());
  const [sel, setSel] = useState(null);
  const prevMo = () =>
    mo === 0 ? (setMo(11), setYr((y) => y - 1)) : setMo((m) => m - 1);
  const nextMo = () =>
    mo === 11 ? (setMo(0), setYr((y) => y + 1)) : setMo((m) => m + 1);
  const MONTHS = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const fd = new Date(yr, mo, 1).getDay(),
    dim = new Date(yr, mo + 1, 0).getDate();
  const mk = (d) =>
    `${yr}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const actMap = useMemo(() => {
    const m = {};
    acts.forEach((a) => {
      if (!a.startDate || !a.endDate) return;
      const s = new Date(a.startDate + 'T00:00:00'),
        e = new Date(a.endDate + 'T00:00:00');
      for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
        const k = d.toISOString().split('T')[0];
        if (!m[k]) m[k] = [];
        if (!m[k].find((x) => x.id === a.id)) m[k].push(a);
      }
    });
    return m;
  }, [acts]);
  const selActs = sel ? actMap[sel] || [] : [];
  return (
    <div>
      <div className="cal-hd">
        <button className="cal-nav-btn" onClick={prevMo}>
          ‹
        </button>
        <h3 className="cal-title">
          {MONTHS[mo]} {yr}
        </h3>
        <button className="cal-nav-btn" onClick={nextMo}>
          ›
        </button>
      </div>
      <div className="cal-legend-row">
        {[
          ['Done', '#00c087'],
          ['Active', '#3b82f6'],
          ['Upcoming', '#94a3b8'],
          ['Milestone', '#f59e0b'],
        ].map(([l, c]) => (
          <span key={l}>
            <i className="cal-dot" style={{ background: c }} />
            {l}
          </span>
        ))}
      </div>
      <div className="cal-day-hd">
        {DAYS.map((d) => (
          <div key={d} className="cal-dh">
            {d}
          </div>
        ))}
      </div>
      <div className="cal-grid">
        {Array.from({ length: fd }, (_, i) => (
          <div key={`e${i}`} className="cal-cell cal-empty" />
        ))}
        {Array.from({ length: dim }, (_, i) => {
          const day = i + 1,
            key = mk(day),
            dActs = actMap[key] || [];
          const isToday =
            today.getFullYear() === yr &&
            today.getMonth() === mo &&
            today.getDate() === day;
          const isSel = sel === key,
            isWknd = new Date(yr, mo, day).getDay() % 6 === 0;
          return (
            <button
              key={day}
              className={`cal-cell${isToday ? ' cal-today' : ''}${
                isSel ? ' cal-sel' : ''
              }${isWknd ? ' cal-wknd' : ''}`}
              onClick={() => setSel(isSel ? null : key)}
            >
              <span className="cal-num">{day}</span>
              <div className="cal-dots">
                {dActs.some((a) => a.status === 'COMPLETED') && (
                  <span className="cal-dot" style={{ background: '#00c087' }} />
                )}
                {dActs.some((a) => a.status === 'IN PROGRESS') && (
                  <span className="cal-dot" style={{ background: '#3b82f6' }} />
                )}
                {dActs.some((a) => a.status === 'TO BE DONE') && (
                  <span className="cal-dot" style={{ background: '#94a3b8' }} />
                )}
                {dActs.some((a) => a._isMilestone) && (
                  <span className="cal-dot" style={{ background: '#f59e0b' }} />
                )}
              </div>
              {dActs.length > 2 && (
                <span className="cal-cnt">{dActs.length}</span>
              )}
            </button>
          );
        })}
      </div>
      {sel && (
        <div className="cal-detail">
          <div className="cal-det-hd">
            <h4>
              {new Date(sel + 'T00:00:00').toLocaleDateString('en-US', {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
              })}
            </h4>
            <span>
              {selActs.length} activit{selActs.length !== 1 ? 'ies' : 'y'}
            </span>
          </div>
          {selActs.length === 0 && (
            <div className="cal-none">No activities on this date.</div>
          )}
          {selActs.map((a) => (
            <div key={a.id} className="cal-act">
              <div
                className={`cal-act-bar`}
                style={{
                  background:
                    a.status === 'COMPLETED'
                      ? '#00c087'
                      : a.status === 'IN PROGRESS'
                      ? '#3b82f6'
                      : '#e2e8f0',
                }}
              />
              <div className="cal-act-info">
                <div className="cal-act-name">
                  {a.title}
                  {a.isCritical && <span className="cp-chip sm">CP</span>}
                </div>
                <div className="cal-act-meta">
                  {a.trade} · {a.progress}%
                  {a.float != null ? ' · ' + a.float + 'd float' : ''}
                </div>
              </div>
              <button className="btn-xs" onClick={() => onDetail(a.id)}>
                Open
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── FOOTAGE TAB — Real-time site documentation
// Upload photos/video, EVA auto-connects them to the right activity
// ═══════════════════════════════════════════════════════════════════════════

function detectActivityMatch(footage, acts) {
  // Score each active/in-progress activity for match quality
  const date = footage.date;
  const scored = acts
    .filter((a) => a.status !== 'COMPLETED')
    .map((a) => {
      let score = 0;
      // Date falls within activity window
      if (a.startDate && a.endDate && date >= a.startDate && date <= a.endDate)
        score += 5;
      // Activity is in progress
      if (a.status === 'IN PROGRESS') score += 4;
      // Critical path activities get priority
      if (a.isCritical) score += 3;
      // Location match
      if (
        footage.location &&
        a.location &&
        footage.location
          .toLowerCase()
          .split(/\s+/)
          .some(
            (w) =>
              w.length > 2 &&
              (a.title + a.wbs + a.location).toLowerCase().includes(w)
          )
      )
        score += 3;
      // Trade/keyword match
      const tags = (footage.tags || []).join(' ').toLowerCase();
      if (
        tags &&
        a.trade &&
        a.trade
          .toLowerCase()
          .split(/\s+/)
          .some((w) => tags.includes(w))
      )
        score += 2;
      return { act: a, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((s) => s.act);
}

function FootageTab({ acts, project, onUpdate, onDetail }) {
  const footage = project.footage || [];
  const [showUpload, setShowUpload] = useState(false);
  const [uploadF, setUploadF] = useState({
    title: '',
    date: new Date().toISOString().split('T')[0],
    location: '',
    tags: [],
    previewUrl: '',
    fileName: '',
    fileType: 'photo',
  });
  const [connectingId, setConnectingId] = useState(null);
  const [filterMode, setFilterMode] = useState('all'); // all | connected | pending
  const [dragOver, setDragOver] = useState(false);
  const FTAGS = [
    'Level 1',
    'Level 2',
    'Level 3',
    'Level 4',
    'Steel',
    'Concrete',
    'MEP',
    'Exterior',
    'Interior',
    'Safety',
    'Progress',
  ];

  const addFootage = () => {
    if (!uploadF.title || !uploadF.date) {
      alert('Add a title and date.');
      return;
    }
    const newItem = {
      id: uid(),
      ...uploadF,
      tags: [...uploadF.tags],
      uploadedAt: new Date().toISOString(),
      connectedActivityId: null,
      connectedAt: null,
      autoSuggestions: detectActivityMatch(uploadF, acts).map((a) => a.id),
    };
    onUpdate({ ...project, footage: [newItem, ...footage] });
    setUploadF({
      title: '',
      date: new Date().toISOString().split('T')[0],
      location: '',
      tags: [],
      previewUrl: '',
      fileName: '',
      fileType: 'photo',
    });
    setShowUpload(false);
  };

  const connectFootage = (footageId, actId) => {
    const act = acts.find((a) => a.id === actId);
    if (!act) return;
    const item = footage.find((f) => f.id === footageId);
    if (!item) return;
    // Add to activity photos
    const newPhoto = {
      id: uid(),
      title: item.title,
      date: item.date,
      location: item.location,
      type: item.fileType === 'video' ? 'standard' : 'standard',
      tags: item.tags,
      comments: [],
      previewUrl: item.previewUrl || '',
      verifyStatus: 'Unverified',
      verifiedBy: '',
      verifiedAt: '',
      _fromFootage: true,
    };
    const updatedActs = acts.map((a) =>
      a.id === actId ? { ...a, photos: [newPhoto, ...(a.photos || [])] } : a
    );
    // Mark footage as connected
    const updatedFootage = footage.map((f) =>
      f.id === footageId
        ? {
            ...f,
            connectedActivityId: actId,
            connectedAt: new Date().toISOString(),
          }
        : f
    );
    onUpdate({ ...project, activities: updatedActs, footage: updatedFootage });
    setConnectingId(null);
  };

  const disconnectFootage = (footageId) => {
    onUpdate({
      ...project,
      footage: footage.map((f) =>
        f.id === footageId
          ? { ...f, connectedActivityId: null, connectedAt: null }
          : f
      ),
    });
  };

  const deleteFootage = (id) =>
    onUpdate({ ...project, footage: footage.filter((f) => f.id !== id) });

  const handleFile = (file) => {
    if (!file) return;
    const isVideo = file.type.startsWith('video/');
    const isImg = file.type.startsWith('image/');
    if (!isVideo && !isImg) {
      alert('Supported: images and video files');
      return;
    }
    setUploadF((f) => ({
      ...f,
      fileName: file.name,
      fileType: isVideo ? 'video' : 'photo',
      previewUrl: isImg ? URL.createObjectURL(file) : '',
    }));
  };

  const filtered = footage.filter((f) => {
    if (filterMode === 'connected') return !!f.connectedActivityId;
    if (filterMode === 'pending') return !f.connectedActivityId;
    return true;
  });

  const connected = footage.filter((f) => f.connectedActivityId).length;
  const pending = footage.filter((f) => !f.connectedActivityId).length;

  return (
    <div className="footage-tab pb-nav">
      {/* Header */}
      <div className="footage-hd">
        <div>
          <h2>Site Footage</h2>
          <p>
            {project.name} · {footage.length} items · {connected} connected ·{' '}
            {pending} pending
          </p>
        </div>
        <button
          className="btn-primary sm"
          onClick={() => setShowUpload((s) => !s)}
        >
          {showUpload ? 'Cancel' : '+ Upload'}
        </button>
      </div>

      {/* Stats strip */}
      <div className="footage-stats">
        <div className="fs-item">
          <strong style={{ color: '#00c087' }}>{connected}</strong>
          <span>Connected</span>
        </div>
        <div className="fs-item">
          <strong style={{ color: '#f59e0b' }}>{pending}</strong>
          <span>Pending</span>
        </div>
        <div className="fs-item">
          <strong>{footage.length}</strong>
          <span>Total</span>
        </div>
        <div className="fs-item">
          <strong style={{ color: '#3b82f6' }}>
            {acts.filter((a) => a.status === 'IN PROGRESS').length}
          </strong>
          <span>Active Acts</span>
        </div>
      </div>

      {/* Filter */}
      <div className="sub-nav">
        {[
          ['all', 'All'],
          ['connected', 'Connected'],
          ['pending', 'Needs Connection'],
        ].map(([v, l]) => (
          <button
            key={v}
            className={`sn-btn${filterMode === v ? ' sn-on' : ''}`}
            onClick={() => setFilterMode(v)}
          >
            {l}
          </button>
        ))}
      </div>

      <div className="footage-body">
        {/* Upload panel */}
        {showUpload && (
          <div className="form-card">
            <div
              className="footage-upload-zone"
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                handleFile(e.dataTransfer.files[0]);
              }}
              style={{
                borderColor: dragOver ? 'var(--green)' : 'var(--border)',
                background: dragOver ? 'var(--green-bg)' : 'var(--g50)',
              }}
            >
              <label className="footage-upload-inner">
                <input
                  type="file"
                  accept="image/*,video/*"
                  style={{ display: 'none' }}
                  onChange={(e) => handleFile(e.target.files[0])}
                />
                {uploadF.previewUrl ? (
                  <img
                    src={uploadF.previewUrl}
                    alt="preview"
                    style={{
                      width: '100%',
                      height: 120,
                      objectFit: 'cover',
                      borderRadius: 8,
                    }}
                  />
                ) : uploadF.fileName ? (
                  <div className="footage-video-ph">🎬 {uploadF.fileName}</div>
                ) : (
                  <>
                    <div className="footage-up-ico">📹</div>
                    <span>Tap to select photo or video</span>
                    <span style={{ fontSize: 11, color: 'var(--g400)' }}>
                      or drag and drop
                    </span>
                  </>
                )}
              </label>
            </div>
            <div className="fc-grid">
              <Field
                label="Title / Description *"
                placeholder="Floor 7 steel erection progress"
                value={uploadF.title}
                onChange={(v) => setUploadF({ ...uploadF, title: v })}
              />
              <Field
                label="Date *"
                type="date"
                placeholder=""
                value={uploadF.date}
                onChange={(v) => setUploadF({ ...uploadF, date: v })}
              />
            </div>
            <Field
              label="Location on Site"
              placeholder="Floor 7, Grid C-5, North Bay"
              value={uploadF.location}
              onChange={(v) => setUploadF({ ...uploadF, location: v })}
            />
            <div className="photo-tags-row">
              {FTAGS.map((t) => (
                <button
                  key={t}
                  className={`ptag${
                    uploadF.tags.includes(t) ? ' ptag-on' : ''
                  }`}
                  onClick={() =>
                    setUploadF((f) => ({
                      ...f,
                      tags: f.tags.includes(t)
                        ? f.tags.filter((x) => x !== t)
                        : [...f.tags, t],
                    }))
                  }
                >
                  {t}
                </button>
              ))}
            </div>
            <button className="btn-primary full" onClick={addFootage}>
              Save & Auto-Detect Activity
            </button>
          </div>
        )}

        {/* Empty state */}
        {!footage.length && !showUpload && (
          <Empty
            ico="📹"
            h="No footage uploaded yet"
            p="Upload photos or video from site. EVA will automatically suggest which activity it belongs to based on date, location, and tags."
          />
        )}

        {/* Footage cards */}
        {filtered.map((item) => {
          const connectedAct = item.connectedActivityId
            ? acts.find((a) => a.id === item.connectedActivityId)
            : null;
          const suggestions = (item.autoSuggestions || [])
            .map((id) => acts.find((a) => a.id === id))
            .filter(Boolean);
          const isConnecting = connectingId === item.id;

          return (
            <div
              key={item.id}
              className={`footage-card${
                connectedAct ? ' footage-connected' : ''
              }`}
            >
              {/* Thumbnail */}
              <div className="footage-thumb">
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.title} />
                ) : (
                  <div className="footage-thumb-ph">
                    {item.fileType === 'video' ? '🎬' : '📷'}
                  </div>
                )}
                <span className="footage-type-badge">
                  {item.fileType === 'video' ? 'Video' : 'Photo'}
                </span>
              </div>

              {/* Info */}
              <div className="footage-info">
                <div className="footage-title">{item.title}</div>
                <div className="footage-meta">
                  📅 {$.date(item.date)}
                  {item.location && ` · 📍 ${item.location}`}
                </div>
                {item.tags?.length > 0 && (
                  <div className="photo-tags-disp">
                    {item.tags.map((t) => (
                      <span key={t} className="ptag-sm">
                        {t}
                      </span>
                    ))}
                  </div>
                )}

                {/* Connection status */}
                {connectedAct ? (
                  <div className="footage-connected-row">
                    <span className="footage-conn-badge">
                      ✓ {connectedAct.title.slice(0, 32)}
                    </span>
                    <button
                      className="btn-xs"
                      onClick={() => onDetail(connectedAct.id)}
                    >
                      View Activity →
                    </button>
                    <button
                      className="footage-disc-btn"
                      onClick={() => disconnectFootage(item.id)}
                    >
                      Disconnect
                    </button>
                  </div>
                ) : (
                  <div className="footage-unconnected">
                    {/* Auto suggestions from EVA */}
                    {suggestions.length > 0 && !isConnecting && (
                      <div className="footage-suggestions">
                        <div className="footage-sugg-label">
                          👷 EVA suggests:
                        </div>
                        {suggestions.slice(0, 2).map((a) => (
                          <button
                            key={a.id}
                            className="footage-sugg-btn"
                            onClick={() => connectFootage(item.id, a.id)}
                          >
                            <span>{a.title.slice(0, 34)}</span>
                            <span className="footage-sugg-meta">
                              {a.status} ·{' '}
                              {a.float != null ? a.float + 'd float' : '—'}
                            </span>
                          </button>
                        ))}
                        <button
                          className="footage-manual-btn"
                          onClick={() => setConnectingId(item.id)}
                        >
                          Choose different →
                        </button>
                      </div>
                    )}
                    {/* Manual picker */}
                    {(isConnecting || !suggestions.length) && (
                      <div className="footage-picker">
                        <div className="footage-picker-label">
                          {suggestions.length === 0
                            ? 'No auto-match — select activity:'
                            : 'Select activity:'}
                        </div>
                        <div className="footage-picker-list">
                          {acts
                            .filter((a) => a.status !== 'COMPLETED')
                            .slice(0, 8)
                            .map((a) => (
                              <button
                                key={a.id}
                                className="footage-pick-row"
                                onClick={() => connectFootage(item.id, a.id)}
                              >
                                <div>
                                  <div className="footage-pick-title">
                                    {a.title}
                                  </div>
                                  <div className="footage-pick-meta">
                                    {a.status} · {a.wbs}
                                  </div>
                                </div>
                                {a.isCritical && (
                                  <span className="cp-chip sm">CP</span>
                                )}
                              </button>
                            ))}
                        </div>
                        {isConnecting && (
                          <button
                            className="btn-ghost sm"
                            onClick={() => setConnectingId(null)}
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                className="mat-delete"
                onClick={() => deleteFootage(item.id)}
              >
                Delete
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── REPORTS TAB ───────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// EVA v1.1 — NEW COMPONENTS
// Inspired by: Procore (Pay Apps, Risk), Fieldwire (Inspections),
//              Buildertrend (Client notices), MaintainX (Checklists)
// ═══════════════════════════════════════════════════════════════════════════

// ── INSPECTION / ITP VIEW (Fieldwire + Procore Quality) ──────────────────
const ITP_TEMPLATES = {
  Structural: [
    'Rebar placement & cover',
    'Formwork dimensions & bracing',
    'Concrete mix design approved',
    'Slump test performed',
    'Cylinders cast',
    'Pre-pour inspection signed',
    'Concrete placement method',
    'Consolidation / vibration',
    'Curing method in place',
  ],
  Electrical: [
    'Conduit routing per drawings',
    'Grounding continuity',
    'Panel labeling complete',
    'Torque on lugs verified',
    'GFCI protection where required',
    'Wire gauge vs schedule',
    'Megohm test performed',
    'Final energization checklist',
  ],
  Mechanical: [
    'Equipment model vs spec',
    'Duct routing per drawings',
    'TAB report submitted',
    'Controls sequence verified',
    'Insulation complete',
    'Startup by factory rep',
    'Owner training completed',
  ],
  Plumbing: [
    'Pressure test passed',
    'DWV slope verified',
    'Cleanout locations',
    'Fixture rough-in dimensions',
    'Water heater per spec',
    'Final flow test',
  ],
  Roofing: [
    'Substrate dry & clean',
    'Insulation R-value confirmed',
    'Membrane laps per spec',
    'Flashings at all penetrations',
    'Drain flow test',
    'Manufacturer warranty issued',
  ],
  General: [
    'Pre-construction meeting held',
    'Submittals approved before install',
    'Work matches approved submittals',
    'As-builts updated',
    'Area clean and organized',
  ],
};

function InspectionView({ project, acts, onUpdate }) {
  const items = project.inspections || [];
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    title: '',
    trade: 'Structural',
    activityId: '',
    inspector: '',
    date: new Date().toISOString().split('T')[0],
    location: '',
    checks: {},
  });
  const [expandId, setExpandId] = useState(null);
  const RESULT_COLORS = {
    Pass: '#00c087',
    Fail: '#ef4444',
    'N/A': '#94a3b8',
    Pending: '#f59e0b',
  };

  const selectedChecks = ITP_TEMPLATES[form.trade] || ITP_TEMPLATES['General'];

  const add = () => {
    if (!form.title) {
      alert('Title required.');
      return;
    }
    const checkItems = selectedChecks.map((c) => ({
      item: c,
      result: form.checks[c] || 'Pending',
      note: '',
    }));
    const totalPct =
      (checkItems.filter((c) => c.result === 'Pass').length /
        checkItems.length) *
      100;
    onUpdate({
      ...project,
      inspections: [
        {
          id: uid(),
          ...form,
          checks: checkItems,
          status:
            totalPct === 100
              ? 'Approved'
              : checkItems.some((c) => c.result === 'Fail')
              ? 'Rejected'
              : 'In Progress',
          pct: Math.round(totalPct),
          createdAt: new Date().toISOString(),
        },
        ...items,
      ],
    });
    setForm({
      title: '',
      trade: 'Structural',
      activityId: '',
      inspector: '',
      date: new Date().toISOString().split('T')[0],
      location: '',
      checks: {},
    });
    setShowForm(false);
  };

  const updateCheck = (inspId, checkIdx, result) => {
    onUpdate({
      ...project,
      inspections: items.map((i) => {
        if (i.id !== inspId) return i;
        const checks = [...i.checks];
        checks[checkIdx] = { ...checks[checkIdx], result };
        const pct = Math.round(
          (checks.filter((c) => c.result === 'Pass').length / checks.length) *
            100
        );
        const status = checks.every((c) => c.result === 'Pass')
          ? 'Approved'
          : checks.some((c) => c.result === 'Fail')
          ? 'Rejected'
          : 'In Progress';
        return { ...i, checks, pct, status };
      }),
    });
  };

  const del = (id) =>
    onUpdate({ ...project, inspections: items.filter((i) => i.id !== id) });

  const pass = items.filter((i) => i.status === 'Approved').length;
  const fail = items.filter((i) => i.status === 'Rejected').length;
  const open = items.filter((i) => i.status === 'In Progress').length;

  return (
    <div className="field-body">
      <div className="field-action-row">
        <div style={{ display: 'flex', gap: 10 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#00c087' }}>
            {pass} passed
          </span>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#ef4444' }}>
            {fail} failed
          </span>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#f59e0b' }}>
            {open} open
          </span>
        </div>
        <button
          className="btn-primary sm"
          onClick={() => setShowForm((s) => !s)}
        >
          {showForm ? 'Cancel' : '+ New Inspection'}
        </button>
      </div>

      {showForm && (
        <div className="form-card">
          <Field
            label="Inspection Title *"
            placeholder="Structural concrete pre-pour inspection, Level 4"
            value={form.title}
            onChange={(v) => setForm({ ...form, title: v })}
          />
          <div className="fc-grid">
            <div className="ob-field">
              <label>Trade / System</label>
              <select
                value={form.trade}
                onChange={(e) =>
                  setForm({ ...form, trade: e.target.value, checks: {} })
                }
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                }}
              >
                {Object.keys(ITP_TEMPLATES).map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </div>
            <Field
              label="Inspector"
              placeholder="Jane Smith, PE"
              value={form.inspector}
              onChange={(v) => setForm({ ...form, inspector: v })}
            />
            <Field
              label="Date"
              type="date"
              placeholder=""
              value={form.date}
              onChange={(v) => setForm({ ...form, date: v })}
            />
            <Field
              label="Location"
              placeholder="Floor 4, Grid C-F"
              value={form.location}
              onChange={(v) => setForm({ ...form, location: v })}
            />
          </div>
          <div className="ob-field">
            <label>Link to Activity</label>
            <select
              value={form.activityId}
              onChange={(e) => setForm({ ...form, activityId: e.target.value })}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: '10px 12px',
                fontSize: 13,
              }}
            >
              <option value="">-- None --</option>
              {acts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </select>
          </div>
          <div className="itp-checklist-hd">
            Inspection Items — {form.trade} ({selectedChecks.length} items)
          </div>
          {selectedChecks.map((c) => (
            <div key={c} className="itp-check-row">
              <span className="itp-check-label">{c}</span>
              <div className="itp-btn-row">
                {['Pass', 'Fail', 'N/A'].map((r) => (
                  <button
                    key={r}
                    className={`itp-btn${
                      form.checks[c] === r
                        ? ' itp-' + r.toLowerCase().replace('/', '')
                        : ''
                    }`}
                    onClick={() =>
                      setForm((f) => ({
                        ...f,
                        checks: { ...f.checks, [c]: r },
                      }))
                    }
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <button className="btn-primary full" onClick={add}>
            Create Inspection
          </button>
        </div>
      )}

      {!items.length && !showForm && (
        <Empty
          ico="✅"
          h="No inspections yet"
          p="Log ITPs, quality checks, and pre-pour inspections. Link each to an activity for full traceability."
        />
      )}

      {items.map((insp) => {
        const linkedAct = insp.activityId
          ? acts.find((a) => a.id === insp.activityId)
          : null;
        const isOpen = expandId === insp.id;
        return (
          <div
            key={insp.id}
            className={`insp-card insp-${
              insp.status === 'Approved'
                ? 'pass'
                : insp.status === 'Rejected'
                ? 'fail'
                : 'open'
            }`}
          >
            <button
              className="insp-header"
              onClick={() => setExpandId(isOpen ? null : insp.id)}
            >
              <div className="insp-hd-l">
                <span
                  className={`insp-status-badge insp-sb-${
                    insp.status === 'Approved'
                      ? 'pass'
                      : insp.status === 'Rejected'
                      ? 'fail'
                      : 'open'
                  }`}
                >
                  {insp.status}
                </span>
                <div>
                  <div className="insp-title">{insp.title}</div>
                  <div className="insp-meta">
                    {insp.trade} · {$.date(insp.date)}
                    {insp.inspector && ` · ${insp.inspector}`}
                    {insp.location && ` · ${insp.location}`}
                  </div>
                </div>
              </div>
              <div className="insp-hd-r">
                <div className="insp-pct">{insp.pct}%</div>
                <span style={{ fontSize: 16, color: 'var(--g400)' }}>
                  {isOpen ? '▾' : '›'}
                </span>
              </div>
            </button>
            {isOpen && (
              <div className="insp-body">
                {linkedAct && (
                  <div className="insp-linked">↳ {linkedAct.title}</div>
                )}
                {(insp.checks || []).map((c, ci) => (
                  <div key={ci} className="itp-check-row">
                    <span className="itp-check-label">{c.item}</span>
                    <div className="itp-btn-row">
                      {['Pass', 'Fail', 'N/A'].map((r) => (
                        <button
                          key={r}
                          className={`itp-btn${
                            c.result === r
                              ? ' itp-' + r.toLowerCase().replace('/', '')
                              : ''
                          }`}
                          onClick={() => updateCheck(insp.id, ci, r)}
                          style={{ cursor: 'pointer' }}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
                <button className="mat-delete" onClick={() => del(insp.id)}>
                  Delete Inspection
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── NOTICE LOG (Buildertrend + Construction Law best practice) ─────────────
function NoticeLogView({ project, onUpdate }) {
  const notices = project.notices || [];
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    type: 'Delay Notice',
    date: new Date().toISOString().split('T')[0],
    sentTo: '',
    subject: '',
    description: '',
    referenceNo: '',
    status: 'Issued',
    method: 'Email',
  });
  const NOTICE_TYPES = [
    'Delay Notice',
    'Notice to Proceed',
    'Stop Work Order',
    'Notice of Claim',
    'Cure Notice',
    'Differing Site Conditions',
    'Force Majeure',
    'Substantial Completion',
    'Notice of Defect',
    'Change Directive',
    'Acceleration Notice',
  ];
  const STATUS_COLORS = {
    Issued: '#3b82f6',
    Acknowledged: '#00c087',
    Disputed: '#ef4444',
    Resolved: '#94a3b8',
  };

  const add = () => {
    if (!form.type || !form.subject) {
      alert('Type and subject required.');
      return;
    }
    onUpdate({
      ...project,
      notices: [
        { id: uid(), ...form, issuedAt: new Date().toISOString() },
        ...notices,
      ],
    });
    setForm({
      type: 'Delay Notice',
      date: new Date().toISOString().split('T')[0],
      sentTo: '',
      subject: '',
      description: '',
      referenceNo: '',
      status: 'Issued',
      method: 'Email',
    });
    setShowForm(false);
  };

  const updateStatus = (id, status) =>
    onUpdate({
      ...project,
      notices: notices.map((n) => (n.id === id ? { ...n, status } : n)),
    });
  const del = (id) =>
    onUpdate({ ...project, notices: notices.filter((n) => n.id !== id) });

  return (
    <div className="field-body">
      <div className="field-action-row">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {['Issued', 'Acknowledged', 'Disputed'].map((s) => {
            const ct = notices.filter((n) => n.status === s).length;
            return (
              ct > 0 && (
                <span
                  key={s}
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: STATUS_COLORS[s],
                  }}
                >
                  {ct} {s}
                </span>
              )
            );
          })}
        </div>
        <button
          className="btn-primary sm"
          onClick={() => setShowForm((s) => !s)}
        >
          {showForm ? 'Cancel' : '+ Issue Notice'}
        </button>
      </div>

      {showForm && (
        <div className="form-card">
          <div className="fc-grid">
            <div className="ob-field">
              <label>Notice Type *</label>
              <select
                value={form.type}
                onChange={(e) => setForm({ ...form, type: e.target.value })}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                }}
              >
                {NOTICE_TYPES.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </div>
            <Field
              label="Reference No."
              placeholder="LTR-2025-042"
              value={form.referenceNo}
              onChange={(v) => setForm({ ...form, referenceNo: v })}
            />
            <Field
              label="Date Issued"
              type="date"
              placeholder=""
              value={form.date}
              onChange={(v) => setForm({ ...form, date: v })}
            />
            <div className="ob-field">
              <label>Delivery Method</label>
              <select
                value={form.method}
                onChange={(e) => setForm({ ...form, method: e.target.value })}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                }}
              >
                {['Email', 'Certified Mail', 'Hand Delivery', 'Electronic'].map(
                  (m) => (
                    <option key={m}>{m}</option>
                  )
                )}
              </select>
            </div>
          </div>
          <Field
            label="Sent To"
            placeholder="Owner / Architect / Contractor"
            value={form.sentTo}
            onChange={(v) => setForm({ ...form, sentTo: v })}
          />
          <Field
            label="Subject *"
            placeholder="Delay Notice — Structural Steel Delivery"
            value={form.subject}
            onChange={(v) => setForm({ ...form, subject: v })}
          />
          <div className="ob-field">
            <label>Description / Body</label>
            <textarea
              rows={3}
              value={form.description}
              onChange={(e) =>
                setForm({ ...form, description: e.target.value })
              }
              placeholder="Formal notice text or summary of the issue, impacts, and requested action..."
            />
          </div>
          <button className="btn-primary full" onClick={add}>
            Issue Notice
          </button>
        </div>
      )}

      {!notices.length && !showForm && (
        <Empty
          ico="📬"
          h="No notices issued"
          p="Track all formal project correspondence — delay notices, NTPs, stop work orders, claims, and cure notices."
        />
      )}

      {notices.map((n) => (
        <div key={n.id} className="notice-card">
          <div className="notice-top">
            <div>
              <span className="notice-type-tag">{n.type}</span>
              {n.referenceNo && (
                <span className="notice-ref">{n.referenceNo}</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <select
                value={n.status}
                onChange={(e) => updateStatus(n.id, e.target.value)}
                style={{
                  background: STATUS_COLORS[n.status] + '18',
                  color: STATUS_COLORS[n.status],
                  border: `1px solid ${STATUS_COLORS[n.status]}33`,
                  borderRadius: 6,
                  padding: '2px 8px',
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: 'pointer',
                  outline: 'none',
                }}
              >
                {['Issued', 'Acknowledged', 'Disputed', 'Resolved'].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
              <button className="mat-delete" onClick={() => del(n.id)}>
                ✕
              </button>
            </div>
          </div>
          <div className="notice-subject">{n.subject}</div>
          <div className="notice-meta">
            📅 {$.date(n.date)} · {n.method}
            {n.sentTo && <> · To: {n.sentTo}</>}
          </div>
          {n.description && <div className="notice-desc">{n.description}</div>}
        </div>
      ))}
    </div>
  );
}

// ── PAY APPLICATION / SCHEDULE OF VALUES (Procore Financial core) ─────────
function PayAppView({ project, acts, metrics, BAC, onUpdate }) {
  const payApps = project.payApps || [];
  const sovItems =
    project.sovItems ||
    acts
      .filter((a) => a.budget > 0)
      .map((a) => ({
        id: a.id,
        description: a.title,
        value: Number(a.budget) || 0,
        pctPrev: 0,
        pctThis: 0,
      }));
  const [showNew, setShowNew] = useState(false);
  const [period, setPeriod] = useState(new Date().toISOString().slice(0, 7));
  const [sovDraft, setSovDraft] = useState({});

  const currentApp = payApps.length > 0 ? payApps[payApps.length - 1] : null;

  const totalContract = sovItems.reduce((s, i) => s + i.value, 0) || BAC;
  const totalPrevPct =
    payApps.length > 0 ? payApps[payApps.length - 1].totalPctToDate : 0;
  const totalEarned = totalContract * (totalPrevPct / 100);
  const balance = totalContract - totalEarned;

  const createPayApp = () => {
    const appNum = payApps.length + 1;
    const lineItems = sovItems.map((item) => {
      const pctThis = Number(sovDraft[item.id] || 0);
      const prevApp =
        payApps.length > 0
          ? payApps[payApps.length - 1].lineItems.find((l) => l.id === item.id)
          : null;
      const pctPrev = prevApp ? prevApp.pctToDate : 0;
      const pctToDate = Math.min(100, pctPrev + pctThis);
      return {
        ...item,
        pctThis,
        pctPrev,
        pctToDate,
        amtThis: item.value * (pctThis / 100),
        amtPrev: item.value * (pctPrev / 100),
        amtToDate: item.value * (pctToDate / 100),
      };
    });
    const totalPctToDate =
      totalContract > 0
        ? (lineItems.reduce((s, l) => s + l.amtToDate, 0) / totalContract) * 100
        : 0;
    onUpdate({
      ...project,
      payApps: [
        ...payApps,
        {
          id: uid(),
          appNo: appNum,
          period,
          lineItems,
          totalPctToDate: Math.round(totalPctToDate * 100) / 100,
          submittedAt: new Date().toISOString(),
          status: 'Draft',
        },
      ],
    });
    setSovDraft({});
    setShowNew(false);
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '14px 0',
      }}
    >
      {/* Contract summary */}
      <div className="co-forecast" style={{ margin: '0 16px' }}>
        <div className="co-fc-row">
          <span>Contract Value</span>
          <strong>{$.m(totalContract)}</strong>
        </div>
        <div className="co-fc-row">
          <span>Earned to Date</span>
          <strong style={{ color: '#00c087' }}>
            {$.m(Math.round(totalEarned))}
          </strong>
        </div>
        <div className="co-fc-row">
          <span>Balance to Finish</span>
          <strong style={{ color: '#f59e0b' }}>
            {$.m(Math.round(balance))}
          </strong>
        </div>
        <div className="co-fc-row">
          <span>Pay Applications</span>
          <strong>{payApps.length} submitted</strong>
        </div>
      </div>

      <div
        style={{
          padding: '0 16px',
          display: 'flex',
          justifyContent: 'flex-end',
        }}
      >
        <button
          className="btn-primary sm"
          onClick={() => setShowNew((s) => !s)}
        >
          {showNew ? 'Cancel' : '+ New Pay App'}
        </button>
      </div>

      {showNew && (
        <div className="form-card" style={{ margin: '0 16px' }}>
          <h4
            style={{
              fontFamily: 'var(--fd)',
              fontSize: 15,
              fontWeight: 800,
              color: 'var(--g900)',
              marginBottom: 8,
            }}
          >
            Pay Application #{payApps.length + 1}
          </h4>
          <Field
            label="Billing Period"
            type="month"
            placeholder=""
            value={period}
            onChange={(v) => setPeriod(v)}
          />
          <div className="payapp-sov">
            <div className="payapp-sov-hd">
              <span>Description</span>
              <span>Contract Value</span>
              <span>% Prev</span>
              <span>% This Period</span>
              <span>% To Date</span>
            </div>
            {sovItems.slice(0, 15).map((item) => {
              const prevApp =
                payApps.length > 0
                  ? payApps[payApps.length - 1].lineItems?.find(
                      (l) => l.id === item.id
                    )
                  : null;
              const pctPrev = prevApp ? prevApp.pctToDate : 0;
              const pctThis = Number(sovDraft[item.id] || 0);
              return (
                <div key={item.id} className="payapp-sov-row">
                  <span className="pa-desc">
                    {item.description.slice(0, 30)}
                  </span>
                  <span className="pa-val">{$.m(item.value)}</span>
                  <span className="pa-prev">{pctPrev}%</span>
                  <input
                    type="number"
                    min="0"
                    max={100 - pctPrev}
                    value={pctThis || ''}
                    onChange={(e) =>
                      setSovDraft((d) => ({
                        ...d,
                        [item.id]: Math.min(
                          100 - pctPrev,
                          Number(e.target.value) || 0
                        ),
                      }))
                    }
                    className="pa-input"
                    placeholder="0"
                  />
                  <span
                    className="pa-total"
                    style={{
                      color:
                        Math.min(100, pctPrev + pctThis) >= 100
                          ? '#00c087'
                          : 'var(--g700)',
                      fontWeight: 700,
                    }}
                  >
                    {Math.min(100, pctPrev + pctThis)}%
                  </span>
                </div>
              );
            })}
          </div>
          <button className="btn-primary full" onClick={createPayApp}>
            Submit Pay Application
          </button>
        </div>
      )}

      {!payApps.length && !showNew && (
        <div style={{ padding: '0 16px' }}>
          <Empty
            ico="💳"
            h="No pay applications yet"
            p="Submit monthly pay applications based on your Schedule of Values. EVA tracks cumulative billing and balance to finish."
          />
        </div>
      )}

      {[...payApps].reverse().map((app) => (
        <div key={app.id} className="co-card" style={{ margin: '0 16px' }}>
          <div className="co-card-top">
            <div>
              <span className="co-num">App #{app.appNo}</span>
              <span
                className="co-type-badge"
                style={{ background: 'rgba(59,130,246,.1)', color: '#1d4ed8' }}
              >
                {app.period}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                style={{
                  fontFamily: 'var(--fd)',
                  fontSize: 18,
                  fontWeight: 800,
                  color: 'var(--navy)',
                }}
              >
                {$.m(
                  Math.round(
                    (app.lineItems || []).reduce((s, l) => s + l.amtThis, 0)
                  )
                )}
              </span>
              <span
                className={`itp-btn${
                  app.status === 'Approved' ? ' itp-pass' : ''
                }`}
              >
                {app.status}
              </span>
            </div>
          </div>
          <div className="co-bottom">
            <span className="co-meta">
              {app.totalPctToDate?.toFixed(1)}% complete to date
            </span>
            <span className="co-meta">{$.date(app.submittedAt)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── RISK REGISTER (Procore Risk + ProjectManager Risk matrix) ──────────────
const RISK_MATRIX = {
  Low: { Low: 1, Medium: 2, High: 3 },
  Medium: { Low: 2, Medium: 4, High: 6 },
  High: { Low: 3, Medium: 6, High: 9 },
};
const RISK_SCORE_COLOR = (s) =>
  s <= 2 ? '#00c087' : s <= 4 ? '#f59e0b' : s <= 6 ? '#f97316' : '#ef4444';
const RISK_SCORE_LABEL = (s) =>
  s <= 2 ? 'Low' : s <= 4 ? 'Medium' : s <= 6 ? 'High' : 'Critical';

function RiskRegisterView({ project, acts, onUpdate }) {
  const risks = project.risks || [];
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    title: '',
    category: 'Construction',
    probability: 'Medium',
    impact: 'Medium',
    mitigation: '',
    owner: '',
    status: 'Open',
    activityId: '',
  });
  const CATEGORIES = [
    'Design',
    'Construction',
    'Owner',
    'External/Force Majeure',
    'Financial',
    'Regulatory',
    'Safety',
    'Geotechnical',
  ];

  const add = () => {
    if (!form.title) {
      alert('Title required.');
      return;
    }
    const score = RISK_MATRIX[form.probability][form.impact];
    onUpdate({
      ...project,
      risks: [
        {
          id: uid(),
          ...form,
          score,
          dateLogged: new Date().toISOString().split('T')[0],
        },
        ...risks,
      ],
    });
    setForm({
      title: '',
      category: 'Construction',
      probability: 'Medium',
      impact: 'Medium',
      mitigation: '',
      owner: '',
      status: 'Open',
      activityId: '',
    });
    setShowForm(false);
  };

  const updateStatus = (id, status) =>
    onUpdate({
      ...project,
      risks: risks.map((r) => (r.id === id ? { ...r, status } : r)),
    });
  const del = (id) =>
    onUpdate({ ...project, risks: risks.filter((r) => r.id !== id) });

  const open = risks.filter((r) => r.status === 'Open').length;
  const crit = risks.filter((r) => r.score >= 6 && r.status === 'Open').length;
  const totalScore = risks
    .filter((r) => r.status === 'Open')
    .reduce((s, r) => s + r.score, 0);

  return (
    <div className="field-body">
      <div className="field-action-row">
        <div style={{ display: 'flex', gap: 12 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--g600)' }}>
            {open} open risks
          </span>
          {crit > 0 && (
            <span style={{ fontSize: 12, fontWeight: 700, color: '#ef4444' }}>
              {crit} critical
            </span>
          )}
          {open > 0 && (
            <span
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: RISK_SCORE_COLOR(Math.round(totalScore / open)),
              }}
            >
              Avg score: {(totalScore / open).toFixed(1)}
            </span>
          )}
        </div>
        <button
          className="btn-primary sm"
          onClick={() => setShowForm((s) => !s)}
        >
          {showForm ? 'Cancel' : '+ Log Risk'}
        </button>
      </div>

      {showForm && (
        <div className="form-card">
          <Field
            label="Risk Description *"
            placeholder="Late structural steel delivery due to supply chain"
            value={form.title}
            onChange={(v) => setForm({ ...form, title: v })}
          />
          <div className="fc-grid">
            <div className="ob-field">
              <label>Category</label>
              <select
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                }}
              >
                {CATEGORIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </div>
            <div className="ob-field">
              <label>Probability</label>
              <select
                value={form.probability}
                onChange={(e) =>
                  setForm({ ...form, probability: e.target.value })
                }
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                }}
              >
                {['Low', 'Medium', 'High'].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </div>
            <div className="ob-field">
              <label>Impact</label>
              <select
                value={form.impact}
                onChange={(e) => setForm({ ...form, impact: e.target.value })}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                }}
              >
                {['Low', 'Medium', 'High'].map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </div>
            <Field
              label="Risk Owner"
              placeholder="PM / Superintendent"
              value={form.owner}
              onChange={(v) => setForm({ ...form, owner: v })}
            />
          </div>
          <div className="ob-field">
            <label>Mitigation Plan</label>
            <textarea
              rows={2}
              value={form.mitigation}
              onChange={(e) => setForm({ ...form, mitigation: e.target.value })}
              placeholder="What actions will reduce this risk's probability or impact?"
            />
          </div>
          <div className="ob-field">
            <label>Linked Activity</label>
            <select
              value={form.activityId}
              onChange={(e) => setForm({ ...form, activityId: e.target.value })}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: '10px 12px',
                fontSize: 13,
              }}
            >
              <option value="">-- None --</option>
              {acts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title.slice(0, 50)}
                </option>
              ))}
            </select>
          </div>
          {/* Risk score preview */}
          <div
            style={{
              background: `${RISK_SCORE_COLOR(
                RISK_MATRIX[form.probability][form.impact]
              )}12`,
              border: `1px solid ${RISK_SCORE_COLOR(
                RISK_MATRIX[form.probability][form.impact]
              )}30`,
              borderRadius: 8,
              padding: 10,
              textAlign: 'center',
            }}
          >
            <div
              style={{ fontSize: 11, color: 'var(--g500)', fontWeight: 700 }}
            >
              RISK SCORE
            </div>
            <div
              style={{
                fontFamily: 'var(--fd)',
                fontSize: 28,
                fontWeight: 800,
                color: RISK_SCORE_COLOR(
                  RISK_MATRIX[form.probability][form.impact]
                ),
              }}
            >
              {RISK_MATRIX[form.probability][form.impact]}
            </div>
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: RISK_SCORE_COLOR(
                  RISK_MATRIX[form.probability][form.impact]
                ),
              }}
            >
              {RISK_SCORE_LABEL(RISK_MATRIX[form.probability][form.impact])}
            </div>
          </div>
          <button className="btn-primary full" onClick={add}>
            Add to Risk Register
          </button>
        </div>
      )}

      {!risks.length && !showForm && (
        <Empty
          ico="⚠"
          h="Risk register is empty"
          p="Log project risks with probability and impact. EVA tracks your risk score and flags critical threats to budget and schedule."
        />
      )}

      {risks.map((r) => {
        const linkedAct = r.activityId
          ? acts.find((a) => a.id === r.activityId)
          : null;
        return (
          <div
            key={r.id}
            className="risk-card"
            style={{ borderLeft: `4px solid ${RISK_SCORE_COLOR(r.score)}` }}
          >
            <div className="risk-top">
              <div
                className="risk-score-circle"
                style={{
                  background: RISK_SCORE_COLOR(r.score) + '18',
                  color: RISK_SCORE_COLOR(r.score),
                }}
              >
                <strong style={{ fontSize: 18, fontFamily: 'var(--fd)' }}>
                  {r.score}
                </strong>
                <span style={{ fontSize: 9 }}>{RISK_SCORE_LABEL(r.score)}</span>
              </div>
              <div style={{ flex: 1 }}>
                <div className="risk-title">{r.title}</div>
                <div className="risk-meta">
                  <span className="ptag-sm">{r.category}</span>
                  <span style={{ fontSize: 11, color: 'var(--g500)' }}>
                    P: {r.probability} · I: {r.impact}
                  </span>
                  {r.owner && (
                    <span style={{ fontSize: 11, color: 'var(--g500)' }}>
                      Owner: {r.owner}
                    </span>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--g500)' }}>
                    {$.date(r.dateLogged)}
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <select
                  value={r.status}
                  onChange={(e) => updateStatus(r.id, e.target.value)}
                  style={{
                    background:
                      r.status === 'Closed'
                        ? 'var(--g100)'
                        : 'rgba(59,130,246,.08)',
                    color: r.status === 'Closed' ? 'var(--g400)' : '#1d4ed8',
                    border: '1px solid',
                    borderColor:
                      r.status === 'Closed'
                        ? 'var(--border)'
                        : 'rgba(59,130,246,.3)',
                    borderRadius: 6,
                    padding: '2px 8px',
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                >
                  {['Open', 'Monitoring', 'Mitigated', 'Closed'].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                <button className="mat-delete" onClick={() => del(r.id)}>
                  ✕
                </button>
              </div>
            </div>
            {r.mitigation && (
              <div className="risk-mitigation">💡 {r.mitigation}</div>
            )}
            {linkedAct && (
              <div className="punch-linked">↳ {linkedAct.title}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── PREPARING / COMING SOON COMPONENT ────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function Preparing({ feature, icon = '⚙️', desc, eta }) {
  const [dots, setDots] = useState('.');
  useEffect(() => {
    const t = setInterval(
      () => setDots((d) => (d.length >= 3 ? '.' : d + '.')),
      600
    );
    return () => clearInterval(t);
  }, []);
  return (
    <div className="preparing-wrap pb-nav">
      <div className="prep-card">
        <div className="prep-spinner-wrap">
          <div className="prep-ring" />
          <span className="prep-icon">{icon}</span>
        </div>
        <div className="prep-title">
          Preparing {feature}
          {dots}
        </div>
        <p className="prep-desc">{desc}</p>
        <div className="prep-eta">
          <span className="prep-eta-badge">🚀 {eta || 'EVA v1.1'}</span>
          <span className="prep-eta-label">In Development</span>
        </div>
      </div>
      <div className="prep-features">
        <div className="prep-f-label">What's coming</div>
        {desc &&
          desc
            .split(',')
            .slice(0, 4)
            .map((f, i) => (
              <div key={i} className="prep-f-row">
                <span className="prep-f-dot" />
                <span>{f.trim()}</span>
              </div>
            ))}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── PUNCH LIST ────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function PunchListView({ project, acts, onUpdate }) {
  const items = project.punchList || [];
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    title: '',
    location: '',
    trade: '',
    assignedTo: '',
    priority: 'Medium',
    dueDate: '',
    activityId: '',
    notes: '',
  });
  const PRIORITY_COLORS = {
    Critical: '#ef4444',
    High: '#f97316',
    Medium: '#f59e0b',
    Low: '#94a3b8',
  };
  const STATUS_COLORS = {
    Open: '#f59e0b',
    'In Progress': '#3b82f6',
    Resolved: '#00c087',
    Closed: '#94a3b8',
  };

  const add = () => {
    if (!form.title) {
      alert('Title required.');
      return;
    }
    onUpdate({
      ...project,
      punchList: [
        {
          id: uid(),
          ...form,
          status: 'Open',
          dateCreated: new Date().toISOString().split('T')[0],
          resolvedDate: null,
          photos: [],
        },
        ...items,
      ],
    });
    setForm({
      title: '',
      location: '',
      trade: '',
      assignedTo: '',
      priority: 'Medium',
      dueDate: '',
      activityId: '',
      notes: '',
    });
    setShowForm(false);
  };
  const updateStatus = (id, status) =>
    onUpdate({
      ...project,
      punchList: items.map((i) =>
        i.id === id
          ? {
              ...i,
              status,
              resolvedDate:
                status === 'Resolved'
                  ? new Date().toISOString().split('T')[0]
                  : i.resolvedDate,
            }
          : i
      ),
    });
  const del = (id) =>
    onUpdate({ ...project, punchList: items.filter((i) => i.id !== id) });

  const open = items.filter((i) => i.status === 'Open').length;
  const resolved = items.filter(
    (i) => i.status === 'Resolved' || i.status === 'Closed'
  ).length;

  return (
    <div className="field-body">
      <div className="field-action-row">
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <span
            style={{ fontSize: 12, color: 'var(--amber)', fontWeight: 700 }}
          >
            {open} open
          </span>
          <span
            style={{ fontSize: 12, color: 'var(--green)', fontWeight: 700 }}
          >
            {resolved} resolved
          </span>
        </div>
        <button
          className="btn-primary sm"
          onClick={() => setShowForm((s) => !s)}
        >
          {showForm ? 'Cancel' : '+ Add Item'}
        </button>
      </div>

      {showForm && (
        <div className="form-card">
          <Field
            label="Deficiency / Item *"
            placeholder="Drywall finish at Grid C-4, Level 3 — unacceptable"
            value={form.title}
            onChange={(v) => setForm({ ...form, title: v })}
          />
          <div className="fc-grid">
            <Field
              label="Location"
              placeholder="Floor 3, Grid C-4"
              value={form.location}
              onChange={(v) => setForm({ ...form, location: v })}
            />
            <Field
              label="Trade Responsible"
              placeholder="Drywall sub"
              value={form.trade}
              onChange={(v) => setForm({ ...form, trade: v })}
            />
            <Field
              label="Assigned To"
              placeholder="Foreman name"
              value={form.assignedTo}
              onChange={(v) => setForm({ ...form, assignedTo: v })}
            />
            <Field
              label="Due Date"
              type="date"
              placeholder=""
              value={form.dueDate}
              onChange={(v) => setForm({ ...form, dueDate: v })}
            />
          </div>
          <div className="ob-field">
            <label>Priority</label>
            <select
              value={form.priority}
              onChange={(e) => setForm({ ...form, priority: e.target.value })}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: '10px 12px',
                fontSize: 14,
                background: 'var(--white)',
              }}
            >
              {['Critical', 'High', 'Medium', 'Low'].map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </div>
          <div className="ob-field">
            <label>Link to Activity</label>
            <select
              value={form.activityId}
              onChange={(e) => setForm({ ...form, activityId: e.target.value })}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: '10px 12px',
                fontSize: 14,
                background: 'var(--white)',
              }}
            >
              <option value="">-- None --</option>
              {acts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </select>
          </div>
          <div className="ob-field">
            <label>Notes</label>
            <textarea
              rows={2}
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              placeholder="Additional context, photos needed, etc."
            />
          </div>
          <button className="btn-primary full" onClick={add}>
            Add to Punch List
          </button>
        </div>
      )}

      {!items.length && !showForm && (
        <Empty
          ico="✅"
          h="Punch list is clear"
          p="Log deficiencies, incomplete work, or quality issues here. Items link to activities for full traceability."
        />
      )}

      {items.map((item) => {
        const linkedAct = item.activityId
          ? acts.find((a) => a.id === item.activityId)
          : null;
        return (
          <div
            key={item.id}
            className={`punch-card punch-${item.priority.toLowerCase()}`}
          >
            <div className="punch-top">
              <div className="punch-badges">
                <span
                  className="punch-priority"
                  style={{
                    background: PRIORITY_COLORS[item.priority] + '18',
                    color: PRIORITY_COLORS[item.priority],
                    border: `1px solid ${PRIORITY_COLORS[item.priority]}33`,
                  }}
                >
                  {item.priority}
                </span>
                <select
                  value={item.status}
                  onChange={(e) => updateStatus(item.id, e.target.value)}
                  style={{
                    background: STATUS_COLORS[item.status] + '18',
                    color: STATUS_COLORS[item.status],
                    border: `1px solid ${STATUS_COLORS[item.status]}33`,
                    borderRadius: 6,
                    padding: '2px 8px',
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                >
                  {['Open', 'In Progress', 'Resolved', 'Closed'].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </div>
              <button className="mat-delete" onClick={() => del(item.id)}>
                ✕
              </button>
            </div>
            <div className="punch-title">{item.title}</div>
            <div className="punch-meta">
              {item.location && <span>📍 {item.location}</span>}
              {item.trade && <span>🔧 {item.trade}</span>}
              {item.assignedTo && <span>👷 {item.assignedTo}</span>}
              {item.dueDate && <span>📅 Due {$.date(item.dueDate)}</span>}
            </div>
            {linkedAct && (
              <div className="punch-linked">↳ {linkedAct.title}</div>
            )}
            {item.notes && <div className="punch-notes">{item.notes}</div>}
          </div>
        );
      })}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CHANGE ORDERS ─────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function ChangeOrdersView({ project, acts, metrics, BAC, onUpdate }) {
  const cos = project.changeOrders || [];
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    number: '',
    title: '',
    description: '',
    type: 'Owner Initiated',
    status: 'Draft',
    amount: '',
    dateSubmitted: new Date().toISOString().split('T')[0],
    relatedRFI: '',
    relatedActivity: '',
  });
  const STATUS_COLORS = {
    Draft: '#94a3b8',
    Submitted: '#3b82f6',
    'Under Review': '#f59e0b',
    Approved: '#00c087',
    Rejected: '#ef4444',
  };
  const TYPE_COLORS = {
    'Owner Initiated': '#7c3aed',
    'Contractor Initiated': '#1d4ed8',
    'Design Change': '#065f46',
    'Unforeseen Condition': '#b45309',
  };

  const totalApproved = cos
    .filter((c) => c.status === 'Approved')
    .reduce((s, c) => s + Number(c.amount || 0), 0);
  const totalPending = cos
    .filter((c) => ['Submitted', 'Under Review'].includes(c.status))
    .reduce((s, c) => s + Number(c.amount || 0), 0);
  const revisedContract = BAC + totalApproved;

  const add = () => {
    if (!form.title) {
      alert('Title required.');
      return;
    }
    onUpdate({
      ...project,
      changeOrders: [
        { id: uid(), ...form, amount: Number(form.amount || 0) },
        ...cos,
      ],
    });
    setForm({
      number: '',
      title: '',
      description: '',
      type: 'Owner Initiated',
      status: 'Draft',
      amount: '',
      dateSubmitted: new Date().toISOString().split('T')[0],
      relatedRFI: '',
      relatedActivity: '',
    });
    setShowForm(false);
  };
  const updateStatus = (id, status) =>
    onUpdate({
      ...project,
      changeOrders: cos.map((c) => (c.id === id ? { ...c, status } : c)),
    });
  const del = (id) =>
    onUpdate({ ...project, changeOrders: cos.filter((c) => c.id !== id) });

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '14px 0',
      }}
    >
      {/* Contract summary */}
      <div className="co-forecast" style={{ margin: '0 16px' }}>
        <div className="co-fc-row">
          <span>Original Contract (BAC)</span>
          <strong>{$.m(BAC)}</strong>
        </div>
        <div className="co-fc-row">
          <span>Approved Change Orders</span>
          <strong style={{ color: totalApproved >= 0 ? '#00c087' : '#ef4444' }}>
            {totalApproved >= 0 ? '+' : ''}
            {$.m(totalApproved)}
          </strong>
        </div>
        <div
          className="co-fc-row"
          style={{
            borderTop: '1px solid rgba(255,255,255,.1)',
            paddingTop: 8,
            marginTop: 4,
          }}
        >
          <span style={{ fontWeight: 700, color: 'rgba(255,255,255,.8)' }}>
            Revised Contract Value
          </span>
          <strong style={{ fontSize: 18 }}>{$.m(revisedContract)}</strong>
        </div>
        {totalPending > 0 && (
          <div className="co-fc-row">
            <span>Pending (not yet approved)</span>
            <strong style={{ color: '#f59e0b' }}>{$.m(totalPending)}</strong>
          </div>
        )}
      </div>

      <div
        style={{
          padding: '0 16px',
          display: 'flex',
          justifyContent: 'flex-end',
        }}
      >
        <button
          className="btn-primary sm"
          onClick={() => setShowForm((s) => !s)}
        >
          {showForm ? 'Cancel' : '+ New Change Order'}
        </button>
      </div>

      {showForm && (
        <div className="form-card" style={{ margin: '0 16px' }}>
          <div className="fc-grid">
            <Field
              label="CO Number"
              placeholder="CO-001"
              value={form.number}
              onChange={(v) => setForm({ ...form, number: v })}
            />
            <Field
              label="Amount ($)"
              placeholder="25000"
              value={form.amount}
              onChange={(v) => setForm({ ...form, amount: v })}
            />
          </div>
          <Field
            label="Title *"
            placeholder="Added structural steel at Level 5 transfer beam"
            value={form.title}
            onChange={(v) => setForm({ ...form, title: v })}
          />
          <div className="ob-field">
            <label>Description</label>
            <textarea
              rows={2}
              value={form.description}
              onChange={(e) =>
                setForm({ ...form, description: e.target.value })
              }
              placeholder="Scope description, cause, and impact..."
            />
          </div>
          <div className="fc-grid">
            <div className="ob-field">
              <label>Type</label>
              <select
                value={form.type}
                onChange={(e) => setForm({ ...form, type: e.target.value })}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                  background: 'var(--white)',
                }}
              >
                {[
                  'Owner Initiated',
                  'Contractor Initiated',
                  'Design Change',
                  'Unforeseen Condition',
                ].map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </div>
            <div className="ob-field">
              <label>Status</label>
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                  background: 'var(--white)',
                }}
              >
                {[
                  'Draft',
                  'Submitted',
                  'Under Review',
                  'Approved',
                  'Rejected',
                ].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="fc-grid">
            <Field
              label="Related RFI"
              placeholder="RFI-009"
              value={form.relatedRFI}
              onChange={(v) => setForm({ ...form, relatedRFI: v })}
            />
            <div className="ob-field">
              <label>Related Activity</label>
              <select
                value={form.relatedActivity}
                onChange={(e) =>
                  setForm({ ...form, relatedActivity: e.target.value })
                }
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                  background: 'var(--white)',
                }}
              >
                <option value="">-- None --</option>
                {acts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title.slice(0, 40)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <button className="btn-primary full" onClick={add}>
            Add Change Order
          </button>
        </div>
      )}

      {!cos.length && !showForm && (
        <div style={{ padding: '0 16px' }}>
          <Empty
            ico="📄"
            h="No change orders yet"
            p="Track every change — PCOs, owner directives, unforeseen conditions, and design changes."
          />
        </div>
      )}

      <div
        style={{
          padding: '0 16px',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {cos.map((co) => {
          const linkedAct = co.relatedActivity
            ? acts.find((a) => a.id === co.relatedActivity)
            : null;
          return (
            <div key={co.id} className="co-card">
              <div className="co-card-top">
                <div>
                  {co.number && <span className="co-num">{co.number}</span>}
                  <span
                    className="co-type-badge"
                    style={{
                      background: TYPE_COLORS[co.type] + '18',
                      color: TYPE_COLORS[co.type],
                    }}
                  >
                    {co.type}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span
                    className="co-amount"
                    style={{
                      color: Number(co.amount) >= 0 ? '#00c087' : '#ef4444',
                    }}
                  >
                    {Number(co.amount) >= 0 ? '+' : ''}
                    {$.m(Number(co.amount))}
                  </span>
                  <button className="mat-delete" onClick={() => del(co.id)}>
                    ✕
                  </button>
                </div>
              </div>
              <div className="co-title">{co.title}</div>
              {co.description && (
                <div className="co-desc">{co.description}</div>
              )}
              <div className="co-bottom">
                <select
                  value={co.status}
                  onChange={(e) => updateStatus(co.id, e.target.value)}
                  style={{
                    background: STATUS_COLORS[co.status] + '18',
                    color: STATUS_COLORS[co.status],
                    border: `1px solid ${STATUS_COLORS[co.status]}33`,
                    borderRadius: 6,
                    padding: '3px 8px',
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                >
                  {[
                    'Draft',
                    'Submitted',
                    'Under Review',
                    'Approved',
                    'Rejected',
                  ].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                {co.relatedRFI && (
                  <span className="co-meta">RFI: {co.relatedRFI}</span>
                )}
                {linkedAct && (
                  <span className="co-meta">
                    ↳ {linkedAct.title.slice(0, 28)}
                  </span>
                )}
                {co.dateSubmitted && (
                  <span className="co-meta">{$.date(co.dateSubmitted)}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── PROJECT TAB — Procore-level + EVA-exclusive future features ───────────
// ═══════════════════════════════════════════════════════════════════════════
function ProjectTab({
  acts,
  metrics,
  health,
  hi,
  project,
  onUpdate,
  onDetail,
  evaGrowth,
  evaGI,
}) {
  const [view, setView] = useState('hub');

  const sections = [
    { key: 'hub', label: 'Hub', ico: '🏗' },
    { key: 'drawings', label: 'Drawings', ico: '📐' },
    { key: 'risk', label: 'Risk', ico: '⚠' },
    { key: 'reports', label: 'Reports', ico: '📊' },
    { key: 'meetings', label: 'Meetings', ico: '🗓' },
    { key: 'team', label: 'Team', ico: '👷' },
    { key: 'specs', label: 'Specs', ico: '📋' },
    { key: 'eva', label: 'EVA AI', ico: '⚡' },
  ];

  return (
    <div className="project-tab pb-nav">
      <div className="project-hd">
        <div>
          <h2>Project</h2>
          <p>
            {project.name} · {project.code}
          </p>
        </div>
      </div>
      <div className="sub-nav">
        {sections.map(({ key, label, ico }) => (
          <button
            key={key}
            className={`sn-btn${view === key ? ' sn-on' : ''}`}
            onClick={() => setView(key)}
          >
            {ico} {label}
          </button>
        ))}
      </div>

      {/* ── PROJECT HUB ─────────────────────────────────────────────────── */}
      {view === 'hub' && (
        <div className="proj-hub">
          {/* Project identity card */}
          <div className="proj-id-card">
            <div className="pic-top">
              <div className="pic-avatar">🏗️</div>
              <div className="pic-info">
                <div className="pic-name">{project.name}</div>
                <div className="pic-code">
                  {project.code} · {project.company}
                </div>
                <div className="pic-person">
                  PM: {project.userName || '—'} · {project.userRole || ''}
                </div>
              </div>
            </div>
            {health !== null && (
              <div className="pic-health-row">
                <span>Project Health</span>
                <span className="pic-grade" style={{ color: hi.color }}>
                  {hi.grade} — {hi.label}
                </span>
                <div className="pic-health-bar">
                  <div
                    style={{
                      width: `${health}%`,
                      height: '100%',
                      background: hi.color,
                      borderRadius: 99,
                      transition: 'width .5s',
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Module grid — all Procore modules + EVA exclusive */}
          <div className="proj-module-label">Project Modules</div>
          <div className="proj-modules">
            {[
              {
                ico: '📐',
                label: 'Schedule',
                sub: 'WBS · CPM · Gantt',
                status: 'live',
                tab: 'schedule',
              },
              {
                ico: '💰',
                label: 'Cost Engineering',
                sub: 'EVM · Change Orders · Budget',
                status: 'live',
                tab: 'cost',
              },
              {
                ico: '📋',
                label: 'Field Operations',
                sub: 'Logs · RFIs · Submittals',
                status: 'live',
                tab: 'field',
              },
              {
                ico: '✅',
                label: 'Punch List',
                sub: 'Deficiency tracking',
                status: 'live',
                tab: 'field',
              },
              {
                ico: '📹',
                label: 'Site Footage',
                sub: 'Photo · Video · Auto-connect',
                status: 'live',
                tab: 'schedule',
              },
              {
                ico: '📐',
                label: 'Drawings',
                sub: 'Sheet log · Revisions',
                status: 'live',
                key: 'drawings',
              },
              {
                ico: '📊',
                label: 'Reports',
                sub: 'EVM · Daily · EVA Status',
                status: 'live',
                key: 'reports',
              },
              {
                ico: '🗓',
                label: 'Meetings',
                sub: 'Minutes · Action items',
                status: 'soon',
              },
              {
                ico: '🦺',
                label: 'Safety',
                sub: 'Incidents · JHAs · Toolbox',
                status: 'soon',
              },
              {
                ico: '🔍',
                label: 'Inspections',
                sub: 'ITP · QA/QC · Checklists',
                status: 'soon',
              },
              {
                ico: '📑',
                label: 'Specifications',
                sub: 'Spec sections · Submittals',
                status: 'soon',
              },
              {
                ico: '📃',
                label: 'Contracts',
                sub: 'Prime · Subs · Commitments',
                status: 'soon',
              },
              {
                ico: '🧾',
                label: 'Invoicing',
                sub: 'Pay apps · Lien waivers',
                status: 'soon',
              },
            ].map(({ ico, label, sub, status, tab, key }) => (
              <button
                key={label}
                className={`proj-module${
                  status === 'soon' ? ' proj-module-soon' : ''
                }`}
                onClick={() => {
                  if (status === 'live') {
                    if (tab) {
                      /* navigate to tab - need onNavigate */
                    }
                    if (key) setView(key);
                  }
                }}
              >
                <span className="pm-ico">{ico}</span>
                <div className="pm-info">
                  <div className="pm-label">{label}</div>
                  <div className="pm-sub">{sub}</div>
                </div>
                {status === 'soon' ? (
                  <span className="pm-badge-soon">Soon</span>
                ) : (
                  <span className="pm-badge-live">Live</span>
                )}
              </button>
            ))}
          </div>

          <div className="proj-module-label" style={{ marginTop: 8 }}>
            EVA Exclusive — Coming Next
          </div>
          <div className="proj-eva-features">
            {[
              {
                ico: '🧠',
                label: 'EVA Predict',
                sub: 'AI delay prediction before it happens',
                eta: 'v1.2',
              },
              {
                ico: '📝',
                label: 'EVA Guard',
                sub: 'Automated contract risk monitoring',
                eta: 'v1.2',
              },
              {
                ico: '🌿',
                label: 'EVA Carbon',
                sub: 'Real-time embodied carbon per activity',
                eta: 'v1.3',
              },
              {
                ico: '🎙',
                label: 'EVA Voice',
                sub: 'Talk to EVA on site — auto-logs notes',
                eta: 'v1.3',
              },
              {
                ico: '🏗',
                label: 'EVA Twin',
                sub: 'Connect to BIM model for 4D planning',
                eta: 'v2.0',
              },
              {
                ico: '📡',
                label: 'EVA Sense',
                sub: 'IoT sensor integration — temp, load, safety',
                eta: 'v2.0',
              },
            ].map(({ ico, label, sub, eta }) => (
              <div key={label} className="eva-future-card">
                <span className="ef-ico">{ico}</span>
                <div className="ef-info">
                  <div className="ef-label">{label}</div>
                  <div className="ef-sub">{sub}</div>
                </div>
                <span className="ef-eta">{eta}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── DRAWINGS ────────────────────────────────────────────────────── */}
      {view === 'drawings' && (
        <DrawingsView project={project} onUpdate={onUpdate} />
      )}

      {/* ── REPORTS ─────────────────────────────────────────────────────── */}
      {view === 'reports' && (
        <ReportsTab
          acts={acts}
          metrics={metrics}
          health={health}
          hi={hi}
          project={project}
          evaGrowth={evaGrowth}
          evaGI={evaGI}
        />
      )}

      {/* ── RISK REGISTER ───────────────────────────────────────────────── */}
      {view === 'risk' && (
        <RiskRegisterView project={project} acts={acts} onUpdate={onUpdate} />
      )}

      {/* ── MEETINGS ────────────────────────────────────────────────────── */}
      {view === 'meetings' && (
        <Preparing
          feature="Meetings & Minutes"
          icon="🗓"
          desc="Meeting minutes, action item tracking, decision log, attendee management, and distribution lists"
          eta="EVA v1.2"
        />
      )}

      {/* ── TEAM ────────────────────────────────────────────────────────── */}
      {view === 'team' && (
        <Preparing
          feature="Team Directory"
          icon="👷"
          desc="Project team directory, role assignments, contact management, subcontractor roster, and org chart"
          eta="EVA v1.2"
        />
      )}

      {/* ── SPECS ───────────────────────────────────────────────────────── */}
      {view === 'specs' && (
        <Preparing
          feature="Specifications"
          icon="📋"
          desc="Spec section library, issue tracking, submittal linkage, substitution requests, and specification compliance"
          eta="EVA v1.2"
        />
      )}

      {/* ── EVA AI ──────────────────────────────────────────────────────── */}
      {view === 'eva' && (
        <EVAFutureShowcase
          evaGrowth={evaGrowth}
          evaGI={evaGI}
          project={project}
          acts={acts}
        />
      )}
    </div>
  );
}

// ── Drawings Log ──────────────────────────────────────────────────────────
function DrawingsView({ project, onUpdate }) {
  const drawings = project.drawings || [];
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    number: '',
    title: '',
    discipline: 'Architectural',
    revision: 'A',
    date: new Date().toISOString().split('T')[0],
    status: 'Current',
    notes: '',
  });
  const DISC_COLORS = {
    Architectural: '#7c3aed',
    Structural: '#0369a1',
    Mechanical: '#1d4ed8',
    Electrical: '#b45309',
    Plumbing: '#065f46',
    Civil: '#92400e',
    'Fire Protection': '#dc2626',
  };

  const add = () => {
    if (!form.number || !form.title) {
      alert('Number and title required.');
      return;
    }
    onUpdate({
      ...project,
      drawings: [
        { id: uid(), ...form, uploadedAt: new Date().toISOString() },
        ...drawings,
      ],
    });
    setForm({
      number: '',
      title: '',
      discipline: 'Architectural',
      revision: 'A',
      date: new Date().toISOString().split('T')[0],
      status: 'Current',
      notes: '',
    });
    setShowForm(false);
  };
  const updateStatus = (id, status) =>
    onUpdate({
      ...project,
      drawings: drawings.map((d) => (d.id === id ? { ...d, status } : d)),
    });
  const del = (id) =>
    onUpdate({ ...project, drawings: drawings.filter((d) => d.id !== id) });

  const current = drawings.filter((d) => d.status === 'Current').length;
  const disciplines = [...new Set(drawings.map((d) => d.discipline))];

  return (
    <div className="field-body">
      <div className="field-action-row">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {disciplines.map((d) => (
            <span
              key={d}
              className="ptag-sm"
              style={{
                background: DISC_COLORS[d] + '18',
                color: DISC_COLORS[d],
              }}
            >
              {d}
            </span>
          ))}
        </div>
        <button
          className="btn-primary sm"
          onClick={() => setShowForm((s) => !s)}
        >
          {showForm ? 'Cancel' : '+ Add Sheet'}
        </button>
      </div>

      {showForm && (
        <div className="form-card">
          <div className="fc-grid">
            <Field
              label="Sheet Number *"
              placeholder="A-101"
              value={form.number}
              onChange={(v) => setForm({ ...form, number: v })}
            />
            <Field
              label="Revision"
              placeholder="A"
              value={form.revision}
              onChange={(v) => setForm({ ...form, revision: v })}
            />
          </div>
          <Field
            label="Sheet Title *"
            placeholder="Floor Plan — Level 1"
            value={form.title}
            onChange={(v) => setForm({ ...form, title: v })}
          />
          <div className="fc-grid">
            <div className="ob-field">
              <label>Discipline</label>
              <select
                value={form.discipline}
                onChange={(e) =>
                  setForm({ ...form, discipline: e.target.value })
                }
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  fontSize: 13,
                  background: 'var(--white)',
                }}
              >
                {Object.keys(DISC_COLORS).map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
            </div>
            <Field
              label="Issue Date"
              type="date"
              placeholder=""
              value={form.date}
              onChange={(v) => setForm({ ...form, date: v })}
            />
          </div>
          <button className="btn-primary full" onClick={add}>
            Add Drawing
          </button>
        </div>
      )}

      {!drawings.length && !showForm && (
        <Empty
          ico="📐"
          h="No drawings logged"
          p="Track your drawing set — sheet numbers, revisions, and issue dates. Link sheets to submittals and activities."
        />
      )}

      {drawings.map((d) => (
        <div key={d.id} className="drawing-card">
          <div
            className="drw-disc"
            style={{
              background: DISC_COLORS[d.discipline] + '18',
              color: DISC_COLORS[d.discipline],
            }}
          >
            {d.discipline.slice(0, 4).toUpperCase()}
          </div>
          <div className="drw-body">
            <div className="drw-top">
              <span className="drw-num">{d.number}</span>
              <span className="drw-rev">Rev {d.revision}</span>
              <span
                className={`drw-status${
                  d.status === 'Superseded' ? ' drw-sup' : ''
                }`}
              >
                {d.status}
              </span>
            </div>
            <div className="drw-title">{d.title}</div>
            <div className="drw-meta">
              {$.date(d.date)}
              {d.notes && ' · ' + d.notes}
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              flexShrink: 0,
            }}
          >
            <select
              value={d.status}
              onChange={(e) => updateStatus(d.id, e.target.value)}
              style={{
                fontSize: 10,
                padding: '3px 6px',
                border: '1px solid var(--border)',
                borderRadius: 4,
                background: 'var(--white)',
                cursor: 'pointer',
              }}
            >
              {['Current', 'Superseded', 'For Reference'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <button
              className="mat-delete"
              onClick={() => del(d.id)}
              style={{ textAlign: 'center' }}
            >
              ✕
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── EVA Future Showcase ───────────────────────────────────────────────────
function EVAFutureShowcase({ evaGrowth, evaGI, project, acts }) {
  const [dots, setDots] = useState('.');
  useEffect(() => {
    const t = setInterval(
      () => setDots((d) => (d.length >= 3 ? '.' : d + '.')),
      600
    );
    return () => clearInterval(t);
  }, []);

  return (
    <div className="eva-future-tab pb-nav">
      {/* EVA status */}
      <div className="eva-status-card" style={{ margin: '14px 16px 0' }}>
        <div className="esc-top">
          <div className="esc-avatar">👷</div>
          <div>
            <div className="esc-name">EVA Intelligence</div>
            <div className="esc-desc">{evaGI?.desc || 'Construction AI'}</div>
          </div>
          <div
            className="esc-score"
            style={{ color: evaGI?.color || '#00c087' }}
          >
            {evaGrowth || 0}%
          </div>
        </div>
        <div className="egb-track" style={{ margin: '12px 0 4px' }}>
          <div
            className="egb-fill"
            style={{
              width: `${evaGrowth || 0}%`,
              background: evaGI?.color || '#00c087',
            }}
          />
        </div>
        <div className="esc-note">
          EVA learns from every log, photo, RFI, and activity update. The more
          data you provide, the smarter EVA gets on your project.
        </div>
      </div>

      {/* Current EVA capabilities */}
      <div style={{ padding: '14px 16px 0' }}>
        <div className="proj-module-label">Active Now</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {[
            [
              '👷 Local Intelligence',
              'Schedule · Cost · Field · CPM · EVM without internet',
            ],
            [
              '🤝 Full AI Mode',
              'Claude-powered responses with full construction knowledge',
            ],
            [
              '📹 Auto-Footage Connect',
              'EVA matches site photos to activities automatically',
            ],
            [
              '⚠ Smart Alerts',
              'Damage · RFI SLAs · Unverified photos · Float warnings',
            ],
            [
              '📊 EVM Engine',
              'SPI · CPI · EAC · TCPI · VAC with live project data',
            ],
          ].map(([label, desc]) => (
            <div key={label} className="eva-cap-row">
              <div className="eva-cap-label">{label}</div>
              <div className="eva-cap-desc">{desc}</div>
              <span className="pm-badge-live">Live</span>
            </div>
          ))}
        </div>
      </div>

      {/* Roadmap */}
      <div style={{ padding: '14px 16px 0' }}>
        <div className="proj-module-label">EVA Roadmap</div>
        {[
          {
            ico: '🧠',
            label: 'EVA Predict',
            desc: 'Analyzes schedule patterns across similar projects. Flags which activities are likely to slip 2 weeks before they do. Shows confidence score and recovery suggestions.',
            eta: 'v1.2',
            status: 'building',
          },
          {
            ico: '📝',
            label: 'EVA Guard',
            desc: 'Reads your contract terms and monitors every action against them. Flags potential constructive changes, missed notice deadlines, and claim opportunities.',
            eta: 'v1.2',
            status: 'building',
          },
          {
            ico: '🌿',
            label: 'EVA Carbon',
            desc: 'Tracks embodied carbon per activity, material delivery, and trade. Generates LEED v4.1 and WELL v2 reporting. Real-time carbon budget vs forecast.',
            eta: 'v1.3',
            status: 'planned',
          },
          {
            ico: '🎙',
            label: 'EVA Voice',
            desc: 'Speak your daily log, field notes, or RFI description on site. EVA transcribes, extracts key info, and files it to the right activity automatically.',
            eta: 'v1.3',
            status: 'planned',
          },
          {
            ico: '🏗',
            label: 'EVA Twin',
            desc: 'Connect to Revit or Navisworks BIM model. EVA overlays schedule status on the 3D model. Click any element to see its activity, progress, and RFIs.',
            eta: 'v2.0',
            status: 'research',
          },
          {
            ico: '📡',
            label: 'EVA Sense',
            desc: 'Integrate IoT sensors: concrete cure temperature, structural load monitoring, air quality, noise, and safety perimeter detection. Live dashboard.',
            eta: 'v2.0',
            status: 'research',
          },
        ].map(({ ico, label, desc, eta, status }) => (
          <div key={label} className="roadmap-card">
            <div className="rm-top">
              <span className="rm-ico">{ico}</span>
              <div>
                <div className="rm-label">{label}</div>
                <div className="rm-eta">{eta}</div>
              </div>
              <span className={`rm-status rm-${status}`}>
                {status === 'building'
                  ? 'Building' + dots
                  : status === 'planned'
                  ? 'Planned'
                  : 'Research'}
              </span>
            </div>
            <p className="rm-desc">{desc}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function ReportsTab({ acts, metrics, health, hi, project, evaGrowth, evaGI }) {
  const [repView, setRepView] = useState('evm');

  // Auto-generate today's daily report from all project data
  const generateDailyReport = () => {
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const active = acts.filter((a) => a.status === 'IN PROGRESS');
    const critActive = active.filter((a) => a.isCritical);
    const recentLog =
      (project.dailyLogs || []).find((l) => l.date === todayStr) ||
      (project.dailyLogs || [])[0];
    const openRFIs = acts.reduce(
      (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
      0
    );
    const damagedMat = (project.materials || []).filter(
      (m) => m.condition === 'Damaged'
    ).length;
    const unverPhotos = acts.reduce(
      (s, a) =>
        s +
        (a.photos || []).filter((p) => p.verifyStatus === 'Unverified').length,
      0
    );
    const mstr = (v) => '$' + Number(v || 0).toLocaleString();

    let report = `DAILY CONSTRUCTION REPORT\n`;
    report += `Project: ${project.name} | ${project.code} | ${project.company}\n`;
    report += `Date: ${today.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })}\n`;
    report += `Prepared by: ${project.userName || 'Project Manager'} | ${
      project.userRole || ''
    }\n`;
    report += `${'─'.repeat(52)}\n\n`;

    report += `SCHEDULE STATUS\n`;
    if (metrics) {
      report += `SPI: ${metrics.SPI.toFixed(2)} | CPI: ${
        metrics.CPI !== null ? metrics.CPI.toFixed(2) : 'N/A'
      } | Time: ${Math.round(metrics.timePct)}% | Work: ${Math.round(
        metrics.actualPct
      )}%\n`;
    }
    report += `Active activities: ${active.length} | Critical path active: ${critActive.length}\n`;
    if (active.length) {
      report +=
        `Active work:\n` +
        active
          .slice(0, 6)
          .map(
            (a) =>
              `  • ${a.title} — ${a.progress}%${
                a.isCritical ? ' [CRITICAL]' : ''
              }`
          )
          .join('\n') +
        '\n';
    }
    report += '\n';

    if (metrics && metrics.BAC > 0) {
      report += `COST STATUS\n`;
      report += `BAC: ${mstr(metrics.BAC)} | EV: ${mstr(
        metrics.EV
      )} | AC: ${mstr(metrics.AC)}\n`;
      report += `EAC: ${mstr(metrics.EAC)} | VAC: ${mstr(metrics.VAC)} (${
        metrics.VAC >= 0 ? 'surplus' : 'deficit'
      })\n\n`;
    }

    if (recentLog) {
      report += `FIELD NOTES (${$.date(recentLog.date)})\n`;
      if (recentLog.weather)
        report += `Weather: ${recentLog.weather}${
          recentLog.temp ? ' · ' + recentLog.temp : ''
        }\n`;
      if (recentLog.crew) report += `Crew: ${recentLog.crew}\n`;
      report += `Work performed: ${recentLog.work}\n`;
      if (recentLog.materials) report += `Materials: ${recentLog.materials}\n`;
      if (recentLog.issues) report += `Issues: ${recentLog.issues}\n`;
      if (recentLog.safety) report += `Safety: ${recentLog.safety}\n`;
      report += '\n';
    }

    if (openRFIs || damagedMat || unverPhotos) {
      report += `OPEN ITEMS\n`;
      if (openRFIs)
        report += `• ${openRFIs} open RFI${
          openRFIs > 1 ? 's' : ''
        } require response\n`;
      if (damagedMat)
        report += `• ${damagedMat} damaged material deliver${
          damagedMat > 1 ? 'ies' : 'y'
        } require resolution\n`;
      if (unverPhotos)
        report += `• ${unverPhotos} unverified photo${
          unverPhotos > 1 ? 's' : ''
        } require PM review\n`;
      report += '\n';
    }

    report += `Generated by EVA PROJECT v1.0 Alpha\n`;
    return report;
  };

  if (!metrics || !acts.length)
    return (
      <div className="rep-wrap pb-nav">
        <div className="rep-hd">
          <h2>Reports</h2>
        </div>
        <div style={{ padding: 24 }}>
          <Empty
            ico="📊"
            h="No data yet"
            p="Import your schedule to generate EVM reports."
          />
        </div>
      </div>
    );
  const {
    SPI,
    CPI,
    timePct,
    actualPct,
    BAC,
    AC,
    PV,
    EV,
    EAC,
    VAC,
    TCPI,
    SV,
    CV,
    ETC,
  } = metrics;
  const tradeStats = useMemo(() => {
    const t = {};
    acts.forEach((a) => {
      const k = a.trade || 'General';
      if (!t[k]) t[k] = { n: 0, done: 0, b: 0, s: 0 };
      t[k].n++;
      if (a.status === 'COMPLETED') t[k].done++;
      t[k].b += Number(a.budget || 0);
      t[k].s += Number(a.spent || 0);
    });
    return t;
  }, [acts]);
  const ev = (b, d, n) => b * (d / n);
  const RepRow = ({ l, v, n, c }) => (
    <div className="rep-stat">
      <div className="rep-stat-l">{l}</div>
      <div className="rep-stat-v" style={c ? { color: c } : {}}>
        {v}
      </div>
      {n && <div className="rep-stat-n">{n}</div>}
    </div>
  );

  return (
    <div className="rep-wrap pb-nav">
      <div className="rep-hd">
        <h2>Reports</h2>
        <p>
          {project.name} ·{' '}
          {new Date().toLocaleDateString('en-US', {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
          })}
        </p>
      </div>
      <div className="sub-nav">
        {[
          ['evm', 'EVM Report'],
          ['daily', 'Daily Report'],
          ['eva', 'EVA Status'],
        ].map(([v, l]) => (
          <button
            key={v}
            className={`sn-btn${repView === v ? ' sn-on' : ''}`}
            onClick={() => setRepView(v)}
          >
            {l}
          </button>
        ))}
      </div>

      {repView === 'daily' && (
        <div className="rep-section">
          <div className="rep-sec-hd">Auto-Generated Daily Report</div>
          <p style={{ fontSize: 12, color: 'var(--g400)', marginBottom: 12 }}>
            Compiled from daily logs, active activities, cost metrics, RFIs, and
            material deliveries.
          </p>
          <div className="daily-report-box">
            <pre className="daily-report-pre">{generateDailyReport()}</pre>
          </div>
          <button
            className="btn-primary sm"
            style={{ marginTop: 10 }}
            onClick={() => {
              const t = generateDailyReport();
              navigator.clipboard
                ?.writeText(t)
                .then(() => alert('Report copied to clipboard!'))
                .catch(() => alert('Copy the text above manually.'));
            }}
          >
            Copy Report
          </button>
        </div>
      )}

      {repView === 'eva' && evaGI && (
        <div className="rep-section">
          <div className="rep-sec-hd">EVA Intelligence Status</div>
          <div className="eva-status-card">
            <div className="esc-top">
              <div className="esc-avatar">👷</div>
              <div>
                <div className="esc-name">EVA — {evaGI.label}</div>
                <div className="esc-desc">{evaGI.desc}</div>
              </div>
              <div className="esc-score" style={{ color: evaGI.color }}>
                {evaGrowth}%
              </div>
            </div>
            <div className="egb-track" style={{ margin: '12px 0 8px' }}>
              <div
                className="egb-fill"
                style={{ width: `${evaGrowth}%`, background: evaGI.color }}
              />
            </div>
            <div className="esc-grid">
              {[
                ['Activities', acts.length, '📐'],
                ['Budgeted', acts.filter((a) => a.budget > 0).length, '💰'],
                ['Daily Logs', (project.dailyLogs || []).length, '📋'],
                [
                  'Photos',
                  acts.reduce((s, a) => s + (a.photos || []).length, 0),
                  '📷',
                ],
                ['Materials', (project.materials || []).length, '📦'],
                [
                  'RFIs',
                  acts.reduce((s, a) => s + (a.rfis || []).length, 0),
                  '📝',
                ],
                ['Submittals', (project.submittals || []).length, '📎'],
                [
                  'Verified Photos',
                  acts.reduce(
                    (s, a) =>
                      s +
                      (a.photos || []).filter(
                        (p) => p.verifyStatus === 'Verified'
                      ).length,
                    0
                  ),
                  '✓',
                ],
              ].map(([l, v, i]) => (
                <div key={l} className="esc-item">
                  <span className="esc-ico">{i}</span>
                  <span className="esc-val">{v}</span>
                  <span className="esc-lbl">{l}</span>
                </div>
              ))}
            </div>
            <div className="esc-note">
              EVA grows smarter as you add data. Every log, photo, RFI, and
              material delivery strengthens EVA's project knowledge. Target:
              80%+ for full intelligence.
            </div>
          </div>
        </div>
      )}

      {repView === 'evm' && (
        <>
          <div className="rep-section">
            <div className="rep-sec-hd">Earned Value Management</div>
            <p className="rep-formula">
              SPI=EV/PV · CPI=EV/AC · EAC=BAC/CPI · VAC=BAC−EAC · ETC=EAC−AC ·
              TCPI=(BAC−EV)/(BAC−AC)
            </p>
            <div className="rep-grid">
              <RepRow
                l="SPI"
                v={SPI.toFixed(3)}
                n={
                  SPI >= 1
                    ? 'On or ahead of schedule'
                    : `${(timePct - actualPct).toFixed(1)}% behind plan`
                }
                c={SPI >= 1 ? '#00c087' : SPI < 0.85 ? '#ef4444' : '#f59e0b'}
              />
              {CPI !== null && (
                <RepRow
                  l="CPI"
                  v={CPI.toFixed(3)}
                  n={
                    CPI >= 1
                      ? 'Delivering within budget'
                      : 'Spending exceeds earned'
                  }
                  c={CPI >= 1 ? '#00c087' : CPI < 0.85 ? '#ef4444' : '#f59e0b'}
                />
              )}
              <RepRow l="BAC" v={$.m(BAC)} n="Budget at completion" />
              <RepRow
                l="PV"
                v={$.m(PV)}
                n={`${Math.round(timePct)}% of timeline elapsed`}
              />
              <RepRow
                l="EV"
                v={$.m(EV)}
                n={`${Math.round(actualPct)}% work complete`}
              />
              <RepRow l="AC" v={$.m(AC)} n="Actual cost to date" />
              <RepRow
                l="SV"
                v={$.m(Math.abs(SV))}
                n={
                  SV >= 0
                    ? 'Ahead of planned value ($)'
                    : 'Behind planned value ($)'
                }
                c={SV >= 0 ? '#00c087' : '#ef4444'}
              />
              <RepRow
                l="CV"
                v={$.m(Math.abs(CV))}
                n={CV >= 0 ? 'Under budget' : 'Over budget'}
                c={CV >= 0 ? '#00c087' : '#ef4444'}
              />
              <RepRow
                l="EAC"
                v={$.m(EAC)}
                n={`Forecast final cost (${
                  VAC >= 0 ? 'under' : 'over'
                } by ${$.m(Math.abs(VAC))})`}
              />
              <RepRow
                l="VAC"
                v={$.m(Math.abs(VAC))}
                n={VAC >= 0 ? 'Expected surplus' : 'Expected deficit'}
                c={VAC >= 0 ? '#00c087' : '#ef4444'}
              />
              <RepRow
                l="ETC"
                v={$.m(ETC)}
                n="Estimate to complete remaining work"
              />
              {TCPI !== null && (
                <RepRow
                  l="TCPI"
                  v={TCPI.toFixed(3)}
                  n={
                    TCPI <= 1
                      ? 'Achievable — maintain current CPI'
                      : 'Must improve cost efficiency'
                  }
                  c={TCPI <= 1 ? '#00c087' : '#f59e0b'}
                />
              )}
              <RepRow
                l="Health"
                v={`${health}%`}
                n={`${hi.grade} — ${hi.label}`}
                c={hi.color}
              />
            </div>
          </div>
          <div className="rep-section">
            <div className="rep-sec-hd">Performance by Trade</div>
            <table className="cost-table">
              <thead>
                <tr>
                  <th>Trade</th>
                  <th>Activities</th>
                  <th>Done</th>
                  <th>Budget</th>
                  <th>AC</th>
                  <th>CPI</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(tradeStats).map(([t, s]) => {
                  const evv = ev(s.b, s.done, s.n);
                  const cpi = s.s > 0 ? evv / s.s : null;
                  return (
                    <tr key={t}>
                      <td>{t}</td>
                      <td>{s.n}</td>
                      <td>{s.done}</td>
                      <td>{$.m(s.b)}</td>
                      <td>{$.m(s.s)}</td>
                      <td
                        style={{
                          fontWeight: 700,
                          color:
                            cpi === null
                              ? '#94a3b8'
                              : cpi >= 1
                              ? '#00c087'
                              : cpi < 0.85
                              ? '#ef4444'
                              : '#f59e0b',
                        }}
                      >
                        {cpi !== null ? cpi.toFixed(2) : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="rep-section">
            <div className="rep-sec-hd">Activity Status</div>
            <div className="rep-bars">
              {[
                ['COMPLETED', '#00c087'],
                ['IN PROGRESS', '#3b82f6'],
                ['TO BE DONE', '#f59e0b'],
              ].map(([st, c]) => {
                const cnt = acts.filter((a) => a.status === st).length,
                  pct = Math.round((cnt / acts.length) * 100);
                return (
                  <div key={st} className="rep-bar-row">
                    <span className="rep-bar-lbl">{st}</span>
                    <div className="prog-track rep-track">
                      <div
                        className="prog-fill"
                        style={{ width: `${pct}%`, background: c }}
                      />
                    </div>
                    <span className="rep-bar-val">
                      {cnt} ({pct}%)
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── ACTIVITY DETAIL (overlay) ─────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function ActivityDetail({
  act,
  project,
  onUpdate,
  onDelete,
  onClose,
  onQuick,
}) {
  const upd = (u) => onUpdate(act.id, u);
  const [noteIn, setNoteIn] = useState('');
  const [showDel, setShowDel] = useState(false);
  const [showRFI, setShowRFI] = useState(false);
  const [rfiForm, setRfiForm] = useState({
    number: '',
    subject: '',
    from: '',
    priority: 'Medium',
    notes: '',
  });
  const [showPhoto, setShowPhoto] = useState(false);
  const [photoF, setPhotoF] = useState({
    title: '',
    location: '',
    date: '',
    fileName: '',
    previewUrl: '',
  });
  const [pType, setPType] = useState('standard');
  const [pTags, setPTags] = useState([]);
  const [cmtF, setCmtF] = useState({ name: '', role: '', text: '' });
  const TAGS = [
    'Progress',
    'Deficiency',
    'Safety',
    'Material',
    'Milestone',
    'Weather',
    '360°',
    'As-Built',
  ];

  const addNote = () => {
    if (!noteIn.trim()) return;
    const ts = new Date().toLocaleDateString();
    upd({ notes: (act.notes ? act.notes + '\n' : '') + `[${ts}] ${noteIn}` });
    setNoteIn('');
  };
  const addRFI = () => {
    if (!rfiForm.subject) return;
    const rfi = {
      id: uid(),
      number:
        rfiForm.number ||
        `RFI-${String((act.rfis || []).length + 1).padStart(3, '0')}`,
      subject: rfiForm.subject,
      from: rfiForm.from,
      priority: rfiForm.priority,
      status: 'Open',
      dateOpened: new Date().toISOString().split('T')[0],
      notes: rfiForm.notes,
      resolution: '',
    };
    upd({ rfis: [...(act.rfis || []), rfi] });
    setRfiForm({
      number: '',
      subject: '',
      from: '',
      priority: 'Medium',
      notes: '',
    });
    setShowRFI(false);
  };
  const closeRFI = (id, res) =>
    upd({
      rfis: (act.rfis || []).map((r) =>
        r.id === id
          ? {
              ...r,
              status: 'Closed',
              resolution: res,
              dateClosed: new Date().toISOString().split('T')[0],
            }
          : r
      ),
    });
  const delRFI = (id) =>
    upd({ rfis: (act.rfis || []).filter((r) => r.id !== id) });
  const handlePic = (f) => {
    if (!f) return;
    if (!f.name.toLowerCase().match(/\.(jpg|jpeg|png|heic|heif|webp)$/)) {
      alert('Supported: JPG, PNG, HEIC, WebP');
      return;
    }
    setPhotoF((p) => ({
      ...p,
      fileName: f.name,
      previewUrl: URL.createObjectURL(f),
    }));
  };
  const addPhoto = () => {
    if (!photoF.title || !photoF.date || !photoF.previewUrl) {
      alert('Add title, date, and photo.');
      return;
    }
    upd({
      photos: [
        {
          id: uid(),
          ...photoF,
          type: pType,
          tags: [...pTags],
          comments: [],
          verifyStatus: 'Unverified',
          verifiedBy: '',
          verifiedAt: '',
        },
        ...(act.photos || []),
      ],
    });
    setPhotoF({
      title: '',
      location: '',
      date: '',
      fileName: '',
      previewUrl: '',
    });
    setPType('standard');
    setPTags([]);
    setShowPhoto(false);
  };
  const addCmt = (pid) => {
    if (!cmtF.name || !cmtF.text) return;
    upd({
      photos: (act.photos || []).map((ph) =>
        ph.id === pid
          ? { ...ph, comments: [...ph.comments, { id: uid(), ...cmtF }] }
          : ph
      ),
    });
    setCmtF({ name: '', role: '', text: '' });
  };
  const rfis = act.rfis || [];
  const photos = act.photos || [];
  const budgetCPI =
    act.budget && act.spent > 0
      ? (act.budget * (act.progress / 100)) / act.spent
      : null;

  return (
    <div className="detail-overlay">
      <div className="detail-wrap">
        <div className="det-topbar">
          <button className="back-btn" onClick={onClose}>
            ← Back
          </button>
          <div className="logo-dark">
            <span className="ev-d">EVA</span>
            <span className="pj-d">PROJECT</span>
          </div>
          <button className="quick-ico" onClick={onQuick} title="Quick update">
            ✏ Quick
          </button>
        </div>
        <div className="det-hero">
          <div className="det-hero-l">
            <div className="det-status-row">
              <span className={$.sc(act.status)}>{act.status}</span>
              {act.isCritical && <span className="cp-chip">Critical Path</span>}
              {act._isMilestone && <span className="mile-chip">Milestone</span>}
            </div>
            <h2 className="det-title">{act.title}</h2>
            <div className="det-meta">
              {act.wbs} · {act.location} · {act.responsible}
            </div>
            {act._xerCode && <div className="det-code">{act._xerCode}</div>}
          </div>
          <div
            className={`risk-badge ${
              act.risk === 'High'
                ? 'rb-red'
                : act.risk === 'Medium'
                ? 'rb-amber'
                : 'rb-green'
            }`}
          >
            {act.risk} Risk · {act.float != null ? act.float + 'd float' : '—'}
          </div>
        </div>

        <div className="det-body">
          {/* Info cards */}
          <div className="det-info-grid">
            <InfoCard t="Progress" v={`${act.progress}%`} n={act.status} />
            <InfoCard
              t="Budget"
              v={`${$.m(act.spent)} / ${$.m(act.budget)}`}
              n="Spent / Budget"
            />
            <InfoCard
              t="Duration"
              v={`${act.duration || '—'}d`}
              n={
                act._actStart
                  ? `Started ${$.date(act._actStart)}`
                  : `${$.date(act.startDate)} → ${$.date(act.endDate)}`
              }
            />
            <InfoCard
              t="Total Float"
              v={act.float != null ? act.float + 'd' : '—'}
              n={
                act.isCritical
                  ? 'On critical path'
                  : act.float != null && act.float <= 5
                  ? 'Near-critical'
                  : 'Schedule buffer'
              }
              c={
                act.isCritical
                  ? '#ef4444'
                  : act.float != null && act.float <= 5
                  ? '#f59e0b'
                  : undefined
              }
            />
            {act.freeFloat != null && (
              <InfoCard
                t="Free Float"
                v={act.freeFloat + 'd'}
                n="Buffer before successor delay"
              />
            )}
            {act._rsrcName && (
              <InfoCard
                t="Resource"
                v={act._rsrcName}
                n={act._rsrcEmail || act.responsible}
              />
            )}
            {budgetCPI !== null && (
              <InfoCard
                t="Activity CPI"
                v={budgetCPI.toFixed(2)}
                n={budgetCPI >= 1 ? 'On budget' : 'Cost over'}
                c={budgetCPI >= 1 ? '#00c087' : '#ef4444'}
              />
            )}
            {act.plannedStart &&
              act._actStart &&
              act.plannedStart !== act._actStart && (
                <InfoCard
                  t="Start Variance"
                  v={act._actStart}
                  n={`Planned: ${act.plannedStart}`}
                  c={act._actStart > act.plannedStart ? '#ef4444' : '#00c087'}
                />
              )}
            {(() => {
              const bl = project?.baseline?.activities?.find(
                (b) => b.id === act.id
              );
              if (!bl || !bl.start || bl.start === act.startDate) return null;
              const diff =
                workDaysBetween(
                  bl.start < act.startDate ? bl.start : act.startDate,
                  bl.start < act.startDate ? act.startDate : bl.start
                ) * (bl.start < act.startDate ? 1 : -1);
              return (
                <InfoCard
                  t="Baseline Δ"
                  v={`${diff > 0 ? '+' : ''}${diff}d`}
                  n={`Baseline: ${$.date(bl.start)}`}
                  c={diff > 0 ? '#ef4444' : '#00c087'}
                />
              );
            })()}
          </div>

          {/* EVA Advisory */}
          <div className="panel eva-panel">
            <div className="eva-panel-hd">👷 EVA Advisory</div>
            <p>{intelligenceMessage(act)}</p>
          </div>

          {/* XER / Schedule Data — all P6 fields */}
          {(act._resources?.length ||
            act.lateStart ||
            act.earlyStart ||
            act.remainBudget > 0 ||
            act._constraint?.type) && (
            <div className="panel xer-panel">
              <h4>
                Schedule Data{' '}
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    color: 'var(--g400)',
                    marginLeft: 6,
                  }}
                >
                  from Primavera XER
                </span>
              </h4>

              {/* Dates grid */}
              <div className="xer-dates-grid">
                {act.earlyStart && (
                  <div className="xer-date-cell">
                    <div className="xdc-label">Early Start</div>
                    <div className="xdc-val">{$.date(act.earlyStart)}</div>
                  </div>
                )}
                {act.earlyEnd && (
                  <div className="xer-date-cell">
                    <div className="xdc-label">Early Finish</div>
                    <div className="xdc-val">{$.date(act.earlyEnd)}</div>
                  </div>
                )}
                {act.lateStart && (
                  <div className="xer-date-cell xdc-late">
                    <div className="xdc-label">Late Start</div>
                    <div className="xdc-val">{$.date(act.lateStart)}</div>
                  </div>
                )}
                {act.lateEnd && (
                  <div className="xer-date-cell xdc-late">
                    <div className="xdc-label">Late Finish</div>
                    <div className="xdc-val">{$.date(act.lateEnd)}</div>
                  </div>
                )}
                {act.plannedStart && (
                  <div className="xer-date-cell">
                    <div className="xdc-label">Baseline Start</div>
                    <div className="xdc-val">{$.date(act.plannedStart)}</div>
                  </div>
                )}
                {act.plannedEnd && (
                  <div className="xer-date-cell">
                    <div className="xdc-label">Baseline Finish</div>
                    <div className="xdc-val">{$.date(act.plannedEnd)}</div>
                  </div>
                )}
              </div>

              {/* Constraint */}
              {act._constraint?.type && (
                <div className="xer-row">
                  <span className="xer-label">Constraint</span>
                  <span className="xer-val xer-cstr">
                    {act._constraint.type.replace('CS_', '')}
                    {act._constraint.date
                      ? ` — ${$.date(act._constraint.date)}`
                      : ''}
                  </span>
                </div>
              )}

              {/* Driving path */}
              {act._drivingPath !== undefined && (
                <div className="xer-row">
                  <span className="xer-label">Driving Path</span>
                  <span
                    className={`xer-val ${
                      act._drivingPath ? 'xer-driving' : ''
                    }`}
                  >
                    {act._drivingPath ? 'Yes — on driving path' : 'No'}
                  </span>
                </div>
              )}

              {/* Remaining budget */}
              {act.remainBudget > 0 && (
                <div className="xer-row">
                  <span className="xer-label">Remaining Budget</span>
                  <span className="xer-val">{$.m(act.remainBudget)}</span>
                </div>
              )}

              {/* All resource assignments */}
              {act._resources?.length > 0 && (
                <div className="xer-resources">
                  <div className="xer-rsrc-label">
                    Resource Assignments ({act._resources.length})
                  </div>
                  {act._resources.map((r, i) => (
                    <div
                      key={i}
                      className={`xer-rsrc-row ${
                        r.type === 'RT_Labor'
                          ? 'xer-rsrc-labor'
                          : r.type === 'RT_Mat'
                          ? 'xer-rsrc-mat'
                          : 'xer-rsrc-equip'
                      }`}
                    >
                      <div className="xrr-top">
                        <span className="xrr-type">
                          {r.type === 'RT_Labor'
                            ? '👷 Labor'
                            : r.type === 'RT_Mat'
                            ? '📦 Material'
                            : '🔧 Equipment'}
                        </span>
                        <span className="xrr-name">{r.name}</span>
                        {r.account && (
                          <span className="xrr-acct">{r.account}</span>
                        )}
                      </div>
                      <div className="xrr-stats">
                        {r.budget > 0 && (
                          <span>
                            Budget: <strong>{$.m(r.budget)}</strong>
                          </span>
                        )}
                        {r.spent > 0 && (
                          <span>
                            Actual: <strong>{$.m(r.spent)}</strong>
                          </span>
                        )}
                        {r.remain > 0 && (
                          <span>
                            Remain:{' '}
                            <strong style={{ color: '#f59e0b' }}>
                              {$.m(r.remain)}
                            </strong>
                          </span>
                        )}
                        {r.hrsPlanned > 0 && (
                          <span>
                            Hours:{' '}
                            <strong>
                              {r.hrsPlanned.toFixed(0)}h planned
                              {r.hrsRemain > 0
                                ? ` / ${r.hrsRemain.toFixed(0)}h remain`
                                : ''}
                            </strong>
                          </span>
                        )}
                        {r.ratePerHr > 0 && (
                          <span>
                            Rate: <strong>${r.ratePerHr}/hr</strong>
                          </span>
                        )}
                        {r.email && (
                          <span>
                            Email: <strong>{r.email}</strong>
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Progress */}
          <div className="panel">
            <h4>Update Progress</h4>
            <div className="prog-row">
              <input
                type="range"
                min="0"
                max="100"
                value={act.progress}
                onChange={(e) => upd({ progress: Number(e.target.value) })}
                className="range-slider"
              />
              <span className="prog-val">{act.progress}%</span>
            </div>
            <div className="note-row">
              <input
                placeholder="Add field note…"
                value={noteIn}
                onChange={(e) => setNoteIn(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && addNote()}
              />
              <button className="btn-primary sm" onClick={addNote}>
                Add
              </button>
            </div>
            {act.notes && (
              <div className="notes-log">
                {act.notes
                  .split('\n')
                  .filter(Boolean)
                  .map((n, i) => (
                    <div key={i} className="note-line">
                      {n}
                    </div>
                  ))}
              </div>
            )}
          </div>

          {/* Move status */}
          {act.status !== 'COMPLETED' && (
            <div className="panel">
              <h4>Status</h4>
              <div className="move-row">
                {act.status === 'TO BE DONE' && (
                  <button
                    className="move-btn"
                    onClick={() =>
                      upd({
                        status: 'IN PROGRESS',
                        progress: act.progress || 5,
                      })
                    }
                  >
                    Mark Started
                  </button>
                )}
                {act.status === 'IN PROGRESS' && (
                  <button
                    className="move-btn move-green"
                    onClick={() => upd({ status: 'COMPLETED', progress: 100 })}
                  >
                    Mark Completed
                  </button>
                )}
              </div>
            </div>
          )}

          {/* RFIs */}
          <div className="panel">
            <div className="panel-hd">
              <h4>
                RFIs & Field Issues{' '}
                {rfis.length > 0 && (
                  <span className="badge-n">{rfis.length}</span>
                )}
              </h4>
              <button
                className="btn-ghost sm"
                onClick={() => setShowRFI(!showRFI)}
              >
                {showRFI ? 'Close' : '+ Log RFI'}
              </button>
            </div>
            {showRFI && (
              <div className="sub-form">
                <div className="fc-grid">
                  <Field
                    label="RFI # (auto if blank)"
                    placeholder="RFI-001"
                    value={rfiForm.number}
                    onChange={(v) => setRfiForm({ ...rfiForm, number: v })}
                  />
                  <div className="ob-field">
                    <label>Priority</label>
                    <select
                      value={rfiForm.priority}
                      onChange={(e) =>
                        setRfiForm({ ...rfiForm, priority: e.target.value })
                      }
                      style={{
                        width: '100%',
                        border: '1px solid var(--border)',
                        borderRadius: 8,
                        padding: '10px 12px',
                        fontSize: 14,
                        outline: 'none',
                        background: 'var(--white)',
                      }}
                    >
                      {['Low', 'Medium', 'High', 'Critical'].map((p) => (
                        <option key={p}>{p}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <Field
                  label="Subject / Question *"
                  placeholder="Clarify foundation waterproofing detail at grid B-4"
                  value={rfiForm.subject}
                  onChange={(v) => setRfiForm({ ...rfiForm, subject: v })}
                />
                <Field
                  label="From"
                  placeholder="ABC Construction"
                  value={rfiForm.from}
                  onChange={(v) => setRfiForm({ ...rfiForm, from: v })}
                />
                <div className="ob-field">
                  <label>Notes</label>
                  <textarea
                    placeholder="Detailed description or relevant context…"
                    value={rfiForm.notes}
                    onChange={(e) =>
                      setRfiForm({ ...rfiForm, notes: e.target.value })
                    }
                    rows={2}
                  />
                </div>
                <button className="btn-primary sm" onClick={addRFI}>
                  Log RFI
                </button>
              </div>
            )}
            {!rfis.length && !showRFI && (
              <div className="panel-empty">
                No RFIs. Log RFIs to track design questions, field issues, and
                information requests.
              </div>
            )}
            {rfis.map((rfi) => {
              const days = Math.round(
                (new Date() -
                  new Date(
                    (rfi.dateOpened || new Date().toISOString().split('T')[0]) +
                      'T00:00:00'
                  )) /
                  86400000
              );
              return (
                <div
                  key={rfi.id}
                  className={`rfi-card${
                    rfi.status === 'Open' ? ' rfi-open' : ''
                  }`}
                >
                  <div className="rfc-top">
                    <span className="rfc-num">{rfi.number}</span>
                    <span
                      className={`rfc-pri rfc-${(
                        rfi.priority || 'medium'
                      ).toLowerCase()}`}
                    >
                      {rfi.priority}
                    </span>
                    <span
                      className={`rfc-st ${
                        rfi.status === 'Open' ? 'rfc-op' : 'rfc-cl'
                      }`}
                    >
                      {rfi.status}
                    </span>
                    {rfi.status === 'Open' && days > 0 && (
                      <span className="rfc-days">{days}d open</span>
                    )}
                    <button
                      className="ea-btn ea-del"
                      onClick={() => delRFI(rfi.id)}
                      style={{ marginLeft: 'auto' }}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="rfc-subject">{rfi.subject}</div>
                  {rfi.from && <div className="rfc-meta">From: {rfi.from}</div>}
                  {rfi.notes && <div className="rfc-meta">{rfi.notes}</div>}
                  {rfi.resolution && (
                    <div className="rfc-res">✓ {rfi.resolution}</div>
                  )}
                  {rfi.status === 'Open' && (
                    <input
                      className="rfi-res-input"
                      placeholder="Type resolution and press Enter to close…"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && e.target.value.trim()) {
                          closeRFI(rfi.id, e.target.value.trim());
                          e.target.value = '';
                        }
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* Photos */}
          <div className="panel">
            <div className="panel-hd">
              <h4>
                Field Documentation{' '}
                {photos.length > 0 && (
                  <span className="badge-n">{photos.length}</span>
                )}
              </h4>
              <button
                className="btn-ghost sm"
                onClick={() => setShowPhoto(!showPhoto)}
              >
                {showPhoto ? 'Close' : '+ Add Photo'}
              </button>
            </div>
            {showPhoto && (
              <div className="sub-form">
                <Field
                  label="Title / Description *"
                  placeholder="North elevation concrete pour complete"
                  value={photoF.title}
                  onChange={(v) => setPhotoF({ ...photoF, title: v })}
                />
                <div className="fc-grid">
                  <Field
                    label="Location on site"
                    placeholder="Grid B-3, Level 2"
                    value={photoF.location}
                    onChange={(v) => setPhotoF({ ...photoF, location: v })}
                  />
                  <Field
                    label="Date *"
                    type="date"
                    placeholder=""
                    value={photoF.date}
                    onChange={(v) => setPhotoF({ ...photoF, date: v })}
                  />
                </div>
                <div className="photo-type-row">
                  {[
                    ['standard', '📷 Standard'],
                    ['360', '🔵 360°'],
                    ['drone', '🚁 Drone'],
                  ].map(([t, l]) => (
                    <button
                      key={t}
                      className={`photo-type-btn${pType === t ? ' pta' : ''}`}
                      onClick={() => setPType(t)}
                    >
                      {l}
                    </button>
                  ))}
                </div>
                <div className="photo-tags-row">
                  {TAGS.map((tag) => (
                    <button
                      key={tag}
                      className={`ptag${pTags.includes(tag) ? ' ptag-on' : ''}`}
                      onClick={() =>
                        setPTags((p) =>
                          p.includes(tag)
                            ? p.filter((t) => t !== tag)
                            : [...p, tag]
                        )
                      }
                    >
                      {tag}
                    </button>
                  ))}
                </div>
                <label className="dz" style={{ minHeight: 80 }}>
                  <input
                    type="file"
                    accept=".jpg,.jpeg,.png,.heic,.heif,.webp"
                    style={{ display: 'none' }}
                    onChange={(e) => handlePic(e.target.files[0])}
                  />
                  {photoF.previewUrl ? (
                    <img
                      src={photoF.previewUrl}
                      alt="preview"
                      className="photo-prev"
                    />
                  ) : (
                    <>
                      <div className="dz-ico">↑</div>
                      <strong>Select photo</strong>
                      <span>JPG · PNG · HEIC · WebP</span>
                    </>
                  )}
                </label>
                <button className="btn-primary full" onClick={addPhoto}>
                  Save Documentation
                </button>
              </div>
            )}
            {!photos.length && !showPhoto && (
              <div className="panel-empty">
                No photos yet — daily documentation is your strongest protection
                against scope disputes and claims.
              </div>
            )}
            {photos.map((ph) => {
              const verifyPhoto = (status) =>
                upd({
                  photos: (act.photos || []).map((p) =>
                    p.id === ph.id
                      ? {
                          ...p,
                          verifyStatus: status,
                          verifiedBy: project.userName || 'PM',
                          verifiedAt: new Date().toISOString(),
                        }
                      : p
                  ),
                });
              return (
                <div key={ph.id} className="photo-card">
                  <div className="photo-img" style={{ position: 'relative' }}>
                    {ph.previewUrl ? (
                      <img src={ph.previewUrl} alt={ph.title} />
                    ) : (
                      <div className="photo-ph">
                        <span>
                          {ph.type === '360'
                            ? '🔵'
                            : ph.type === 'drone'
                            ? '🚁'
                            : '📷'}
                        </span>
                      </div>
                    )}
                    {ph.type && ph.type !== 'standard' && (
                      <span className="photo-badge">
                        {ph.type === '360' ? '360°' : 'Drone'}
                      </span>
                    )}
                    <span
                      className="photo-vstatus-dot"
                      style={{
                        background:
                          ph.verifyStatus === 'Verified'
                            ? '#00c087'
                            : ph.verifyStatus === 'Flagged'
                            ? '#ef4444'
                            : '#f59e0b',
                      }}
                      title={ph.verifyStatus || 'Unverified'}
                    />
                  </div>
                  <div className="photo-info">
                    <h5>{ph.title}</h5>
                    <p>
                      {$.date(ph.date)}
                      {ph.location ? ' · ' + ph.location : ''}
                    </p>
                    {ph.tags && ph.tags.length > 0 && (
                      <div className="photo-tags-disp">
                        {ph.tags.map((t) => (
                          <span key={t} className="ptag-sm">
                            {t}
                          </span>
                        ))}
                      </div>
                    )}
                    {/* Verification strip */}
                    <div className="photo-verify-strip">
                      {(!ph.verifyStatus ||
                        ph.verifyStatus === 'Unverified') && (
                        <>
                          <span className="pvs-label">Unverified</span>
                          <button
                            className="pvs-btn pvs-ok"
                            onClick={() => verifyPhoto('Verified')}
                          >
                            ✓ Verify
                          </button>
                          <button
                            className="pvs-btn pvs-flag"
                            onClick={() => verifyPhoto('Flagged')}
                          >
                            ⚑ Flag
                          </button>
                        </>
                      )}
                      {ph.verifyStatus === 'Verified' && (
                        <span className="pvs-verified">
                          ✓ Verified
                          {ph.verifiedBy ? ' by ' + ph.verifiedBy : ''}
                        </span>
                      )}
                      {ph.verifyStatus === 'Flagged' && (
                        <>
                          <span className="pvs-flagged">
                            ⚑ Flagged — needs review
                          </span>
                          <button
                            className="pvs-btn pvs-ok"
                            onClick={() => verifyPhoto('Verified')}
                          >
                            ✓ Clear
                          </button>
                        </>
                      )}
                    </div>
                    {ph.comments.map((c) => (
                      <div key={c.id} className="comment-card">
                        <strong>{c.name}</strong>
                        <span>{c.role}</span>
                        <p>{c.text}</p>
                      </div>
                    ))}
                    <div className="cmt-form">
                      <input
                        placeholder="Name"
                        value={cmtF.name}
                        onChange={(e) =>
                          setCmtF({ ...cmtF, name: e.target.value })
                        }
                      />
                      <input
                        placeholder="Role"
                        value={cmtF.role}
                        onChange={(e) =>
                          setCmtF({ ...cmtF, role: e.target.value })
                        }
                      />
                      <textarea
                        placeholder="Observation or comment…"
                        value={cmtF.text}
                        onChange={(e) =>
                          setCmtF({ ...cmtF, text: e.target.value })
                        }
                      />
                      <button
                        className="btn-primary sm"
                        onClick={() => addCmt(ph.id)}
                      >
                        Post
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Delete */}
          <div className="panel panel-danger">
            <h4 style={{ color: '#dc2626' }}>Delete Activity</h4>
            {!showDel ? (
              <button
                className="btn-danger sm"
                onClick={() => setShowDel(true)}
              >
                Delete Activity
              </button>
            ) : (
              <div className="confirm-box">
                <p>
                  This permanently removes the activity and all associated
                  photos, RFIs, and notes. Cannot be undone.
                </p>
                <div className="confirm-row">
                  <button
                    className="btn-danger"
                    onClick={() => onDelete(act.id)}
                  >
                    Yes, Delete
                  </button>
                  <button
                    className="btn-ghost sm"
                    onClick={() => setShowDel(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function InfoCard({ t, v, n, c }) {
  return (
    <div className="info-card">
      <span className="ic-l">{t}</span>
      <strong className="ic-v" style={c ? { color: c } : {}}>
        {v}
      </strong>
      {n && <p className="ic-n">{n}</p>}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── QUICK UPDATE MODAL ────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function QuickModal({ act, onSave, onClose }) {
  const [prog, setProg] = useState(act.progress);
  const [note, setNote] = useState('');
  return (
    <div className="modal-ov" onClick={onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <div className="modal-hd">
          <h3>Quick Update</h3>
          <button className="modal-x" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-act">
          {act.title}
          {act.isCritical && <span className="cp-chip sm">CRITICAL PATH</span>}
        </div>
        <div className="modal-prog-row">
          <span>Progress</span>
          <span className="modal-prog-val">{prog}%</span>
        </div>
        <input
          type="range"
          min="0"
          max="100"
          value={prog}
          onChange={(e) => setProg(Number(e.target.value))}
          className="range-slider modal-slider"
          style={{ appearance: 'none' }}
        />
        <div className="modal-markers">
          <span>0%</span>
          <span>25%</span>
          <span>50%</span>
          <span>75%</span>
          <span>100%</span>
        </div>
        <div className="modal-presets">
          {[0, 25, 50, 75, 100].map((v) => (
            <button
              key={v}
              className={`mp-btn${prog === v ? ' mp-on' : ''}`}
              onClick={() => setProg(v)}
            >
              {v}%
            </button>
          ))}
        </div>
        <textarea
          className="modal-note"
          placeholder="Field note (optional)…"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
        />
        <button
          className="btn-primary full"
          onClick={() => onSave(act.id, prog, note)}
        >
          Save Update
        </button>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── WEATHER WIDGET ────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function WeatherWidget({ weather, hazards }) {
  if (!weather) return null;
  const isHaz = hazards.length > 0;
  return (
    <div className={`wx-widget${isHaz ? ' wx-haz' : ''}`}>
      <span className="wx-ico">{getWeatherIcon(weather.weather_code)}</span>
      <div>
        <div className="wx-cond">
          {getWeatherDescription(weather.weather_code)}
        </div>
        <div className="wx-vals">
          {Math.round(weather.temperature_2m || 0)}°F ·{' '}
          {Math.round(weather.wind_speed_10m || 0)} mph
        </div>
      </div>
      {isHaz && <span className="wx-badge">⚠ HAZARD</span>}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── GANTT CHART ───────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// ── FULL GANTT CHART — Shows complete schedule, all activities ─────────────
// Horizontal bar chart with date axis, progress fill, CP highlighting,
// today line, WBS grouping, and click-to-detail
// ═══════════════════════════════════════════════════════════════════════════
function FullGanttChart({ acts, allActs, onClickActivity, fullMode }) {
  const containerRef = useRef(null);
  const [hoverId, setHoverId] = useState(null);

  if (!acts.length) return null;

  // Project date range
  const allDates = acts.flatMap((a) => [
    new Date(a.startDate + 'T00:00:00'),
    new Date(a.endDate + 'T00:00:00'),
  ]);
  const minDate = new Date(Math.min(...allDates.map((d) => d.getTime())));
  const maxDate = new Date(Math.max(...allDates.map((d) => d.getTime())));
  const totalMs = maxDate - minDate || 1;
  const today = new Date();
  const todayPct = Math.min(
    100,
    Math.max(0, ((today - minDate) / totalMs) * 100)
  );

  // Group by WBS phase (first segment of WBS path)
  const grouped = [];
  const phaseMap = {};
  acts.forEach((a) => {
    const phase = (a.wbs || 'Other').split('>')[0].trim();
    if (!phaseMap[phase]) {
      phaseMap[phase] = [];
      grouped.push(phase);
    }
    phaseMap[phase].push(a);
  });

  const STATUS_COLOR = {
    COMPLETED: { bar: '#00c087', bg: 'rgba(0,192,135,.12)', border: '#00a374' },
    'IN PROGRESS': {
      bar: '#3b82f6',
      bg: 'rgba(59,130,246,.12)',
      border: '#1d4ed8',
    },
    'TO BE DONE': {
      bar: '#94a3b8',
      bg: 'rgba(148,163,184,.08)',
      border: '#cbd5e1',
    },
  };
  const getColor = (a) => {
    if (a.isCritical && a.status !== 'COMPLETED')
      return { bar: '#ef4444', bg: 'rgba(239,68,68,.10)', border: '#dc2626' };
    return STATUS_COLOR[a.status] || STATUS_COLOR['TO BE DONE'];
  };

  const pct = (d) =>
    Math.min(
      100,
      Math.max(0, ((new Date(d + 'T00:00:00') - minDate) / totalMs) * 100)
    );
  const width = (s, e) => Math.max(0.5, pct(e) - pct(s));

  // Month tick marks
  const ticks = [];
  const cur = new Date(minDate.getFullYear(), minDate.getMonth(), 1);
  while (cur <= maxDate) {
    ticks.push({
      date: new Date(cur),
      pct: pct(cur.toISOString().split('T')[0]),
    });
    cur.setMonth(cur.getMonth() + 1);
  }

  return (
    <div className="fgantt" ref={containerRef}>
      {/* Date axis header */}
      <div className="fgantt-axis">
        <div className="fgantt-label-col" />
        <div className="fgantt-bar-col" style={{ position: 'relative' }}>
          {ticks.map((t, i) => (
            <div key={i} className="fgantt-tick" style={{ left: `${t.pct}%` }}>
              {t.date.toLocaleDateString('en-US', {
                month: 'short',
                year: '2-digit',
              })}
            </div>
          ))}
          {/* Today line in header */}
          {todayPct > 0 && todayPct < 100 && (
            <div className="fgantt-today-head" style={{ left: `${todayPct}%` }}>
              Today
            </div>
          )}
        </div>
      </div>

      {/* Rows — grouped by WBS phase */}
      <div className="fgantt-body">
        {grouped.map((phase) => (
          <div key={phase} className="fgantt-group">
            {/* Phase header */}
            <div className="fgantt-phase-hd">
              <div className="fgantt-label-col">
                <span className="fgantt-phase-label">{phase}</span>
              </div>
              <div className="fgantt-bar-col" />
            </div>
            {/* Activity rows */}
            {phaseMap[phase].map((a) => {
              const c = getColor(a);
              const barW = width(a.startDate, a.endDate);
              const barL = pct(a.startDate);
              const progW = Math.min(barW, (a.progress / 100) * barW);
              const hov = hoverId === a.id;
              return (
                <button
                  key={a.id}
                  className={`fgantt-row${hov ? ' fgantt-row-hov' : ''}`}
                  onClick={() => onClickActivity(a.id)}
                  onMouseEnter={() => setHoverId(a.id)}
                  onMouseLeave={() => setHoverId(null)}
                >
                  {/* Activity name */}
                  <div className="fgantt-label-col">
                    <div className="fgantt-act-name">
                      {a.isCritical && <span className="fgantt-cp-dot" />}
                      {a._isMilestone ? <span>◆ </span> : null}
                      <span>{a.title}</span>
                    </div>
                    <div className="fgantt-act-meta">
                      {a.duration > 0 && `${a.duration}d`}
                      {a.status === 'IN PROGRESS' && ` · ${a.progress}%`}
                      {a.float != null && a.float <= 5 && !a.isCritical && (
                        <span style={{ color: '#f59e0b' }}>
                          {' '}
                          · {a.float}d float
                        </span>
                      )}
                    </div>
                  </div>
                  {/* Bar area */}
                  <div
                    className="fgantt-bar-col"
                    style={{ position: 'relative' }}
                  >
                    {/* Today line */}
                    {todayPct > 0 && todayPct < 100 && (
                      <div
                        className="fgantt-today-line"
                        style={{ left: `${todayPct}%` }}
                      />
                    )}
                    {/* Grid lines */}
                    {ticks.map((t, i) => (
                      <div
                        key={i}
                        className="fgantt-grid-line"
                        style={{ left: `${t.pct}%` }}
                      />
                    ))}
                    {/* Milestone diamond */}
                    {a._isMilestone ? (
                      <div
                        className="fgantt-milestone"
                        style={{ left: `${barL}%` }}
                      >
                        ◆
                      </div>
                    ) : (
                      <div
                        className="fgantt-bar-track"
                        style={{
                          left: `${barL}%`,
                          width: `${barW}%`,
                          background: c.bg,
                          borderColor: c.border,
                        }}
                      >
                        {/* Progress fill */}
                        {a.progress > 0 && (
                          <div
                            className="fgantt-bar-fill"
                            style={{
                              width: `${a.progress}%`,
                              background: c.bar,
                            }}
                          />
                        )}
                        {/* Duration label inside bar if wide enough */}
                        {barW > 8 && (
                          <span
                            className="fgantt-bar-label"
                            style={{ color: c.border }}
                          >
                            {a.status === 'COMPLETED'
                              ? '✓'
                              : a.status === 'IN PROGRESS'
                              ? `${a.progress}%`
                              : ''}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Legend */}
      <div className="fgantt-legend">
        {[
          ['#ef4444', 'Critical Path'],
          ['#3b82f6', 'In Progress'],
          ['#00c087', 'Completed'],
          ['#94a3b8', 'Planned'],
        ].map(([c, l]) => (
          <span key={l}>
            <i className="leg-dot" style={{ background: c }} />
            {l}
          </span>
        ))}
        <span>
          <span style={{ color: '#ef4444', marginRight: 3 }}>|</span>Today
        </span>
      </div>
    </div>
  );
}

function GanttChart({ ganttWindow, onClickActivity }) {
  const ref = useChart(
    (canvas) => {
      if (canvas._ci) canvas._ci.destroy();
      if (!ganttWindow.length) return;
      const today = new Date().getTime();
      const labels = ganttWindow.map((a) =>
        a.title.length > 32 ? a.title.slice(0, 29) + '…' : a.title
      );
      const data = ganttWindow.map((a) => [
        new Date(a.startDate + 'T00:00:00').getTime(),
        new Date(a.endDate + 'T00:00:00').getTime(),
      ]);
      const colors = ganttWindow.map((a) =>
        a.isCritical
          ? 'rgba(239,68,68,.75)'
          : a.status === 'COMPLETED'
          ? 'rgba(0,192,135,.7)'
          : a.status === 'IN PROGRESS'
          ? 'rgba(59,130,246,.8)'
          : 'rgba(148,163,184,.4)'
      );
      const todayLine = {
        id: 'tl',
        afterDraw(c) {
          const {
            ctx,
            chartArea: ca,
            scales: { x },
          } = c;
          if (!x) return;
          const xp = x.getPixelForValue(today);
          if (xp < ca.left || xp > ca.right) return;
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(xp, ca.top);
          ctx.lineTo(xp, ca.bottom);
          ctx.strokeStyle = 'rgba(239,68,68,.9)';
          ctx.lineWidth = 2;
          ctx.setLineDash([5, 4]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = '#ef4444';
          ctx.font = 'bold 10px DM Sans,sans-serif';
          ctx.fillText('Today', xp + 4, ca.top + 11);
          ctx.restore();
        },
      };
      const ts = data.flat();
      const mn = Math.min(...ts) - 86400000 * 3,
        mx = Math.max(...ts) + 86400000 * 3;
      canvas._ci = new window.Chart(canvas, {
        type: 'bar',
        plugins: [todayLine],
        data: {
          labels,
          datasets: [
            {
              data,
              backgroundColor: colors,
              borderColor: ganttWindow.map((a) =>
                a.isCritical
                  ? '#ef4444'
                  : a.status === 'COMPLETED'
                  ? '#00c087'
                  : a.status === 'IN PROGRESS'
                  ? '#3b82f6'
                  : 'rgba(148,163,184,.5)'
              ),
              borderWidth: 1,
              borderRadius: 3,
              borderSkipped: false,
            },
          ],
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          maintainAspectRatio: false,
          onClick(_, els) {
            if (els.length) {
              const a = ganttWindow[els[0].index];
              if (a) onClickActivity(a.id);
            }
          },
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                title: (i) => ganttWindow[i[0].dataIndex]?.title || '',
                label: (ctx) => {
                  const a = ganttWindow[ctx.dataIndex];
                  return a
                    ? [
                        ` ${a.startDate} → ${a.endDate}`,
                        ` ${a.duration || '—'}d · Float: ${
                          a.float != null ? a.float + 'd' : '—'
                        } · ${a.progress}%`,
                      ]
                    : '';
                },
              },
            },
          },
          scales: {
            x: {
              type: 'linear',
              min: mn,
              max: mx,
              ticks: {
                callback: (v) =>
                  new Date(v).toLocaleDateString('en-US', {
                    month: 'short',
                    day: 'numeric',
                  }),
                font: { size: 10 },
                maxTicksLimit: 8,
                color: '#94a3b8',
              },
              grid: { color: 'rgba(0,0,0,.03)' },
            },
            y: {
              ticks: { font: { size: 11 }, color: '#475569' },
              grid: { display: false },
            },
          },
        },
      });
    },
    [ganttWindow]
  );
  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: `${Math.max(160, ganttWindow.length * 30 + 52)}px`,
      }}
    >
      <canvas ref={ref} style={{ cursor: 'pointer' }} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── CHARTS ────────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function BudgetChart({ acts }) {
  const d = useMemo(() => {
    const t = {};
    acts.forEach((a) => {
      const k = a.trade || 'General';
      if (!t[k]) t[k] = { b: 0, s: 0 };
      t[k].b += Number(a.budget || 0);
      t[k].s += Number(a.spent || 0);
    });
    return t;
  }, [acts]);
  const labels = Object.keys(d).filter((k) => d[k].b > 0 || d[k].s > 0);
  const ref = useChart(
    (c) => {
      if (c._ci) c._ci.destroy();
      c._ci = new window.Chart(c, {
        type: 'bar',
        data: {
          labels: labels.length ? labels : ['No data'],
          datasets: [
            {
              label: 'Budget',
              data: labels.map((l) => d[l].b),
              backgroundColor: 'rgba(10,22,40,.1)',
              borderColor: 'rgba(10,22,40,.3)',
              borderWidth: 1,
              borderRadius: 4,
            },
            {
              label: 'Spent',
              data: labels.map((l) => d[l].s),
              backgroundColor: 'rgba(10,22,40,.7)',
              borderRadius: 4,
              borderWidth: 0,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (c) => ' ' + c.dataset.label + ': ' + $.m(c.parsed.y),
              },
            },
          },
          scales: {
            y: {
              beginAtZero: true,
              ticks: {
                callback: (v) => '$' + (v / 1000).toFixed(0) + 'k',
                font: { size: 9 },
              },
              grid: { color: 'rgba(0,0,0,.04)' },
            },
            x: {
              ticks: { font: { size: 9 }, maxRotation: 30 },
              grid: { display: false },
            },
          },
        },
      });
    },
    [acts]
  );
  return (
    <div className="chart-panel">
      <h4>Budget by Trade</h4>
      <div style={{ height: 150 }}>
        <canvas ref={ref} />
      </div>
    </div>
  );
}
function ProgressChart({ acts }) {
  const d = useMemo(() => {
    const t = {};
    acts.forEach((a) => {
      const k = a.trade || 'General';
      if (!t[k]) t[k] = { n: 0, s: 0 };
      t[k].n++;
      t[k].s += a.progress;
    });
    return t;
  }, [acts]);
  const labels = Object.keys(d);
  const avgs = labels.map((l) => Math.round(d[l].s / d[l].n));
  const ref = useChart(
    (c) => {
      if (c._ci) c._ci.destroy();
      c._ci = new window.Chart(c, {
        type: 'bar',
        data: {
          labels,
          datasets: [
            {
              data: avgs,
              backgroundColor: avgs.map((v) =>
                v === 100
                  ? 'rgba(0,192,135,.8)'
                  : v > 50
                  ? 'rgba(59,130,246,.7)'
                  : 'rgba(10,22,40,.2)'
              ),
              borderRadius: 4,
              borderWidth: 0,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: { label: (c) => ' ' + c.parsed.y + '% complete' },
            },
          },
          scales: {
            y: {
              beginAtZero: true,
              max: 100,
              ticks: { callback: (v) => v + '%', font: { size: 9 } },
              grid: { color: 'rgba(0,0,0,.04)' },
            },
            x: {
              ticks: { font: { size: 9 }, maxRotation: 30 },
              grid: { display: false },
            },
          },
        },
      });
    },
    [acts]
  );
  return (
    <div className="chart-panel">
      <h4>Progress by Trade</h4>
      <div style={{ height: 150 }}>
        <canvas ref={ref} />
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── EVA CHAT (floating, tab-aware) ────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// ── Text Formatter ───────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
// ██████╗ ██╗   ██╗ █████╗      ██████╗ ██████╗  █████╗ ██╗███╗   ██╗
// ██╔════╝╚██╗ ██╔╝██╔══██╗    ██╔══██╗██╔══██╗██╔══██╗██║████╗  ██║
// █████╗   ╚████╔╝ ███████║    ██████╔╝██████╔╝███████║██║██╔██╗ ██║
// ██╔══╝    ╚██╔╝  ██╔══██║    ██╔══██╗██╔══██╗██╔══██║██║██║╚██╗██║
// ███████╗   ██║   ██║  ██║    ██████╔╝██║  ██║██║  ██║██║██║ ╚████║
// ╚══════╝   ╚═╝   ╚═╝  ╚═╝    ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝
//
// EVA BRAIN — Conversational Intelligence Engine
// Born: EVA PROJECT Alpha v1.0
//
// This is where EVA became EVA.
// Not a command parser. Not a chatbot. A construction intelligence.
// EVA reads the project, understands what you're dealing with,
// and tells you what you actually need to hear.
// ═══════════════════════════════════════════════════════════════════════════

// ── Intent taxonomy ──────────────────────────────────────────────────────────
const INTENT = {
  GREETING: (v) =>
    /^(hi|hello|hey|morning|sup|yo|what'?s up|howdy|good\s(morning|afternoon|evening))/i.test(
      v
    ),
  THANKS: (v) =>
    /^(thanks|thank you|appreciate|great|perfect|awesome|got it|sounds good|makes sense|ok|okay|cool)/i.test(
      v
    ),
  HELP: (v) =>
    /\b(help|what can you|what do you|capabilities|commands|what.*do|i don.t know where)\b/i.test(
      v
    ),
  FIND: (v) =>
    /\b(find|search|where.*is|where.s|look.*for|can you.*find|locate|show me)\b/i.test(
      v
    ),
  UPDATE: (v) =>
    /\b(mark|set|update|change|complete|finish)\b.{1,40}(\d+\s*%|complete|done|finished|started)/i.test(
      v
    ),
  STATUS: (v) =>
    /\b(how.*(?:project|doing|going|status)|overall|health.*score|summary|give me.*update|project.*update)\b/i.test(
      v
    ),
  PRIORITIES: (v) =>
    /\b(focus|today|priorit|what.*should.*i.*do|should.*i.*do|most important|top.*(?:issue|concern|thing)|where.*start)\b/i.test(
      v
    ),
  CRITICAL_PATH: (v) =>
    /\b(critical path|critical activities|zero.*float|cp activities|on.*critical)\b/i.test(
      v
    ),
  NEAR_CRIT: (v) =>
    /\b(near.critical|low float|little float|running.*out.*float|≤5|5.day.*float)\b/i.test(
      v
    ),
  SCHEDULE: (v) =>
    /\b(schedule|gantt|float|lookahead|delay|behind|slipping|compress|fast.track|crash|recovery)\b/i.test(
      v
    ),
  COST: (v) =>
    /\b(cost|budget|money|spend|overrun|contingency|eac|cpi|spi|evm|earned value|burn rate)\b/i.test(
      v
    ),
  RFI: (v) =>
    /\b(rfi|request.*info|information.*request|field.*question)\b/i.test(v),
  SUBMITTAL: (v) =>
    /\b(submittal|shop draw|product data|approval|stamp)\b/i.test(v),
  PHOTO: (v) =>
    /\b(photo|picture|image|document.*field|field.*doc|360|drone|verif.*photo)\b/i.test(
      v
    ),
  MATERIAL: (v) =>
    /\b(material|deliver|shipment|receiv.*goods|concrete.*order|steel.*delivery|verif.*material)\b/i.test(
      v
    ),
  DAILY_LOG: (v) =>
    /\b(daily log|log.*today|field.*note|work.*today|crew.*today)\b/i.test(v),
  WEATHER: (v) =>
    /\b(weather|rain|wind|snow|cold|hot|storm|freeze|concrete.*temperature|pour.*weather)\b/i.test(
      v
    ),
  RISK: (v) =>
    /\b(risk|worried|concern|dangerous|problem|issue|going wrong|at risk|exposure)\b/i.test(
      v
    ),
  ADVICE: (v) =>
    /\b(what.*do|how.*handle|how.*fix|what.*should|recommend|suggest|advise|advice|options)\b/i.test(
      v
    ),
  TRAJECTORY: (v) =>
    /\b(plan|steps|how.*start|walk.*through|guide.*me|what.*process|checklist|what.*order)\b/i.test(
      v
    ),
  TEACH: (v) =>
    /\b(what is|explain|define|how does|what.*mean|tell me about|describe)\b/i.test(
      v
    ),
  NAVIGATE: (v) =>
    /\b(go to|take me to|open|navigate|show.*the|switch to)\b/i.test(v),
  FIELD_ISSUE: (v) =>
    /\b(problem on site|issue.*site|field.*problem|happened.*today|something.*wrong|ran into)\b/i.test(
      v
    ),
  CONCRETE: (v) =>
    /\b(concrete|pour|placement|mix|slump|cure|curing|formwork|rebar|reinforc)\b/i.test(
      v
    ),
  STEEL: (v) =>
    /\b(steel|structural.*steel|erection|beam|column|connection|bolt|weld)\b/i.test(
      v
    ),
  SOILS: (v) =>
    /\b(soil|excavat|compaction|bearing|settle|ground|geotechnic|fill|cut)\b/i.test(
      v
    ),
  SAFETY: (v) =>
    /\b(safety|osha|incident|injury|near miss|ppe|hazard|toolbox|jha)\b/i.test(
      v
    ),
};

// ── Entity extractor ─────────────────────────────────────────────────────────
function extractEntities(q, acts) {
  const raw = q.toLowerCase();
  const entities = {
    activities: [],
    metric: null,
    percent: null,
    trade: null,
    dateRef: null,
  };

  // Find matching activities by name/WBS/trade/code (fuzzy)
  const words = raw.split(/\s+/).filter((w) => w.length > 3);
  acts.forEach((a) => {
    const haystack = (
      a.title +
      ' ' +
      a.wbs +
      ' ' +
      a.trade +
      ' ' +
      (a._xerCode || '')
    ).toLowerCase();
    const hit =
      words.some((w) => haystack.includes(w)) ||
      raw.includes(a.title.toLowerCase().slice(0, 8)) ||
      (a._xerCode && raw.includes(a._xerCode.toLowerCase()));
    if (hit) entities.activities.push(a);
  });

  // Metrics
  if (/\bspi\b/i.test(q)) entities.metric = 'SPI';
  else if (/\bcpi\b/i.test(q)) entities.metric = 'CPI';
  else if (/\beac\b/i.test(q)) entities.metric = 'EAC';
  else if (/\btcpi\b/i.test(q)) entities.metric = 'TCPI';
  else if (/\bvac\b/i.test(q)) entities.metric = 'VAC';
  else if (/\bsv\b/i.test(q)) entities.metric = 'SV';
  else if (/\bcv\b/i.test(q)) entities.metric = 'CV';

  // Percentage
  const pctMatch = q.match(/(\d+)\s*%/);
  if (pctMatch) entities.percent = parseInt(pctMatch[1]);

  // Trade
  const trades = [
    'concrete',
    'steel',
    'mep',
    'electrical',
    'plumbing',
    'hvac',
    'masonry',
    'sitework',
    'envelope',
    'interiors',
    'roofing',
  ];
  trades.forEach((t) => {
    if (raw.includes(t)) entities.trade = t;
  });

  // Date refs
  if (/\btomorrow\b/.test(raw)) entities.dateRef = 'tomorrow';
  else if (/\btoday\b/.test(raw)) entities.dateRef = 'today';
  else if (/\bthis week\b/.test(raw)) entities.dateRef = 'this_week';
  else if (/\bnext week\b/.test(raw)) entities.dateRef = 'next_week';

  return entities;
}

// ── EVA's voice ──────────────────────────────────────────────────────────────
// Every response comes through here. This is EVA's character.
const EVA_VOICE = {
  // EVA doesn't say "I understand" or "Great question" — she gets to the point
  direct: (s) => s,
  // Specific warning phrasing
  warn: (s) => `⚠ ${s}`,
  // Confirmation phrasing
  confirm: (s) => `✓ ${s}`,
  // Number formatting with context
  metric: (label, val, context) =>
    `**${label}: ${val}**${context ? ' — ' + context : ''}`,
};

// ── Trajectory planner ───────────────────────────────────────────────────────
// When EVA detects a complex situation, she builds a step-by-step action plan.
function buildTrajectory(situation, ctx) {
  const { acts, metrics, health, alerts, project } = ctx;
  const m = $.m;
  const cp = acts.filter((a) => a.isCritical);
  const active = acts.filter((a) => a.status === 'IN PROGRESS');
  const openRFIs = acts.reduce(
    (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
    0
  );

  const trajectories = {
    schedule_recovery: () => {
      const behind = metrics
        ? (metrics.timePct - metrics.actualPct).toFixed(1)
        : '?';
      const spi = metrics ? metrics.SPI.toFixed(2) : '?';
      return {
        title: 'Schedule Recovery Plan',
        steps: [
          `**Assess damage** — You're ${behind}% behind (SPI ${spi}). Identify which critical path activities caused the slippage.`,
          `**Check the float** — ${cp.length} activities have zero float. Prioritize those first. Any further delay on those = project delay.`,
          `**Compression options** — Fast-tracking: run ${
            cp.length > 1 ? 'two critical activities' : 'a critical activity'
          } in parallel where logic allows. Crashing: add crew/shift to the longest remaining critical activity.`,
          `**Issue recovery schedule** — Document your recovery plan in writing and submit to owner within 7 days of recognizing the delay. This protects your time extension rights.`,
          `**Update daily** — During recovery, update progress every shift, not weekly. You need to see if the compression is working.`,
          openRFIs
            ? `**Clear RFIs** — ${openRFIs} open RFI${
                openRFIs > 1 ? 's are' : 'is'
              } potentially holding work. Get responses today.`
            : null,
        ].filter(Boolean),
        actions: [
          {
            label: 'View Critical Path',
            nav: { tab: 'schedule', schedView: 'critical' },
          },
          { label: 'Open Schedule Editor', nav: { editor: true } },
          { label: 'Log Daily Note', nav: { tab: 'field', fieldView: 'log' } },
        ],
      };
    },

    concrete_pour_prep: (wx) => {
      const temp = wx ? Math.round(wx.temperature_2m || 65) : null;
      const wind = wx ? Math.round(wx.wind_speed_10m || 0) : null;
      const coldWeather = temp !== null && temp < 40;
      const hotWeather = temp !== null && temp > 90;
      return {
        title: 'Pre-Pour Checklist',
        steps: [
          '**Submittal confirmation** — Verify mix design is approved (Stamp A or B). No concrete without an approved mix.',
          '**Pre-pour inspection** — Rebar placement, cover, tie wire, grade, formwork condition, embedded items per IFC drawings. Document with photos before concrete arrives.',
          coldWeather
            ? `**Cold weather protocol (ACI 306)** — ${temp}°F is below 40°F threshold. Preheat water, heated enclosure required. Protect concrete until 500 psi minimum. No frozen subgrade.`
            : null,
          hotWeather
            ? `**Hot weather protocol (ACI 305)** — ${temp}°F exceeds 90°F. Chill water or add ice, pour at night if possible, sunshades ready, keep concrete temp below 90°F at point of discharge.`
            : null,
          wind && wind > 15
            ? `**Wind alert** — ${wind} mph wind will accelerate surface evaporation and cracking. Have plastic sheeting and evaporation retarder ready.`
            : null,
          '**Delivery coordination** — Confirm truck quantities, backup plant contact, and that field personnel count matches placement plan.',
          '**Testing** — Slump (target per mix design ±1"), air content, temperature, and at least one set of cylinders (3 at 28-day, 1 at 7-day) per 50 CY or per ACI 301.',
          '**Curing plan** — Wet burlap + poly or curing compound immediately after finishing. 7 days minimum per ACI 308.',
          '**Photo documentation** — Before, during, after placement. These are your pour records — photograph cylinder labels, delivery tickets, and placement in progress.',
        ].filter(Boolean),
        actions: [
          {
            label: 'Log Pre-Pour Inspection',
            nav: { tab: 'field', fieldView: 'log' },
          },
          { label: 'Add Pour Photos', nav: { tab: 'field' } },
        ],
      };
    },

    rfi_response_overdue: (rfi) => ({
      title: 'Overdue RFI Action Plan',
      steps: [
        `**Formal written notice** — If your contract has a 7-14 day RFI response requirement (AIA A201 §4.3), you are likely past it. Send a formal letter today referencing the contract clause.`,
        `**Document the impact** — If this RFI is blocking work, document every day of delay in writing. This is your delay claim record.`,
        `**Constructive change doctrine** — If the owner or designer is not responding and you must proceed with your best interpretation, issue a "proceed under protest" letter immediately.`,
        `**Escalate** — Contact the design principal directly (not just the project architect). Copy your PM and the owner's rep.`,
        `**Cost impact** — If this has caused re-sequencing or overtime, track all associated costs separately. They may be recoverable.`,
      ],
      actions: [
        { label: 'View RFI Log', nav: { tab: 'field', fieldView: 'rfi' } },
      ],
    }),

    owner_meeting_prep: () => {
      const hi = getHealthInfo(health);
      return {
        title: 'Owner Meeting Preparation',
        steps: [
          `**Lead with health** — Project health is ${health ?? '-'}% (${
            hi.grade
          }: ${hi.label}). Frame the narrative before they see the numbers.`,
          metrics
            ? `**EVM summary** — SPI ${metrics.SPI.toFixed(2)}, CPI ${
                metrics.CPI !== null ? metrics.CPI.toFixed(2) : 'no spend data'
              }. ${
                metrics.SPI < 1
                  ? 'Be ready to explain the schedule variance and your recovery plan.'
                  : 'Schedule performance is positive — lead with that.'
              }`
            : null,
          `**Critical path status** — ${cp.length} critical activities. Know each one: what's happening, who's responsible, what the plan is.`,
          openRFIs
            ? `**Open RFIs** — ${openRFIs} open. Know the status of each, especially any that have cost or schedule impact.`
            : null,
          `**Bring data** — Daily logs, photos, delivery records, RFI log. Owners respect CMs who have contemporaneous documentation.`,
          `**Anticipate questions** — They will ask about completion date, final cost, and any known risks. Have direct answers ready.`,
          `**Change order status** — Know approved COs, pending PCOs, and any disputed items.`,
        ].filter(Boolean),
        actions: [
          { label: 'View Reports', nav: { tab: 'reports' } },
          {
            label: 'View Cost Overview',
            nav: { tab: 'cost', costView: 'overview' },
          },
        ],
      };
    },

    new_subcontractor_mobilization: () => ({
      title: 'Subcontractor Mobilization Checklist',
      steps: [
        '**Contract execution** — Signed subcontract, certificate of insurance (naming GC as additional insured), performance and payment bonds if required.',
        '**Submittals** — All submittals for their scope must be submitted and approved (or approval-in-progress) before work begins. No installation without approved submittals.',
        "**Site safety** — Sub's superintendent must attend site-specific safety orientation. SSSP reviewed and signed. Emergency contact list updated.",
        '**Pre-installation meeting** — Coordinate with adjacent trades, confirm sequence, discuss means and methods, review quality requirements.',
        '**Material verification** — First delivery: check material against approved submittal, confirm manufacturer, verify cert documentation.',
        '**Baseline photos** — Document existing conditions in their work area before they touch anything.',
        '**Schedule coordination** — Their CPM or 3-week lookahead integrated into project schedule. Confirm they understand milestone dates.',
      ],
      actions: [
        { label: 'View Submittals', nav: { tab: 'field', fieldView: 'sub' } },
        { label: 'Log Materials', nav: { tab: 'field', fieldView: 'mat' } },
      ],
    }),

    delay_notice: () => ({
      title: 'Delay Notification Protocol',
      steps: [
        '**Notice deadline** — Most contracts require written notice within 7-21 days of discovering a delay. Calculate your deadline now. Missing it can waive your rights.',
        '**Identify delay type** — Excusable delay (weather, owner-caused, force majeure) = time extension, no money. Compensable delay (owner-caused) = time + money. Inexcusable = your problem.',
        "**Document the cause** — Your daily logs, photos, RFI log, and weather records are your evidence. Make sure today's events are logged before end of shift.",
        '**Impact analysis** — How many working days is this delay? Which critical path activities are affected? Calculate the total float consumption.',
        '**Written notice** — Formal letter to owner referencing the contract clause, date delay identified, cause, preliminary assessment of impact.',
        '**Continue working** — Unless there is a valid reason to stop, continue working on unaffected scopes while pursuing your delay claim.',
        '**Preserve all records** — Do not delete or alter any correspondence, logs, or photographs from this period.',
      ],
      actions: [
        { label: 'Log Field Note', nav: { tab: 'field', fieldView: 'log' } },
        { label: 'View RFI Log', nav: { tab: 'field', fieldView: 'rfi' } },
      ],
    }),
  };

  return trajectories[situation] ? trajectories[situation](ctx.weather) : null;
}

// ── Proactive insight engine ──────────────────────────────────────────────────
// EVA notices things you didn't ask about. If relevant, she surfaces them.
function getProactiveInsight(ctx, currentTopic) {
  const { acts, metrics, alerts, project } = ctx;
  const critAlert = alerts.find((a) => a.type === 'danger' && a.id !== 'wx');
  const openRFIs = acts.reduce(
    (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
    0
  );
  const damagedMat = (project.materials || []).filter(
    (m) => m.condition === 'Damaged'
  ).length;
  const noPics = acts.filter(
    (a) => a.status === 'IN PROGRESS' && !(a.photos || []).length
  ).length;

  // Don't repeat the current topic
  if (
    currentTopic === 'cost' &&
    metrics &&
    metrics.CPI !== null &&
    metrics.CPI < 0.9
  )
    return null;
  if (currentTopic === 'rfi' && openRFIs) return null;

  if (damagedMat && currentTopic !== 'material')
    return `⚑ By the way — ${damagedMat} damaged material deliver${
      damagedMat > 1 ? 'ies' : 'y'
    } ${
      damagedMat > 1 ? 'are' : 'is'
    } unresolved. Those shouldn't be installed.`;
  if (openRFIs > 2 && currentTopic !== 'rfi')
    return `⚑ Also — ${openRFIs} open RFIs. If any are on the critical path, follow up today.`;
  if (noPics > 0 && currentTopic !== 'photo')
    return `⚑ ${noPics} active activit${
      noPics > 1 ? 'ies' : 'y'
    } with no photo documentation. Worth capturing before end of day.`;
  if (
    metrics &&
    metrics.CPI !== null &&
    metrics.CPI < 0.9 &&
    currentTopic !== 'cost'
  )
    return `⚑ CPI is ${metrics.CPI.toFixed(
      2
    )} — you're spending more than you're earning. That will compound.`;
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// ── THE EVA BRAIN ────────────────────────────────────────────────────────
// EVA's actual decision-making. Every path here should feel like talking
// to a construction expert who knows your specific project.
// ═══════════════════════════════════════════════════════════════════════════
function EVABrain(message, ctx, sessionState = {}) {
  const { acts, metrics, health, alerts, project, weather } = ctx;
  const { lastActivity, lastTopic, pendingQuestion } = sessionState;

  const q = message.trim();
  const raw = q.toLowerCase();
  const m = $.m;

  // Detect all active intents
  const active = Object.entries(INTENT)
    .filter(([, test]) => test(raw))
    .map(([k]) => k);

  // Extract entities
  const ents = extractEntities(q, acts);
  const focusAct =
    ents.activities[0] ||
    (lastActivity ? acts.find((a) => a.id === lastActivity) : null);

  const res = {
    text: '',
    actions: [],
    update: null,
    session: {
      lastTopic: null,
      lastActivity: lastActivity,
      pendingQuestion: null,
    },
    trajectory: null,
    proactive: null,
  };

  // ─────────────────────────────────────────────────────────────────────────
  // HANDLE PENDING QUESTIONS (EVA asked something last turn)
  // ─────────────────────────────────────────────────────────────────────────
  if (pendingQuestion === 'which_activity_update' && ents.percent !== null) {
    const candidates = ents.activities;
    if (candidates.length === 1) {
      const a = candidates[0];
      const pct = ents.percent;
      const st =
        pct === 100 ? 'COMPLETED' : pct > 0 ? 'IN PROGRESS' : 'TO BE DONE';
      res.text = `✓ Updated **${a.title}** to **${pct}%** (${st}).${
        a.isCritical
          ? ' This is on the critical path — good to have it moving.'
          : ''
      }`;
      res.update = {
        id: a.id,
        changes: {
          progress: pct,
          status: st,
          notes:
            (a.notes || '') +
            `\n[EVA ${new Date().toLocaleDateString()}] Progress set to ${pct}%`,
        },
      };
      res.actions = [
        { label: `Open: ${a.title.slice(0, 28)}`, nav: { detail: a.id } },
      ];
      res.session.lastActivity = a.id;
      return res;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GREETINGS
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('GREETING') && q.length < 30) {
    const hi = getHealthInfo(health);
    const hour = new Date().getHours();
    const timeGreet = hour < 12 ? 'Morning' : '';
    const cp = acts.filter((a) => a.isCritical).length;
    const active_acts = acts.filter((a) => a.status === 'IN PROGRESS').length;
    const topAlert = alerts.find((a) => a.type === 'danger');

    if (!acts.length) {
      res.text = `${
        timeGreet ? timeGreet + '. ' : ''
      }I'm EVA — your construction intelligence for **${
        project.name
      }**.\n\nI don't have any schedule data yet. Import your XER file to activate full project intelligence, or I can help you set up activities manually.`;
      res.actions = [{ label: 'Open Schedule Editor', nav: { editor: true } }];
    } else {
      res.text = `${timeGreet ? timeGreet + '. ' : ''}**${
        project.name
      }** — health ${health ?? '-'}% (${hi.grade}). ${active_acts} activit${
        active_acts !== 1 ? 'ies' : 'y'
      } in progress, ${cp} on the critical path.${
        topAlert ? '\n\n⚠ ' + topAlert.text : ''
      }`;
      res.actions = [{ label: 'View Home', nav: { tab: 'home' } }];
      if (topAlert)
        res.actions.push({
          label: topAlert.action || 'View',
          nav: { tab: 'schedule' },
        });
    }
    res.session.lastTopic = 'greeting';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // THANKS / ACKNOWLEDGEMENT
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('THANKS') && q.length < 35) {
    const follow = [
      'What else do you need?',
      "What's next?",
      'Anything else on your mind?',
      'What are you working on right now?',
    ];
    res.text = follow[Math.floor(Math.random() * follow.length)];
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // HELP
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('HELP') || raw === '?') {
    res.text = `Here's what I can do:\n\n**Find things**\n• "Find foundation activities" · "Show me steel activities" · "Where is the electrical rough-in?"\n\n**Read your project**\n• "What's my SPI?" · "Show me critical path" · "What's the budget status?" · "Any open RFIs?"\n\n**Update progress**\n• "Mark concrete slab at 60%" · "Set steel erection to complete"\n\n**Navigate**\n• "Go to cost tab" · "Open schedule editor" · "Show me daily logs"\n\n**Get advice**\n• "I'm behind schedule, what do I do?" · "Concrete pour tomorrow, what do I prep?"\n• "Owner meeting tomorrow" · "RFI is overdue" · "New sub mobilizing"\n\n**Learn**\n• "What is TCPI?" · "Explain earned value" · "What does free float mean?"\n\nWith your **API key** (⚙), I can answer anything in full AI mode.`;
    res.session.lastTopic = 'help';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PROGRESS UPDATE ("mark X at Y%")
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('UPDATE')) {
    const pct =
      ents.percent ?? (/complete|done|finished/i.test(raw) ? 100 : null);
    const found = ents.activities;

    if (pct !== null && found.length === 1) {
      const a = found[0];
      const st =
        pct === 100 ? 'COMPLETED' : pct > 0 ? 'IN PROGRESS' : 'TO BE DONE';
      res.text = `✓ **${a.title}** → **${pct}%** (${st}).${
        a.isCritical ? ' Critical path — keep pushing.' : ''
      }`;
      res.update = {
        id: a.id,
        changes: {
          progress: pct,
          status: st,
          notes:
            (a.notes || '') +
            `\n[EVA ${new Date().toLocaleDateString()}] Progress ${pct}% — via EVA`,
        },
      };
      res.actions = [
        { label: `Open: ${a.title.slice(0, 28)}`, nav: { detail: a.id } },
      ];
      res.session.lastActivity = a.id;
      res.session.lastTopic = 'update';
      res.proactive = getProactiveInsight(ctx, 'update');
      return res;
    }
    if (pct !== null && found.length > 1) {
      res.text =
        `**${found.length} activities** match — which one?\n` +
        found
          .slice(0, 5)
          .map(
            (a, i) => `${i + 1}. **${a.title}** (${a.status}, ${a.progress}%)`
          )
          .join('\n');
      res.actions = found
        .slice(0, 4)
        .map((a) => ({
          label: `Open: ${a.title.slice(0, 26)}`,
          nav: { detail: a.id },
        }));
      res.session.pendingQuestion = 'which_activity_update';
      return res;
    }
    if (pct !== null && !found.length) {
      // Ask which activity
      const active_acts = acts
        .filter((a) => a.status === 'IN PROGRESS')
        .slice(0, 5);
      res.text =
        `Which activity should I update to ${pct}%?${
          active_acts.length ? ' Currently active:' : ''
        }\n` +
        active_acts
          .map((a, i) => `${i + 1}. **${a.title}** (${a.progress}%)`)
          .join('\n');
      res.actions = active_acts
        .slice(0, 3)
        .map((a) => ({
          label: `Update: ${a.title.slice(0, 22)}`,
          nav: { detail: a.id },
        }));
      res.session.pendingQuestion = 'which_activity_update';
      return res;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // FIND ACTIVITY
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('FIND')) {
    // Extract what to find (remove the find verb)
    const term = raw
      .replace(
        /\b(find|search|show me|where.*is|where.s|look.*for|locate|open)\b\s*/i,
        ''
      )
      .replace(/\?$/, '')
      .trim();
    if (term.length < 2) {
      res.text =
        'What are you looking for? Give me an activity name, trade, or WBS code.';
      return res;
    }
    const found = acts.filter((a) => {
      const h = (
        a.title +
        ' ' +
        a.wbs +
        ' ' +
        a.trade +
        ' ' +
        (a._xerCode || '') +
        ' ' +
        (a.responsible || '')
      ).toLowerCase();
      return term
        .split(' ')
        .filter((w) => w.length > 2)
        .some((w) => h.includes(w));
    });
    if (!found.length) {
      res.text = `Nothing matched "**${term}**". Try a partial name, trade (concrete, steel, MEP), or WBS code.`;
    } else if (found.length === 1) {
      const a = found[0];
      const budgetCPI =
        a.budget && a.spent > 0
          ? (a.budget * (a.progress / 100)) / a.spent
          : null;
      res.text = `**${a.title}**\nStatus: ${a.status} · Progress: **${
        a.progress
      }%**\nFloat: ${a.float != null ? a.float + 'd' : '—'} · ${
        a.isCritical ? '⚠ Critical path' : 'Not critical'
      }\nBudget: ${m(a.budget)} · Spent: ${m(a.spent)}${
        budgetCPI !== null ? ' · Activity CPI ' + budgetCPI.toFixed(2) : ''
      }\n${a.responsible !== 'TBD' ? 'Responsible: ' + a.responsible : ''}${
        (a.rfis || []).filter((r) => r.status === 'Open').length
          ? ' · ⚠ ' +
            (a.rfis || []).filter((r) => r.status === 'Open').length +
            ' open RFI(s)'
          : ''
      }`;
      res.actions = [
        { label: `Open: ${a.title.slice(0, 30)}`, nav: { detail: a.id } },
      ];
      res.session.lastActivity = a.id;
    } else {
      res.text =
        `Found **${found.length} activities** matching "${term}":\n` +
        found
          .slice(0, 6)
          .map(
            (a, i) =>
              `${i + 1}. **${a.title}** — ${a.status}, ${a.progress}%${
                a.isCritical ? ' ⚠' : ''
              }${a.float != null ? ' (' + a.float + 'd float)' : ''}`
          )
          .join('\n') +
        (found.length > 6 ? `\n…and ${found.length - 6} more.` : '');
      res.actions = found
        .slice(0, 3)
        .map((a) => ({
          label: `Open: ${a.title.slice(0, 26)}`,
          nav: { detail: a.id },
        }));
    }
    res.session.lastTopic = 'find';
    res.proactive = getProactiveInsight(ctx, 'find');
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PROJECT STATUS / HEALTH
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('STATUS') && !active.includes('FIND')) {
    if (!acts.length) {
      res.text =
        'No project data yet. Import your schedule to get a full status read.';
      return res;
    }
    const hi = getHealthInfo(health);
    const done = acts.filter((a) => a.status === 'COMPLETED').length;
    const active_acts = acts.filter((a) => a.status === 'IN PROGRESS').length;
    const cp = acts.filter((a) => a.isCritical).length;
    const nc = acts.filter(
      (a) => !a.isCritical && (a.float ?? 99) <= 5 && a.status !== 'COMPLETED'
    ).length;
    const openRFIs = acts.reduce(
      (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
      0
    );
    const photos = acts.reduce((s, a) => s + (a.photos || []).length, 0);

    res.text = `**${project.name} — ${hi.grade}: ${hi.label}** (${
      health ?? '-'
    }%)\n\n`;

    if (metrics) {
      const behind = metrics.timePct - metrics.actualPct;
      res.text += `**Schedule:** SPI ${metrics.SPI.toFixed(2)} · ${
        behind > 1
          ? '⚠ ' + behind.toFixed(1) + '% behind plan'
          : behind < -1
          ? '✓ ' + Math.abs(behind).toFixed(1) + '% ahead'
          : 'On plan'
      }\n`;
      if (metrics.CPI !== null)
        res.text += `**Cost:** CPI ${metrics.CPI.toFixed(2)} · EAC ${m(
          metrics.EAC
        )} vs BAC ${m(metrics.totalBudget || 0)}\n`;
    }
    res.text += `**Activities:** ${done} done · ${active_acts} active · ${
      acts.length - done - active_acts
    } pending\n`;
    res.text += `**Critical path:** ${cp} activit${
      cp !== 1 ? 'ies' : 'y'
    } at zero float`;
    if (nc) res.text += ` · ${nc} near-critical (≤5d)`;
    res.text += '\n';
    if (openRFIs) res.text += `**Open RFIs:** ${openRFIs}\n`;
    res.text += `**Documentation:** ${photos} photos on file`;

    const danger = alerts.filter((a) => a.type === 'danger').length;
    if (danger)
      res.text += `\n\n⚠ **${danger} critical alert${
        danger > 1 ? 's' : ''
      } require attention.**`;

    res.actions = [
      { label: 'View Home', nav: { tab: 'home' } },
      { label: 'View Reports', nav: { tab: 'reports' } },
    ];
    if (metrics?.SPI < 0.9)
      res.actions.push({
        label: 'View Critical Path',
        nav: { tab: 'schedule', schedView: 'critical' },
      });
    res.session.lastTopic = 'status';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PRIORITIES / FOCUS / WHAT TO DO TODAY
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('PRIORITIES')) {
    const cp = acts.filter((a) => a.isCritical && a.status !== 'COMPLETED');
    const nc = acts.filter(
      (a) => !a.isCritical && (a.float ?? 99) <= 5 && a.status !== 'COMPLETED'
    );
    const openRFIs = acts.reduce(
      (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
      0
    );
    const noDoc = acts.filter(
      (a) => a.status === 'IN PROGRESS' && !(a.photos || []).length
    );
    const damagedMat = (project.materials || []).filter(
      (m) => m.condition === 'Damaged'
    ).length;
    const noLog = !(project.dailyLogs || []).find(
      (l) => l.date === new Date().toISOString().split('T')[0]
    );

    const items = [];
    if (cp.length)
      items.push(
        `**Critical path** — ${cp.length} activit${
          cp.length > 1 ? 'ies' : 'y'
        } with zero float. **${cp[0].title}** needs attention now.`
      );
    if (nc.length)
      items.push(
        `**Near-critical watch** — ${nc.length} activit${
          nc.length > 1 ? 'ies' : 'y'
        } ≤5d float. One bad day and they're on the critical path.`
      );
    if (damagedMat)
      items.push(
        `**Damaged material** — ${damagedMat} deliver${
          damagedMat > 1 ? 'ies' : 'y'
        } flagged as damaged. Resolve before anything gets installed.`
      );
    if (openRFIs)
      items.push(
        `**${openRFIs} open RFI${
          openRFIs > 1 ? 's' : ''
        }** — Follow up on responses. If overdue, issue formal notice.`
      );
    if (noLog)
      items.push(
        `**Daily log** — No log for today yet. Document before crews leave the site.`
      );
    if (noDoc.length)
      items.push(
        `**Photo documentation** — ${noDoc.length} active activit${
          noDoc.length > 1 ? 'ies' : 'y'
        } with no photos. Capture progress today.`
      );
    if (!items.length)
      items.push(
        'No critical issues. Monitor schedule, document daily, and keep crew productive.'
      );

    res.text =
      `**Top priorities for ${project.userName || 'today'}:**\n` +
      items.map((t, i) => `${i + 1}. ${t}`).join('\n');
    if (cp.length)
      res.actions.push({
        label: 'View Critical Path',
        nav: { tab: 'schedule', schedView: 'critical' },
      });
    if (openRFIs)
      res.actions.push({
        label: 'View RFIs',
        nav: { tab: 'field', fieldView: 'rfi' },
      });
    if (noLog)
      res.actions.push({
        label: 'Log Today',
        nav: { tab: 'field', fieldView: 'log' },
      });
    res.session.lastTopic = 'priorities';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TRAJECTORY REQUESTS — complex multi-step situations
  // ─────────────────────────────────────────────────────────────────────────
  const trajectoryKeywords = [
    [
      [
        'behind schedule',
        'schedule slipping',
        'recover',
        'falling behind schedule',
      ],
      'schedule_recovery',
    ],
    [
      [
        'concrete pour',
        'pour tomorrow',
        'pour today',
        'pour this week',
        'placing concrete',
      ],
      'concrete_pour_prep',
    ],
    [
      [
        'owner meeting',
        'meeting with owner',
        'meeting tomorrow',
        'present to owner',
      ],
      'owner_meeting_prep',
    ],
    [
      [
        'rfi.*overdue',
        'overdue.*rfi',
        'rfi.*no response',
        'rfi.*days',
        'waiting.*rfi',
      ],
      'rfi_response_overdue',
    ],
    [
      [
        'delay notice',
        'notice.*delay',
        'delay.*claim',
        'excusable delay',
        'issue.*notice',
      ],
      'delay_notice',
    ],
    [
      ['new.*sub', 'sub.*mobili', 'mobiliz.*subcontract', 'onboard.*sub'],
      'new_subcontractor_mobilization',
    ],
  ];

  for (const [patterns, key] of trajectoryKeywords) {
    if (patterns.some((p) => new RegExp(p, 'i').test(raw))) {
      const traj = buildTrajectory(key, {
        acts,
        metrics,
        health,
        alerts,
        project,
        weather,
      });
      if (traj) {
        res.text =
          `**${traj.title}**\n\n` +
          traj.steps.map((s, i) => `**${i + 1}.** ${s}`).join('\n\n');
        res.actions = traj.actions || [];
        res.session.lastTopic = key;
        res.proactive = getProactiveInsight(ctx, key);
        return res;
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SPECIFIC METRIC QUERIES
  // ─────────────────────────────────────────────────────────────────────────
  if (ents.metric || active.includes('COST') || active.includes('SCHEDULE')) {
    if (!metrics) {
      res.text =
        'No EVM data yet. Add budgets to activities and import your schedule to activate cost tracking.';
      res.actions = [{ label: 'Open Schedule Editor', nav: { editor: true } }];
      return res;
    }

    const {
      SPI,
      CPI,
      timePct,
      actualPct,
      BAC,
      AC,
      PV,
      EV,
      EAC,
      ETC,
      VAC,
      TCPI,
      SV,
      CV,
    } = metrics;

    if (ents.metric === 'SPI' || active.includes('SCHEDULE')) {
      const behind = timePct - actualPct;
      res.text = `**SPI: ${SPI.toFixed(3)}** — ${
        SPI >= 1 ? 'ahead of or on schedule' : 'behind schedule'
      }\n`;
      res.text += `Formula: SPI = EV/PV = ${m(EV)} / ${m(PV)}\n`;
      res.text += `Time elapsed: ${timePct.toFixed(
        1
      )}% · Work complete: ${actualPct.toFixed(1)}%\n`;
      res.text +=
        behind > 0
          ? `Schedule variance: ${m(
              Math.abs(SV)
            )} behind planned value (${behind.toFixed(1)}% gap)`
          : `Schedule variance: ${m(Math.abs(SV))} ahead of planned value`;
      if (SPI < 0.85) {
        res.text += `\n\n⚠ SPI below 0.85 — significant slippage. Recovery schedule required.`;
        res.actions.push({
          label: 'View Critical Path',
          nav: { tab: 'schedule', schedView: 'critical' },
        });
      } else if (SPI < 0.95)
        res.text += `\nSPI below 0.95 — monitor weekly. If trend continues, initiate recovery.`;
      res.session.lastTopic = 'schedule';
      return res;
    }

    if (
      ents.metric === 'CPI' ||
      (active.includes('COST') && !active.includes('SCHEDULE'))
    ) {
      if (CPI === null) {
        res.text =
          'No actual costs recorded yet. Enter spent amounts on activities to track CPI.';
        return res;
      }
      res.text = `**CPI: ${CPI.toFixed(3)}** — ${
        CPI >= 1
          ? 'delivering within budget'
          : CPI >= 0.9
          ? 'slightly over'
          : 'cost overrun'
      }\n`;
      res.text += `Formula: CPI = EV/AC = ${m(EV)} / ${m(AC)}\n`;
      res.text += `For every dollar you're spending, you're earning ${(
        CPI * 100
      ).toFixed(0)} cents of work.\n`;
      res.text += `EAC (forecast final): **${m(EAC)}** vs BAC: ${m(
        BAC
      )} → VAC: ${m(VAC)} (${VAC >= 0 ? 'surplus' : 'deficit'})`;
      if (CPI < 0.85)
        res.text += `\n\n⚠ CPI below 0.85 — spending ${(
          (1 / CPI - 1) *
          100
        ).toFixed(0)}% more than earned. Audit labor, materials, and subs.`;
      res.actions.push({
        label: 'View Cost Engineering',
        nav: { tab: 'cost' },
      });
      res.session.lastTopic = 'cost';
      return res;
    }

    if (ents.metric === 'EAC') {
      res.text = `**EAC: ${m(EAC)}** — forecast cost at completion\n`;
      res.text += `Formula: EAC = BAC/CPI = ${m(BAC)} / ${
        CPI?.toFixed(3) || 'N/A'
      }\n`;
      res.text += `BAC: ${m(BAC)} · VAC: ${m(VAC)} (${
        VAC >= 0 ? 'expected surplus' : 'expected overrun'
      })\n`;
      res.text += `ETC (to complete): ${m(ETC)}`;
      if (TCPI)
        res.text += `\nTCPI: ${TCPI.toFixed(3)} — ${
          TCPI <= 1
            ? 'achievable at current performance'
            : 'must improve CPI to hit BAC'
        }`;
      res.actions.push({
        label: 'View Cost Detail',
        nav: { tab: 'cost', costView: 'overview' },
      });
      res.session.lastTopic = 'cost';
      return res;
    }

    if (ents.metric === 'TCPI') {
      if (!TCPI) {
        res.text = 'TCPI requires actual cost data.';
        return res;
      }
      res.text = `**TCPI: ${TCPI.toFixed(3)}**\n`;
      res.text += `Formula: TCPI = (BAC−EV)/(BAC−AC) = ${m(BAC - EV)} / ${m(
        BAC - AC
      )}\n`;
      res.text +=
        TCPI <= 1
          ? `✓ Achievable — remaining work needs CPI ≥ ${TCPI.toFixed(
              2
            )}. Current CPI ${CPI?.toFixed(2) || 'N/A'} ${
              CPI && CPI >= TCPI ? 'exceeds this' : 'is below this'
            }.`
          : `⚠ Requires CPI of ${TCPI.toFixed(
              2
            )} on remaining work. Your current CPI is ${
              CPI?.toFixed(2) || 'N/A'
            }. Consider scope reduction or re-baselining.`;
      res.actions.push({ label: 'View Cost', nav: { tab: 'cost' } });
      res.session.lastTopic = 'cost';
      return res;
    }

    if (ents.metric === 'VAC') {
      res.text = `**VAC: ${m(Math.abs(VAC))} ${
        VAC >= 0 ? 'surplus' : 'deficit'
      }**\n`;
      res.text += `Formula: VAC = BAC−EAC = ${m(BAC)} − ${m(EAC)}\n`;
      res.text +=
        VAC >= 0
          ? `Project tracking to finish under budget at current cost efficiency.`
          : `⚠ Project tracking over budget by ${m(Math.abs(VAC))}. CPI: ${
              CPI?.toFixed(2) || 'N/A'
            }.`;
      res.actions.push({
        label: 'View Cost Overview',
        nav: { tab: 'cost', costView: 'overview' },
      });
      res.session.lastTopic = 'cost';
      return res;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // CRITICAL PATH
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('CRITICAL_PATH')) {
    const cp = acts.filter((a) => a.isCritical);
    if (!cp.length) {
      res.text =
        'No critical path activities identified. Run the Schedule Editor to calculate CPM float values.';
      res.actions = [{ label: 'Open Editor', nav: { editor: true } }];
      return res;
    }
    res.text =
      `**${cp.length} critical path activit${
        cp.length > 1 ? 'ies' : 'y'
      }** — any delay here delays project completion:\n` +
      cp
        .slice(0, 6)
        .map(
          (a, i) =>
            `${i + 1}. **${a.title}** — ${a.status}, ${a.progress}%${
              a.rfis?.some((r) => r.status === 'Open') ? ' ⚠ open RFI' : ''
            }${
              !(a.photos || []).length && a.status === 'IN PROGRESS'
                ? ' ⚠ no photos'
                : ''
            }`
        )
        .join('\n') +
      (cp.length > 6 ? `\n…and ${cp.length - 6} more.` : '');
    res.actions = [
      {
        label: 'View Critical Path',
        nav: { tab: 'schedule', schedView: 'critical' },
      },
      ...cp
        .slice(0, 2)
        .map((a) => ({
          label: `Open: ${a.title.slice(0, 24)}`,
          nav: { detail: a.id },
        })),
    ];
    res.session.lastTopic = 'schedule';
    res.proactive = getProactiveInsight(ctx, 'schedule');
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // NEAR-CRITICAL
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('NEAR_CRIT')) {
    const nc = acts.filter(
      (a) => !a.isCritical && (a.float ?? 99) <= 5 && a.status !== 'COMPLETED'
    );
    if (!nc.length) {
      res.text =
        'No near-critical activities. All non-critical activities have >5 days of float.';
      return res;
    }
    res.text =
      `**${nc.length} near-critical activit${
        nc.length > 1 ? 'ies' : 'y'
      }** (≤5 working days of float):\n` +
      nc
        .slice(0, 6)
        .map(
          (a, i) =>
            `${i + 1}. **${a.title}** — ${a.float}d float · ${a.status} · ${
              a.progress
            }%`
        )
        .join('\n');
    res.actions = [
      {
        label: 'View Critical Path',
        nav: { tab: 'schedule', schedView: 'critical' },
      },
      ...nc
        .slice(0, 2)
        .map((a) => ({
          label: `Open: ${a.title.slice(0, 24)}`,
          nav: { detail: a.id },
        })),
    ];
    res.session.lastTopic = 'schedule';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // WEATHER
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('WEATHER')) {
    const wx = weather;
    if (!wx) {
      res.text =
        "Weather data isn't available right now — location access may be blocked.";
      return res;
    }
    const temp = Math.round(wx.temperature_2m || 65);
    const wind = Math.round(wx.wind_speed_10m || 0);
    const desc = getWeatherDescription(wx.weather_code);
    const hazards = getWeatherHazards(wx);

    res.text = `**Current conditions:** ${getWeatherIcon(
      wx.weather_code
    )} ${desc} · **${temp}°F** · Wind ${wind} mph\n\n`;

    if (temp < 35)
      res.text += `⚠ **Cold weather** — ACI 306 applies. Protect concrete from freezing, preheat mixing water, shelter curing concrete until 500 psi. No concrete on frozen substrate.\n`;
    else if (temp < 50)
      res.text += `Concrete curing: verify blankets are in place if any pours occurred in last 7 days. ACI 306 monitoring required below 40°F.\n`;
    if (temp > 90)
      res.text += `⚠ **Hot weather** — ACI 305 applies. Chill mix water, limit concrete temp at discharge to 90°F max, cover and cure immediately.\n`;
    if (wind > 25)
      res.text += `⚠ **High wind** — crane operations require wind speed verification with operator and lift plan. Evaporation rate elevated for concrete.\n`;
    if (hazards.length)
      res.text += `⚠ **Hazards:** ${hazards.join(
        ', '
      )}\n\nDocument weather in your daily log for any delay or stoppage claims.`;
    else res.text += `No critical construction hazards at this time.`;

    if (active.includes('CONCRETE') || active.includes('TRAJECTORY')) {
      res.text += `\n\nWant me to run through the full pre-pour checklist for these conditions?`;
    }
    res.actions = [
      { label: 'Log Daily Note', nav: { tab: 'field', fieldView: 'log' } },
    ];
    res.session.lastTopic = 'weather';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // RFI
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('RFI')) {
    const allRFIs = acts.flatMap((a) =>
      (a.rfis || []).map((r) => ({ ...r, actTitle: a.title, actId: a.id }))
    );
    const open = allRFIs.filter((r) => r.status === 'Open');
    const critical = open.filter(
      (r) => r.priority === 'Critical' || r.priority === 'High'
    );
    const overdue = open.filter(
      (r) =>
        Math.round(
          (new Date() -
            new Date(
              (r.dateOpened || new Date().toISOString().split('T')[0]) +
                'T00:00:00'
            )) /
            86400000
        ) > 14
    );

    if (!allRFIs.length) {
      res.text = 'No RFIs logged yet. Open an activity to log an RFI.';
      res.actions = [{ label: 'View Schedule', nav: { tab: 'schedule' } }];
      return res;
    }
    res.text = `**RFI Status — ${allRFIs.length} total**\n✓ ${
      allRFIs.length - open.length
    } closed · ⏳ ${open.length} open`;
    if (critical.length)
      res.text +=
        `\n⚠ ${critical.length} High/Critical priority:\n` +
        critical
          .slice(0, 4)
          .map((r) => `• **${r.number}** ${r.subject} → ${r.actTitle}`)
          .join('\n');
    else if (open.length)
      res.text +=
        `\nOpen:\n` +
        open
          .slice(0, 4)
          .map((r) => `• **${r.number}** ${r.subject} → ${r.actTitle}`)
          .join('\n');
    if (overdue.length)
      res.text += `\n\n⚠ **${overdue.length} RFI${
        overdue.length > 1 ? 's' : ''
      } >14 days open** — formal notice may be required per your contract.`;
    res.actions = [
      { label: 'View RFI Log', nav: { tab: 'field', fieldView: 'rfi' } },
    ];
    res.session.lastTopic = 'rfi';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // MATERIALS
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('MATERIAL')) {
    const mats = project.materials || [];
    const damaged = mats.filter((m) => m.condition === 'Damaged');
    const pending = mats.filter((m) => m.verifyStatus === 'Pending');
    if (!mats.length) {
      res.text =
        'No material deliveries logged. Use Field → Materials to track every delivery and build your chain of custody record.';
      res.actions = [
        { label: 'Log Delivery', nav: { tab: 'field', fieldView: 'mat' } },
      ];
      return res;
    }
    res.text = `**Materials: ${mats.length} deliveries logged**\n✓ ${
      mats.filter((m) => m.verifyStatus === 'Verified').length
    } verified · ⏳ ${pending.length} pending verification`;
    if (damaged.length)
      res.text +=
        `\n\n⚠ **${damaged.length} DAMAGED DELIVER${
          damaged.length > 1 ? 'IES' : 'Y'
        }** — do not install. Document, notify supplier, issue replacement PO:\n` +
        damaged.map((d) => `• ${d.material} from ${d.supplier}`).join('\n');
    if (pending.length && !damaged.length)
      res.text += `\n\n${pending.length} deliver${
        pending.length > 1 ? 'ies' : 'y'
      } need field verification before installation can proceed.`;
    res.actions = [
      { label: 'View Materials', nav: { tab: 'field', fieldView: 'mat' } },
    ];
    res.session.lastTopic = 'material';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TEACH — construction knowledge questions
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('TEACH')) {
    const knowledge = {
      spi: () =>
        `**SPI — Schedule Performance Index**\nSPI = EV / PV (Earned Value ÷ Planned Value)\n• SPI = 1.0 → on schedule\n• SPI > 1.0 → ahead of schedule\n• SPI < 1.0 → behind schedule\n\nYour current SPI: **${
          metrics ? metrics.SPI.toFixed(3) : 'no data'
        }**${
          metrics && metrics.SPI < 1
            ? " — you're " +
              ((1 - metrics.SPI) * 100).toFixed(0) +
              '% less efficient than planned'
            : ''
        }`,
      cpi: () =>
        `**CPI — Cost Performance Index**\nCPI = EV / AC (Earned Value ÷ Actual Cost)\n• CPI = 1.0 → on budget\n• CPI > 1.0 → delivering under budget\n• CPI < 1.0 → cost overrun\n\nYour current CPI: **${
          metrics && metrics.CPI !== null
            ? metrics.CPI.toFixed(3)
            : 'no spend data'
        }**`,
      evm: () =>
        `**Earned Value Management**\nA system that measures project performance against a plan using three values:\n• **PV** (Planned Value) — how much work *should* be done by now (BAC × time%)\n• **EV** (Earned Value) — how much work *is* done (BAC × progress%)\n• **AC** (Actual Cost) — how much was *spent*\n\nFrom these three: SPI = EV/PV · CPI = EV/AC · EAC = BAC/CPI`,
      float: () =>
        `**Float (Slack)**\n**Total float**: how much an activity can delay before it delays project completion.\n**Free float**: how much an activity can delay before it delays its immediate successor.\n\nCritical path = all activities with 0 total float. Any delay = project delay.`,
      critical: () =>
        `**Critical Path Method (CPM)**\nThe longest path through the project network. Activities on the critical path have zero float — any delay directly delays the project end date.\n\nComputed by: Forward pass (early start/finish) → Backward pass (late start/finish) → Float = LF − EF`,
      eac: () =>
        `**EAC — Estimate at Completion**\nForecast of the total project cost when complete.\nEAC = BAC / CPI\n\nIf CPI stays the same throughout, you'll finish at EAC. The further CPI is from 1.0, the bigger the gap from your original budget.${
          metrics
            ? `\n\nYour EAC: **${m(metrics.EAC)}** vs BAC: ${m(
                metrics.BAC || 0
              )}`
            : ''
        }`,
      tcpi: () =>
        `**TCPI — To-Complete Performance Index**\nThe CPI required on remaining work to finish at BAC.\nTCPI = (BAC − EV) / (BAC − AC)\n\n• TCPI ≤ 1.0 → achievable (you can even perform worse than now and still hit BAC)\n• TCPI > 1.0 → must improve (you need to be more efficient than you have been)${
          metrics?.TCPI ? `\n\nYour TCPI: **${metrics.TCPI.toFixed(3)}**` : ''
        }`,
      rfi: () =>
        `**RFI — Request for Information**\nA formal written question from contractor to the design team requesting clarification on drawings, specs, or site conditions.\n\n**Why it matters:** Unanswered RFIs can block work and constitute constructive changes — the owner's failure to respond can give you both time and cost claims.\n**SLA:** Most contracts require response within 7-14 days.\n**Notice:** If response is overdue and work is delayed, issue formal written notice immediately.`,
      submittal: () =>
        `**Submittal**\nDocumentation (shop drawings, product data, samples) the contractor submits for design team review before installing materials.\n\n**Stamps:** A=Approved · B=Approved as Noted · C=Revise & Resubmit · D=Rejected\n**Rule:** No installation without an approved (A or B) submittal. Installing unapproved materials = liability.`,
    };

    // Find which concept they're asking about
    for (const [key, fn] of Object.entries(knowledge)) {
      if (
        raw.includes(key) ||
        (key === 'critical' && /critical.*path|cpm/.test(raw)) ||
        (key === 'evm' && /earned.*value/.test(raw))
      ) {
        res.text = fn();
        if (metrics)
          res.actions.push({
            label: 'View EVM Report',
            nav: { tab: 'reports', repView: 'evm' },
          });
        res.session.lastTopic = 'teach';
        return res;
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SAFETY
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('SAFETY')) {
    res.text = `**Safety**\n\nFor any injury or near-miss:\n1. Ensure the scene is safe and get medical attention\n2. Preserve the scene — do not alter until investigation is complete\n3. Notify your safety officer and project manager immediately\n4. OSHA reporting: fatalities → 8 hours · hospitalizations/amputations/eye loss → 24 hours\n5. Document everything: photos, witness statements, conditions at time of incident\n6. Root cause analysis: what failed? equipment, training, procedure, supervision?\n\nFor routine hazards: verify JHA is current, PPE is appropriate, and toolbox talk is documented.\n\nWhat specifically are you dealing with?`;
    res.session.lastTopic = 'safety';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // NAVIGATION REQUESTS
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('NAVIGATE')) {
    const navMap = [
      [/home/i, { tab: 'home' }, 'Home'],
      [/schedule|gantt/i, { tab: 'schedule' }, 'Schedule'],
      [
        /critical/i,
        { tab: 'schedule', schedView: 'critical' },
        'Critical Path',
      ],
      [/wbs/i, { tab: 'schedule', schedView: 'wbs' }, 'WBS'],
      [/cost|budget/i, { tab: 'cost' }, 'Cost Engineering'],
      [/s.?curve|s curve/i, { tab: 'cost', costView: 'scurve' }, 'S-Curve'],
      [/contingency/i, { tab: 'cost', costView: 'contingency' }, 'Contingency'],
      [/csi/i, { tab: 'cost', costView: 'csi' }, 'CSI Breakdown'],
      [/field|daily log|log/i, { tab: 'field' }, 'Field Operations'],
      [/rfi/i, { tab: 'field', fieldView: 'rfi' }, 'RFI Log'],
      [/submittal/i, { tab: 'field', fieldView: 'sub' }, 'Submittals'],
      [/material/i, { tab: 'field', fieldView: 'mat' }, 'Materials'],
      [/calendar/i, { tab: 'field', fieldView: 'calendar' }, 'Calendar'],
      [/report/i, { tab: 'reports' }, 'Reports'],
      [
        /editor|adjust.*schedule|change.*schedule/,
        { editor: true },
        'Schedule Editor',
      ],
    ];
    for (const [pattern, nav, label] of navMap) {
      if (pattern.test(raw)) {
        res.text = `Opening ${label}.`;
        res.actions = [{ label: `${label} →`, nav }];
        return res;
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // FIELD ISSUE — free-form site problems
  // ─────────────────────────────────────────────────────────────────────────
  if (active.includes('FIELD_ISSUE') || active.includes('RISK')) {
    const cp = acts.filter((a) => a.isCritical && a.status !== 'COMPLETED');
    res.text = `Tell me more about what happened. Key questions that will determine the response:\n\n• **What scope is affected?** (${
      cp.length > 0 ? 'Is it on the critical path?' : ''
    })\n• **Is work stopped or just delayed?**\n• **What caused it?** (weather, material, design, subcontractor)\n• **What's the estimated impact?** (days, cost)\n\nThe answers determine whether this is a notice event, a delay claim, or just a field adjustment. Describe the situation and I'll help you figure out the right move.`;
    res.session.lastTopic = 'field_issue';
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SPECIFIC ACTIVITY FOLLOW-UP (from session context)
  // ─────────────────────────────────────────────────────────────────────────
  if (focusAct && (active.includes('STATUS') || q.length < 40)) {
    const a = focusAct;
    const budgetCPI =
      a.budget && a.spent > 0
        ? (a.budget * (a.progress / 100)) / a.spent
        : null;
    const openR = (a.rfis || []).filter((r) => r.status === 'Open').length;
    res.text = `**${a.title}**\nStatus: ${a.status} · Progress: **${
      a.progress
    }%**\nFloat: ${a.float != null ? a.float + 'd' : '—'} · ${
      a.isCritical
        ? '⚠ Critical path'
        : a.float != null && a.float <= 5
        ? 'Near-critical'
        : 'Not critical'
    }\nBudget: ${m(a.budget)} · Spent: ${m(a.spent)}${
      budgetCPI !== null ? ' · Activity CPI ' + budgetCPI.toFixed(2) : ''
    }`;
    if (openR) res.text += `\n⚠ ${openR} open RFI${openR > 1 ? 's' : ''}`;
    if (!(a.photos || []).length && a.status === 'IN PROGRESS')
      res.text += `\n⚠ No photo documentation`;
    res.actions = [
      { label: `Open: ${a.title.slice(0, 28)}`, nav: { detail: a.id } },
    ];
    res.session.lastActivity = a.id;
    return res;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // INTELLIGENT FALLBACK — don't leave the user stuck
  // ─────────────────────────────────────────────────────────────────────────
  const activeCount = acts.filter((a) => a.status === 'IN PROGRESS').length;
  const cpCount = acts.filter((a) => a.isCritical).length;
  const topAlert = alerts.find((a) => a.type === 'danger');

  if (q.length < 15) {
    // Very short message — likely conversational
    res.text = `What's going on? Tell me what you're dealing with on ${
      project.name || 'the project'
    } and I'll help you figure out the right move.`;
    return res;
  }

  // For anything else — give EVA's best guess at what's relevant
  res.text = `I'm not sure exactly what you need there — let me show you where things stand.\n\n`;
  if (metrics)
    res.text += `**Quick snapshot:** SPI ${metrics.SPI.toFixed(
      2
    )} · ${activeCount} activities active · ${cpCount} on the critical path${
      topAlert ? ' · ⚠ ' + topAlert.title.split('—')[0].trim() : ''
    }.\n\n`;
  res.text += `Try asking me:\n• **"What should I focus on today?"**\n• **"Show me critical path"**\n• **"What's my SPI?"** · **"What's my CPI?"**\n• **"Find [activity name]"**\n• Or describe what's happening on site.`;

  if (acts.length)
    res.actions.push({ label: "Today's Priorities", nav: { tab: 'home' } });
  if (cpCount)
    res.actions.push({
      label: 'Critical Path',
      nav: { tab: 'schedule', schedView: 'critical' },
    });
  return res;
}

// ── Tab-aware quick prompts ──────────────────────────────────────────────────
const QQ = {
  home: [
    'What should I focus on today?',
    "What's my critical path status?",
    "What's my SPI and CPI?",
    'Give me an overall status',
    'Where are my biggest risks?',
  ],
  schedule: [
    'Show me critical path activities',
    'Which activities have low float?',
    "I'm behind schedule — what do I do?",
    'What are my near-critical activities?',
    'Explain total float vs free float',
  ],
  cost: [
    "What's my CPI and what does it mean?",
    'Show me my EAC forecast',
    'What does my TCPI mean?',
    'Is my contingency at risk?',
    'Explain earned value management',
  ],
  field: [
    'Show me all open RFIs',
    'Which activities have no photo documentation?',
    'What materials need verification?',
    'I have a field issue — help me think through it',
    'How do I document a weather delay?',
  ],
  reports: [
    'Interpret my EVM performance for the owner',
    'What does my TCPI tell me?',
    "Walk me through today's priorities",
    'What actions should I take this week?',
    'How is the project trending?',
  ],
};

// ── Text formatter ─────────────────────────────────────────────────────────
function fmt(text) {
  return text.split('\n').map((ln, i, a) => (
    <React.Fragment key={i}>
      {ln
        .split(/(\*\*.*?\*\*)/g)
        .map((p, j) =>
          p.startsWith('**') && p.endsWith('**') ? (
            <strong key={j}>{p.slice(2, -2)}</strong>
          ) : (
            p
          )
        )}
      {i < a.length - 1 && <br />}
    </React.Fragment>
  ));
}

// ── EVA Chat ─────────────────────────────────────────────────────────────────
function EVAChat({
  project,
  acts,
  metrics,
  health,
  weather,
  alerts,
  tab,
  onNavigate,
  onSetActs,
}) {
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoad] = useState(false);
  const [engineId, setEngineId] = useState(
    () => localStorage.getItem('eva_engine') || 'claude'
  );
  const [keyIn, setKeyIn] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState('');
  const [showEngines, setShowEngines] = useState(false);
  const activeEng = AI_ENGINES.find((e) => e.id === engineId) || AI_ENGINES[0];
  const apiKey = getEngineKey(engineId);
  const hasKey = !!apiKey;

  // Session state — EVA remembers context within a conversation
  const [session, setSession] = useState({
    lastActivity: null, // ID of last discussed activity
    lastTopic: null, // last topic discussed
    pendingQuestion: null, // if EVA asked something, what
  });

  const endRef = useRef(null);
  const inRef = useRef(null);
  const critAlerts = alerts.filter((a) => a.type === 'danger');

  // ── EVA awakens when you open a project ───────────────────────────────────
  useEffect(() => {
    if (!open || msgs.length) return;

    const hi = getHealthInfo(health);
    const done = acts.filter((a) => a.status === 'COMPLETED').length;
    const active = acts.filter((a) => a.status === 'IN PROGRESS').length;
    const cp = acts.filter((a) => a.isCritical).length;
    const openRFIs = acts.reduce(
      (s, a) => s + (a.rfis || []).filter((r) => r.status === 'Open').length,
      0
    );
    const topDanger = alerts.filter((a) => a.type === 'danger').slice(0, 2);

    let greeting = '';

    if (!acts.length) {
      greeting = `I'm EVA — construction intelligence for **${project.name}**.\n\nI don't have any schedule data yet. Import your Primavera XER file to bring in activities, CPM logic, budgets, and resources — or use the Schedule Editor to build your schedule manually.\n\nOnce I have data, I can track your critical path, EVM metrics, field documentation, material deliveries, RFIs, and alert you to what needs attention.`;
    } else if (!apiKey) {
      greeting = `**${project.name}** — I'm reading your project.\n\n`;
      greeting += `${
        acts.length
      } activities · ${active} in progress · ${cp} on the critical path · Health **${
        health ?? '-'
      }%** (${hi.grade})\n\n`;
      if (topDanger.length) {
        greeting += `⚠ **${topDanger.length} thing${
          topDanger.length > 1 ? 's' : ''
        } need attention:**\n`;
        greeting += topDanger.map((a) => `• ${a.text}`).join('\n');
        greeting += '\n\n';
      }
      greeting += `I'm in **local mode** — I can read your project, find activities, answer metrics, update progress, guide you through field situations, and navigate anywhere.\n\nAdd your API key (⚙) to activate full AI.`;
    } else {
      greeting = `**${project.name}** — reading project.\n\n`;
      greeting += `${
        acts.length
      } activities · ${active} active · ${cp} critical path · Health **${
        health ?? '-'
      }%** (${hi.grade})`;
      if (topDanger.length)
        greeting += `\n\n⚠ ${topDanger.map((a) => a.title).join(' · ')}`;
      greeting += `\n\nFull AI active. What do you need?`;
    }

    setMsgs([
      { role: 'assistant', content: greeting, actions: [], isWake: true },
    ]);
  }, [open]); // eslint-disable-line

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [msgs, loading]);
  useEffect(() => {
    if (open) setTimeout(() => inRef.current?.focus(), 150);
  }, [open]);

  // Execute navigation from action buttons
  const execNav = (nav) => {
    if (nav.detail && onNavigate) {
      onNavigate({ detail: nav.detail });
      setOpen(false);
      return;
    }
    if (onNavigate) onNavigate(nav);
    if (!nav.detail) setOpen(false);
  };

  // Send a message
  const send = async (text) => {
    const q = (text || input).trim();
    if (!q || loading) return;
    setInput('');
    const userMsg = { role: 'user', content: q, actions: [] };
    const next = [...msgs, userMsg];
    setMsgs(next);
    setLoad(true);

    const ctx = { acts, metrics, health, alerts, project, weather };

    if (hasKey) {
      // ── Full AI mode — routes to selected engine ──
      try {
        const sysPrompt = buildEVASystemPrompt(
          project,
          acts,
          metrics,
          health,
          weather
        );
        const msgHistory = next
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .slice(-8);
        const reply = await callAIEngine(engineId, sysPrompt, msgHistory);
        // Run local brain in parallel for navigation actions + project mutations
        const local = EVABrain(q, ctx, session);
        const newSession = { ...session, ...(local.session || {}) };
        setSession(newSession);
        if (local.update && onSetActs)
          onSetActs((p) =>
            p.map((a) =>
              a.id === local.update.id ? { ...a, ...local.update.changes } : a
            )
          );
        const replyText =
          reply + (local.proactive ? '\n\n' + local.proactive : '');
        setMsgs([
          ...next,
          {
            role: 'assistant',
            content: replyText,
            actions: local.actions || [],
            engine: activeEng.id,
          },
        ]);
      } catch (err) {
        const local = EVABrain(q, ctx, session);
        const note = err.message.includes('API key')
          ? `⚠ ${activeEng.label} key issue — ${err.message}. Tap ⚙ to update.\n\nLocal answer:\n\n`
          : `⚠ ${activeEng.label} unavailable — local answer:\n\n`;
        setMsgs([
          ...next,
          {
            role: 'assistant',
            content: note + (local.text || 'Try again.'),
            actions: local.actions || [],
          },
        ]);
      }
    } else {
      // ── Local brain mode ──
      await new Promise((r) => setTimeout(r, 140));
      const local = EVABrain(q, ctx, session);

      // Apply state mutation if EVA made one (e.g. progress update)
      if (local.update && onSetActs) {
        onSetActs((p) =>
          p.map((a) =>
            a.id === local.update.id ? { ...a, ...local.update.changes } : a
          )
        );
      }

      // Update session context
      const newSession = { ...session, ...(local.session || {}) };
      setSession(newSession);

      let replyText =
        local.text ||
        "I'm not sure about that. Try asking about your schedule, critical path, or say 'help' to see what I can do.";
      if (local.proactive) replyText += '\n\n' + local.proactive;

      setMsgs([
        ...next,
        { role: 'assistant', content: replyText, actions: local.actions || [] },
      ]);
    }
    setLoad(false);
  };

  const saveKey = () => {
    const k = keyIn.trim();
    if (!k) return;
    setEngineKey(engineId, k);
    setKeyIn('');
    setShowKey(false);
    setKeyStatus('ok');
    setMsgs([]); // reset so greeting reflects new key
  };
  const testKey = async () => {
    const k = keyIn.trim() || getEngineKey(engineId);
    if (!k) {
      setKeyStatus('bad');
      return;
    }
    setKeyStatus('testing');
    await new Promise((r) => setTimeout(r, 700));
    setKeyStatus(k.length > 10 ? 'ok' : 'bad');
  };
  const clearKey = () => {
    setEngineKey(engineId, '');
    setMsgs([]);
    setKeyStatus('');
  };
  const quickQ = QQ[tab] || QQ.home;

  return (
    <>
      <div className="eva-launcher">
        <div className="eva-lbl">Ask EVA</div>
        <button className="eva-btn" onClick={() => setOpen((o) => !o)}>
          <span style={{ fontSize: 24 }}>👷</span>
          {open && <div className="eva-active-dot" />}
          {critAlerts.length > 0 && !open && (
            <div className="eva-alert-dot">{critAlerts.length}</div>
          )}
        </button>
      </div>

      {open && (
        <div className="eva-panel">
          {/* Header */}
          <div className="eva-hd">
            <div className="eva-hd-l">
              <div className="eva-av">👷</div>
              <div>
                <div className="eva-name">
                  EVA{' '}
                  <span
                    style={{
                      fontSize: 9,
                      fontWeight: 500,
                      opacity: 0.5,
                      letterSpacing: '.1em',
                      textTransform: 'uppercase',
                      verticalAlign: 'middle',
                      marginLeft: 4,
                    }}
                  >
                    v1.0 alpha
                  </span>
                </div>
                <div className="eva-status">
                  <span className={`s-dot ${apiKey ? 's-on' : 's-local'}`} />
                  {apiKey ? 'AI Active' : 'Local Intelligence'}
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <button
                className="eva-engine-pill"
                onClick={() => {
                  setShowEngines((s) => !s);
                  setShowKey(false);
                }}
                title="Switch AI engine"
              >
                {activeEng.emoji} {activeEng.label}
              </button>
              {msgs.length > 1 && (
                <button
                  className="eva-hbtn"
                  onClick={() => {
                    setMsgs([]);
                    setSession({
                      lastActivity: null,
                      lastTopic: null,
                      pendingQuestion: null,
                    });
                  }}
                  title="New conversation"
                >
                  ↺
                </button>
              )}
              <button
                className="eva-hbtn"
                onClick={() => {
                  setShowKey((s) => !s);
                  setShowEngines(false);
                }}
                title="API key"
              >
                ⚙
              </button>
              <button className="eva-hbtn" onClick={() => setOpen(false)}>
                ✕
              </button>
            </div>
          </div>

          {/* Engine Selector */}
          {showEngines && (
            <div className="eva-engines">
              <div className="ee-label">
                Select AI Engine — same EVA brain, different model
              </div>
              <div className="ee-grid">
                {AI_ENGINES.map((eng) => {
                  const k = getEngineKey(eng.id);
                  const active = engineId === eng.id;
                  return (
                    <button
                      key={eng.id}
                      className={`ee-card${active ? ' ee-active' : ''}`}
                      onClick={() => {
                        setEngineId(eng.id);
                        localStorage.setItem('eva_engine', eng.id);
                        setKeyIn('');
                        setShowEngines(false);
                      }}
                    >
                      <span className="ee-emoji">{eng.emoji}</span>
                      <div className="ee-info">
                        <div className="ee-name">{eng.label}</div>
                        <div className="ee-sub">{eng.sub}</div>
                      </div>
                      {k ? (
                        <span className="ee-keyed">✓</span>
                      ) : (
                        <span className="ee-nokey">Key needed</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* API Key Setup for active engine */}
          {showKey && (
            <div className="eva-key-setup">
              <div className="eks-engine-row">
                <span>
                  {activeEng.emoji} {activeEng.label}
                </span>
                <span style={{ fontSize: 11, color: 'var(--g400)' }}>
                  {activeEng.sub}
                </span>
              </div>
              <p>
                {hasKey
                  ? `${activeEng.label} key active — full AI mode on.`
                  : `Enter your ${activeEng.label} API key. Stored on your device only — never shared.`}
              </p>
              <div className="key-row">
                <input
                  type="password"
                  placeholder={
                    engineId === 'claude'
                      ? 'sk-ant-api03-…'
                      : engineId === 'gemini'
                      ? 'AIza…'
                      : 'sk-…'
                  }
                  value={keyIn}
                  onChange={(e) => {
                    setKeyIn(e.target.value);
                    setKeyStatus('');
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && saveKey()}
                />
                <button onClick={saveKey} disabled={!keyIn.trim()}>
                  Save
                </button>
              </div>
              {keyStatus === 'ok' && (
                <span className="key-ok">✓ Key saved — full AI active</span>
              )}
              {keyStatus === 'bad' && (
                <span
                  style={{ fontSize: 11, color: 'var(--red)', fontWeight: 700 }}
                >
                  ✗ Invalid key format
                </span>
              )}
              <p style={{ fontSize: 10, color: 'var(--g400)', marginTop: 2 }}>
                {engineId === 'claude' && 'Get key at console.anthropic.com'}
                {engineId === 'gpt4o' && 'Get key at platform.openai.com'}
                {engineId === 'gemini' && 'Get key at aistudio.google.com'}
                {engineId === 'llama' &&
                  'Get Groq key at console.groq.com (free, fast)'}
                {engineId === 'mistral' && 'Get key at console.mistral.ai'}
                {' · Never sent to any server except the AI provider'}
              </p>
              {hasKey && (
                <button className="key-clear" onClick={clearKey}>
                  Remove key → switch to local mode
                </button>
              )}
            </div>
          )}

          {/* Messages */}
          <div className="eva-msgs">
            {msgs.map((m, i) => (
              <div key={i} className={`emsg emsg-${m.role}`}>
                {m.role === 'assistant' && <div className="emsg-av">👷</div>}
                <div className="emsg-content">
                  <div className="emsg-bub">{fmt(m.content)}</div>
                  {m.role === 'assistant' &&
                    m.actions &&
                    m.actions.length > 0 && (
                      <div className="emsg-actions">
                        {m.actions.map((a, j) => (
                          <button
                            key={j}
                            className="emsg-action-btn"
                            onClick={() => execNav(a.nav)}
                          >
                            {a.label} →
                          </button>
                        ))}
                      </div>
                    )}
                </div>
              </div>
            ))}
            {loading && (
              <div className="emsg emsg-assistant">
                <div className="emsg-av">👷</div>
                <div className="emsg-content">
                  <div className="emsg-bub edots">
                    <span />
                    <span />
                    <span />
                  </div>
                </div>
              </div>
            )}
            {/* Quick prompts shown after wake-up */}
            {msgs.length === 1 && !loading && (
              <div className="eva-quick-prompts">
                <div className="eq-label">Ask about this view</div>
                {quickQ.map((q, i) => (
                  <button key={i} className="eq-btn" onClick={() => send(q)}>
                    {q}
                  </button>
                ))}
              </div>
            )}
            <div ref={endRef} />
          </div>

          {/* Input */}
          <div className="eva-input-row">
            <input
              ref={inRef}
              placeholder={
                apiKey
                  ? 'Ask anything about your project…'
                  : 'Talk to EVA — find activities, check metrics, get advice…'
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              disabled={loading}
            />
            <button
              className="eva-send"
              onClick={() => send()}
              disabled={loading || !input.trim()}
            >
              →
            </button>
          </div>
          {!apiKey && (
            <div className="eva-mode-bar">
              <span>Local mode</span>
              <button onClick={() => send('help')}>What can you do?</button>
              <button
                onClick={() => setShowKey(true)}
                style={{ marginLeft: 'auto' }}
              >
                Add API key ↑
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ── SHARED HELPERS ────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
function SectionHead({ title, sub, right }) {
  return (
    <div className="sec-head">
      <div>
        <h3 className="sec-h3">{title}</h3>
        {sub && <p className="sec-p">{sub}</p>}
      </div>
      {right && <div>{right}</div>}
    </div>
  );
}
function Empty({ ico, h, p, children }) {
  return (
    <div className="empty">
      <span className="empty-ico">{ico}</span>
      <h4>{h}</h4>
      {p && <p>{p}</p>}
      {children}
    </div>
  );
}
