import fs from 'node:fs';
import path from 'node:path';

const USERNAME = process.env.GITHUB_USERNAME || 'anhocva214';
const TOKEN = process.env.GITHUB_TOKEN || '';
const OUT_PATH = path.resolve(process.cwd(), 'assets/telemetry-dashboard.svg');

const LANG_COLORS = {
  TypeScript: '#38bdf8',
  JavaScript: '#facc15',
  Python: '#34d399',
  CSS: '#a855f7',
  SCSS: '#ec4899',
  HTML: '#fb923c',
  'C++': '#60a5fa',
  Shell: '#94a3b8',
  Go: '#22d3ee',
  Rust: '#f97316',
  Java: '#f87171',
  Vue: '#4ade80',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'anho-telemetry-generator',
      Accept: 'application/json',
      ...headers,
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchGraphQL(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'anho-telemetry-generator',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error(json.errors[0].message);
  return json.data;
}

async function fetchViaGraphQL() {
  const baseQuery = `
    query($login: String!) {
      user(login: $login) {
        createdAt
        followers { totalCount }
        repositories(first: 100, ownerAffiliations: OWNER, isFork: false, orderBy: {field: UPDATED_AT, direction: DESC}) {
          totalCount
          nodes {
            stargazerCount
            primaryLanguage { name color }
          }
        }
        contributionsCollection {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
                contributionLevel
              }
            }
          }
        }
      }
    }
  `;

  const baseData = await fetchGraphQL(baseQuery, { login: USERNAME });
  const user = baseData.user;
  const createdYear = new Date(user.createdAt).getFullYear();
  const currentYear = new Date().getFullYear();

  // Query each year's total contributions in a single aliased GraphQL request
  const yearAliases = [];
  for (let y = createdYear; y <= currentYear; y++) {
    yearAliases.push(
      `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { contributionCalendar { totalContributions } }`
    );
  }
  const yearsQuery = `query($login: String!) { user(login: $login) { ${yearAliases.join('\n')} } }`;
  const yearsData = await fetchGraphQL(yearsQuery, { login: USERNAME });

  const yearlyTotals = [];
  for (let y = createdYear; y <= currentYear; y++) {
    yearlyTotals.push({
      year: y,
      count: yearsData.user[`y${y}`]?.contributionCalendar?.totalContributions ?? 0,
    });
  }

  const levelMap = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };
  const days = [];
  for (const w of user.contributionsCollection.contributionCalendar.weeks) {
    for (const d of w.contributionDays) {
      days.push({
        date: d.date,
        count: d.contributionCount,
        level: levelMap[d.contributionLevel] ?? 0,
      });
    }
  }

  const langCounts = {};
  let totalStars = 0;
  for (const r of user.repositories.nodes) {
    totalStars += r.stargazerCount || 0;
    if (r.primaryLanguage?.name) {
      langCounts[r.primaryLanguage.name] = (langCounts[r.primaryLanguage.name] || 0) + 1;
    }
  }

  return {
    lastYearContributions: user.contributionsCollection.contributionCalendar.totalContributions,
    yearlyTotals,
    publicRepos: user.repositories.totalCount,
    totalStars,
    followers: user.followers.totalCount,
    createdYear,
    days,
    langCounts,
  };
}

async function fetchViaPublicAPIs() {
  const [user, repos, contribLast, contribAll] = await Promise.all([
    fetchJson(`https://api.github.com/users/${USERNAME}`),
    fetchJson(`https://api.github.com/users/${USERNAME}/repos?per_page=100&sort=updated`),
    fetchJson(`https://github-contributions-api.jogruber.de/v4/${USERNAME}?y=last`),
    fetchJson(`https://github-contributions-api.jogruber.de/v4/${USERNAME}`),
  ]);

  const langCounts = {};
  let totalStars = 0;
  for (const r of repos) {
    totalStars += r.stargazers_count || 0;
    if (!r.fork && r.language) {
      langCounts[r.language] = (langCounts[r.language] || 0) + 1;
    }
  }

  const days = (contribLast.contributions || []).map((d) => ({
    date: d.date,
    count: d.count,
    level: d.level,
  }));

  const yearlyTotals = Object.entries(contribAll.total || {})
    .map(([year, count]) => ({ year: Number(year), count: Number(count) }))
    .filter((x) => !Number.isNaN(x.year))
    .sort((a, b) => a.year - b.year);

  const lastYearContributions =
    contribLast.total?.lastYear ?? days.reduce((acc, d) => acc + d.count, 0);

  return {
    lastYearContributions,
    yearlyTotals,
    publicRepos: user.public_repos,
    totalStars,
    followers: user.followers,
    createdYear: new Date(user.created_at).getFullYear(),
    days,
    langCounts,
  };
}

function computeMetrics(data) {
  const { days, langCounts, yearlyTotals } = data;

  const lifetimeContributions = yearlyTotals.reduce((s, y) => s + y.count, 0);
  const peakYear = yearlyTotals.reduce(
    (best, y) => (y.count >= best.count ? y : best),
    yearlyTotals[0] || { year: new Date().getFullYear(), count: 0 }
  );
  const avgPerYear = yearlyTotals.length
    ? Math.round(lifetimeContributions / yearlyTotals.length)
    : 0;

  // Monthly aggregation (last 12 calendar months)
  const monthMap = new Map();
  for (const d of days) {
    const key = d.date.slice(0, 7);
    monthMap.set(key, (monthMap.get(key) || 0) + d.count);
  }
  const sortedMonthKeys = Array.from(monthMap.keys()).sort().slice(-12);
  const monthly = sortedMonthKeys.map((k) => {
    const [yr, mo] = k.split('-').map(Number);
    return { key: k, label: MONTHS[mo - 1], year: yr, count: monthMap.get(k) || 0 };
  });

  // Streaks & active days (last 12M)
  let longestStreak = 0;
  let running = 0;
  let activeDays = 0;
  for (const d of days) {
    if (d.count > 0) {
      activeDays++;
      running++;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  let peakMonth = monthly[0] || { label: 'N/A', count: 0 };
  for (const m of monthly) {
    if (m.count >= peakMonth.count) peakMonth = m;
  }

  // Top 5 languages
  const totalLangRepos = Object.values(langCounts).reduce((a, b) => a + b, 0) || 1;
  const topLanguages = Object.entries(langCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({
      name,
      count,
      pct: Math.round((count / totalLangRepos) * 1000) / 10,
      color: LANG_COLORS[name] || '#64748b',
    }));

  const topSum = topLanguages.reduce((s, l) => s + l.pct, 0) || 1;
  for (const l of topLanguages) {
    l.barShare = (l.pct / topSum) * 100;
  }

  return {
    lifetimeContributions,
    peakYear,
    avgPerYear,
    monthly,
    longestStreak,
    activeDays,
    peakMonth,
    topLanguages,
  };
}

function buildSmoothPath(points) {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const cx = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

function formatCompact(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function generateSVG(data, m) {
  const nowStr = new Date().toISOString().slice(0, 10);
  const firstYear = data.yearlyTotals[0]?.year || data.createdYear;
  const lastYear = data.yearlyTotals[data.yearlyTotals.length - 1]?.year || new Date().getFullYear();

  // =========================================================================
  // CHART 1 (ROW 2 LEFT): ANNUAL OUTPUT BY YEAR (2020 -> 2026)
  // Panel: x=26, y=178, w=586, h=222
  // =========================================================================
  const yChartX = 68;
  const yChartY = 236;
  const yChartW = 520;
  const yChartH = 126;
  const maxYearVal = Math.max(100, ...data.yearlyTotals.map((x) => x.count));
  const yYearCeil = Math.ceil(maxYearVal / 1000) * 1000;

  const yearGridSvg = [0, 0.5, 1]
    .map((ratio) => {
      const y = (yChartY + yChartH - ratio * yChartH).toFixed(1);
      const val = Math.round(ratio * yYearCeil);
      return `
        <line x1="${yChartX}" y1="${y}" x2="${yChartX + yChartW}" y2="${y}" stroke="#1e293b" stroke-width="1" stroke-dasharray="${ratio === 0 ? 'none' : '3 4'}"/>
        <text x="${yChartX - 10}" y="${Number(y) + 4}" text-anchor="end" fill="#64748b" font-size="10" class="mono">${formatCompact(val)}</text>
      `;
    })
    .join('');

  const nYears = Math.max(1, data.yearlyTotals.length);
  const slotW = yChartW / nYears;
  const colW = Math.min(44, Math.max(24, slotW * 0.54));

  const yearBarsSvg = data.yearlyTotals
    .map((item, i) => {
      const cx = yChartX + slotW * i + slotW / 2;
      const barH = Math.max(4, (item.count / yYearCeil) * yChartH);
      const x = cx - colW / 2;
      const y = yChartY + yChartH - barH;
      const isPeak = item.year === m.peakYear.year;
      return `
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${colW.toFixed(1)}" height="${barH.toFixed(1)}" rx="6" fill="${isPeak ? 'url(#peakBarGrad)' : 'url(#stdBarGrad)'}" stroke="${isPeak ? '#7dd3fc' : '#38bdf8'}" stroke-opacity="${isPeak ? '0.85' : '0.3'}" stroke-width="1"/>
        <text x="${cx.toFixed(1)}" y="${(y - 7).toFixed(1)}" text-anchor="middle" fill="${isPeak ? '#f8fafc' : '#94a3b8'}" font-size="10.5" font-weight="${isPeak ? '700' : '600'}" class="mono">${item.count.toLocaleString('en-US')}</text>
        <text x="${cx.toFixed(1)}" y="${yChartY + yChartH + 20}" text-anchor="middle" fill="${isPeak ? '#7dd3fc' : '#64748b'}" font-size="11" font-weight="${isPeak ? '700' : '500'}" class="mono">${item.year}</text>
      `;
    })
    .join('');

  // =========================================================================
  // CHART 2 (ROW 2 RIGHT): MONTHLY VELOCITY (LAST 12M)
  // Panel: x=628, y=178, w=546, h=222
  // =========================================================================
  const mChartX = 668;
  const mChartY = 236;
  const mChartW = 482;
  const mChartH = 126;
  const maxMonthVal = Math.max(10, ...m.monthly.map((x) => x.count));
  const mCeil = Math.ceil(maxMonthVal / 20) * 20;

  const mStepX = m.monthly.length > 1 ? mChartW / (m.monthly.length - 1) : mChartW;
  const mPts = m.monthly.map((item, i) => {
    const x = mChartX + i * mStepX;
    const y = mChartY + mChartH - (item.count / mCeil) * mChartH;
    return { x, y, ...item };
  });

  const mLinePath = buildSmoothPath(mPts);
  const mAreaPath =
    mPts.length > 0
      ? `${mLinePath} L ${mPts[mPts.length - 1].x.toFixed(1)} ${(mChartY + mChartH).toFixed(1)} L ${mPts[0].x.toFixed(1)} ${(mChartY + mChartH).toFixed(1)} Z`
      : '';

  const mPeakPt = mPts.reduce((best, p) => (p.count >= best.count ? p : best), mPts[0] || { x: mChartX, y: mChartY, count: 0, label: '' });

  const mGridSvg = [0, 0.5, 1]
    .map((ratio) => {
      const y = (mChartY + mChartH - ratio * mChartH).toFixed(1);
      const val = Math.round(ratio * mCeil);
      return `
        <line x1="${mChartX}" y1="${y}" x2="${mChartX + mChartW}" y2="${y}" stroke="#1e293b" stroke-width="1" stroke-dasharray="${ratio === 0 ? 'none' : '3 4'}"/>
        <text x="${mChartX - 10}" y="${Number(y) + 4}" text-anchor="end" fill="#64748b" font-size="10" class="mono">${val}</text>
      `;
    })
    .join('');

  const mNodesSvg = mPts
    .map((p) => {
      const barW = 12;
      const barH = Math.max(2, mChartY + mChartH - p.y);
      const isPeak = p === mPeakPt;
      return `
        <rect x="${(p.x - barW / 2).toFixed(1)}" y="${p.y.toFixed(1)}" width="${barW}" height="${barH.toFixed(1)}" rx="2.5" fill="${isPeak ? '#38bdf8' : '#1e293b'}" fill-opacity="${isPeak ? '0.28' : '0.65'}"/>
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isPeak ? '4.2' : '2.8'}" fill="${isPeak ? '#38bdf8' : '#0f172a'}" stroke="#38bdf8" stroke-width="1.8"/>
        <text x="${p.x.toFixed(1)}" y="${mChartY + mChartH + 20}" text-anchor="middle" fill="${isPeak ? '#e2e8f0' : '#64748b'}" font-size="10" font-weight="${isPeak ? '700' : '500'}" class="mono">${p.label}</text>
      `;
    })
    .join('');

  const tipW = 82;
  const tipX = Math.max(mChartX, Math.min(mChartX + mChartW - tipW, mPeakPt.x - tipW / 2));
  const tipY = Math.max(mChartY - 22, mPeakPt.y - 30);

  // =========================================================================
  // CHART 3 (ROW 3 LEFT): 52-WEEK PRECISION HEATMAP
  // Panel: x=26, y=414, w=746, h=192
  // =========================================================================
  const heatDays = data.days.slice(-364);
  const tileSize = 10.6;
  const tileGap = 3.05;
  const heatStartX = 46;
  const heatStartY = 474;
  const heatPalette = ['#111827', '#0c4a6e', '#0284c7', '#38bdf8', '#7dd3fc'];

  const tilesSvg = [];
  const monthHeadersSvg = [];
  let lastMonthLabel = '';

  heatDays.forEach((d, idx) => {
    const col = Math.floor(idx / 7);
    const row = idx % 7;
    const x = heatStartX + col * (tileSize + tileGap);
    const y = heatStartY + row * (tileSize + tileGap);
    const color = heatPalette[Math.min(4, Math.max(0, d.level || 0))];
    tilesSvg.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${tileSize}" height="${tileSize}" rx="2.3" fill="${color}" stroke="#1e293b" stroke-opacity="${d.level === 0 ? '0.6' : '0'}" stroke-width="0.5"/>`
    );

    if (row === 0) {
      const moIdx = parseInt(d.date.slice(5, 7), 10) - 1;
      const moLabel = MONTHS[moIdx] || '';
      if (moLabel !== lastMonthLabel && col < 50) {
        lastMonthLabel = moLabel;
        monthHeadersSvg.push(
          `<text x="${x.toFixed(1)}" y="${heatStartY - 10}" fill="#64748b" font-size="9.5" class="mono">${moLabel}</text>`
        );
      }
    }
  });

  // =========================================================================
  // CHART 4 (ROW 3 RIGHT): CODEBASE LANGUAGE MIX
  // Panel: x=788, y=414, w=386, h=192
  // =========================================================================
  const barTotalW = 342;
  let segCursor = 0;
  const stackedSegmentsSvg = m.topLanguages
    .map((lang) => {
      const w = Math.max(4, (lang.barShare / 100) * barTotalW);
      const x = segCursor;
      segCursor += w;
      return `<rect x="${x.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="8" fill="${lang.color}"/>`;
    })
    .join('');

  const langRowsSvg = m.topLanguages
    .map((lang, idx) => {
      const y = 486 + idx * 23;
      const trackW = 104;
      const fillW = Math.max(4, (lang.pct / 100) * trackW);
      return `
        <circle cx="814" cy="${y - 4}" r="3.6" fill="${lang.color}"/>
        <text x="826" y="${y}" fill="#e2e8f0" font-size="12" font-weight="500" class="sans">${lang.name}</text>
        <rect x="984" y="${y - 7.5}" width="${trackW}" height="5.5" rx="2.75" fill="#1e293b"/>
        <rect x="984" y="${y - 7.5}" width="${fillW.toFixed(1)}" height="5.5" rx="2.75" fill="${lang.color}"/>
        <text x="1150" y="${y}" text-anchor="end" fill="#94a3b8" font-size="11" font-weight="600" class="mono">${lang.pct.toFixed(1)}%</text>
      `;
    })
    .join('');

  return `<svg width="1200" height="624" viewBox="0 0 1200 624" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="shellBg" x1="0" y1="0" x2="1200" y2="624" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#090d16"/>
      <stop offset="50%" stop-color="#0d1220"/>
      <stop offset="100%" stop-color="#090d16"/>
    </linearGradient>
    <linearGradient id="shellBorder" x1="0" y1="0" x2="1200" y2="624" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.45"/>
      <stop offset="50%" stop-color="#818cf8" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#34d399" stop-opacity="0.35"/>
    </linearGradient>
    <linearGradient id="peakBarGrad" x1="0" y1="${yChartY}" x2="0" y2="${yChartY + yChartH}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#6366f1"/>
    </linearGradient>
    <linearGradient id="stdBarGrad" x1="0" y1="${yChartY}" x2="0" y2="${yChartY + yChartH}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#0284c7" stop-opacity="0.85"/>
      <stop offset="100%" stop-color="#1e293b" stop-opacity="0.9"/>
    </linearGradient>
    <linearGradient id="areaFill" x1="0" y1="${mChartY}" x2="0" y2="${mChartY + mChartH}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.01"/>
    </linearGradient>
    <clipPath id="langBarClip">
      <rect x="0" y="0" width="${barTotalW}" height="8" rx="4"/>
    </clipPath>
  </defs>

  <style>
    .sans { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    .mono { font-family: 'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    @keyframes pulseLive { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
    .live-dot { animation: pulseLive 2.2s ease-in-out infinite; }
  </style>

  <!-- Outer Executive Console Container -->
  <rect x="1" y="1" width="1198" height="622" rx="18" fill="url(#shellBg)" stroke="url(#shellBorder)" stroke-width="1.3"/>

  <!-- TOP EXECUTIVE HEADER BAR -->
  <rect x="1" y="1" width="1198" height="52" rx="18" fill="#0b101d"/>
  <rect x="1" y="34" width="1198" height="19" fill="#0b101d"/>
  <line x1="1" y1="53" x2="1199" y2="53" stroke="#1e293b" stroke-width="1"/>

  <circle class="live-dot" cx="28" cy="27" r="4.5" fill="#34d399"/>
  <text x="44" y="31" fill="#f8fafc" font-size="13.5" font-weight="700" letter-spacing="0.8" class="mono">ENGINEERING TELEMETRY</text>
  <text x="242" y="31" fill="#475569" font-size="13" class="mono">|</text>
  <text x="258" y="31" fill="#94a3b8" font-size="12.5" class="sans">Multi-Year Delivery &amp; Productivity Console</text>

  <rect x="916" y="14" width="258" height="26" rx="13" fill="#0f172a" stroke="#1e293b"/>
  <text x="1045" y="31" text-anchor="middle" fill="#7dd3fc" font-size="11" font-weight="600" class="mono">${firstYear}–${lastYear} · SYNCED ${nowStr}</text>

  <!-- ROW 1: 4 EXECUTIVE KPI CARDS -->
  <!-- KPI 1: LIFETIME CONTRIBUTIONS -->
  <g transform="translate(26, 70)">
    <rect width="274" height="92" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
    <text x="18" y="26" fill="#64748b" font-size="10.5" font-weight="700" letter-spacing="0.8" class="mono">LIFETIME OUTPUT</text>
    <rect x="186" y="13" width="72" height="18" rx="9" fill="#34d399" fill-opacity="0.14"/>
    <text x="222" y="25.5" text-anchor="middle" fill="#34d399" font-size="10" font-weight="700" class="mono">${firstYear}–${lastYear}</text>
    <text x="18" y="61" fill="#f8fafc" font-size="30" font-weight="800" class="sans">${m.lifetimeContributions.toLocaleString('en-US')}</text>
    <text x="18" y="80" fill="#94a3b8" font-size="11.5" class="mono">${data.lastYearContributions.toLocaleString('en-US')} commits in rolling 12M</text>
  </g>

  <!-- KPI 2: PEAK ANNUAL OUTPUT -->
  <g transform="translate(318, 70)">
    <rect width="274" height="92" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
    <text x="18" y="26" fill="#64748b" font-size="10.5" font-weight="700" letter-spacing="0.8" class="mono">PEAK ANNUAL OUTPUT</text>
    <rect x="188" y="13" width="70" height="18" rx="9" fill="#38bdf8" fill-opacity="0.14"/>
    <text x="223" y="25.5" text-anchor="middle" fill="#38bdf8" font-size="10" font-weight="700" class="mono">${m.peakYear.year} PEAK</text>
    <text x="18" y="61" fill="#f8fafc" font-size="30" font-weight="800" class="sans">${m.peakYear.count.toLocaleString('en-US')}</text>
    <text x="18" y="80" fill="#94a3b8" font-size="11.5" class="mono">Annual avg: ${m.avgPerYear.toLocaleString('en-US')} / yr</text>
  </g>

  <!-- KPI 3: DELIVERY CONSISTENCY -->
  <g transform="translate(610, 70)">
    <rect width="274" height="92" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
    <text x="18" y="26" fill="#64748b" font-size="10.5" font-weight="700" letter-spacing="0.8" class="mono">DELIVERY CONSISTENCY</text>
    <rect x="196" y="13" width="62" height="18" rx="9" fill="#a855f7" fill-opacity="0.16"/>
    <text x="227" y="25.5" text-anchor="middle" fill="#c084fc" font-size="10" font-weight="700" class="mono">STREAK</text>
    <text x="18" y="61" fill="#f8fafc" font-size="30" font-weight="800" class="sans">${m.longestStreak}d</text>
    <text x="18" y="80" fill="#94a3b8" font-size="11.5" class="mono">${m.activeDays} active shipping days (12M)</text>
  </g>

  <!-- KPI 4: ENGINEERING FOOTPRINT -->
  <g transform="translate(902, 70)">
    <rect width="272" height="92" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
    <text x="18" y="26" fill="#64748b" font-size="10.5" font-weight="700" letter-spacing="0.8" class="mono">ENGINEERING FOOTPRINT</text>
    <rect x="188" y="13" width="68" height="18" rx="9" fill="#facc15" fill-opacity="0.14"/>
    <text x="222" y="25.5" text-anchor="middle" fill="#fde047" font-size="10" font-weight="700" class="mono">★ ${data.totalStars} STARS</text>
    <text x="18" y="61" fill="#f8fafc" font-size="30" font-weight="800" class="sans">${data.publicRepos}</text>
    <text x="18" y="80" fill="#94a3b8" font-size="11.5" class="mono">Repositories · ${data.yearlyTotals.length} yrs tracked</text>
  </g>

  <!-- ROW 2 LEFT: ANNUAL OUTPUT BY YEAR -->
  <rect x="26" y="178" width="586" height="222" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
  <text x="46" y="204" fill="#f8fafc" font-size="13" font-weight="700" class="sans">Annual Output by Year</text>
  <text x="592" y="204" text-anchor="end" fill="#64748b" font-size="11" class="mono">YOY TRAJECTORY (${firstYear}–${lastYear})</text>

  ${yearGridSvg}
  ${yearBarsSvg}

  <!-- ROW 2 RIGHT: MONTHLY VELOCITY (LAST 12M) -->
  <rect x="628" y="178" width="546" height="222" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
  <text x="648" y="204" fill="#f8fafc" font-size="13" font-weight="700" class="sans">Monthly Velocity</text>
  <text x="1154" y="204" text-anchor="end" fill="#64748b" font-size="11" class="mono">ROLLING 12 MONTHS</text>

  ${mGridSvg}
  <path d="${mAreaPath}" fill="url(#areaFill)"/>
  <path d="${mLinePath}" fill="none" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  ${mNodesSvg}

  <!-- Peak Month Callout -->
  <rect x="${tipX.toFixed(1)}" y="${tipY.toFixed(1)}" width="${tipW}" height="21" rx="6" fill="#090d16" stroke="#38bdf8" stroke-width="1"/>
  <text x="${(tipX + tipW / 2).toFixed(1)}" y="${(tipY + 14).toFixed(1)}" text-anchor="middle" fill="#e0f2fe" font-size="10" font-weight="700" class="mono">${mPeakPt.label}: ${mPeakPt.count}</text>

  <!-- ROW 3 LEFT: 52-WEEK PRECISION HEATMAP -->
  <rect x="26" y="414" width="746" height="192" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
  <text x="46" y="438" fill="#f8fafc" font-size="12.5" font-weight="700" class="sans">Contribution Cadence Matrix</text>
  <text x="234" y="438" fill="#64748b" font-size="10.5" class="mono">52-Week Heatmap</text>

  <!-- Heatmap Legend -->
  <text x="634" y="438" text-anchor="end" fill="#64748b" font-size="10" class="mono">Less</text>
  <rect x="642" y="429.5" width="10" height="10" rx="2.2" fill="#111827" stroke="#1e293b" stroke-width="0.7"/>
  <rect x="655" y="429.5" width="10" height="10" rx="2.2" fill="#0c4a6e"/>
  <rect x="668" y="429.5" width="10" height="10" rx="2.2" fill="#0284c7"/>
  <rect x="681" y="429.5" width="10" height="10" rx="2.2" fill="#38bdf8"/>
  <rect x="694" y="429.5" width="10" height="10" rx="2.2" fill="#7dd3fc"/>
  <text x="711" y="438" fill="#64748b" font-size="10" class="mono">More</text>

  ${monthHeadersSvg.join('\n  ')}
  ${tilesSvg.join('\n  ')}

  <!-- ROW 3 RIGHT: CODEBASE LANGUAGE MIX -->
  <rect x="788" y="414" width="386" height="192" rx="12" fill="#0f172a" fill-opacity="0.85" stroke="#1e293b" stroke-width="1.1"/>
  <text x="808" y="438" fill="#f8fafc" font-size="12.5" font-weight="700" class="sans">Codebase Language Mix</text>
  <text x="1154" y="438" text-anchor="end" fill="#64748b" font-size="10.5" class="mono">TOP 5 STACK</text>

  <!-- Stacked Segmented Bar -->
  <g transform="translate(808, 452)" clip-path="url(#langBarClip)">
    <rect x="0" y="0" width="${barTotalW}" height="8" fill="#1e293b"/>
    ${stackedSegmentsSvg}
  </g>

  ${langRowsSvg}
</svg>
`;
}

async function main() {
  let data;
  if (TOKEN) {
    try {
      data = await fetchViaGraphQL();
    } catch (err) {
      console.warn('GraphQL failed, falling back to public APIs:', err.message);
      data = await fetchViaPublicAPIs();
    }
  } else {
    data = await fetchViaPublicAPIs();
  }

  const metrics = computeMetrics(data);
  const svg = generateSVG(data, metrics);
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, svg, 'utf8');
  console.log(
    `Generated ${OUT_PATH} (Lifetime: ${metrics.lifetimeContributions}, 12M: ${data.lastYearContributions}, Years: ${data.yearlyTotals.map((y) => `${y.year}:${y.count}`).join(', ')})`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
