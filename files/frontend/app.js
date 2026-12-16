(() => {
  'use strict';

  // ---------------------------
  // State
  // ---------------------------
  const state = {
    datasetId: null,      // null means "default" built-in dataset
    city: null,
    cities: [],
    bands: [],
    history: [],
    future: [],
    forecast: null,
    metrics: null,
    days: 30,
    futureDays: 7,
    loading: false,
  };

  const CATEGORY_COLORS = {
    'Good': '#3a9d6a',
    'Satisfactory': '#7a9a2a',
    'Moderate': '#d4a017',
    'Poor': '#e07a2f',
    'Very Poor': '#d9534f',
    'Severe': '#8b2e3a',
  };

  const CATEGORY_CLASS = {
    'Good': 'band-good',
    'Satisfactory': 'band-satisfactory',
    'Moderate': 'band-moderate',
    'Poor': 'band-poor',
    'Very Poor': 'band-very-poor',
    'Severe': 'band-severe',
  };

  // ---------------------------
  // DOM helpers
  // ---------------------------
  const $ = (id) => document.getElementById(id);
  const citySelect = $('citySelect');
  const daysSelect = $('daysSelect');
  const futureDaysSelect = $('futureDaysSelect');
  const refreshBtn = $('refreshBtn');
  const uploadBtn = $('uploadBtn');
  const csvFile = $('csvFile');
  const fileLabelText = $('fileLabelText');
  const resetDatasetBtn = $('resetDatasetBtn');
  const datasetMeta = $('datasetMeta');
  const statusBar = $('statusBar');
  const sourcePill = $('sourcePill');
  const sourceLabel = $('sourceLabel');
  const retrainToggle = $('retrainToggle');
  const retrainBox = $('retrainBox');
  const retrainBtn = $('retrainBtn');
  const adminToken = $('adminToken');
  const chartCanvas = $('historyChart');
  const chartTooltip = $('chartTooltip');
  const chartEmpty = $('chartEmpty');
  const futureChartCanvas = $('futureChart');
  const futureTooltip = $('futureTooltip');
  const futureEmpty = $('futureEmpty');
  const futureSubtitle = $('futureSubtitle');

  function showStatus(message, type) {
    statusBar.textContent = message;
    statusBar.className = 'status-bar show ' + (type || 'info');
  }
  function clearStatus() {
    statusBar.textContent = '';
    statusBar.className = 'status-bar';
  }
  function setLoading(loading) {
    state.loading = loading;
    refreshBtn.disabled = loading;
    citySelect.disabled = loading || state.cities.length === 0;
    daysSelect.disabled = loading;
    if (futureDaysSelect) futureDaysSelect.disabled = loading;
    document.body.classList.toggle('is-loading', loading);
    refreshBtn.querySelector('span').textContent = loading ? 'Loading...' : 'Refresh';
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    // iso is "YYYY-MM-DD" or full ISO timestamp
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    // For date-only strings, avoid timezone shifts by parsing parts
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      const local = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return local.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    }
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit'
    });
  }

  function fmtShortDate(iso) {
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return iso;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function categoryColor(cat) {
    return CATEGORY_COLORS[cat] || '#7a8a85';
  }

  // ---------------------------
  // API
  // ---------------------------
  function apiUrl(path, params) {
    const url = new URL(path, window.location.origin);
    if (params) {
      Object.keys(params).forEach((k) => {
        const v = params[k];
        if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, v);
      });
    }
    return url.toString();
  }

  async function apiFetch(path, options, params) {
    const res = await fetch(apiUrl(path, params), options);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }

    if (!res.ok) {
      let msg = 'Request failed (' + res.status + ')';
      if (data && typeof data === 'object') {
        if (typeof data.detail === 'string') msg = data.detail;
        else if (data.detail && typeof data.detail === 'object') {
          msg = data.detail.error || JSON.stringify(data.detail);
          if (Array.isArray(data.detail.available) && data.detail.available.length) {
            msg += ' Available: ' + data.detail.available.slice(0, 8).join(', ') + (data.detail.available.length > 8 ? '...' : '');
          }
        } else if (data.error) msg = data.error;
      } else if (typeof data === 'string' && data) {
        msg = data;
      }
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function withDataset(params) {
    const p = Object.assign({}, params || {});
    if (state.datasetId) p.dataset_id = state.datasetId;
    return p;
  }

  // ---------------------------
  // Data loading
  // ---------------------------
  async function loadBands() {
    try {
      state.bands = await apiFetch('/bands');
      renderBands();
    } catch (e) {
      // Non-fatal; fallback bands for display
      state.bands = [
        { category: 'Good', upper_limit: 30, advice: 'Air is clean. Normal outdoor activity.' },
        { category: 'Satisfactory', upper_limit: 60, advice: 'Sensitive people may feel minor breathing discomfort.' },
        { category: 'Moderate', upper_limit: 90, advice: 'Asthma/heart patients: limit long outdoor exertion.' },
        { category: 'Poor', upper_limit: 120, advice: 'Wear N95 outdoors. Avoid heavy exercise outside.' },
        { category: 'Very Poor', upper_limit: 250, advice: 'Stay indoors, use air purifier, schools reduce outdoor activity.' },
        { category: 'Severe', upper_limit: null, advice: 'HEALTH EMERGENCY: avoid going out. Vulnerable groups stay indoors.' },
      ];
      renderBands();
    }
  }

  async function loadCities(preferredCity) {
    const data = await apiFetch('/cities', null, withDataset());
    state.cities = data.cities || [];
    // Pick city: preferred -> current -> server default -> first
    const pick = [preferredCity, state.city, data.default_city].find(
      (c) => c && state.cities.some((x) => x.toLowerCase() === String(c).toLowerCase())
    );
    state.city = pick ? state.cities.find((x) => x.toLowerCase() === pick.toLowerCase()) : (state.cities[0] || null);

    renderCityOptions();
    updateSourcePill(data.data_source);
    return data;
  }

  async function loadCityData() {
    if (!state.city) throw new Error('No city selected.');
    const params = withDataset({ city: state.city });
    const historyParams = withDataset({ city: state.city, days: String(state.days) });
    const futureParams = withDataset({ city: state.city, days: String(state.futureDays) });

    const [forecastRes, metricsRes, historyRes, futureRes] = await Promise.allSettled([
      apiFetch('/forecast', null, params),
      apiFetch('/metrics', null, params),
      apiFetch('/history', null, historyParams),
      apiFetch('/forecast_future', null, futureParams),
    ]);

    if (forecastRes.status !== 'fulfilled') throw forecastRes.reason;
    if (metricsRes.status !== 'fulfilled') throw metricsRes.reason;
    if (historyRes.status !== 'fulfilled') throw historyRes.reason;

    state.forecast = forecastRes.value;
    state.metrics = metricsRes.value;
    state.history = (historyRes.value && historyRes.value.points) ? historyRes.value.points : [];

    if (futureRes.status === 'fulfilled') {
      state.future = (futureRes.value && futureRes.value.points) ? futureRes.value.points : [];
    } else {
      console.warn('Future forecast unavailable:', futureRes.reason);
      state.future = [];
      showStatus('Future projection could not be loaded: ' + (futureRes.reason?.message || 'unknown error'), 'error');
    }

    renderForecast();
    renderMetrics();
    renderHistory();
    renderFuture();
  }

  async function refreshAll(preferredCity) {
    setLoading(true);
    clearStatus();
    try {
      await loadCities(preferredCity);
      await loadCityData();
    } catch (e) {
      console.error(e);
      showStatus(e.message || 'Something went wrong while loading data.', 'error');
      renderForecastError(e.message);
    } finally {
      setLoading(false);
    }
  }

  // ---------------------------
  // Rendering
  // ---------------------------
  function updateSourcePill(source) {
    sourcePill.classList.remove('live', 'uploaded', 'error');
    if (state.datasetId) {
      sourcePill.classList.add('uploaded');
      sourceLabel.textContent = 'Uploaded: ' + (source || 'custom dataset');
    } else if (source === 'synthetic') {
      sourcePill.classList.add('live');
      sourceLabel.textContent = 'Demo data (synthetic)';
    } else {
      sourcePill.classList.add('live');
      sourceLabel.textContent = 'Built-in: ' + (source || 'dataset');
    }
  }

  function renderCityOptions() {
    citySelect.innerHTML = '';
    if (!state.cities.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No cities available';
      citySelect.appendChild(opt);
      citySelect.disabled = true;
      return;
    }
    state.cities.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      if (c === state.city) opt.selected = true;
      citySelect.appendChild(opt);
    });
    citySelect.disabled = false;
  }

  function renderForecast() {
    const f = state.forecast;
    if (!f) return;
    const card = $('forecastCard');
    card.setAttribute('data-category', f.category || '');

    $('forecastCity').textContent = f.city || '—';
    $('categoryText').textContent = f.category || '—';
    $('pmValue').textContent = (f.predicted_pm25 != null) ? Number(f.predicted_pm25).toFixed(1) : '—';
    $('adviceText').textContent = f.advice || '—';
    $('forecastDate').textContent = fmtDate(f.forecast_date);
    $('lastObserved').textContent = (f.last_observed_pm25 != null)
      ? Number(f.last_observed_pm25).toFixed(1) + ' µg/m³ · ' + fmtDate(f.last_observed_date)
      : '—';
    $('trainedAt').textContent = fmtDateTime(f.model_trained_at);
  }

  function renderForecastError(message) {
    $('categoryText').textContent = 'Unavailable';
    $('pmValue').textContent = '—';
    $('adviceText').textContent = message || 'Could not load forecast.';
    $('forecastDate').textContent = '—';
    $('lastObserved').textContent = '—';
    $('trainedAt').textContent = '—';
    $('forecastCard').removeAttribute('data-category');
  }

  function renderMetrics() {
    const m = state.metrics;
    if (!m) return;
    const rf = m.random_forest || {};
    const base = m.persistence || {};
    $('maeValue').textContent = fmtNum(rf.mae);
    $('rmseValue').textContent = fmtNum(rf.rmse);
    $('r2Value').textContent = fmtNum(rf.r2, 3);
    $('catAccValue').textContent = (m.category_accuracy != null) ? (Number(m.category_accuracy) * 100).toFixed(1) + '%' : '—';
    $('baseMae').textContent = fmtNum(base.mae) + ' µg/m³';
    $('rfMae').textContent = fmtNum(rf.mae) + ' µg/m³';
    $('sampleCounts').textContent = (m.n_train != null && m.n_test != null) ? (m.n_train + ' / ' + m.n_test) : '—';
  }

  function fmtNum(v, digits) {
    if (v == null || Number.isNaN(Number(v))) return '—';
    const d = (digits != null) ? digits : 2;
    return Number(v).toFixed(d);
  }

  function renderBands() {
    const grid = $('bandsGrid');
    grid.innerHTML = '';
    if (!state.bands.length) return;

    state.bands.forEach((b, i) => {
      const prev = i === 0 ? 0 : state.bands[i - 1].upper_limit;
      let range = '';
      if (i === 0) {
        range = '0 – ' + b.upper_limit;
      } else if (b.upper_limit == null) {
        range = '> ' + prev;
      } else {
        range = (prev + 1) + ' – ' + b.upper_limit;
      }

      const card = document.createElement('div');
      card.className = 'band-card ' + (CATEGORY_CLASS[b.category] || '');
      card.innerHTML =
        '<p class="band-range">' + escapeHtml(range) + ' µg/m³</p>' +
        '<p class="band-name">' + escapeHtml(b.category) + '</p>' +
        '<p class="band-advice">' + escapeHtml(b.advice) + '</p>';
      grid.appendChild(card);
    });
  }

  // ---------------------------
  // Chart (vanilla canvas)
  // ---------------------------
  function renderHistory() {
    const points = state.history || [];
    $('historySubtitle').textContent = points.length
      ? 'Last ' + points.length + ' observed daily PM2.5 values for ' + (state.city || 'the selected city') + '.'
      : 'Recent observed daily PM2.5 for the selected city.';

    chartEmpty.hidden = points.length > 0;
    drawLineChart({
      canvas: chartCanvas,
      container: chartCanvas.parentElement,
      points: points.map((p) => ({ date: p.date, pm25: Number(p.pm25), category: p.category, kind: 'observed' })),
      color: '#2f7d66',
      fill: 'rgba(47, 125, 102, 0.20)',
      stateKey: '_chartLayout',
      emptyEl: chartEmpty,
    });
  }

  function renderFuture() {
    const points = state.future || [];
    if (futureSubtitle) {
      futureSubtitle.textContent = points.length
        ? 'Projected PM2.5 for the next ' + points.length + ' day' + (points.length === 1 ? '' : 's') + ' for ' + (state.city || 'the selected city') + '. Indicative trend only (not an official AQI forecast).'
        : 'Projected PM2.5 for upcoming days based on iterative model predictions. This is an indicative trend, not an official AQI forecast.';
    }

    // Anchor the projection with the last observed point so the chart connects visually.
    let chartPoints = points.map((p) => ({
      date: p.date,
      pm25: Number(p.predicted_pm25),
      category: p.category,
      kind: 'projected',
    }));

    if (chartPoints.length && state.history && state.history.length) {
      const lastObs = state.history[state.history.length - 1];
      chartPoints = [{
        date: lastObs.date,
        pm25: Number(lastObs.pm25),
        category: lastObs.category,
        kind: 'observed',
      }].concat(chartPoints);
    }

    futureEmpty.hidden = chartPoints.length > 0;
    drawLineChart({
      canvas: futureChartCanvas,
      container: futureChartCanvas.parentElement,
      points: chartPoints,
      color: '#3a8fb8',
      fill: 'rgba(58, 143, 184, 0.16)',
      stateKey: '_futureChartLayout',
      emptyEl: futureEmpty,
      dashedFromIndex: chartPoints.length > 0 && chartPoints[0].kind === 'observed' ? 0 : -1,
    });
  }

  function drawLineChart(opts) {
    const { canvas, container, points, color, fill, stateKey, dashedFromIndex } = opts;
    if (!canvas || !container) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const rect = container.getBoundingClientRect();
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(240, Math.floor(rect.height));

    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!points.length) {
      state[stateKey] = null;
      return;
    }

    const pad = { top: 18, right: 20, bottom: 34, left: 48 };
    const iw = width - pad.left - pad.right;
    const ih = height - pad.top - pad.bottom;
    if (iw <= 20 || ih <= 20) return;

    const values = points.map((p) => Number(p.pm25));
    const maxVal = Math.max(60, Math.ceil((Math.max.apply(null, values) * 1.15) / 10) * 10);
    const minVal = 0;
    const yRange = maxVal - minVal || 1;

    const xFor = (i) => pad.left + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
    const yFor = (v) => pad.top + ih - ((v - minVal) / yRange) * ih;

    // Gridlines
    const ticks = 5;
    ctx.font = '12px "DM Sans", sans-serif';
    ctx.fillStyle = '#7a8a85';
    ctx.strokeStyle = '#e6ecea';
    ctx.lineWidth = 1;
    for (let t = 0; t <= ticks; t++) {
      const v = minVal + (yRange * t) / ticks;
      const y = Math.round(yFor(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
      ctx.fillStyle = '#7a8a85';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(Math.round(v)), pad.left - 10, y);
    }

    // Threshold lines (subtle)
    const thresholds = [
      { v: 30, c: '#3a9d6a' }, { v: 60, c: '#7a9a2a' }, { v: 90, c: '#d4a017' }, { v: 120, c: '#e07a2f' }, { v: 250, c: '#d9534f' }
    ];
    thresholds.forEach((th) => {
      if (th.v > minVal && th.v < maxVal) {
        const y = Math.round(yFor(th.v)) + 0.5;
        ctx.save();
        ctx.strokeStyle = th.c;
        ctx.globalAlpha = 0.18;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(width - pad.right, y);
        ctx.stroke();
        ctx.restore();
      }
    });

    // Area fill
    ctx.save();
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = xFor(i);
      const y = yFor(Number(p.pm25));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(xFor(points.length - 1), pad.top + ih);
    ctx.lineTo(xFor(0), pad.top + ih);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + ih);
    grad.addColorStop(0, fill);
    grad.addColorStop(1, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();

    // Line (optionally dashed for projected segment)
    const drawSegment = (start, end, dashed) => {
      if (end <= start) return;
      ctx.save();
      ctx.beginPath();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = color;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.setLineDash(dashed ? [6, 5] : []);
      for (let i = start; i <= end; i++) {
        const x = xFor(i);
        const y = yFor(Number(points[i].pm25));
        if (i === start) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    };

    if (dashedFromIndex === 0 && points.length > 1) {
      // first point is observed anchor; the connecting/projected line is dashed
      drawSegment(0, points.length - 1, true);
    } else {
      drawSegment(0, points.length - 1, false);
    }

    // Points
    const showEvery = points.length > 60 ? Math.ceil(points.length / 60) : 1;
    points.forEach((p, i) => {
      if (i % showEvery !== 0 && i !== points.length - 1 && i !== 0) return;
      const x = xFor(i);
      const y = yFor(Number(p.pm25));
      ctx.beginPath();
      ctx.fillStyle = p.kind === 'observed' ? '#2f7d66' : categoryColor(p.category);
      ctx.arc(x, y, p.kind === 'observed' ? 3.5 : 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    });

    // X labels
    ctx.fillStyle = '#7a8a85';
    ctx.font = '12px "DM Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const maxLabels = width < 500 ? 4 : (width < 800 ? 6 : 8);
    const step = Math.max(1, Math.floor((points.length - 1) / maxLabels));
    for (let i = 0; i < points.length; i += step) {
      const x = xFor(i);
      ctx.fillText(fmtShortDate(points[i].date), x, pad.top + ih + 10);
    }
    const lastIdx = points.length - 1;
    if (lastIdx % step !== 0) {
      ctx.fillText(fmtShortDate(points[lastIdx].date), xFor(lastIdx), pad.top + ih + 10);
    }

    state[stateKey] = { points, pad, width, height, xFor, yFor, iw, ih };
  }

  function handleLineChartHover(evt, canvas, tooltip, container, layoutKey) {
    const layout = state[layoutKey];
    if (!layout || !layout.points.length) { hideChartTooltip(tooltip); return; }
    const rect = canvas.getBoundingClientRect();
    const x = evt.clientX - rect.left;
    const y = evt.clientY - rect.top;
    const { points, xFor, yFor, pad, width, height } = layout;
    if (x < pad.left - 6 || x > width - pad.right + 6 || y < pad.top - 6 || y > height - pad.bottom + 6) {
      hideChartTooltip(tooltip);
      return;
    }

    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = Math.abs(xFor(i) - x);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    const p = points[best];
    const px = xFor(best);
    const py = yFor(Number(p.pm25));

    const label = p.kind === 'observed' ? 'Observed' : 'Projected';
    tooltip.innerHTML =
      '<span class="tt-date">' + escapeHtml(fmtDate(p.date)) + ' · ' + label + '</span>' +
      '<span class="tt-val">' + escapeHtml(String(Number(p.pm25).toFixed(1))) + ' µg/m³</span>' +
      '<span class="tt-cat" style="color:' + escapeHtml(categoryColor(p.category)) + '">' + escapeHtml(p.category) + '</span>';
    tooltip.classList.add('show');

    let left = px;
    const ttWidth = 170;
    const containerW = container.getBoundingClientRect().width;
    if (left - ttWidth / 2 < 0) left = ttWidth / 2;
    if (left + ttWidth / 2 > containerW) left = containerW - ttWidth / 2;
    tooltip.style.left = left + 'px';
    tooltip.style.top = py + 'px';
  }

  function hideChartTooltip(tooltip) {
    if (tooltip) tooltip.classList.remove('show');
  }

  // ---------------------------
  // Upload / retrain
  // ---------------------------
  async function handleUpload() {
    const file = csvFile.files && csvFile.files[0];
    if (!file) {
      showStatus('Choose a CSV file first.', 'error');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.csv')) {
      showStatus('Please select a .csv file.', 'error');
      return;
    }

    uploadBtn.disabled = true;
    uploadBtn.textContent = 'Uploading...';
    clearStatus();
    showStatus('Uploading and training a model on "' + file.name + '"... this may take a moment.', 'info');

    try {
      const form = new FormData();
      form.append('file', file);
      const data = await apiFetch('/datasets', { method: 'POST', body: form });

      state.datasetId = data.dataset_id;
      state.city = data.default_city || null;
      datasetMeta.textContent = 'Active dataset: ' + data.filename +
        ' · ' + data.rows + ' rows · ' + data.cities.length + ' city/cities · ' +
        fmtDate(data.date_start) + ' to ' + fmtDate(data.date_end) +
        ' · expires in ' + data.expires_in_minutes + ' min.';

      showStatus('Dataset loaded. Showing forecast for ' + (data.default_city || 'the main city') + '.', 'success');
      await refreshAll(data.default_city);
      // keep success visible (refreshAll clears it)
      showStatus('Dataset ready: ' + data.filename + ' (' + data.rows + ' rows).', 'success');
    } catch (e) {
      console.error(e);
      showStatus('Upload failed: ' + (e.message || 'Unknown error'), 'error');
    } finally {
      uploadBtn.textContent = 'Upload & train';
      uploadBtn.disabled = !(csvFile.files && csvFile.files[0]);
    }
  }

  async function handleResetDataset() {
    state.datasetId = null;
    csvFile.value = '';
    fileLabelText.textContent = 'Choose CSV';
    uploadBtn.disabled = true;
    datasetMeta.textContent = 'Using the built-in dataset.';
    showStatus('Switched back to the built-in dataset.', 'info');
    await refreshAll(null);
  }

  async function handleRetrain() {
    const token = adminToken.value.trim();
    if (!token) {
      showStatus('Enter the admin token (X-API-Key) to retrain.', 'error');
      adminToken.focus();
      return;
    }
    retrainBtn.disabled = true;
    retrainBtn.textContent = 'Retraining...';
    clearStatus();
    try {
      const params = withDataset({ city: state.city });
      const res = await fetch(apiUrl('/retrain', params), {
        method: 'POST',
        headers: { 'X-API-Key': token }
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
      if (!res.ok) {
        const msg = (data && data.detail) ? data.detail : ('Retrain failed (' + res.status + ')');
        throw new Error(msg);
      }
      state.metrics = data;
      renderMetrics();
      // Also refresh forecast since model changed
      const forecast = await apiFetch('/forecast', null, params);
      state.forecast = forecast;
      renderForecast();
      showStatus('Model retrained for ' + (data.city || state.city) + '.', 'success');
    } catch (e) {
      console.error(e);
      showStatus('Retrain failed: ' + (e.message || 'Unknown error'), 'error');
    } finally {
      retrainBtn.disabled = false;
      retrainBtn.textContent = 'Retrain model';
    }
  }

  // ---------------------------
  // Events
  // ---------------------------
  function bindEvents() {
    citySelect.addEventListener('change', async () => {
      state.city = citySelect.value;
      setLoading(true);
      clearStatus();
      try {
        await loadCityData();
      } catch (e) {
        console.error(e);
        showStatus(e.message || 'Failed to load city data.', 'error');
        renderForecastError(e.message);
      } finally {
        setLoading(false);
      }
    });

    daysSelect.addEventListener('change', async () => {
      state.days = Number(daysSelect.value) || 30;
      if (!state.city) return;
      setLoading(true);
      clearStatus();
      try {
        const history = await apiFetch('/history', null, withDataset({ city: state.city, days: String(state.days) }));
        state.history = (history && history.points) ? history.points : [];
        renderHistory();
        renderFuture(); // re-anchor projection to latest observed point
      } catch (e) {
        console.error(e);
        showStatus(e.message || 'Failed to load history.', 'error');
      } finally {
        setLoading(false);
      }
    });

    if (futureDaysSelect) {
      futureDaysSelect.addEventListener('change', async () => {
        state.futureDays = Number(futureDaysSelect.value) || 7;
        if (!state.city) return;
        setLoading(true);
        clearStatus();
        try {
          const future = await apiFetch('/forecast_future', null, withDataset({ city: state.city, days: String(state.futureDays) }));
          state.future = (future && future.points) ? future.points : [];
          renderFuture();
        } catch (e) {
          console.error(e);
          showStatus(e.message || 'Failed to load future projection.', 'error');
        } finally {
          setLoading(false);
        }
      });
    }

    refreshBtn.addEventListener('click', () => {
      refreshAll(state.city);
    });

    csvFile.addEventListener('change', () => {
      const file = csvFile.files && csvFile.files[0];
      fileLabelText.textContent = file ? file.name : 'Choose CSV';
      uploadBtn.disabled = !file;
    });

    uploadBtn.addEventListener('click', handleUpload);
    resetDatasetBtn.addEventListener('click', handleResetDataset);

    retrainToggle.addEventListener('click', () => {
      const isHidden = retrainBox.hasAttribute('hidden');
      if (isHidden) {
        retrainBox.removeAttribute('hidden');
        retrainToggle.textContent = 'Hide retrain';
        adminToken.focus();
      } else {
        retrainBox.setAttribute('hidden', '');
        retrainToggle.textContent = 'Retrain';
      }
    });

    retrainBtn.addEventListener('click', handleRetrain);

    // Chart hover
    chartCanvas.addEventListener('mousemove', (e) => handleLineChartHover(e, chartCanvas, chartTooltip, chartCanvas.parentElement, '_chartLayout'));
    chartCanvas.addEventListener('mouseleave', () => hideChartTooltip(chartTooltip));
    chartCanvas.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches[0]) {
        handleLineChartHover(e.touches[0], chartCanvas, chartTooltip, chartCanvas.parentElement, '_chartLayout');
      }
    }, { passive: true });
    chartCanvas.addEventListener('touchend', () => hideChartTooltip(chartTooltip));

    if (futureChartCanvas) {
      futureChartCanvas.addEventListener('mousemove', (e) => handleLineChartHover(e, futureChartCanvas, futureTooltip, futureChartCanvas.parentElement, '_futureChartLayout'));
      futureChartCanvas.addEventListener('mouseleave', () => hideChartTooltip(futureTooltip));
      futureChartCanvas.addEventListener('touchmove', (e) => {
        if (e.touches && e.touches[0]) {
          handleLineChartHover(e.touches[0], futureChartCanvas, futureTooltip, futureChartCanvas.parentElement, '_futureChartLayout');
        }
      }, { passive: true });
      futureChartCanvas.addEventListener('touchend', () => hideChartTooltip(futureTooltip));
    }

    // Redraw charts on resize
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.history && state.history.length) renderHistory();
        if ((state.future && state.future.length) || (state.history && state.history.length)) renderFuture();
      }, 120);
    });
  }

  // ---------------------------
  // Init
  // ---------------------------
  async function init() {
    bindEvents();
    setLoading(true);
    try {
      await loadBands();
      await loadCities(null);
      await loadCityData();
    } catch (e) {
      console.error(e);
      showStatus(e.message || 'Could not connect to the API. Make sure the backend is running.', 'error');
      renderForecastError('Could not connect to the API.');
      updateSourcePill(null);
      sourcePill.classList.add('error');
      sourceLabel.textContent = 'API not reachable';
    } finally {
      setLoading(false);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
