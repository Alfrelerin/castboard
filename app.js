/* ============================================
   Dickmanns' CastBoard - Main Application Logic
   Firebase Edition (cloud sync across devices)
   ============================================ */

// ---- Firebase Config ----
const firebaseConfig = {
  apiKey: "AIzaSyAYQXv9dkKwcldUoUGBJH6PvSAHoB248mE",
  authDomain: "castboard-8bda8.firebaseapp.com",
  projectId: "castboard-8bda8",
  storageBucket: "castboard-8bda8.firebasestorage.app",
  messagingSenderId: "838332611412",
  appId: "1:838332611412:web:fdf35a4ee30ec71bc026c1",
};

firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.firestore();
// Fix for Safari: force long polling to completely avoid WebChannel CORS issues
db.settings({ experimentalForceLongPolling: true });

// ---- Cloud Store (Firestore) ----
let currentUser = null;
let firestoreUnsubscribe = null;

function userCastingsRef() {
  return db.collection('users').doc(currentUser.uid).collection('castings');
}

function userSettingsRef() {
  return db.collection('users').doc(currentUser.uid).collection('settings');
}

const store = {
  async getAll() {
    const snap = await userCastingsRef().get();
    return snap.docs.map(d => d.data());
  },

  async put(casting) {
    await userCastingsRef().doc(casting.id).set(casting);
  },

  async delete(id) {
    await userCastingsRef().doc(id).delete();
  },

  async clear() {
    const snap = await userCastingsRef().get();
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
  },

  // Real-time listener: calls onUpdate(castings[]) whenever data changes
  listen(onUpdate) {
    if (firestoreUnsubscribe) firestoreUnsubscribe();
    firestoreUnsubscribe = userCastingsRef().onSnapshot(snap => {
      const data = snap.docs.map(d => {
        const c = d.data();
        // Migrate removed statuses
        if (c.status === 'filming') { c.status = 'booked'; userCastingsRef().doc(c.id).update({ status: 'booked' }).catch(() => {}); }
        return c;
      });
      onUpdate(data);
    });
  },

  stopListening() {
    if (firestoreUnsubscribe) {
      firestoreUnsubscribe();
      firestoreUnsubscribe = null;
    }
  }
};

// ---- Dismissed Gmail (Firestore-backed, syncs across devices) ----
// ids: message ids and thread ids; subjects: normalized subjects (to skip replies)
async function getDismissedGmail() {
  try {
    const doc = await userSettingsRef().doc('dismissed_gmail_ids').get();
    if (doc.exists) {
      const d = doc.data();
      return { ids: new Set(d.ids || []), subjects: new Set(d.subjects || []) };
    }
  } catch (e) { console.warn('getDismissedGmail error:', e); }
  return { ids: new Set(), subjects: new Set() };
}

async function saveDismissedGmail(d) {
  await userSettingsRef().doc('dismissed_gmail_ids').set({ ids: [...d.ids], subjects: [...d.subjects] });
}

// Subject without "Re:", "RV:", "Fwd:"... and without "Casting -" prefixes
const REPLY_PREFIX = /^\s*((re|rv|res|resp|respuesta|aw|fw|fwd|tr|enc)\s*(\[\d+\])?\s*[:：]\s*)+/i;
function isReplySubject(subject) {
  return REPLY_PREFIX.test(subject || '');
}
function subjectKey(subject) {
  return (subject || '')
    .replace(REPLY_PREFIX, '')
    .replace(/casting\s*[-:]\s*/i, '')
    .replace(/convocatoria\s*[-:]\s*/i, '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function dismissCasting(castingId, { undoable = false } = {}) {
  const casting = castings.find(c => c.id === castingId);
  if (!casting) return;
  const d = await getDismissedGmail();
  const added = { ids: [], subject: null };
  [casting.gmailId, casting.gmailThreadId].filter(Boolean).forEach(id => { if (!d.ids.has(id)) { d.ids.add(id); added.ids.push(id); } });
  const key = subjectKey(casting.gmailSubject || (casting.source === 'gmail' ? casting.project : ''));
  if (key.length >= 6 && !d.subjects.has(key)) { d.subjects.add(key); added.subject = key; }
  if (casting.source === 'gmail') await saveDismissedGmail(d);
  await store.delete(castingId);
  closeAllModals();
  if (!undoable) {
    toast('Casting descartado — no volverá a importarse', 'success');
    return;
  }
  toast(`🗑️ "${casting.project}" descartado`, 'success', {
    label: 'Deshacer',
    onClick: async () => {
      await store.put(casting);
      if (casting.source === 'gmail') {
        const d2 = await getDismissedGmail();
        added.ids.forEach(id => d2.ids.delete(id));
        if (added.subject) d2.subjects.delete(added.subject);
        await saveDismissedGmail(d2);
      }
      toast('Recuperado', 'info');
    },
  });
}

// ---- Status Config (3 groups) ----
const STATUSES = {
  pending:   { label: 'Pendiente',           color: '#a78bfa', icon: '📋', group: 'proceso' },
  recorded:  { label: 'Grabado no enviado',  color: '#c4b5fd', icon: '🎬', group: 'proceso' },
  sent:      { label: 'Enviado',             color: '#4ade80', icon: '📤', group: 'proceso' },
  callback:  { label: 'Callback',            color: '#fbbf24', icon: '📞', group: 'respuesta' },
  optioned:  { label: 'Opcionada',           color: '#60a5fa', icon: '⭐', group: 'respuesta' },
  rejected:  { label: 'Opción caída',        color: '#9ca3af', icon: '📉', group: 'respuesta' },
  booked:    { label: 'Aceptada',            color: '#34d399', icon: '✅', group: 'respuesta' },
  declined:  { label: 'Rechazado',           color: '#94a3b8', icon: '🚫', group: 'rechazada' },
};

const STATUS_GROUPS = [
  { key: 'proceso',   label: 'En proceso',   statuses: ['pending', 'recorded', 'sent'] },
  { key: 'respuesta', label: 'Con respuesta', statuses: ['callback', 'optioned', 'rejected', 'booked'] },
  { key: 'rechazada', label: 'Rechazada',     statuses: ['declined'] },
];

const ALL_STATUSES = STATUS_GROUPS.flatMap(g => g.statuses);

// ---- Color Themes ----
const THEMES = {
  violeta:  { accent: '#a78bfa', accentLight: '#c4b5fd', accentGlow: 'rgba(167,139,250,0.2)', label: 'Violeta' },
  rosa:     { accent: '#f472b6', accentLight: '#f9a8d4', accentGlow: 'rgba(244,114,182,0.2)', label: 'Rosa' },
  dorado:   { accent: '#fbbf24', accentLight: '#fde68a', accentGlow: 'rgba(251,191,36,0.2)', label: 'Dorado' },
  azul:     { accent: '#60a5fa', accentLight: '#93c5fd', accentGlow: 'rgba(96,165,250,0.2)', label: 'Azul' },
  verde:    { accent: '#34d399', accentLight: '#6ee7b7', accentGlow: 'rgba(52,211,153,0.2)', label: 'Verde' },
  coral:    { accent: '#fb923c', accentLight: '#fdba74', accentGlow: 'rgba(251,146,60,0.2)', label: 'Coral' },
};

function applyTheme(themeKey) {
  const theme = THEMES[themeKey] || THEMES.violeta;
  document.documentElement.style.setProperty('--accent', theme.accent);
  document.documentElement.style.setProperty('--accent-light', theme.accentLight);
  document.documentElement.style.setProperty('--accent-glow', theme.accentGlow);
  localStorage.setItem('castboard_theme', themeKey);
}

// ---- Confetti ----
function launchConfetti() {
  const canvas = document.createElement('canvas');
  canvas.id = 'confetti-canvas';
  canvas.style.cssText = 'position:fixed;inset:0;z-index:99999;pointer-events:none;';
  document.body.appendChild(canvas);
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  const ctx = canvas.getContext('2d');

  const colors = ['#8b5cf6','#ec4899','#f59e0b','#10b981','#3b82f6','#ef4444','#fbbf24','#a78bfa'];
  const particles = [];
  for (let i = 0; i < 120; i++) {
    particles.push({
      x: Math.random() * canvas.width,
      y: Math.random() * canvas.height - canvas.height,
      w: Math.random() * 10 + 5,
      h: Math.random() * 6 + 3,
      color: colors[Math.floor(Math.random() * colors.length)],
      vx: (Math.random() - 0.5) * 4,
      vy: Math.random() * 3 + 2,
      rotation: Math.random() * 360,
      rotSpeed: (Math.random() - 0.5) * 10,
      opacity: 1,
    });
  }

  let frame = 0;
  function animate() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let alive = false;
    particles.forEach(p => {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.05;
      p.rotation += p.rotSpeed;
      if (frame > 60) p.opacity -= 0.01;
      if (p.opacity <= 0) return;
      alive = true;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rotation * Math.PI / 180);
      ctx.globalAlpha = Math.max(0, p.opacity);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    });
    frame++;
    if (alive && frame < 200) {
      requestAnimationFrame(animate);
    } else {
      canvas.remove();
    }
  }
  requestAnimationFrame(animate);
}

// ---- Birthday Check ----
function checkBirthday() {
  const now = new Date();
  const isBirthday = now.getMonth() === 4 && now.getDate() === 14; // May = 4 (0-indexed)
  const dismissedKey = 'castboard_bday_dismissed_' + now.getFullYear();

  if (isBirthday && !sessionStorage.getItem(dismissedKey)) {
    const birthYear = 1996;
    const age = now.getFullYear() - birthYear;
    showBirthdayModal(age);
    sessionStorage.setItem(dismissedKey, 'true');
  }
}

function showBirthdayModal(age) {
  const overlay = document.createElement('div');
  overlay.className = 'birthday-overlay';
  overlay.innerHTML = `
    <div class="birthday-card">
      <div class="birthday-emoji">🎂</div>
      <h1 class="birthday-title">MUCHAS FELICIDADES LAURA!!!</h1>
      <p class="birthday-age">Hoy cumples ${age} anitos</p>
      <p class="birthday-hearts">&lt;3 :)</p>
      <button class="btn btn-primary birthday-close" style="margin-top:20px;">Gracias! 💜</button>
    </div>
  `;
  document.body.appendChild(overlay);
  launchConfetti();

  overlay.querySelector('.birthday-close').addEventListener('click', () => {
    overlay.classList.add('birthday-fade-out');
    setTimeout(() => overlay.remove(), 500);
  });
}

// ---- App State ----
let castings = [];
let currentView = 'calendar';
let currentFilter = 'all';
let searchQuery = '';
let calendarDate = new Date();
let editingId = null;
let currentDetailCasting = null;

// ---- Gmail State ----
let gmailConnected = false;
let gmailToken = null;
const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.readonly';

// ---- SVG Icons ----
const ICONS = {
  calendar: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  clock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  location: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
  user: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  star: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  film: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/><line x1="17" y1="17" x2="22" y2="17"/></svg>',
  building: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="2" width="16" height="20" rx="2" ry="2"/><line x1="9" y1="6" x2="9" y2="6.01"/><line x1="15" y1="6" x2="15" y2="6.01"/><line x1="9" y1="10" x2="9" y2="10.01"/><line x1="15" y1="10" x2="15" y2="10.01"/><line x1="9" y1="14" x2="9" y2="14.01"/><line x1="15" y1="14" x2="15" y2="14.01"/><path d="M9 18h6v4H9z"/></svg>',
  chevronLeft: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>',
  chevronRight: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>',
};

// ---- Utility Functions ----
function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function formatDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr + 'T12:00:00');
  return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
}

function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function toast(message, type = 'info', action = null) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  let ms = 3000;
  if (action) {
    ms = 6000;
    el.classList.add('toast-action');
    el.style.animation = 'toastIn 0.3s ease, toastOut 0.3s ease 5.7s forwards';
    const btn = document.createElement('button');
    btn.textContent = action.label;
    btn.addEventListener('click', () => { el.remove(); action.onClick(); });
    el.appendChild(btn);
  }
  container.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/"/g, '&quot;');
}

function deadlineInfo(casting) {
  if (!casting.deadline || (casting.status !== 'pending' && casting.status !== 'recorded')) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dl = new Date(casting.deadline + 'T00:00:00');
  const diff = Math.ceil((dl - today) / (1000 * 60 * 60 * 24));
  const timeStr = casting.deadlineTime || casting.time || '';
  let urgency = 'ok';
  let label = '';
  if (diff < 0) { urgency = 'overdue'; label = `Vencida hace ${Math.abs(diff)}d`; }
  else if (diff === 0) { urgency = 'today'; label = 'Hoy' + (timeStr ? ' a las ' + timeStr : ''); }
  else if (diff === 1) { urgency = 'urgent'; label = 'Manana' + (timeStr ? ' a las ' + timeStr : ''); }
  else if (diff <= 3) { urgency = 'urgent'; label = `En ${diff} dias` + (timeStr ? ' (' + timeStr + ')' : ''); }
  else { label = formatDate(casting.deadline) + (timeStr ? ' a las ' + timeStr : ''); }
  return { urgency, label, diff };
}

function getFilteredCastings() {
  if (currentFilter === 'archived') return applySearch(castings.filter(c => c.archived));
  let filtered = castings.filter(c => !c.archived);
  if (currentFilter !== 'all') {
    filtered = filtered.filter(c => c.status === currentFilter);
  }
  return applySearch(filtered);
}

function normText(str) {
  return (str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function matchesSearch(c, query) {
  const q = normText(query).trim();
  if (!q) return true;
  return ['project', 'character', 'role', 'location', 'director', 'company', 'notes', 'gmailSubject']
    .some(f => normText(c[f]).includes(q));
}

function applySearch(filtered) {
  if (searchQuery) filtered = filtered.filter(c => matchesSearch(c, searchQuery));
  return filtered;
}

// ---- Buscador: dónde está algo (día y estado), incluidos archivados ----
function castingMainDate(c) {
  if ((c.status === 'pending' || c.status === 'recorded') && c.deadline) return { date: c.deadline, label: 'Límite' };
  if (c.date) return { date: c.date, label: '' };
  if (c.deadline) return { date: c.deadline, label: 'Límite' };
  return { date: c.createdAt ? localDateKey(new Date(c.createdAt)) : '', label: 'Añadido' };
}

let searchTimer = null;
function renderSearchResultsSoon() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(renderSearchResults, 120);
}

function renderSearchResults() {
  const box = document.getElementById('search-results');
  if (!box) return;
  const q = searchQuery.trim();
  if (q.length < 2 || currentView === 'jobs') { box.classList.remove('open'); box.innerHTML = ''; return; }
  const results = castings.filter(c => matchesSearch(c, q))
    .sort((a, b) => (castingMainDate(b).date || '').localeCompare(castingMainDate(a).date || ''));
  const shown = results.slice(0, 10);
  box.innerHTML = shown.length ? shown.map(c => {
    const st = STATUSES[c.status] || { label: c.status, color: '#9ca3af', icon: '' };
    const d = castingMainDate(c);
    return `
      <div class="search-result" data-id="${c.id}">
        <div class="search-result-title">${escapeHtml(c.project)}</div>
        <div class="search-result-meta">
          <span class="search-result-status" style="background:${st.color}22;color:${st.color};border-color:${st.color}55">${st.icon} ${st.label}</span>
          ${d.date ? `<span>📅 ${d.label ? d.label + ': ' : ''}${formatDate(d.date)}</span>` : ''}
          ${c.archived ? '<span>📦 Archivado</span>' : ''}
          ${isOnline(c) ? '<span>📺 On air</span>' : ''}
        </div>
      </div>`;
  }).join('') + (results.length > shown.length ? `<div class="search-result-more">${results.length - shown.length} resultados más — escribe algo más concreto</div>` : '')
  : '<div class="search-result-more">Nada encontrado (también se busca en archivados)</div>';
  box.classList.add('open');
  box.querySelectorAll('.search-result').forEach(row => row.addEventListener('mousedown', e => {
    e.preventDefault(); // keep focus handling simple
    const c = castings.find(x => x.id === row.dataset.id);
    if (!c) return;
    box.classList.remove('open');
    const d = castingMainDate(c).date;
    if (d) {
      const [y, m] = d.split('-').map(Number);
      calendarDate = new Date(y, m - 1, 1);
    }
    renderAll();
    openDetail(c);
  }));
}

// ---- iCal Export ----

function toICalDate(dateStr, timeStr) {
  if (!dateStr) return '';
  const d = dateStr.replace(/-/g, '');
  if (timeStr) {
    const t = timeStr.replace(/:/g, '') + '00';
    return d + 'T' + t;
  }
  return d;
}

function generateICalEvent(casting) {
  const uid = casting.id + '@castboard';
  const now = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const summary = casting.project + (casting.character ? ` - ${casting.character}` : '') + (casting.role ? ` (${casting.role})` : '');

  let dtstart = '';
  let dtend = '';

  if (casting.date && casting.time) {
    dtstart = `DTSTART:${toICalDate(casting.date, casting.time)}`;
    const d = new Date(casting.date + 'T' + casting.time);
    d.setHours(d.getHours() + 2);
    const endStr = d.toISOString().split('T')[0];
    const endTime = d.toTimeString().slice(0, 5);
    dtend = `DTEND:${toICalDate(endStr, endTime)}`;
  } else if (casting.date) {
    dtstart = `DTSTART;VALUE=DATE:${toICalDate(casting.date)}`;
    if (casting.dateEnd) {
      const end = new Date(casting.dateEnd + 'T00:00:00');
      end.setDate(end.getDate() + 1);
      dtend = `DTEND;VALUE=DATE:${end.toISOString().split('T')[0].replace(/-/g, '')}`;
    } else {
      const end = new Date(casting.date + 'T00:00:00');
      end.setDate(end.getDate() + 1);
      dtend = `DTEND;VALUE=DATE:${end.toISOString().split('T')[0].replace(/-/g, '')}`;
    }
  } else {
    return '';
  }

  const description = [
    casting.character ? `Personaje: ${casting.character}` : '',
    casting.role ? `Rol: ${casting.role}` : '',
    casting.director ? `Director/a casting: ${casting.director}` : '',
    casting.company ? `Productora: ${casting.company}` : '',
    STATUSES[casting.status] ? `Estado: ${STATUSES[casting.status].label}` : '',
    casting.notes ? `\\nNotas: ${casting.notes.replace(/\n/g, '\\n')}` : '',
  ].filter(Boolean).join('\\n');

  const location = casting.location ? `LOCATION:${casting.location.replace(/,/g, '\\,')}` : '';

  return [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${now}`,
    dtstart,
    dtend,
    `SUMMARY:${summary}`,
    description ? `DESCRIPTION:${description}` : '',
    location,
    `STATUS:CONFIRMED`,
    'END:VEVENT',
  ].filter(Boolean).join('\r\n');
}

function exportICalSingle(casting) {
  const event = generateICalEvent(casting);
  if (!event) { toast('Este casting no tiene fecha asignada', 'error'); return; }

  const ical = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    "PRODID:-//Dickmanns' CastBoard//ES",
    'CALSCALE:GREGORIAN',
    event,
    'END:VCALENDAR',
  ].join('\r\n');

  downloadFile(ical, `casting-${casting.project.replace(/[^a-zA-Z0-9]/g, '_')}.ics`, 'text/calendar');
  toast('Evento exportado. Abrelo para anadirlo a tu calendario.', 'success');
}

function exportICalAll() {
  const events = castings.map(c => generateICalEvent(c)).filter(Boolean);
  if (events.length === 0) { toast('No hay castings con fecha para exportar', 'error'); return; }

  const ical = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    "PRODID:-//Dickmanns' CastBoard//ES",
    'CALSCALE:GREGORIAN',
    "X-WR-CALNAME:Dickmanns' CastBoard",
    ...events,
    'END:VCALENDAR',
  ].join('\r\n');

  downloadFile(ical, `castboard-todos-${new Date().toISOString().split('T')[0]}.ics`, 'text/calendar');
  toast(`${events.length} evento(s) exportados`, 'success');
}

function downloadFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ---- Render Functions ----

function renderStats() {
  const el = document.getElementById('stats-bar');
  const counts = {};
  ALL_STATUSES.forEach(s => counts[s] = 0);
  castings.forEach(c => { if (counts[c.status] !== undefined) counts[c.status]++; });

  el.innerHTML = STATUS_GROUPS.map(g => {
    const total = g.statuses.reduce((sum, s) => sum + counts[s], 0);
    return `
      <div class="stat-card">
        <div class="stat-number" style="color:${STATUSES[g.statuses[0]].color}">${total}</div>
        <div class="stat-label">${g.label}</div>
      </div>
    `;
  }).join('') + `
    <div class="stat-card">
      <div class="stat-number" style="color:var(--text-primary)">${castings.length}</div>
      <div class="stat-label">Total</div>
    </div>
  `;
}

function renderFilters() {
  const el = document.getElementById('filter-bar');
  const archivedCount = castings.filter(c => c.archived).length;
  const items = [
    { key: 'all', label: 'Todos' },
    ...ALL_STATUSES.map(s => ({ key: s, label: STATUSES[s].label })),
    { key: 'archived', label: `📦 Archivados${archivedCount ? ' (' + archivedCount + ')' : ''}` },
  ];
  el.innerHTML = items.map(f =>
    `<button class="filter-chip ${currentFilter === f.key ? 'active' : ''}" data-filter="${f.key}">${f.label}</button>`
  ).join('');
}

// ---- Calendar ----

function renderCalendar() {
  const el = document.getElementById('view-calendar');
  const year = calendarDate.getFullYear();
  const month = calendarDate.getMonth();
  const today = new Date();
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);
  const startDay = (firstDay.getDay() + 6) % 7;
  const daysInMonth = lastDay.getDate();
  const monthName = calendarDate.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
  const dayNames = ['Lun', 'Mar', 'Mie', 'Jue', 'Vie', 'Sab', 'Dom'];
  const filtered = getFilteredCastings();

  const eventsByDate = {};
  function addEvent(dateKey, casting, eventType) {
    if (!eventsByDate[dateKey]) eventsByDate[dateKey] = [];
    eventsByDate[dateKey].push({ ...casting, _eventType: eventType });
  }

  filtered.forEach(c => {
    const isPendingOrRecorded = c.status === 'pending' || c.status === 'recorded';

    if (isPendingOrRecorded && c.date && c.deadline) {
      // Range: start date through day before deadline
      const start = new Date(c.date + 'T12:00:00');
      const end = new Date(c.deadline + 'T12:00:00');
      let d = new Date(start);
      while (d < end) {
        addEvent(localDateKey(d), c, 'range');
        d.setDate(d.getDate() + 1);
      }
      // Deadline day: red with clock icon
      addEvent(c.deadline, c, 'deadline');
    } else if (isPendingOrRecorded && c.deadline) {
      addEvent(c.deadline, c, 'deadline');
    } else if (c.date) {
      addEvent(c.date, c, 'casting');
    }
    // Multi-day events for non-pending (e.g. booked shoots)
    if (c.dateEnd && c.date && !isPendingOrRecorded) {
      let d = new Date(c.date + 'T12:00:00');
      const end = new Date(c.dateEnd + 'T12:00:00');
      d.setDate(d.getDate() + 1);
      while (d <= end) {
        addEvent(localDateKey(d), c, 'casting');
        d.setDate(d.getDate() + 1);
      }
    }
  });

  let html = `
    <div class="calendar-header">
      <button class="btn btn-ghost btn-icon" id="cal-prev">${ICONS.chevronLeft}</button>
      <h2 class="calendar-title">${monthName}</h2>
      <button class="btn btn-ghost btn-icon" id="cal-next">${ICONS.chevronRight}</button>
    </div>
    <div class="calendar-grid">
      ${dayNames.map(d => `<div class="calendar-day-header">${d}</div>`).join('')}
  `;

  const prevMonthLastDay = new Date(year, month, 0).getDate();
  for (let i = startDay - 1; i >= 0; i--) {
    html += `<div class="calendar-day other-month"><div class="calendar-day-number">${prevMonthLastDay - i}</div></div>`;
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const isToday = today.getFullYear() === year && today.getMonth() === month && today.getDate() === day;
    const events = eventsByDate[dateStr] || [];

    html += `<div class="calendar-day ${isToday ? 'today' : ''}" data-date="${dateStr}">
      <div class="calendar-day-number">${day}</div>
      ${events.slice(0, 3).map(e => {
        const cls = e._eventType === 'deadline' ? 'calendar-deadline' : e._eventType === 'range' ? 'calendar-range' : `status-${e.status}`;
        const prefix = e._eventType === 'deadline' ? '⏰ ' : e._eventType === 'range' ? '· ' : '';
        const suffix = e._eventType === 'deadline' && (e.deadlineTime || e.time) ? ' ' + (e.deadlineTime || e.time) : '';
        const titleAttr = e._eventType === 'deadline' ? '⏰ Deadline: ' + e.project : e.project;
        return `<div class="calendar-event ${cls}" data-id="${e.id}" title="${escapeHtml(titleAttr)}">${prefix}${escapeHtml(e.project)}${suffix}</div>`;
      }).join('')}
      ${events.length > 3 ? `<button type="button" class="calendar-more" data-date="${dateStr}">+${events.length - 3} más</button>` : ''}
    </div>`;
  }

  const totalCells = startDay + daysInMonth;
  const remaining = totalCells % 7 === 0 ? 0 : 7 - (totalCells % 7);
  for (let i = 1; i <= remaining; i++) {
    html += `<div class="calendar-day other-month"><div class="calendar-day-number">${i}</div></div>`;
  }

  html += '</div>';

  // Empty state: show motivational message when no castings at all
  if (castings.length === 0) {
    html += `
      <div class="empty-state-hero">
        <div class="empty-state-photo-wrapper">
          <img class="empty-state-photo" src="laura-photo.jpeg"
               onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';"
               alt="Laura">
          <div class="empty-state-photo-fallback" style="display:none;">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.5"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
          </div>
        </div>
        <p class="empty-state-title">Todavia no hay castings</p>
        <p class="empty-state-subtitle">Pulsa "+" para anadir tu primer casting o conecta Gmail para importarlos automaticamente</p>
      </div>
    `;
  }

  el.innerHTML = html;

  document.getElementById('cal-prev')?.addEventListener('click', () => {
    calendarDate.setMonth(calendarDate.getMonth() - 1);
    renderCalendar();
  });
  document.getElementById('cal-next')?.addEventListener('click', () => {
    calendarDate.setMonth(calendarDate.getMonth() + 1);
    renderCalendar();
  });

  el.querySelectorAll('.calendar-event').forEach(ev => {
    ev.addEventListener('click', (e) => {
      e.stopPropagation();
      const casting = castings.find(c => c.id === ev.dataset.id);
      if (casting) openDetail(casting);
    });
  });

  el.querySelectorAll('.calendar-more').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openDayModal(btn.dataset.date, eventsByDate[btn.dataset.date] || []);
    });
  });

  el.querySelectorAll('.calendar-day:not(.other-month)').forEach(day => {
    day.addEventListener('click', () => openForm(null, day.dataset.date));
  });
}

function openDayModal(dateStr, events) {
  const d = new Date(dateStr + 'T12:00:00');
  document.getElementById('day-title').textContent =
    d.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
  const body = document.getElementById('day-body');
  body.innerHTML = `
    ${events.map(e => {
      const cls = e._eventType === 'deadline' ? 'calendar-deadline' : e._eventType === 'range' ? 'calendar-range' : `status-${e.status}`;
      const st = STATUSES[e.status];
      const what = e._eventType === 'deadline' ? `⏰ Fecha límite${e.deadlineTime || e.time ? ' · ' + (e.deadlineTime || e.time) : ''}`
        : e._eventType === 'range' ? '· Pendiente de enviar' : (st ? `${st.icon} ${st.label}` : '');
      return `
        <div class="day-event calendar-event ${cls}" data-id="${e.id}">
          <div class="day-event-title">${escapeHtml(e.project)}</div>
          <div class="day-event-meta">${what}${e.needsReview ? ' · Por revisar' : ''}</div>
        </div>`;
    }).join('')}
    <button class="btn btn-secondary btn-sm" id="btn-day-new" style="margin-top:12px;">+ Nuevo casting este día</button>
  `;
  body.querySelectorAll('.day-event').forEach(row => row.addEventListener('click', () => {
    const c = castings.find(x => x.id === row.dataset.id);
    if (c) openDetail(c);
  }));
  document.getElementById('btn-day-new').addEventListener('click', () => openForm(null, dateStr));
  openModal('modal-day');
}

// ---- Kanban (Grouped) ----

const FICTION_TYPES = ['cine', 'serie', 'corto'];

function renderKanban() {
  const el = document.getElementById('view-kanban');
  const filtered = getFilteredCastings();
  const statusFilter = (currentFilter !== 'all' && currentFilter !== 'archived') ? currentFilter : null;
  const hideEmptyColumns = currentFilter === 'archived' || !!searchQuery.trim();

  el.innerHTML = STATUS_GROUPS.map(group => {
    let columns = [];
    group.statuses.forEach(status => {
      if (statusFilter && status !== statusFilter) return;
      if (status === 'sent') {
        const allSent = filtered.filter(c => c.status === 'sent');
        const fiction = allSent.filter(c => FICTION_TYPES.includes((c.projectType || '').toLowerCase()));
        const other = allSent.filter(c => !FICTION_TYPES.includes((c.projectType || '').toLowerCase()));
        fiction.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        other.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        columns.push({ status: 'sent', items: fiction, label: 'Enviado — Ficción', icon: '🎭' });
        columns.push({ status: 'sent-other', items: other, label: 'Enviado — Fifth', icon: '📤' });
      } else {
        const items = filtered.filter(c => c.status === status);
        items.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        columns.push({ status, items });
      }
    });
    if (hideEmptyColumns) columns = columns.filter(col => col.items.length > 0);
    if (!columns.length) return '';

    return `
      <div class="kanban-group">
        <div class="kanban-group-title group-${group.key}">${group.label}</div>
        <div class="kanban-group-columns">
          ${columns.map(col => {
            const colLabel = col.label || STATUSES[col.status].label;
            const colIcon = col.icon || STATUSES[col.status].icon;
            const colColor = STATUSES[col.status === 'sent-other' ? 'sent' : col.status].color;
            return `
            <div class="kanban-column">
              <div class="kanban-column-header">
                <div class="kanban-column-dot" style="background:${colColor}"></div>
                <span class="kanban-column-title">${colLabel}</span>
                <span class="kanban-column-count">${col.items.length}</span>
              </div>
              <div class="kanban-cards" data-status="${col.status}">
                ${col.items.length === 0 ? `
                  <div class="empty-state" style="padding:20px;">
                    <div style="font-size:1.5rem;opacity:0.3;">${colIcon}</div>
                    <div style="font-size:0.8rem;margin-top:4px;">Sin elementos</div>
                  </div>
                ` : col.items.map(c => `
                  <div class="kanban-card fade-in ${c.needsReview ? 'needs-review' : ''}" data-id="${c.id}" draggable="true">
                    ${c.needsReview ? `<button class="kanban-card-discard" data-discard="${c.id}" title="Descartar (falso positivo)">✕</button>` : ''}
                    <div class="kanban-card-title">${escapeHtml(c.project)}</div>
                    <div class="kanban-card-meta">
                      ${c.character || c.role ? `<div class="kanban-card-meta-item">${ICONS.user} ${escapeHtml(c.character || '')}${c.character && c.role ? ' — ' : ''}${escapeHtml(c.role || '')}</div>` : ''}
                      ${c.date ? `<div class="kanban-card-meta-item">${ICONS.calendar} ${formatDate(c.date)}${c.time ? ' ' + c.time : ''}</div>` : ''}
                      ${c.location ? `<div class="kanban-card-meta-item">${ICONS.location} ${escapeHtml(c.location)}</div>` : ''}
                      ${c.company ? `<div class="kanban-card-meta-item">${ICONS.building} ${escapeHtml(c.company)}</div>` : ''}
                      ${(() => { const dl = deadlineInfo(c); return dl ? `<div class="kanban-card-meta-item deadline-${dl.urgency}">⏰ Limite: ${dl.label}</div>` : ''; })()}
                    </div>
                    <div class="kanban-card-tags">
                      <span class="tag ${c.source === 'gmail' ? 'tag-gmail' : 'tag-manual'}">${c.source === 'gmail' ? 'Gmail' : 'Manual'}</span>
                      ${c.needsReview ? '<span class="tag tag-review">Por revisar</span>' : ''}
                      ${c.projectType ? `<span class="tag" style="background:rgba(0,0,0,0.04);color:var(--text-secondary)">${c.projectType}</span>` : ''}
                    </div>
                  </div>
                `).join('')}
              </div>
            </div>
          `}).join('')}
        </div>
      </div>
    `;
  }).join('');

  if (!el.innerHTML.trim()) {
    el.innerHTML = `<div class="empty-state" style="padding:40px;">${searchQuery.trim() ? 'Nada coincide con la búsqueda.' : 'No hay castings aquí.'}</div>`;
  }
  if (statusFilter && filtered.length === 0) {
    const archivedSame = castings.filter(c => c.archived && c.status === statusFilter).length;
    if (archivedSame) {
      el.insertAdjacentHTML('beforeend', `<div class="money-hint" style="margin-top:8px;">Hay ${archivedSame} en ${STATUSES[statusFilter].label} archivado${archivedSame > 1 ? 's' : ''}. Los ves en 📦 Archivados.</div>`);
    }
  }

  // Click to open detail
  el.querySelectorAll('.kanban-card').forEach(card => {
    card.addEventListener('click', () => {
      if (card.dataset.swiped) { delete card.dataset.swiped; return; }
      const casting = castings.find(c => c.id === card.dataset.id);
      if (casting) openDetail(casting);
    });
  });

  // Discard false positives straight from the board (button or swipe left)
  el.querySelectorAll('.kanban-card-discard').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      discardFromBoard(btn.closest('.kanban-card'));
    });
  });
  el.querySelectorAll('.kanban-card.needs-review').forEach(enableSwipeToDiscard);

  // Drag & Drop
  el.querySelectorAll('.kanban-card').forEach(card => {
    card.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', card.dataset.id);
      card.classList.add('dragging');
      setTimeout(() => card.style.opacity = '0.4', 0);
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      card.style.opacity = '';
      document.querySelectorAll('.kanban-cards.drag-over').forEach(z => z.classList.remove('drag-over'));
    });
  });

  el.querySelectorAll('.kanban-cards').forEach(zone => {
    zone.addEventListener('dragover', e => {
      e.preventDefault();
      zone.classList.add('drag-over');
    });
    zone.addEventListener('dragleave', () => {
      zone.classList.remove('drag-over');
    });
    zone.addEventListener('drop', async e => {
      e.preventDefault();
      zone.classList.remove('drag-over');
      const castingId = e.dataTransfer.getData('text/plain');
      let newStatus = zone.dataset.status;
      // sent-other is a virtual column — actual status is 'sent'
      if (newStatus === 'sent-other') newStatus = 'sent';
      const casting = castings.find(c => c.id === castingId);
      if (!casting || casting.status === newStatus) return;
      casting.status = newStatus;
      casting.updatedAt = Date.now();
      await store.put(casting);
      toast(`${STATUSES[newStatus].icon} ${casting.project} → ${STATUSES[newStatus].label}`, ['booked', 'callback'].includes(newStatus) ? 'success' : 'info');
      // Celebration for booked or callback
      if (['booked', 'callback'].includes(newStatus)) launchConfetti();
      promptMoneyIfNeeded(casting);
    });
  });
}

function discardFromBoard(card) {
  if (!card || card.dataset.discarding) return;
  card.dataset.discarding = '1';
  card.classList.add('discarding');
  setTimeout(() => dismissCasting(card.dataset.id, { undoable: true }), 200);
}

function enableSwipeToDiscard(card) {
  const THRESHOLD = 90;
  let startX = 0, startY = 0, dx = 0, mode = null; // mode: null | 'swipe' | 'scroll'
  card.addEventListener('touchstart', e => {
    const t = e.touches[0];
    startX = t.clientX; startY = t.clientY; dx = 0; mode = null;
    card.style.transition = 'none';
  }, { passive: true });
  card.addEventListener('touchmove', e => {
    const t = e.touches[0];
    const mx = t.clientX - startX, my = t.clientY - startY;
    if (!mode) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      mode = (mx < 0 && Math.abs(mx) > Math.abs(my) * 1.5) ? 'swipe' : 'scroll';
    }
    if (mode !== 'swipe') return;
    e.preventDefault(); // don't scroll the board while swiping a card
    dx = Math.min(0, mx);
    const p = Math.min(1, -dx / THRESHOLD);
    card.style.transform = `translateX(${dx}px)`;
    card.style.background = `rgba(239,68,68,${0.06 + p * 0.14})`;
    card.classList.toggle('swipe-ready', p >= 1);
  }, { passive: false });
  const end = () => {
    if (mode === 'swipe') {
      card.dataset.swiped = '1';
      setTimeout(() => delete card.dataset.swiped, 400);
      if (-dx >= THRESHOLD) { discardFromBoard(card); return; }
    }
    card.style.transition = '';
    card.style.transform = '';
    card.style.background = '';
    card.classList.remove('swipe-ready');
    mode = null;
  };
  card.addEventListener('touchend', end);
  card.addEventListener('touchcancel', end);
}

// ---- Detail View ----

function openDetail(casting) {
  currentDetailCasting = casting;
  document.getElementById('detail-title').textContent = casting.project;

  const body = document.getElementById('detail-body');
  body.innerHTML = `
    ${STATUS_GROUPS.map(group => `
      <div class="detail-status-group">
        <div class="detail-status-group-label">${group.label}</div>
        <div class="detail-status-group-btns">
          ${group.statuses.map(s => `
            <button class="detail-status-btn ${s} ${casting.status === s ? 'active' : ''}" data-status="${s}">
              ${STATUSES[s].icon} ${STATUSES[s].label}
            </button>
          `).join('')}
        </div>
      </div>
    `).join('')}

    <div class="detail-section" style="margin-top:8px;">
      <div class="detail-section-title">Informacion del casting</div>
      ${detailField(ICONS.user, 'Personaje', casting.character)}
      ${detailField(ICONS.star, 'Rol', casting.role)}
      ${detailField(ICONS.calendar, 'Fecha', (casting.date ? formatDate(casting.date) : '') + (casting.time ? ' a las ' + casting.time : '') + (casting.dateEnd ? ' — ' + formatDate(casting.dateEnd) : ''))}
      ${(() => { const dl = deadlineInfo(casting); return dl ? detailField('⏰', 'Fecha limite', `<span class="deadline-text-${dl.urgency}">${dl.label}</span>`, true) : ''; })()}
      ${detailField(ICONS.location, 'Ubicacion', casting.location)}
      ${detailField(ICONS.user, 'Director/a de casting', casting.director)}
      ${detailField(ICONS.building, 'Productora / Agencia', casting.company)}
      ${detailField(ICONS.film, 'Tipo de proyecto', casting.projectType)}
    </div>

    ${(casting.status === 'booked' || hasMoney(casting)) ? `
    <div class="detail-section">
      <div class="detail-section-title">Dinero</div>
      ${hasMoney(casting) ? moneyAmountsHtml(moneySummary(casting.money)) : '<div class="money-hint">Sin importes todavía.</div>'}
      ${rightsLabel(casting.money) || isOnline(casting) ? `<div class="job-row-sub" style="margin-top:6px;">${escapeHtml(rightsLabel(casting.money))}${isOnline(casting) ? ' · 📺 On air' : ''}</div>` : ''}
      <button class="btn btn-secondary btn-sm" id="btn-open-money" style="margin-top:10px;">💰 Dinero y derechos</button>
    </div>` : ''}

    ${casting.needsReview ? `
    <div style="background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.3);border-radius:var(--radius-sm);padding:14px;margin-bottom:16px;">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
        <span style="font-size:1.1rem;">⚠️</span>
        <span style="font-weight:700;color:var(--warning);font-size:0.9rem;">Importado automaticamente — Por revisar</span>
      </div>
      <p style="font-size:0.82rem;color:var(--text-secondary);margin-bottom:12px;">
        Este casting fue importado de Gmail. Revisa que los datos extraidos sean correctos y pulsa "Verificar" para confirmarlo.
      </p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-primary btn-sm" id="btn-verify-casting">Verificar datos correctos</button>
        <button class="btn btn-secondary btn-sm" id="btn-edit-and-verify">Editar y corregir</button>
        <button class="btn btn-sm" id="btn-dismiss-casting" style="background:#ef4444;color:#fff;">🚫 Descartar (falso positivo)</button>
      </div>
    </div>` : ''}

    ${(!casting.needsReview && casting.source === 'gmail') ? `
    <div style="text-align:right;margin-bottom:8px;">
      <button class="btn btn-sm" id="btn-dismiss-casting" style="background:#ef4444;color:#fff;font-size:0.78rem;">🚫 Descartar (no es un casting)</button>
    </div>` : ''}

    ${casting.notes ? `
    <div class="detail-section">
      <div class="detail-section-title">Notas</div>
      <p style="font-size:0.9rem;color:var(--text-secondary);line-height:1.6;white-space:pre-wrap;">${escapeHtml(casting.notes)}</p>
    </div>` : ''}

    <div style="text-align:center;margin:16px 0 8px;">
      <button class="btn btn-secondary btn-sm" id="btn-archive-casting">
        ${casting.archived ? '📂 Desarchivar' : '📦 Archivar'}
      </button>
    </div>

    <div class="detail-section">
      <div class="detail-section-title">Metadatos</div>
      ${detailField(null, 'Origen', casting.source === 'gmail' ? 'Importado de Gmail' : 'Entrada manual')}
      ${detailField(null, 'Creado', new Date(casting.createdAt).toLocaleString('es-ES'))}
      ${casting.updatedAt ? detailField(null, 'Actualizado', new Date(casting.updatedAt).toLocaleString('es-ES')) : ''}
      ${casting.archived ? detailField(null, 'Estado', '📦 Archivado') : ''}
    </div>
  `;

  body.querySelectorAll('.detail-status-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const oldStatus = casting.status;
      casting.status = btn.dataset.status;
      casting.updatedAt = Date.now();
      await store.put(casting);

      // Confetti for celebration-worthy status changes
      const celebrationStatuses = ['booked', 'callback'];
      if (celebrationStatuses.includes(casting.status) && oldStatus !== casting.status) {
        toast(`${casting.project} — ${STATUSES[casting.status].label}! 🎉`, 'success');
        launchConfetti();
      } else {
        toast(`Estado cambiado a "${STATUSES[casting.status].label}"`);
      }

      openDetail(casting);
      if (casting.status === 'booked' && oldStatus !== 'booked') promptMoneyIfNeeded(casting);
    });
  });

  document.getElementById('btn-open-money')?.addEventListener('click', () => openMoneyModal(casting));

  document.getElementById('btn-verify-casting')?.addEventListener('click', async () => {
    await markAsReviewed(casting.id);
    casting.needsReview = false;
    openDetail(casting);
  });
  document.getElementById('btn-edit-and-verify')?.addEventListener('click', () => {
    closeAllModals();
    openForm(casting);
  });

  document.getElementById('btn-dismiss-casting')?.addEventListener('click', async () => {
    if (!confirm('¿Descartar este casting? Si vino de Gmail, no volverá a importarse.')) return;
    await dismissCasting(casting.id);
  });

  document.getElementById('btn-edit').onclick = () => {
    closeAllModals();
    openForm(casting);
  };

  document.getElementById('btn-export-ical').onclick = () => {
    exportICalSingle(casting);
  };

  document.getElementById('btn-archive-casting')?.addEventListener('click', async () => {
    casting.archived = !casting.archived;
    casting.autoArchived = false;
    casting.updatedAt = Date.now();
    await store.put(casting);
    toast(casting.archived ? '📦 Casting archivado' : '📂 Casting desarchivado');
    openDetail(casting);
  });

  openModal('modal-detail');
}

function detailField(icon, label, value, rawHtml = false) {
  if (!value) return '';
  return `
    <div class="detail-field">
      ${icon ? `<div class="detail-field-icon">${icon}</div>` : '<div style="width:14px;"></div>'}
      <div class="detail-field-content">
        <div class="detail-field-label">${label}</div>
        <div class="detail-field-value">${rawHtml ? value : escapeHtml(value)}</div>
      </div>
    </div>
  `;
}

// ---- Form (Create/Edit) ----

function openForm(casting = null, presetDate = null) {
  editingId = casting ? casting.id : null;
  const title = document.getElementById('modal-form-title');
  const deleteBtn = document.getElementById('btn-delete');

  if (casting) {
    title.textContent = 'Editar Casting';
    deleteBtn.style.display = 'inline-flex';
    document.getElementById('f-project').value = casting.project || '';
    document.getElementById('f-character').value = casting.character || '';
    document.getElementById('f-role').value = casting.role || '';
    document.getElementById('f-status').value = casting.status || 'pending';
    document.getElementById('f-date').value = casting.date || '';
    document.getElementById('f-deadline').value = casting.deadline || '';
    document.getElementById('f-deadline-time').value = casting.deadlineTime || casting.time || '';
    document.getElementById('f-date-end').value = casting.dateEnd || '';
    document.getElementById('f-location').value = casting.location || '';
    document.getElementById('f-director').value = casting.director || '';
    document.getElementById('f-company').value = casting.company || '';
    document.getElementById('f-type').value = casting.projectType || '';
    document.getElementById('f-notes').value = casting.notes || '';
  } else {
    title.textContent = 'Nuevo Casting';
    deleteBtn.style.display = 'none';
    document.getElementById('casting-form').reset();
    if (presetDate) {
      document.getElementById('f-date').value = presetDate;
    }
  }

  updateDeadlineVisibility();
  openModal('modal-form');
  setTimeout(() => document.getElementById('f-project').focus(), 300);
}

function updateDeadlineVisibility() {
  const status = document.getElementById('f-status').value;
  const deadlineGroup = document.getElementById('deadline-group');
  if (status === 'pending' || status === 'recorded') {
    deadlineGroup.style.display = '';
  } else {
    deadlineGroup.style.display = 'none';
  }
}

async function saveCasting() {
  const project = document.getElementById('f-project').value.trim();
  if (!project) {
    toast('El nombre del proyecto es obligatorio', 'error');
    return;
  }

  const oldCasting = editingId ? castings.find(c => c.id === editingId) : null;
  const isEditing = !!editingId;

  const casting = {
    id: editingId || genId(),
    project,
    character: document.getElementById('f-character').value.trim(),
    role: document.getElementById('f-role').value.trim(),
    status: document.getElementById('f-status').value,
    date: document.getElementById('f-date').value,
    time: '', // deprecated, kept for compat
    deadline: document.getElementById('f-deadline').value,
    deadlineTime: document.getElementById('f-deadline-time').value,
    dateEnd: document.getElementById('f-date-end').value,
    location: document.getElementById('f-location').value.trim(),
    director: document.getElementById('f-director').value.trim(),
    company: document.getElementById('f-company').value.trim(),
    projectType: document.getElementById('f-type').value,
    notes: document.getElementById('f-notes').value.trim(),
    tarifas: oldCasting?.tarifas || [],
    money: oldCasting?.money || null,
    onlineManual: oldCasting?.onlineManual ?? null,
    archived: oldCasting?.archived || false,
    source: oldCasting?.source || 'manual',
    gmailId: oldCasting?.gmailId || null,
    needsReview: oldCasting ? false : false, // editing always clears review flag
    createdAt: oldCasting?.createdAt || Date.now(),
    updatedAt: isEditing ? Date.now() : null,
  };

  // Check if status changed to a celebration-worthy state
  const celebrationStatuses = ['booked', 'callback'];
  const isNewCelebration = celebrationStatuses.includes(casting.status) &&
    (!oldCasting || oldCasting.status !== casting.status);

  await store.put(casting);
  closeAllModals();

  if (isNewCelebration) {
    const statusLabel = STATUSES[casting.status]?.label || casting.status;
    toast(`${casting.project} — ${statusLabel}! 🎉`, 'success');
    launchConfetti();
  } else {
    toast(isEditing ? 'Casting actualizado' : 'Casting creado', 'success');
  }
  editingId = null;
  promptMoneyIfNeeded(casting);
}

async function deleteCasting() {
  if (!editingId) return;
  if (!confirm('Seguro que quieres eliminar este casting?')) return;
  await store.delete(editingId);
  closeAllModals();
  toast('Casting eliminado');
  editingId = null;
}

// ---- Gmail Integration ----

const DEFAULT_KEYWORDS = 'casting, callback, audicion, audición, self-tape, selftape, personaje, papel, director de casting, directora de casting, rodaje, grabacion, grabación, prueba cámara, prueba de cámara, videobook, audition, casting call, screen test, fitting, wardrobe fitting, table read, recall, shortlist, sides, shooting, call sheet, casting director';

let autoSyncInterval = null;
const AUTO_SYNC_MS = 3 * 60 * 1000;

// ---- Email Body Parser ----

function parseEmailBody(subject, body, from, emailDate) {
  const text = (subject + ' ' + body).toLowerCase();
  const result = {
    project: '',
    character: '',
    role: '',
    date: '',
    time: '',
    deadline: '',
    location: '',
    director: '',
    company: '',
    projectType: '',
    detectedStatus: 'pending',
  };

  let projectName = subject
    .replace(/^(re:|fwd:|fw:|rv:)\s*/gi, '')
    .replace(/casting\s*[-:]\s*/i, '')
    .replace(/convocatoria\s*[-:]\s*/i, '')
    .trim();
  result.project = projectName || subject;

  // "Casting seleccionado", "seleccionada para el self-tape", "citada a la prueba"... = convocatoria, no trabajo
  const isCastingInvite = /(seleccionad|confirmad|citad|convocad)[ao]s?\b[^.\n]{0,40}(casting|prueba|self.?tape|audici[oó]n|cita\b)|(casting|prueba|self.?tape|audici[oó]n)[^.\n]{0,25}(seleccionad|confirmad)[ao]s?\b/i.test(text);
  const isRejection = /no ha sido posible|lamentablemente|no (has|ha|hab[eé]is|han) sido (seleccionad|elegid|escogid)|descartad[ao]|unfortunately|not been selected|went another direction|decided to go with/i.test(text);
  const isBooking = /(has|ha|hab[eé]is|han) sido (seleccionad|elegid|escogid)[ao]s? (para|como) (el |la )?(papel|personaje|proyecto|rodaje|spot|anuncio|campa)|enhorabuena[^.\n]{0,60}papel|felicidades[^.\n]{0,60}papel|el papel es tuyo|rodaje confirmad[ao]|confirmad[ao] (para el )?rodaje|you('ve| have) been (cast|booked)|you got the (part|role)|booking confirm/i.test(text);

  if (/callback|segunda prueba|segunda fase|recall|called back|second round/i.test(text)) {
    result.detectedStatus = 'callback';
  } else if (isRejection) {
    result.detectedStatus = 'rejected';
  } else if (isCastingInvite) {
    result.detectedStatus = 'pending';
  } else if (/opcionad[ao]|en opci[oó]n|shortlist|preseleccionad|on hold|penciled|avail check/i.test(text)) {
    result.detectedStatus = 'optioned';
  } else if (isBooking) {
    result.detectedStatus = 'booked';
  }

  const charMatch = body.match(/personaje[:\s]+["']?([^"'\n,]{2,40})["']?/i)
    || body.match(/papel(?:\s+de)?[:\s]+["']?([^"'\n,]{2,40})["']?/i)
    || body.match(/character[:\s]+["']?([^"'\n,]{2,40})["']?/i)
    || body.match(/(?:role|part)\s+of[:\s]+["']?([^"'\n,]{2,40})["']?/i);
  if (charMatch) result.character = charMatch[1].trim();

  const roleMatch = body.match(/rol[:\s]+["']?([^"'\n,]{2,30})["']?/i)
    || body.match(/(protagonista|antagonista|secundari[oa]|figurante|extra|figuraci[oó]n|reparto principal)/i)
    || body.match(/(lead|supporting|guest star|co-star|recurring|featured|background|principal|day player)/i);
  if (roleMatch) result.role = roleMatch[1].trim();

  const months = { enero:1, febrero:2, marzo:3, abril:4, mayo:5, junio:6, julio:7, agosto:8, septiembre:9, octubre:10, noviembre:11, diciembre:12, january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
  const allMonthNames = Object.keys(months).join('|');
  const dateMatch1 = body.match(new RegExp(`(\\d{1,2})\\s+de\\s+(${allMonthNames})(?:\\s+(?:de\\s+)?(\\d{4}))?`, 'i'));
  const dateMatchEN = !dateMatch1 && body.match(new RegExp(`(${allMonthNames})\\s+(\\d{1,2})(?:[,\\s]+(\\d{4}))?`, 'i'));
  const dateMatch2 = body.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  const dateMatch3 = body.match(/(\d{4})-(\d{2})-(\d{2})/);

  if (dateMatch1) {
    const day = parseInt(dateMatch1[1]);
    const mon = months[dateMatch1[2].toLowerCase()];
    const year = dateMatch1[3] ? parseInt(dateMatch1[3]) : new Date().getFullYear();
    result.date = `${year}-${String(mon).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  } else if (dateMatchEN) {
    const mon = months[dateMatchEN[1].toLowerCase()];
    const day = parseInt(dateMatchEN[2]);
    const year = dateMatchEN[3] ? parseInt(dateMatchEN[3]) : new Date().getFullYear();
    result.date = `${year}-${String(mon).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  } else if (dateMatch2) {
    const day = parseInt(dateMatch2[1]);
    const mon = parseInt(dateMatch2[2]);
    const year = parseInt(dateMatch2[3]);
    result.date = `${year}-${String(mon).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  } else if (dateMatch3) {
    result.date = dateMatch3[0];
  }

  if (!result.date && emailDate) {
    try {
      const d = new Date(emailDate);
      if (!isNaN(d)) result.date = d.toISOString().split('T')[0];
    } catch(e) {}
  }

  const timeMatch = body.match(/(\d{1,2})[:\.](\d{2})\s*(?:h|hrs?|horas?)?/i)
    || body.match(/a las\s+(\d{1,2})[:\.]?(\d{2})?/i);
  if (timeMatch) {
    const h = String(timeMatch[1]).padStart(2, '0');
    const m = String(timeMatch[2] || '00').padStart(2, '0');
    result.time = `${h}:${m}`;
  }

  const deadlineMatch = body.match(/(?:fecha\s*l[ií]mite|plazo|enviar\s*antes\s*(?:del?)?|deadline)[:\s]+(\d{1,2})\s+de\s+(\w+)(?:\s+(?:de\s+)?(\d{4}))?/i)
    || body.match(/(?:fecha\s*l[ií]mite|plazo|antes\s*del?)[:\s]+(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/i);
  if (deadlineMatch) {
    if (months[deadlineMatch[2]?.toLowerCase()]) {
      const day = parseInt(deadlineMatch[1]);
      const mon = months[deadlineMatch[2].toLowerCase()];
      const year = deadlineMatch[3] ? parseInt(deadlineMatch[3]) : new Date().getFullYear();
      result.deadline = `${year}-${String(mon).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
    } else if (deadlineMatch[3]) {
      result.deadline = `${deadlineMatch[3]}-${String(deadlineMatch[2]).padStart(2,'0')}-${String(deadlineMatch[1]).padStart(2,'0')}`;
    }
  }

  const locMatch = body.match(/(?:direcci[oó]n|ubicaci[oó]n|lugar|localizaci[oó]n|d[oó]nde|location|address|venue|studio|where)[:\s]+([^\n]{5,60})/i)
    || body.match(/(?:calle|avda\.?|avenida|plaza|estudio|plat[oó])\s+[^\n]{3,50}/i);
  if (locMatch) result.location = (locMatch[1] || locMatch[0]).trim();

  const dirMatch = body.match(/(?:director(?:a)?\s+de\s+casting|casting\s+director|CD)[:\s]+([^\n]{3,40})/i)
    || body.match(/(?:casting\s+(?:por|de|by))[:\s]+([^\n]{3,40})/i);
  if (dirMatch) result.director = dirMatch[1].trim();

  const compMatch = body.match(/(?:productora|producci[oó]n|agencia|produc\.?|production|agency|produced by|production company)[:\s]+([^\n]{3,40})/i);
  if (compMatch) {
    result.company = compMatch[1].trim();
  } else if (from) {
    const fromMatch = from.match(/(?:^|\s)([^<@]+?)(?:\s*<|$)/);
    if (fromMatch) result.company = fromMatch[1].trim();
  }

  if (/pel[ií]cula|largometraje|cine|feature film|movie/i.test(text)) result.projectType = 'cine';
  else if (/serie|temporada|cap[ií]tulo|episodio|tv\s*series|episode|season/i.test(text)) result.projectType = 'serie';
  else if (/cortometraje|corto|short\s*film/i.test(text)) result.projectType = 'corto';
  else if (/anuncio|spot|publicidad|comercial|commercial|advert|ad\s*campaign/i.test(text)) result.projectType = 'publicidad';
  else if (/teatro|obra|escena|theatre|theater|play|stage/i.test(text)) result.projectType = 'teatro';
  else if (/videoclip|v[ií]deo\s*musical|music\s*video/i.test(text)) result.projectType = 'videoclip';

  return result;
}

function decodeEmailBody(payload) {
  if (!payload) return '';
  if (payload.body?.data) {
    return atob(payload.body.data.replace(/-/g, '+').replace(/_/g, '/'));
  }
  if (payload.parts) {
    let textPart = payload.parts.find(p => p.mimeType === 'text/plain');
    if (!textPart) textPart = payload.parts.find(p => p.mimeType === 'text/html');
    if (textPart?.body?.data) {
      let decoded = atob(textPart.body.data.replace(/-/g, '+').replace(/_/g, '/'));
      if (textPart.mimeType === 'text/html') {
        decoded = decoded.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
      }
      return decoded;
    }
    for (const part of payload.parts) {
      if (part.parts) {
        const nested = decodeEmailBody(part);
        if (nested) return nested;
      }
    }
  }
  return '';
}

// ---- Auto-sync: fetch new emails and auto-import ----

function formatSyncTime() {
  const now = new Date();
  return now.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ' ' +
         now.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

async function gmailAutoSync(silent = true) {
  if (!gmailToken || !gmailConnected) {
    console.log('Gmail sync skipped: token=' + !!gmailToken + ' connected=' + gmailConnected);
    if (!silent) toast('Gmail no conectado. Pulsa "Conectar Gmail" primero.', 'error');
    return;
  }

  const keywords = localStorage.getItem('gmail_keywords') || DEFAULT_KEYWORDS;
  // Use date-only for the Gmail query (after:), not for display
  const lastSyncDate = localStorage.getItem('gmail_last_sync_date') || '';

  try {
    let queryParts = keywords.split(',').map(k => k.trim()).filter(Boolean);
    let query = queryParts.map(k => `"${k}"`).join(' OR ');
    if (lastSyncDate) {
      query += ` after:${lastSyncDate}`;
    } else {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      query += ` after:${thirtyDaysAgo.toISOString().split('T')[0].replace(/-/g, '/')}`;
    }

    console.log('Gmail sync query:', query);

    const searchUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=20`;
    const res = await fetch(searchUrl, { headers: { Authorization: `Bearer ${gmailToken}` } });

    if (res.status === 401) {
      gmailConnected = false;
      gmailToken = null;
      clearSavedGmailToken();
      stopAutoSync();
      if (!silent) toast('Sesion de Gmail expirada. Reconecta desde el boton de Gmail.', 'error');
      renderGmailPanel();
      return;
    }

    if (!res.ok) {
      console.error('Gmail API error:', res.status, await res.text());
      if (!silent) toast('Error de Gmail API: ' + res.status, 'error');
      return;
    }

    const data = await res.json();
    console.log('Gmail sync found', data.messages?.length || 0, 'messages matching keywords');

    if (!data.messages || data.messages.length === 0) {
      localStorage.setItem('gmail_last_sync_date', new Date().toISOString().split('T')[0].replace(/-/g, '/'));
      localStorage.setItem('gmail_last_sync', formatSyncTime());
      if (!silent) toast('No se encontraron emails nuevos de casting', 'info');
      return;
    }

    // Known messages/threads. A thread id equals the id of its first message,
    // so castings imported before this change are also matched by thread.
    const knownIds = new Set();
    const knownSubjects = new Set();
    castings.forEach(c => {
      if (c.gmailId) knownIds.add(c.gmailId);
      if (c.gmailThreadId) knownIds.add(c.gmailThreadId);
      if (c.source === 'gmail') {
        const k = subjectKey(c.gmailSubject || c.project);
        if (k.length >= 6) knownSubjects.add(k);
      }
    });
    const dismissed = await getDismissedGmail();

    let imported = 0;
    let skippedExisting = 0;
    let skippedDismissed = 0;
    let skippedReplies = 0;

    // Oldest first, so the original email is imported before its replies
    const messages = [...data.messages].reverse();
    for (const msg of messages) {
      if (knownIds.has(msg.id)) { skippedExisting++; continue; }
      if (dismissed.ids.has(msg.id)) { skippedDismissed++; continue; }
      if (msg.threadId && (knownIds.has(msg.threadId) || dismissed.ids.has(msg.threadId))) { skippedReplies++; continue; }

      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`,
        { headers: { Authorization: `Bearer ${gmailToken}` } }
      );
      if (!msgRes.ok) continue;

      const msgData = await msgRes.json();
      const headers = {};
      (msgData.payload?.headers || []).forEach(h => { headers[h.name.toLowerCase()] = h.value; });

      const subject = headers.subject || '';
      const from = headers.from || '';
      const emailDate = headers.date || '';
      const body = decodeEmailBody(msgData.payload) || msgData.snippet || '';

      // A reply/forward of a casting we already have (or discarded) is not a new casting
      const key = subjectKey(subject);
      if (isReplySubject(subject) && key.length >= 6 && (knownSubjects.has(key) || dismissed.subjects.has(key))) {
        skippedReplies++;
        continue;
      }

      console.log('Processing email:', subject, '| from:', from);

      const parsed = parseEmailBody(subject, body, from, emailDate);

      const casting = {
        id: genId(),
        project: parsed.project,
        character: parsed.character,
        role: parsed.role,
        status: parsed.detectedStatus,
        date: parsed.date,
        time: parsed.time,
        deadline: parsed.deadline,
        dateEnd: '',
        location: parsed.location,
        director: parsed.director,
        company: parsed.company,
        projectType: parsed.projectType,
        notes: `Auto-importado de Gmail\nDe: ${from}\nFecha email: ${emailDate}\n\n${msgData.snippet || ''}`,
        source: 'gmail',
        gmailId: msg.id,
        gmailThreadId: msgData.threadId || msg.threadId || null,
        gmailSubject: subject,
        needsReview: true,
        createdAt: Date.now(),
        updatedAt: null,
      };

      await store.put(casting);
      imported++;
      knownIds.add(msg.id);
      if (casting.gmailThreadId) knownIds.add(casting.gmailThreadId);
      if (key.length >= 6) knownSubjects.add(key);
    }

    localStorage.setItem('gmail_last_sync_date', new Date().toISOString().split('T')[0].replace(/-/g, '/'));
    localStorage.setItem('gmail_last_sync', formatSyncTime());

    console.log(`Gmail sync done: ${imported} imported, ${skippedExisting} already existed, ${skippedDismissed} dismissed, ${skippedReplies} replies skipped`);

    if (imported > 0) {
      toast(`${imported} casting(s) importado(s) desde Gmail`, 'success');
    } else if (!silent) {
      toast(`${data.messages.length} emails encontrados pero ya estaban importados o descartados`, 'info');
    }

  } catch (err) {
    console.error('Gmail auto-sync error:', err);
    if (!silent) toast('Error al sincronizar con Gmail: ' + err.message, 'error');
  }
}

function startAutoSync() {
  if (autoSyncInterval) return;
  autoSyncInterval = setInterval(() => gmailAutoSync(true), AUTO_SYNC_MS);
  console.log('Gmail auto-sync started (every 3 min)');
}

function stopAutoSync() {
  if (autoSyncInterval) {
    clearInterval(autoSyncInterval);
    autoSyncInterval = null;
    console.log('Gmail auto-sync stopped');
  }
}

async function markAsReviewed(castingId) {
  const casting = castings.find(c => c.id === castingId);
  if (!casting) return;
  casting.needsReview = false;
  casting.updatedAt = Date.now();
  await store.put(casting);
  toast('Casting verificado', 'success');
}

// ---- Gmail Panel UI ----

function renderGmailPanel() {
  const body = document.getElementById('gmail-body');
  const lastSync = localStorage.getItem('gmail_last_sync') || 'Nunca';
  const pendingReview = castings.filter(c => c.needsReview).length;

  body.innerHTML = `
    <div class="gmail-status">
      <div class="gmail-dot ${gmailConnected ? 'connected' : 'disconnected'}"></div>
      <span class="gmail-status-text">${gmailConnected ? 'Conectado — sincronizacion automatica activa' : 'No conectado a Gmail'}</span>
      ${gmailConnected
        ? '<button class="btn btn-sm btn-secondary" id="btn-gmail-disconnect">Desconectar</button>'
        : '<button class="btn btn-sm btn-primary" id="btn-gmail-connect">Conectar Gmail</button>'
      }
    </div>

    ${gmailConnected ? `
      <div style="font-size:0.8rem;color:var(--text-muted);margin-bottom:16px;">
        Ultima sincronizacion: ${lastSync || 'Nunca'}
        ${pendingReview > 0 ? ` — <span style="color:var(--warning);font-weight:700;">${pendingReview} casting(s) por revisar</span>` : ' — Todo al dia'}
      </div>

      <button class="btn btn-primary" id="btn-gmail-sync-now" style="width:100%;margin-bottom:16px;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
        Sincronizar ahora
      </button>

      <div class="config-section">
        <h3>Palabras clave de busqueda</h3>
        <div class="form-group">
          <textarea class="form-textarea" id="gmail-keywords" style="min-height:60px;font-size:0.82rem;">${localStorage.getItem('gmail_keywords') || DEFAULT_KEYWORDS}</textarea>
          <p style="font-size:0.72rem;color:var(--text-muted);margin-top:4px;">
            Separadas por comas. Los emails que contengan alguna de estas palabras se importaran automaticamente.
          </p>
        </div>
        <button class="btn btn-secondary btn-sm" id="btn-save-keywords">Guardar palabras clave</button>
      </div>

      <div class="config-section">
        <h3>Como funciona</h3>
        <div class="setup-info" style="margin-bottom:0;">
          <p>La app revisa tu Gmail cada 3 minutos mientras esta abierta. Cuando encuentra un email nuevo con las palabras clave, lo importa automaticamente como casting con la etiqueta "Por revisar".</p>
          <p>Si cambias manualmente el estado de un casting, la siguiente sincronizacion no lo sobreescribira (cada email se importa una sola vez).</p>
          <p>Los datos extraidos (fecha, hora, ubicacion, personaje...) son aproximados y conviene revisarlos.</p>
        </div>
      </div>
    ` : `
      <div class="setup-info">
        <p>Pulsa "Conectar Gmail" para autorizar el acceso de lectura a tu Gmail. Solo se leeran los emails, no se modificara ni enviara nada.</p>
        <p>Una vez conectado, los emails de casting se importaran automaticamente cada 3 minutos.</p>
      </div>
    `}
  `;

  document.getElementById('btn-gmail-connect')?.addEventListener('click', gmailConnect);
  document.getElementById('btn-gmail-disconnect')?.addEventListener('click', gmailDisconnect);
  document.getElementById('btn-gmail-sync-now')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-gmail-sync-now');
    if (btn) { btn.disabled = true; btn.textContent = 'Sincronizando...'; }
    await gmailAutoSync(false);
    renderGmailPanel();
  });
  document.getElementById('btn-save-keywords')?.addEventListener('click', () => {
    const kw = document.getElementById('gmail-keywords')?.value || '';
    localStorage.setItem('gmail_keywords', kw);
    toast('Palabras clave guardadas', 'success');
  });
}

async function gmailConnect() {
  try {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.addScope(GMAIL_SCOPES);
    provider.setCustomParameters({ prompt: 'consent' });

    let result;
    try {
      result = await auth.signInWithPopup(provider);
    } catch (popupErr) {
      if (handlePopupError(popupErr)) return;
      throw popupErr;
    }

    console.log('Gmail connect result:', result);
    handleGmailResult(result);
  } catch (err) {
    console.error('Gmail connect error code:', err.code, 'message:', err.message);
    toast('Error al conectar con Gmail: ' + err.message, 'error');
  }
}

function handleGmailResult(result, silent = false) {
  const accessToken = result.credential?.accessToken;
  console.log('Access token obtained:', !!accessToken);

  if (accessToken) {
    gmailToken = accessToken;
    gmailConnected = true;
    saveGmailToken(accessToken);
    renderGmailPanel();
    if (!silent) toast('Conectado a Gmail. Buscando emails...', 'success');
    gmailAutoSync(silent).then(() => renderGmailPanel());
    startAutoSync();
  } else if (!silent) {
    toast('No se pudo obtener el token de Gmail. Intenta de nuevo.', 'error');
    console.log('result.credential:', result.credential);
  }
}

function gmailDisconnect() {
  stopAutoSync();
  gmailToken = null;
  gmailConnected = false;
  clearSavedGmailToken();
  renderGmailPanel();
  toast('Desconectado de Gmail');
}

// ---- Auth: Login / Logout ----

async function loginWithGoogle() {
  try {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.addScope(GMAIL_SCOPES);

    let result;
    try {
      result = await auth.signInWithPopup(provider);
    } catch (popupErr) {
      if (handlePopupError(popupErr)) return;
      throw popupErr;
    }

    // Grab Gmail token (compat SDK: result.credential directly)
    handleGmailResult(result);
  } catch (err) {
    console.error('Login error:', err);
    toast('Error al iniciar sesion: ' + err.message, 'error');
  }
}

async function logout() {
  stopAutoSync();
  clearSavedGmailToken();
  store.stopListening();
  stopExtras();
  ideas = [];
  yearHistory = {};
  gmailToken = null;
  gmailConnected = false;
  castings = [];
  currentUser = null;
  await auth.signOut();
}

// ---- Recordar dónde estaba: pestaña, filtros, scroll y formulario a medias ----
// Sobrevive a recargas (actualizaciones de la app) y a que el navegador descarte la pestaña.

const UI_STATE_KEY = 'castboard_ui_state';
const UI_MODAL_MAX_AGE = 6 * 60 * 60 * 1000; // un formulario a medias se recupera durante 6 h
const FORM_FIELDS = ['f-project', 'f-character', 'f-role', 'f-status', 'f-date', 'f-deadline', 'f-deadline-time',
  'f-date-end', 'f-location', 'f-director', 'f-company', 'f-type', 'f-notes'];
let uiStateRestored = false;
let uiSaveTimer = null;

function saveUIState() {
  if (!uiStateRestored) return; // no pisar lo guardado antes de haberlo recuperado
  const state = {
    view: currentView,
    filter: currentFilter,
    search: searchQuery,
    cal: localDateKey(calendarDate).slice(0, 7),
    scroll: window.scrollY,
    modal: null,
    savedAt: Date.now(),
  };
  const open = document.querySelector('.modal.active');
  if (open?.id === 'modal-form') {
    const draft = {};
    FORM_FIELDS.forEach(id => { const el = document.getElementById(id); if (el) draft[id] = el.value; });
    state.modal = { type: 'form', id: editingId, draft };
  } else if (open?.id === 'modal-detail' && currentDetailCasting) {
    state.modal = { type: 'detail', id: currentDetailCasting.id };
  } else if (open?.id === 'modal-money' && moneyCasting) {
    state.modal = { type: 'money', id: moneyCasting.id, draft: moneyDraft, fromBooking: moneyFromBooking };
  } else if (open?.id === 'modal-idea') {
    state.modal = { type: 'idea', id: editingIdeaId, draft: {
      title: document.getElementById('i-title').value,
      notes: document.getElementById('i-notes').value,
      col: document.getElementById('i-col').value,
    } };
  }
  try { localStorage.setItem(UI_STATE_KEY, JSON.stringify(state)); } catch (e) {}
}

function saveUIStateSoon() {
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(saveUIState, 300);
}

function restoreUIState() {
  if (uiStateRestored) return;
  uiStateRestored = true;
  let state = null;
  try { state = JSON.parse(localStorage.getItem(UI_STATE_KEY) || 'null'); } catch (e) {}
  if (!state) return;

  if (state.view && document.getElementById(`view-${state.view}`)) {
    currentView = state.view;
    document.querySelectorAll('.view-tab').forEach(t => t.classList.toggle('active', t.dataset.view === currentView));
    document.querySelectorAll('.view-content').forEach(v => v.style.display = 'none');
    document.getElementById(`view-${currentView}`).style.display = '';
  }
  if (state.filter) currentFilter = state.filter;
  if (state.search) {
    searchQuery = state.search;
    document.getElementById('search-input').value = state.search;
  }
  if (state.cal) {
    const [y, m] = state.cal.split('-').map(Number);
    if (y && m) calendarDate = new Date(y, m - 1, 1);
  }
  renderAll();
  if (state.scroll) setTimeout(() => window.scrollTo(0, state.scroll), 50);

  const m = (Date.now() - (state.savedAt || 0) < UI_MODAL_MAX_AGE) ? state.modal : null;
  if (!m) return;
  const c = m.id ? castings.find(x => x.id === m.id) : null;
  if (m.type === 'form') {
    if (m.id && !c) return;
    openForm(c, null);
    Object.entries(m.draft || {}).forEach(([id, v]) => { const el = document.getElementById(id); if (el) el.value = v; });
    updateDeadlineVisibility();
  } else if (m.type === 'detail' && c) {
    openDetail(c);
  } else if (m.type === 'idea' && m.draft) {
    // Las ideas pueden no haber llegado aún: se recupera el borrador tal cual
    openIdeaModal(m.id ? (ideas.find(i => i.id === m.id) || { id: m.id, title: '', col: m.draft.col }) : null, m.draft.col);
    editingIdeaId = m.id || null;
    document.getElementById('i-title').value = m.draft.title || '';
    document.getElementById('i-notes').value = m.draft.notes || '';
    document.getElementById('i-col').value = m.draft.col || 'idea';
  } else if (m.type === 'money' && c) {
    openMoneyModal(c, !!m.fromBooking);
    if (m.draft) { moneyDraft = m.draft; renderMoneyBody(); }
  }
}

// ---- Modals ----

function openModal(id) {
  closeAllModals();
  document.getElementById('modal-overlay').classList.add('active');
  document.getElementById(id).classList.add('active');
  document.body.style.overflow = 'hidden';
  saveUIState();
}

function closeAllModals() {
  document.getElementById('modal-overlay').classList.remove('active');
  document.querySelectorAll('.modal').forEach(m => m.classList.remove('active'));
  document.body.style.overflow = '';
  saveUIState();
  setTimeout(reloadForUpdateIfIdle, 400);
}

// ---- Export / Import ----

function exportData() {
  const data = JSON.stringify(castings, null, 2);
  downloadFile(data, `castboard-backup-${new Date().toISOString().split('T')[0]}.json`, 'application/json');
  toast('Datos exportados', 'success');
}

async function importData(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!Array.isArray(data)) throw new Error('Formato invalido');
    for (const item of data) {
      if (item.id && item.project) {
        if (item.status === 'casting') item.status = 'pending';
        await store.put(item);
      }
    }
    toast(`${data.length} castings importados`, 'success');
  } catch (err) {
    toast('Error al importar: ' + err.message, 'error');
  }
}

// ---- Statistics ----

function renderStatsView() {
  const el = document.getElementById('view-stats');
  if (!el) return;

  const now = new Date();
  const thisMonth = now.getMonth();
  const thisYear = now.getFullYear();

  // Group castings by month (last 6 months)
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(thisYear, thisMonth - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('es-ES', { month: 'short' });
    const monthCastings = castings.filter(c => (c.date || '').startsWith(key) || (!c.date && c.createdAt && new Date(c.createdAt).getMonth() === d.getMonth() && new Date(c.createdAt).getFullYear() === d.getFullYear()));
    months.push({ key, label, castings: monthCastings, count: monthCastings.length });
  }

  const maxCount = Math.max(...months.map(m => m.count), 1);
  const totalAll = castings.length;
  const accepted = castings.filter(c => c.status === 'booked').length;
  const callbacks = castings.filter(c => c.status === 'callback').length;
  const pending = castings.filter(c => c.status === 'pending' || c.status === 'recorded' || c.status === 'sent').length;
  const rejected = castings.filter(c => c.status === 'rejected').length;
  const declined = castings.filter(c => c.status === 'declined').length;
  const rate = totalAll > 0 ? Math.round((accepted / totalAll) * 100) : 0;

  // By project type
  const byType = {};
  castings.forEach(c => {
    const t = c.projectType || 'sin tipo';
    byType[t] = (byType[t] || 0) + 1;
  });

  el.innerHTML = `
    <div class="stats-section">
      <h3 class="stats-section-title">Resumen general</h3>
      <div class="stats-overview">
        <div class="stats-overview-item">
          <span class="stats-overview-number" style="color:var(--accent)">${totalAll}</span>
          <span class="stats-overview-label">Total castings</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number" style="color:var(--success)">${accepted}</span>
          <span class="stats-overview-label">Aceptados</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number" style="color:var(--warning)">${callbacks}</span>
          <span class="stats-overview-label">Callbacks</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number" style="color:var(--info)">${pending}</span>
          <span class="stats-overview-label">En proceso</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number" style="color:var(--rejected)">${rejected}</span>
          <span class="stats-overview-label">Opción caída</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number" style="color:var(--declined)">${declined}</span>
          <span class="stats-overview-label">Rechazados</span>
        </div>
      </div>
      ${totalAll > 0 ? `
        <div class="stats-rate">
          <div class="stats-rate-bar">
            <div class="stats-rate-fill" style="width:${rate}%;background:var(--success);"></div>
          </div>
          <span class="stats-rate-label">Tasa de aceptacion: <strong>${rate}%</strong> (${accepted}/${totalAll})</span>
        </div>
      ` : ''}
    </div>

    ${yearComparisonHtml()}

    <div class="stats-section">
      <h3 class="stats-section-title">Ultimos 6 meses</h3>
      <div class="stats-chart">
        ${months.map(m => `
          <div class="stats-bar-col">
            <div class="stats-bar-value">${m.count}</div>
            <div class="stats-bar-track">
              <div class="stats-bar-fill" style="height:${(m.count / maxCount) * 100}%"></div>
            </div>
            <div class="stats-bar-label">${m.label}</div>
          </div>
        `).join('')}
      </div>
    </div>

    ${Object.keys(byType).length > 0 ? `
      <div class="stats-section">
        <h3 class="stats-section-title">Por tipo de proyecto</h3>
        <div class="stats-type-list">
          ${Object.entries(byType).sort((a,b) => b[1] - a[1]).map(([type, count]) => `
            <div class="stats-type-row">
              <span class="stats-type-name">${type}</span>
              <div class="stats-type-bar-track">
                <div class="stats-type-bar-fill" style="width:${(count / totalAll) * 100}%"></div>
              </div>
              <span class="stats-type-count">${count}</span>
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}
  `;
  bindYearComparison(el);
}

// ---- Theme Picker (in Settings) ----

function renderThemePicker() {
  const container = document.getElementById('theme-picker');
  if (!container) return;
  const currentTheme = localStorage.getItem('castboard_theme') || 'violeta';
  container.innerHTML = Object.entries(THEMES).map(([key, t]) => `
    <button class="theme-swatch ${key === currentTheme ? 'active' : ''}" data-theme="${key}" style="background:${t.accent};" title="${t.label}"></button>
  `).join('');
  container.querySelectorAll('.theme-swatch').forEach(btn => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.theme);
      container.querySelectorAll('.theme-swatch').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
}

// ---- Dinero y trabajos on air ----
const DEFAULT_IRPF = 24;
const DEFAULT_AGENCIA = 20;
let moneyCasting = null;
let moneyDraft = null;
let moneyFromBooking = false;

function num(v) {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return isNaN(n) ? 0 : n;
}

function fmtEUR(n) {
  return (Number(n) || 0).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
}

function todayKey() {
  return localDateKey(new Date());
}

function addMonthsToDate(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = new Date(y, m - 1 + months, 1, 12);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(d, lastDay));
  return localDateKey(target);
}

function emptyMoney(c) {
  const m = { jornada: 0, derechos: 0, derechosMonths: 0, derechosStart: '', renewals: [], irpf: DEFAULT_IRPF, agencia: DEFAULT_AGENCIA, cobros: [] };
  // Prefill from the old "Tarifas" field if it was used
  (c?.tarifas || []).forEach(t => {
    if (t.type === 'derechos') m.derechos += num(t.amount);
    else m.jornada += num(t.amount);
  });
  return m;
}

function hasMoney(c) {
  const m = c && c.money;
  return !!m && (num(m.jornada) > 0 || num(m.derechos) > 0 || num(m.derechosMonths) > 0 ||
    (m.renewals || []).length > 0 || (m.cobros || []).length > 0);
}

// Neto: primero se resta el IRPF y, sobre lo que queda, la comision de la agencia
function netOf(bruto, m) {
  const irpf = m.irpf ?? DEFAULT_IRPF;
  const agencia = m.agencia ?? DEFAULT_AGENCIA;
  return bruto * (1 - irpf / 100) * (1 - agencia / 100);
}

function moneySummary(m) {
  if (!m) return { bruto: 0, neto: 0, cobrado: 0, pendiente: 0, concepts: [] };
  const cobros = m.cobros || [];
  const concepts = [
    { key: 'jornada', label: 'Jornada laboral', bruto: num(m.jornada) },
    { key: 'derechos', label: 'Derechos de imagen', bruto: num(m.derechos) },
    ...(m.renewals || []).map((r, i) => ({ key: 'renov-' + i, label: `Renovación ${i + 1}${r.note ? ' (' + r.note + ')' : ''}`, bruto: num(r.amount) })),
  ].filter(x => x.bruto > 0 || cobros.some(cb => cb.concept === x.key));
  concepts.forEach(x => {
    x.neto = netOf(x.bruto, m);
    x.cobrado = cobros.filter(cb => cb.concept === x.key).reduce((s, cb) => s + num(cb.amount), 0);
    x.pendiente = Math.max(0, x.neto - x.cobrado);
  });
  const bruto = concepts.reduce((s, x) => s + x.bruto, 0);
  const neto = concepts.reduce((s, x) => s + x.neto, 0);
  const cobrado = cobros.reduce((s, cb) => s + num(cb.amount), 0);
  return { bruto, neto, cobrado, pendiente: Math.max(0, neto - cobrado), concepts };
}

function rightsTotalMonths(m) {
  return num(m.derechosMonths) + (m.renewals || []).reduce((s, r) => s + num(r.months), 0);
}

function rightsEnd(m) {
  if (!m || !m.derechosStart) return '';
  const total = rightsTotalMonths(m);
  return total > 0 ? addMonthsToDate(m.derechosStart, total) : '';
}

// none | pending (sin fecha de inicio) | scheduled | active | expired
function rightsState(m) {
  if (!m || (num(m.derechos) <= 0 && num(m.derechosMonths) <= 0)) return 'none';
  if (!m.derechosStart) return 'pending';
  const today = todayKey();
  if (m.derechosStart > today) return 'scheduled';
  const end = rightsEnd(m);
  if (end && today >= end) return 'expired';
  return 'active';
}

function rightsLabel(m) {
  const st = rightsState(m);
  if (st === 'none') return '';
  if (st === 'pending') return `Derechos sin activar (${rightsTotalMonths(m) || '?'} meses)`;
  if (st === 'scheduled') return `Derechos desde el ${formatDate(m.derechosStart)}`;
  const end = rightsEnd(m);
  if (st === 'expired') return `Derechos vencidos el ${formatDate(end)}`;
  if (!end) return `Derechos activos desde el ${formatDate(m.derechosStart)}`;
  const days = Math.round((new Date(end + 'T12:00:00') - new Date(todayKey() + 'T12:00:00')) / 86400000);
  const left = days > 60 ? `quedan ${Math.round(days / 30)} meses` : `quedan ${days} días`;
  return `Derechos hasta el ${formatDate(end)} (${left})`;
}

// On air: manual si se ha marcado a mano; si no, mientras los derechos esten activos
function isOnline(c) {
  if (c.onlineManual === true) return true;
  if (c.onlineManual === false) return false;
  return rightsState(c.money) === 'active';
}

function isJob(c) {
  return c.status === 'booked' || hasMoney(c);
}

function promptMoneyIfNeeded(casting) {
  if (casting.status !== 'booked' || hasMoney(casting)) return;
  setTimeout(() => openMoneyModal(casting, true), 1200);
}

function moneyAmountsHtml(s) {
  return `
    <div class="job-card-amounts">
      <span>Bruto<strong>${fmtEUR(s.bruto)}</strong></span>
      <span>Neto<strong>${fmtEUR(s.neto)}</strong></span>
      <span>Cobrado<strong style="color:var(--success)">${fmtEUR(s.cobrado)}</strong></span>
      <span>Pendiente<strong style="color:var(--warning)">${fmtEUR(s.pendiente)}</strong></span>
    </div>`;
}

// ---- Modal de dinero ----

function openMoneyModal(casting, fromBooking = false) {
  moneyCasting = casting;
  moneyFromBooking = fromBooking;
  moneyDraft = JSON.parse(JSON.stringify(casting.money || emptyMoney(casting)));
  moneyDraft.renewals = moneyDraft.renewals || [];
  moneyDraft.cobros = moneyDraft.cobros || [];
  moneyDraft.online = casting.onlineManual === true ? 'yes' : casting.onlineManual === false ? 'no' : 'auto';
  document.getElementById('money-title').textContent = casting.project;
  renderMoneyBody();
  openModal('modal-money');
}

function moneyField(label, field, value, extra = '') {
  return `
    <div class="form-group">
      <label class="form-label">${label}</label>
      <input type="number" class="form-input" data-field="${field}" value="${value === 0 || value ? value : ''}" min="0" step="0.01" inputmode="decimal" placeholder="0" ${extra}>
    </div>`;
}

function renderMoneyBody() {
  const m = moneyDraft;
  const body = document.getElementById('money-body');
  const conceptOptions = [
    ['jornada', 'Jornada laboral'],
    ['derechos', 'Derechos de imagen'],
    ...m.renewals.map((r, i) => ['renov-' + i, `Renovación ${i + 1}${r.note ? ' (' + r.note + ')' : ''}`]),
  ];

  body.innerHTML = `
    ${moneyFromBooking ? `<div class="money-intro">🎉 ¡Trabajo aceptado! Apunta lo que deberías cobrar. Puedes dejar campos en blanco y completarlos más tarde desde la pestaña Trabajos.</div>` : ''}

    <div class="money-section">
      <div class="money-section-title">Importes brutos</div>
      <div class="form-row">
        ${moneyField('Jornada laboral (€)', 'jornada', m.jornada || '')}
        ${moneyField('Derechos de imagen (€)', 'derechos', m.derechos || '')}
      </div>
    </div>

    <div class="money-section">
      <div class="money-section-title">Derechos de imagen</div>
      <div class="form-row">
        ${moneyField('Duración (meses)', 'derechosMonths', m.derechosMonths || '', 'step="1"')}
        <div class="form-group">
          <label class="form-label">Inicio (si ya se sabe)</label>
          <input type="date" class="form-input" data-field="derechosStart" value="${m.derechosStart || ''}">
        </div>
      </div>
      <div class="form-group">
        <label class="form-label">¿A qué corresponden estos derechos?</label>
        <textarea class="form-textarea money-note-area" data-field="derechosNote" rows="2" placeholder="Ej: TV nacional + digital, España, spot de 20&quot;">${escapeHtml(m.derechosNote || '')}</textarea>
      </div>
      <button type="button" class="btn btn-secondary btn-sm" data-action="activate-rights">▶️ Activar derechos hoy</button>
      <div class="money-hint" id="money-rights-end"></div>

      <div class="money-subtitle">Renovaciones</div>
      ${m.renewals.map((r, i) => `
        <div class="money-renewal" data-renewal="${i}">
          <div class="money-renewal-title">Renovación ${i + 1}</div>
          <div class="money-row">
            <input type="number" class="form-input" data-renewal-field="months" value="${r.months || ''}" placeholder="Meses" min="0" step="1" inputmode="numeric">
            <input type="number" class="form-input" data-renewal-field="amount" value="${r.amount || ''}" placeholder="€ bruto" min="0" step="0.01" inputmode="decimal">
            <input type="date" class="form-input" data-renewal-field="date" value="${r.date || ''}">
            <button type="button" class="btn btn-ghost btn-icon" data-action="remove-renewal" data-index="${i}" title="Quitar">✕</button>
          </div>
          <input type="text" class="form-input money-note" data-renewal-field="note" value="${escapeAttr(r.note || '')}" placeholder="¿A qué corresponde esta renovación? Ej: ampliación a Portugal, 6 meses más de TV...">
        </div>`).join('') || '<div class="money-hint">Sin renovaciones.</div>'}
      <button type="button" class="btn btn-ghost btn-sm" data-action="add-renewal">+ Añadir renovación</button>
    </div>

    <div class="money-section">
      <div class="money-section-title">Retenciones</div>
      <div class="form-row">
        ${moneyField('IRPF (%)', 'irpf', m.irpf ?? DEFAULT_IRPF)}
        ${moneyField('Agencia (%)', 'agencia', m.agencia ?? DEFAULT_AGENCIA)}
      </div>
      <div class="money-hint">Primero se resta el IRPF y, sobre lo que queda, la comisión de la agencia.</div>
    </div>

    <div class="money-section">
      <div class="money-section-title">Cobros recibidos (neto)</div>
      ${m.cobros.map((cb, i) => `
        <div class="money-row" data-cobro="${i}">
          <select class="form-select" data-cobro-field="concept">
            ${conceptOptions.map(([k, l]) => `<option value="${k}" ${cb.concept === k ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}
          </select>
          <input type="number" class="form-input" data-cobro-field="amount" value="${cb.amount || ''}" placeholder="€" min="0" step="0.01" inputmode="decimal">
          <input type="date" class="form-input" data-cobro-field="date" value="${cb.date || ''}">
          <button type="button" class="btn btn-ghost btn-icon" data-action="remove-cobro" data-index="${i}" title="Quitar">✕</button>
        </div>`).join('') || '<div class="money-hint">Todavía no se ha cobrado nada.</div>'}
      <button type="button" class="btn btn-ghost btn-sm" data-action="add-cobro">+ Añadir cobro</button>
    </div>

    <div class="money-section">
      <div class="money-section-title">On air</div>
      <select class="form-select" data-field="online">
        <option value="auto" ${m.online === 'auto' ? 'selected' : ''}>Automático (on air mientras duren los derechos)</option>
        <option value="yes" ${m.online === 'yes' ? 'selected' : ''}>Sí, está on air</option>
        <option value="no" ${m.online === 'no' ? 'selected' : ''}>No está on air</option>
      </select>
    </div>

    <div class="money-summary" id="money-summary"></div>
  `;
  updateMoneySummary();
}

function updateMoneySummary() {
  const m = moneyDraft;
  const s = moneySummary(m);
  const endEl = document.getElementById('money-rights-end');
  if (endEl) {
    const end = rightsEnd(m);
    endEl.textContent = m.derechosStart
      ? (end ? `Terminan el ${formatDate(end)} (${rightsTotalMonths(m)} meses en total)` : 'Indica la duración para calcular la fecha final.')
      : 'Si aún no sabes cuándo sale, deja el inicio en blanco y actívalos el día que se emita.';
  }
  document.getElementById('money-summary').innerHTML = `
    ${moneyAmountsHtml(s)}
    ${s.concepts.length ? `<div class="money-concepts">
      ${s.concepts.map(x => `<div><span>${escapeHtml(x.label)}</span><span>${fmtEUR(x.bruto)} → ${fmtEUR(x.neto)} · pendiente ${fmtEUR(x.pendiente)}</span></div>`).join('')}
    </div>` : ''}
  `;
}

function onMoneyInput(e) {
  const t = e.target;
  const m = moneyDraft;
  if (!m) return;
  if (t.dataset.field) {
    const f = t.dataset.field;
    m[f] = (f === 'derechosStart' || f === 'online' || f === 'derechosNote') ? t.value : num(t.value);
  } else if (t.dataset.renewalField) {
    const i = +t.closest('[data-renewal]').dataset.renewal;
    const f = t.dataset.renewalField;
    m.renewals[i][f] = (f === 'date' || f === 'note') ? t.value : num(t.value);
  } else if (t.dataset.cobroField) {
    const i = +t.closest('[data-cobro]').dataset.cobro;
    const f = t.dataset.cobroField;
    m.cobros[i][f] = f === 'amount' ? num(t.value) : t.value;
  } else {
    return;
  }
  updateMoneySummary();
}

function onMoneyClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn || !moneyDraft) return;
  const m = moneyDraft;
  const action = btn.dataset.action;
  if (action === 'activate-rights') {
    m.derechosStart = todayKey();
    renderMoneyBody();
  } else if (action === 'add-renewal') {
    m.renewals.push({ months: 0, amount: 0, date: todayKey(), note: '' });
    renderMoneyBody();
  } else if (action === 'remove-renewal') {
    const i = +btn.dataset.index;
    m.renewals.splice(i, 1);
    // Re-number the cobros linked to later renewals
    m.cobros = m.cobros.filter(cb => cb.concept !== 'renov-' + i).map(cb => {
      const match = /^renov-(\d+)$/.exec(cb.concept || '');
      if (match && +match[1] > i) cb.concept = 'renov-' + (+match[1] - 1);
      return cb;
    });
    renderMoneyBody();
  } else if (action === 'add-cobro') {
    // Suggest the pending amount of the first concept still owed (editable for partial payments)
    const next = moneySummary(m).concepts.find(x => x.pendiente > 0.005);
    m.cobros.push({
      concept: next ? next.key : 'jornada',
      amount: next ? Math.round(next.pendiente * 100) / 100 : 0,
      date: todayKey(),
    });
    renderMoneyBody();
  } else if (action === 'remove-cobro') {
    m.cobros.splice(+btn.dataset.index, 1);
    renderMoneyBody();
  }
}

async function saveMoney() {
  if (!moneyCasting || !moneyDraft) return;
  const { online, ...money } = moneyDraft;
  money.cobros = money.cobros.filter(cb => num(cb.amount) > 0);
  const c = castings.find(x => x.id === moneyCasting.id) || moneyCasting;
  c.money = money;
  c.onlineManual = online === 'yes' ? true : online === 'no' ? false : null;
  c.updatedAt = Date.now();
  await store.put(c);
  closeAllModals();
  toast('💰 Dinero guardado', 'success');
  moneyCasting = null;
  moneyDraft = null;
}

// ---- Pestana Trabajos ----

function renderJobsView() {
  const el = document.getElementById('view-jobs');
  const allJobs = castings.filter(isJob);
  const searching = !!searchQuery.trim();
  const jobs = applySearch(allJobs);
  const totals = jobs.reduce((acc, c) => {
    const s = moneySummary(c.money);
    acc.bruto += s.bruto; acc.neto += s.neto; acc.cobrado += s.cobrado; acc.pendiente += s.pendiente;
    return acc;
  }, { bruto: 0, neto: 0, cobrado: 0, pendiente: 0 });
  const online = applySearch(castings.filter(isOnline));
  const pendingRights = jobs.filter(c => rightsState(c.money) === 'pending');
  const addable = allJobs.filter(c => !isOnline(c));
  const sorted = [...jobs].sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  el.innerHTML = `
    <div class="stats-section">
      <h3 class="stats-section-title">💰 Dinero${searching ? ' <span class="money-hint" style="font-weight:500;">(solo lo que coincide con la búsqueda)</span>' : ''}</h3>
      <div class="stats-overview">
        <div class="stats-overview-item">
          <span class="stats-overview-number money-number">${fmtEUR(totals.bruto)}</span>
          <span class="stats-overview-label">Bruto</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number money-number" style="color:var(--accent)">${fmtEUR(totals.neto)}</span>
          <span class="stats-overview-label">Neto</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number money-number" style="color:var(--success)">${fmtEUR(totals.cobrado)}</span>
          <span class="stats-overview-label">Cobrado</span>
        </div>
        <div class="stats-overview-item">
          <span class="stats-overview-number money-number" style="color:var(--warning)">${fmtEUR(totals.pendiente)}</span>
          <span class="stats-overview-label">Pendiente</span>
        </div>
      </div>
    </div>

    <div class="stats-section">
      <h3 class="stats-section-title">📺 On air ahora (${online.length})</h3>
      ${online.map(c => `
        <div class="job-row">
          <div class="job-row-main" data-open-money="${c.id}">
            <div class="job-row-title">${escapeHtml(c.project)}</div>
            <div class="job-row-sub">${escapeHtml(rightsLabel(c.money) || 'On air sin derechos de imagen')}${c.onlineManual === true ? ' · añadido a mano' : ''}</div>
          </div>
          <button class="btn btn-ghost btn-sm" data-online-remove="${c.id}">Quitar</button>
        </div>`).join('') || '<div class="money-hint">Ningún trabajo on air ahora mismo.</div>'}
      ${addable.length ? `
        <div class="job-add-online">
          <select class="form-select" id="online-add-select">
            ${addable.map(c => `<option value="${c.id}">${escapeHtml(c.project)}</option>`).join('')}
          </select>
          <button class="btn btn-secondary btn-sm" id="online-add-btn">Añadir a on air</button>
        </div>` : ''}
    </div>

    ${pendingRights.length ? `
    <div class="stats-section">
      <h3 class="stats-section-title">⏳ Derechos pendientes de activar</h3>
      ${pendingRights.map(c => `
        <div class="job-row">
          <div class="job-row-main" data-open-money="${c.id}">
            <div class="job-row-title">${escapeHtml(c.project)}</div>
            <div class="job-row-sub">${rightsTotalMonths(c.money) ? rightsTotalMonths(c.money) + ' meses' : 'Sin duración indicada'}</div>
          </div>
          <button class="btn btn-primary btn-sm" data-activate="${c.id}">▶️ Activar hoy</button>
        </div>`).join('')}
    </div>` : ''}

    <div class="stats-section">
      <h3 class="stats-section-title">🎬 Trabajos (${jobs.length})</h3>
      ${sorted.map(c => {
        const s = moneySummary(c.money);
        const pct = s.neto > 0 ? Math.min(100, (s.cobrado / s.neto) * 100) : 0;
        const rl = rightsLabel(c.money);
        return `
        <div class="job-card" data-open-money="${c.id}">
          <div class="job-card-head">
            <span class="job-row-title">${escapeHtml(c.project)}</span>
            ${isOnline(c) ? '<span class="tag tag-online">On air</span>' : ''}
            ${c.archived ? '<span class="tag" style="background:rgba(0,0,0,0.04);color:var(--text-secondary)">Archivado</span>' : ''}
          </div>
          ${hasMoney(c) ? `${moneyAmountsHtml(s)}<div class="job-progress"><div style="width:${pct}%"></div></div>` : '<div class="money-hint">Sin importes. Toca para añadirlos.</div>'}
          ${rl ? `<div class="job-row-sub">${escapeHtml(rl)}</div>` : ''}
          ${c.money?.derechosNote ? `<div class="job-row-sub">📝 ${escapeHtml(c.money.derechosNote)}</div>` : ''}
        </div>`;
      }).join('') || `<div class="money-hint">${searching ? 'Ningún trabajo coincide con la búsqueda.' : 'Aún no hay trabajos aceptados.'}</div>`}
    </div>
  `;

  el.querySelectorAll('[data-open-money]').forEach(n => n.addEventListener('click', () => {
    const c = castings.find(x => x.id === n.dataset.openMoney);
    if (c) openMoneyModal(c);
  }));

  el.querySelectorAll('[data-online-remove]').forEach(b => b.addEventListener('click', async e => {
    e.stopPropagation();
    const c = castings.find(x => x.id === b.dataset.onlineRemove);
    if (!c) return;
    c.onlineManual = false;
    c.updatedAt = Date.now();
    await store.put(c);
    toast('Quitado de on air');
  }));

  document.getElementById('online-add-btn')?.addEventListener('click', async () => {
    const c = castings.find(x => x.id === document.getElementById('online-add-select').value);
    if (!c) return;
    c.onlineManual = true;
    c.updatedAt = Date.now();
    await store.put(c);
    toast('📺 Añadido a on air', 'success');
  });

  el.querySelectorAll('[data-activate]').forEach(b => b.addEventListener('click', async e => {
    e.stopPropagation();
    const c = castings.find(x => x.id === b.dataset.activate);
    if (!c || !c.money) return;
    if (!rightsTotalMonths(c.money)) { openMoneyModal(c); return; }
    c.money.derechosStart = todayKey();
    if (c.onlineManual === false) c.onlineManual = null;
    c.updatedAt = Date.now();
    await store.put(c);
    toast(`▶️ Derechos activados hasta el ${formatDate(rightsEnd(c.money))}`, 'success');
  }));
}

// ---- Archivado automatico ----
// Castings que no se han aceptado y llevan 2 meses sin cambios se archivan solos.
// Siguen contando en las estadisticas y se pueden ver en el filtro "Archivados".
const AUTO_ARCHIVE_DAYS = 60;
let autoArchiveDone = false;

function isStale(c, now = Date.now()) {
  const today = todayKey();
  const lastChange = Math.max(c.createdAt || 0, c.updatedAt || 0);
  return !c.archived &&
    c.status !== 'booked' &&
    !hasMoney(c) &&
    !isOnline(c) &&
    now - lastChange > AUTO_ARCHIVE_DAYS * 86400000 &&
    !(c.deadline && c.deadline >= today) &&   // aun dentro de plazo
    !(c.date && c.date >= today) &&           // tiene una fecha futura
    !(c.dateEnd && c.dateEnd >= today);
}

async function autoArchiveStale() {
  if (autoArchiveDone || !currentUser) return;
  autoArchiveDone = true;
  const now = Date.now();
  const stale = castings.filter(c => isStale(c, now));
  if (!stale.length) return;
  try {
    await Promise.all(stale.map(c =>
      userCastingsRef().doc(c.id).update({ archived: true, autoArchived: true, archivedAt: now })
    ));
    toast(`📦 ${stale.length} casting${stale.length > 1 ? 's' : ''} sin cambios en 2 meses archivado${stale.length > 1 ? 's' : ''}. Están en el filtro "Archivados".`, 'info');
  } catch (e) {
    console.warn('Auto-archive error:', e);
  }
}

// ---- Año a año (comparar con años anteriores) ----
// Los años sin castings en la app (p. ej. 2024 y 2025) se pueden rellenar a mano.
// Cada dato manual sustituye al calculado; lo que se deja en blanco se calcula con la app.

let yearHistory = {};      // { '2024': { castings, respuestas, aceptados, bruto }, ... }
let yearCompare = null;    // { a: 2026, b: 2025 }
const YEAR_FIELDS = [
  { key: 'castings', label: 'Castings' },
  { key: 'respuestas', label: 'Callbacks y opciones' },
  { key: 'aceptados', label: 'Trabajos aceptados' },
  { key: 'bruto', label: 'Ingresos brutos', money: true },
];

function castingYear(c) {
  if (c.date) return c.date.slice(0, 4);
  if (c.deadline) return c.deadline.slice(0, 4);
  return c.createdAt ? String(new Date(c.createdAt).getFullYear()) : '';
}

function yearStatsFromApp(y) {
  const list = castings.filter(c => castingYear(c) === String(y));
  return {
    castings: list.length,
    respuestas: list.filter(c => ['callback', 'optioned', 'booked'].includes(c.status)).length,
    aceptados: list.filter(c => c.status === 'booked').length,
    bruto: list.filter(isJob).reduce((s, c) => s + moneySummary(c.money).bruto, 0),
  };
}

function hasManualValue(v) {
  return v !== undefined && v !== null && v !== '';
}

function yearStats(y) {
  const app = yearStatsFromApp(y);
  const manual = yearHistory[String(y)] || {};
  const out = { manualFields: [] };
  YEAR_FIELDS.forEach(f => {
    if (hasManualValue(manual[f.key])) { out[f.key] = num(manual[f.key]); out.manualFields.push(f.key); }
    else out[f.key] = app[f.key];
  });
  out.tasa = out.castings > 0 ? (out.aceptados / out.castings) * 100 : 0;
  out.empty = YEAR_FIELDS.every(f => !out[f.key]);
  return out;
}

function availableYears() {
  const current = new Date().getFullYear();
  const set = new Set([current, current - 1, current - 2]);
  castings.forEach(c => { const y = +castingYear(c); if (y) set.add(y); });
  Object.keys(yearHistory).forEach(y => set.add(+y));
  return [...set].filter(Boolean).sort((a, b) => a - b);
}

function deltaHtml(a, b, { points = false } = {}) {
  if (points) {
    const d = a - b;
    if (Math.abs(d) < 0.05) return '<span class="year-delta flat">=</span>';
    return `<span class="year-delta ${d > 0 ? 'up' : 'down'}">${d > 0 ? '▲ +' : '▼ −'}${Math.abs(d).toFixed(1).replace('.', ',')} pts</span>`;
  }
  if (!b) return a ? '<span class="year-delta up">Nuevo</span>' : '<span class="year-delta flat">—</span>';
  const pct = ((a - b) / b) * 100;
  if (Math.abs(pct) < 0.5) return '<span class="year-delta flat">=</span>';
  return `<span class="year-delta ${pct > 0 ? 'up' : 'down'}">${pct > 0 ? '▲ +' : '▼ −'}${Math.abs(Math.round(pct))}%</span>`;
}

function monthCountsFromApp(y) {
  const counts = Array(12).fill(0);
  castings.forEach(c => {
    const d = c.date || c.deadline || (c.createdAt ? localDateKey(new Date(c.createdAt)) : '');
    if (d.slice(0, 4) === String(y)) counts[+d.slice(5, 7) - 1]++;
  });
  return counts;
}

function yearComparisonHtml() {
  const years = availableYears();
  const current = new Date().getFullYear();
  if (!yearCompare || !years.includes(yearCompare.a) || !years.includes(yearCompare.b)) {
    yearCompare = { a: current, b: current - 1 };
  }
  const { a, b } = yearCompare;
  const A = yearStats(a), B = yearStats(b);
  const fmt = (f, v) => f.money ? fmtEUR(v) : v;
  const mark = (st, key) => st.manualFields.includes(key) ? ' <span class="year-manual" title="Dato apuntado a mano">✎</span>' : '';
  const opts = sel => years.map(y => `<option value="${y}" ${y === sel ? 'selected' : ''}>${y}</option>`).join('');

  const maxYear = Math.max(1, ...years.map(y => yearStats(y).castings));
  const monthsA = monthCountsFromApp(a), monthsB = monthCountsFromApp(b);
  const hasMonthly = monthsA.some(Boolean) || monthsB.some(Boolean);
  const maxMonth = Math.max(1, ...monthsA, ...monthsB);
  const monthNames = ['E', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];

  const emptyYears = [a, b].filter(y => yearStats(y).empty);
  return `
    <div class="stats-section">
      <div class="year-head">
        <h3 class="stats-section-title" style="margin:0;">📈 Año a año</h3>
        <button class="btn btn-ghost btn-sm" id="btn-edit-years">✏️ Datos de años anteriores</button>
      </div>
      <div class="year-picker">
        <select class="form-select" id="year-a">${opts(a)}</select>
        <span>comparado con</span>
        <select class="form-select" id="year-b">${opts(b)}</select>
      </div>
      ${emptyYears.length ? `<div class="money-hint" style="margin-bottom:10px;">No hay datos de ${emptyYears.join(' ni de ')}. Pulsa «✏️ Datos de años anteriores» para apuntarlos.</div>` : ''}
      <div class="year-table-wrap">
        <table class="year-table">
          <thead><tr><th></th><th>${b}</th><th>${a}</th><th>Cambio</th></tr></thead>
          <tbody>
            ${YEAR_FIELDS.map(f => `
              <tr>
                <td>${f.label}</td>
                <td>${fmt(f, B[f.key])}${mark(B, f.key)}</td>
                <td><strong>${fmt(f, A[f.key])}</strong>${mark(A, f.key)}</td>
                <td>${deltaHtml(A[f.key], B[f.key])}</td>
              </tr>`).join('')}
            <tr>
              <td>Tasa de aceptación</td>
              <td>${B.tasa.toFixed(1).replace('.', ',')}%</td>
              <td><strong>${A.tasa.toFixed(1).replace('.', ',')}%</strong></td>
              <td>${deltaHtml(A.tasa, B.tasa, { points: true })}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="money-subtitle" style="margin-top:18px;">Castings por año</div>
      <div class="stats-chart">
        ${years.map(y => { const st = yearStats(y); return `
          <div class="stats-bar-col">
            <div class="stats-bar-value">${st.castings}</div>
            <div class="stats-bar-track">
              <div class="stats-bar-fill" style="height:${(st.castings / maxYear) * 100}%;${y === a ? '' : 'opacity:0.45;'}"></div>
            </div>
            <div class="stats-bar-label">${y}</div>
          </div>`; }).join('')}
      </div>

      ${hasMonthly ? `
        <div class="money-subtitle" style="margin-top:18px;">Castings por mes: <span class="year-legend a">${a}</span> <span class="year-legend b">${b}</span></div>
        <div class="year-months">
          ${monthNames.map((m, i) => `
            <div class="year-month" title="${a}: ${monthsA[i]} · ${b}: ${monthsB[i]}">
              <div class="year-month-bars">
                <div class="year-bar b" style="height:${(monthsB[i] / maxMonth) * 100}%"></div>
                <div class="year-bar a" style="height:${(monthsA[i] / maxMonth) * 100}%"></div>
              </div>
              <div class="stats-bar-label">${m}</div>
            </div>`).join('')}
        </div>
        ${[a, b].some(y => yearStats(y).manualFields.includes('castings')) ? '<div class="money-hint">El gráfico por mes solo usa los castings guardados en la app.</div>' : ''}
      ` : ''}
    </div>`;
}

function bindYearComparison(el) {
  el.querySelector('#year-a')?.addEventListener('change', e => { yearCompare.a = +e.target.value; renderStatsView(); });
  el.querySelector('#year-b')?.addEventListener('change', e => { yearCompare.b = +e.target.value; renderStatsView(); });
  el.querySelector('#btn-edit-years')?.addEventListener('click', openYearsModal);
}

let yearsDraft = null;

function openYearsModal() {
  yearsDraft = JSON.parse(JSON.stringify(yearHistory || {}));
  const current = new Date().getFullYear();
  [current - 2, current - 1].forEach(y => { if (!yearsDraft[y]) yearsDraft[y] = {}; });
  renderYearsBody();
  openModal('modal-years');
}

function renderYearsBody() {
  const body = document.getElementById('years-body');
  const years = Object.keys(yearsDraft).map(Number).sort((x, y) => y - x);
  body.innerHTML = `
    <p class="money-hint" style="margin-bottom:14px;">Apunta los totales de cada año. Lo que dejes en blanco se calcula con los castings guardados en la app (el número gris es lo que hay ahora).</p>
    ${years.map(y => { const app = yearStatsFromApp(y); const d = yearsDraft[y] || {}; return `
      <div class="money-renewal" data-year="${y}">
        <div class="year-row-head">
          <div class="money-renewal-title" style="margin:0;font-size:0.9rem;">${y}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-remove-year="${y}">Borrar</button>
        </div>
        <div class="form-row">
          ${YEAR_FIELDS.map(f => `
            <div class="form-group">
              <label class="form-label">${f.label}${f.money ? ' (€)' : ''}</label>
              <input type="number" class="form-input" data-year-field="${f.key}" min="0" step="${f.money ? '0.01' : '1'}" inputmode="decimal"
                value="${hasManualValue(d[f.key]) ? d[f.key] : ''}" placeholder="${f.money ? Math.round(app[f.key]) : app[f.key]}">
            </div>`).join('')}
        </div>
      </div>`; }).join('')}
    <div class="year-add">
      <input type="number" class="form-input" id="year-add-input" placeholder="Otro año, ej: 2023" min="1990" max="${new Date().getFullYear()}">
      <button type="button" class="btn btn-secondary btn-sm" id="year-add-btn">+ Añadir año</button>
    </div>`;

  body.querySelectorAll('[data-year-field]').forEach(inp => inp.addEventListener('input', () => {
    const y = inp.closest('[data-year]').dataset.year;
    yearsDraft[y] = yearsDraft[y] || {};
    yearsDraft[y][inp.dataset.yearField] = inp.value === '' ? '' : num(inp.value);
  }));
  body.querySelectorAll('[data-remove-year]').forEach(btn => btn.addEventListener('click', () => {
    delete yearsDraft[btn.dataset.removeYear];
    renderYearsBody();
  }));
  body.querySelector('#year-add-btn').addEventListener('click', () => {
    const y = +body.querySelector('#year-add-input').value;
    if (!y || y < 1990 || y > new Date().getFullYear()) { toast('Escribe un año válido', 'error'); return; }
    if (!yearsDraft[y]) yearsDraft[y] = {};
    renderYearsBody();
  });
}

async function saveYears() {
  // Keep only years with at least one value
  const clean = {};
  Object.entries(yearsDraft || {}).forEach(([y, d]) => {
    const vals = {};
    YEAR_FIELDS.forEach(f => { if (hasManualValue(d[f.key])) vals[f.key] = num(d[f.key]); });
    if (Object.keys(vals).length) clean[y] = vals;
  });
  try {
    await yearsDocRef().set({ years: clean, updatedAt: Date.now() });
    yearHistory = clean;
    closeAllModals();
    toast('Datos guardados', 'success');
    if (currentView === 'stats') renderStatsView();
  } catch (e) {
    console.error('saveYears', e);
    toast('No se pudieron guardar los datos: ' + e.message, 'error');
  }
}

// ---- Ideas de contenido (tablero tipo Trello) ----

const IDEA_COLUMNS = [
  { key: 'idea', label: 'Idea', icon: '💡' },
  { key: 'proceso', label: 'En proceso', icon: '🎬' },
  { key: 'hecho', label: 'Hecho', icon: '✅' },
];
let ideas = [];
let editingIdeaId = null;
let ideasUnsub = null;
let yearsUnsub = null;
let ideaAddFocusCol = null;
let ideasLoaded = false; // nunca guardar antes de haber leído las ideas de la nube

function ideasDocRef() { return userSettingsRef().doc('content_ideas'); }
function yearsDocRef() { return userSettingsRef().doc('year_history'); }

function listenExtras() {
  stopExtras();
  ideasUnsub = ideasDocRef().onSnapshot(doc => {
    ideas = (doc.exists && doc.data().items) || [];
    ideasLoaded = true;
    if (currentView === 'ideas') renderIdeasView();
  }, err => console.warn('ideas listener', err));
  yearsUnsub = yearsDocRef().onSnapshot(doc => {
    yearHistory = (doc.exists && doc.data().years) || {};
    if (currentView === 'stats') renderStatsView();
  }, err => console.warn('years listener', err));
}

function stopExtras() {
  if (ideasUnsub) ideasUnsub();
  if (yearsUnsub) yearsUnsub();
  ideasUnsub = yearsUnsub = null;
  ideasLoaded = false;
}

async function saveIdeas() {
  if (!ideasLoaded) { toast('Cargando ideas, inténtalo en un momento', 'error'); return; }
  try {
    await ideasDocRef().set({ items: ideas, updatedAt: Date.now() });
  } catch (e) {
    console.error('saveIdeas', e);
    toast('No se pudo guardar: ' + e.message, 'error');
  }
}

function renderIdeasView() {
  const el = document.getElementById('view-ideas');
  if (!el) return;
  if (!ideasLoaded) { el.innerHTML = '<div class="empty-state" style="padding:40px;">Cargando ideas...</div>'; return; }
  el.innerHTML = `
    <div class="ideas-board">
      ${IDEA_COLUMNS.map((col, ci) => {
        const items = ideas.filter(i => (i.col || 'idea') === col.key);
        return `
        <div class="ideas-column">
          <div class="kanban-column-header">
            <span>${col.icon}</span>
            <span class="kanban-column-title">${col.label}</span>
            <span class="kanban-column-count">${items.length}</span>
          </div>
          <div class="kanban-cards idea-cards" data-col="${col.key}">
            ${items.map(i => `
              <div class="kanban-card idea-card" draggable="true" data-idea="${i.id}">
                <div class="kanban-card-title">${escapeHtml(i.title)}</div>
                ${i.notes ? `<div class="idea-card-notes">${escapeHtml(i.notes)}</div>` : ''}
                <div class="idea-card-move">
                  ${ci > 0 ? `<button type="button" class="idea-move-btn" data-move="-1" title="Mover a ${IDEA_COLUMNS[ci - 1].label}">◀ ${IDEA_COLUMNS[ci - 1].label}</button>` : '<span></span>'}
                  ${ci < IDEA_COLUMNS.length - 1 ? `<button type="button" class="idea-move-btn" data-move="1" title="Mover a ${IDEA_COLUMNS[ci + 1].label}">${IDEA_COLUMNS[ci + 1].label} ▶</button>` : ''}
                </div>
              </div>`).join('') || '<div class="idea-empty">Arrastra aquí una idea</div>'}
          </div>
          <form class="idea-add" data-col="${col.key}">
            <input type="text" class="form-input" placeholder="+ Añadir en ${col.label.toLowerCase()}..." maxlength="200">
            <button type="submit" class="btn btn-primary btn-sm">Añadir</button>
          </form>
        </div>`;
      }).join('')}
    </div>`;

  // Quick add
  el.querySelectorAll('.idea-add').forEach(form => form.addEventListener('submit', e => {
    e.preventDefault();
    const input = form.querySelector('input');
    const title = input.value.trim();
    if (!title) return;
    ideas.push({ id: genId(), title, notes: '', col: form.dataset.col, createdAt: Date.now() });
    ideaAddFocusCol = form.dataset.col;
    renderIdeasView();
    saveIdeas();
  }));
  if (ideaAddFocusCol) {
    el.querySelector(`.idea-add[data-col="${ideaAddFocusCol}"] input`)?.focus();
    ideaAddFocusCol = null;
  }

  // Open / move buttons
  el.querySelectorAll('.idea-card').forEach(card => {
    card.addEventListener('click', e => {
      const idea = ideas.find(i => i.id === card.dataset.idea);
      if (!idea) return;
      const moveBtn = e.target.closest('[data-move]');
      if (moveBtn) {
        e.stopPropagation();
        const ci = IDEA_COLUMNS.findIndex(c => c.key === (idea.col || 'idea'));
        const target = IDEA_COLUMNS[ci + Number(moveBtn.dataset.move)];
        if (target) moveIdea(idea.id, target.key, null);
        return;
      }
      openIdeaModal(idea);
    });
    card.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', card.dataset.idea);
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      el.querySelectorAll('.idea-cards.drag-over').forEach(z => z.classList.remove('drag-over'));
    });
  });

  // Drop zones (insert before the card under the pointer)
  el.querySelectorAll('.idea-cards').forEach(zone => {
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', e => {
      e.preventDefault();
      zone.classList.remove('drag-over');
      const id = e.dataTransfer.getData('text/plain');
      const before = [...zone.querySelectorAll('.idea-card:not(.dragging)')]
        .find(c => e.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
      moveIdea(id, zone.dataset.col, before ? before.dataset.idea : null);
    });
  });
}

function moveIdea(id, col, beforeId) {
  const idx = ideas.findIndex(i => i.id === id);
  if (idx === -1 || id === beforeId) return;
  const [idea] = ideas.splice(idx, 1);
  const wasDone = idea.col === 'hecho';
  idea.col = col;
  idea.updatedAt = Date.now();
  const beforeIdx = beforeId ? ideas.findIndex(i => i.id === beforeId) : -1;
  if (beforeIdx === -1) ideas.push(idea); else ideas.splice(beforeIdx, 0, idea);
  renderIdeasView();
  saveIdeas();
  if (col === 'hecho' && !wasDone) { toast(`✅ ¡${idea.title} hecho!`, 'success'); launchConfetti(); }
}

function openIdeaModal(idea = null, col = 'idea') {
  editingIdeaId = idea ? idea.id : null;
  document.getElementById('idea-modal-title').textContent = idea ? 'Editar idea' : 'Nueva idea';
  document.getElementById('i-title').value = idea ? idea.title : '';
  document.getElementById('i-notes').value = idea ? (idea.notes || '') : '';
  const sel = document.getElementById('i-col');
  sel.innerHTML = IDEA_COLUMNS.map(c => `<option value="${c.key}">${c.icon} ${c.label}</option>`).join('');
  sel.value = idea ? (idea.col || 'idea') : col;
  document.getElementById('btn-idea-delete').style.display = idea ? 'inline-flex' : 'none';
  openModal('modal-idea');
}

function saveIdeaFromModal() {
  if (!ideasLoaded) { toast('Cargando ideas, inténtalo en un momento', 'error'); return; }
  const title = document.getElementById('i-title').value.trim();
  if (!title) { toast('Escribe la idea', 'error'); return; }
  const notes = document.getElementById('i-notes').value.trim();
  const col = document.getElementById('i-col').value;
  const existing = editingIdeaId ? ideas.find(i => i.id === editingIdeaId) : null;
  if (existing) {
    const becameDone = col === 'hecho' && existing.col !== 'hecho';
    Object.assign(existing, { title, notes, col, updatedAt: Date.now() });
    var celebrate = becameDone;
  } else {
    ideas.push({ id: editingIdeaId || genId(), title, notes, col, createdAt: Date.now() });
  }
  editingIdeaId = null;
  closeAllModals();
  renderIdeasView();
  saveIdeas();
  if (celebrate) launchConfetti();
}

function deleteIdeaFromModal() {
  if (!editingIdeaId || !confirm('¿Eliminar esta idea?')) return;
  ideas = ideas.filter(i => i.id !== editingIdeaId);
  editingIdeaId = null;
  closeAllModals();
  renderIdeasView();
  saveIdeas();
  toast('Idea eliminada');
}

// ---- Render All ----

function renderAll() {
  renderStats();
  renderFilters();

  // Hide search/filters on stats view (they don't apply)
  const searchEl = document.querySelector('.search-container');
  const filterEl = document.getElementById('filter-bar');
  const statsBarEl = document.getElementById('stats-bar');
  if (statsBarEl) statsBarEl.style.display = currentView === 'ideas' ? 'none' : '';
  if (searchEl) searchEl.style.display = (currentView === 'stats' || currentView === 'ideas') ? 'none' : '';
  if (filterEl) filterEl.style.display = ['stats', 'jobs', 'ideas'].includes(currentView) ? 'none' : '';
  const searchInputEl = document.getElementById('search-input');
  if (searchInputEl) searchInputEl.placeholder = currentView === 'jobs'
    ? 'Buscar trabajo: proyecto, productora, personaje...'
    : 'Buscar: ¿dónde estaba ese casting? (también archivados)';

  if (currentView === 'calendar') {
    renderCalendar();
  } else if (currentView === 'stats') {
    renderStatsView();
  } else if (currentView === 'jobs') {
    renderJobsView();
  } else if (currentView === 'ideas') {
    renderIdeasView();
  } else {
    renderKanban();
  }
  saveUIStateSoon();
}

// ---- Event Listeners ----

function setupEvents() {
  document.querySelectorAll('.view-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.view-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentView = tab.dataset.view;
      document.querySelectorAll('.view-content').forEach(v => v.style.display = 'none');
      document.getElementById(`view-${currentView}`).style.display = '';
      renderAll();
    });
  });

  document.getElementById('btn-new').addEventListener('click', () => openForm());

  document.getElementById('btn-gmail').addEventListener('click', () => {
    renderGmailPanel();
    openModal('modal-gmail');
  });

  document.getElementById('btn-settings').addEventListener('click', () => {
    // Update user info in settings
    if (currentUser) {
      document.getElementById('settings-user-info').textContent =
        `Conectado como: ${currentUser.displayName || currentUser.email}`;
    }
    renderThemePicker();
    openModal('modal-settings');
  });

  document.getElementById('modal-overlay').addEventListener('click', closeAllModals);
  document.getElementById('modal-form-close').addEventListener('click', closeAllModals);
  document.getElementById('modal-detail-close').addEventListener('click', closeAllModals);
  document.getElementById('modal-gmail-close').addEventListener('click', closeAllModals);
  document.getElementById('modal-settings-close').addEventListener('click', closeAllModals);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllModals();
  });

  document.getElementById('f-status').addEventListener('change', updateDeadlineVisibility);
  document.getElementById('btn-save').addEventListener('click', saveCasting);
  document.getElementById('btn-money-save').addEventListener('click', saveMoney);
  document.getElementById('btn-money-cancel').addEventListener('click', closeAllModals);
  document.getElementById('modal-money-close').addEventListener('click', closeAllModals);
  const moneyBody = document.getElementById('money-body');
  moneyBody.addEventListener('input', onMoneyInput);
  moneyBody.addEventListener('change', onMoneyInput);
  moneyBody.addEventListener('click', onMoneyClick);
  moneyBody.addEventListener('input', saveUIStateSoon);
  moneyBody.addEventListener('change', saveUIStateSoon);
  const castingForm = document.getElementById('casting-form');
  castingForm.addEventListener('input', saveUIStateSoon);
  castingForm.addEventListener('change', saveUIStateSoon);
  ['i-title', 'i-notes', 'i-col'].forEach(id => document.getElementById(id).addEventListener('input', saveUIStateSoon));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { saveUIState(); reloadForUpdateIfIdle(); }
  });
  window.addEventListener('pagehide', saveUIState);
  document.getElementById('btn-delete').addEventListener('click', deleteCasting);
  document.getElementById('btn-idea-save').addEventListener('click', saveIdeaFromModal);
  document.getElementById('btn-idea-delete').addEventListener('click', deleteIdeaFromModal);
  document.getElementById('btn-idea-cancel').addEventListener('click', closeAllModals);
  document.getElementById('modal-idea-close').addEventListener('click', closeAllModals);
  document.getElementById('i-title').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveIdeaFromModal(); } });
  document.getElementById('btn-years-save').addEventListener('click', saveYears);
  document.getElementById('btn-years-cancel').addEventListener('click', closeAllModals);
  document.getElementById('modal-years-close').addEventListener('click', closeAllModals);
  document.getElementById('btn-cancel').addEventListener('click', closeAllModals);

  const searchInput = document.getElementById('search-input');
  searchInput.addEventListener('focus', renderSearchResults);
  searchInput.addEventListener('blur', () => setTimeout(() => document.getElementById('search-results')?.classList.remove('open'), 150));
  searchInput.addEventListener('keydown', e => {
    if (e.key === 'Escape') { searchInput.value = ''; searchQuery = ''; renderAll(); renderSearchResults(); searchInput.blur(); }
  });
  document.getElementById('modal-day-close').addEventListener('click', closeAllModals);
  searchInput.addEventListener('input', (e) => {
    renderSearchResultsSoon();
    searchQuery = e.target.value;
    renderAll();
  });

  document.getElementById('filter-bar').addEventListener('click', (e) => {
    const chip = e.target.closest('.filter-chip');
    if (chip) {
      currentFilter = chip.dataset.filter;
      renderAll();
    }
  });

  document.getElementById('btn-export')?.addEventListener('click', exportData);
  document.getElementById('btn-import')?.addEventListener('change', (e) => {
    if (e.target.files[0]) importData(e.target.files[0]);
  });
  document.getElementById('btn-export-all-ical')?.addEventListener('click', exportICalAll);

  // Logout button
  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    if (confirm('¿Cerrar sesion? Tus datos se mantienen en la nube.')) {
      await logout();
    }
  });

  // Login button
  document.getElementById('btn-login')?.addEventListener('click', loginWithGoogle);
}

// ---- Service Worker ----

let swReloadPending = false;

// Aplica la versión nueva solo cuando no hay nada abierto ni se está escribiendo
function reloadForUpdateIfIdle() {
  if (!swReloadPending) return;
  const active = document.activeElement;
  const typing = active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName);
  if (document.querySelector('.modal.active') || typing) return;
  saveUIState();
  window.location.reload();
}

function registerSW() {
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('./sw.js').then(reg => {
      // Check for updates every 60s
      setInterval(() => reg.update(), 60000);
      reg.addEventListener('updatefound', () => {
        const newSW = reg.installing;
        newSW.addEventListener('statechange', () => {
          if (newSW.state === 'activated' && hadController) {
            swReloadPending = true;
            reloadForUpdateIfIdle();
          }
        });
      });
    }).catch(err => {
      console.log('SW registration failed:', err);
    });
  }
}

// ---- Auth State Observer & Init ----

function showLoginScreen() {
  document.getElementById('login-screen').classList.remove('hidden');
}

function hideLoginScreen() {
  document.getElementById('login-screen').classList.add('hidden');
}

// ---- Gmail token persistence ----
// Google access tokens last ~1h. We keep it so reopening the app within that
// window syncs automatically without any popup.
const GMAIL_TOKEN_TTL_MS = 55 * 60 * 1000;

function saveGmailToken(token) {
  localStorage.setItem('gmail_token', token);
  localStorage.setItem('gmail_token_exp', String(Date.now() + GMAIL_TOKEN_TTL_MS));
  localStorage.setItem('gmail_auto_connect', 'true');
}

function clearSavedGmailToken() {
  localStorage.removeItem('gmail_token');
  localStorage.removeItem('gmail_token_exp');
  localStorage.removeItem('gmail_auto_connect');
}

function restoreGmailToken() {
  const token = localStorage.getItem('gmail_token');
  const exp = parseInt(localStorage.getItem('gmail_token_exp') || '0', 10);
  if (token && Date.now() < exp) {
    gmailToken = token;
    gmailConnected = true;
    return true;
  }
  localStorage.removeItem('gmail_token');
  localStorage.removeItem('gmail_token_exp');
  return false;
}

// Popups only (redirect breaks on Safari/iOS because the app and the auth
// domain are different sites). Returns true if the error was handled.
function handlePopupError(err) {
  if (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request') {
    toast('Inicio de sesion cancelado', 'info');
    return true;
  }
  if (err.code === 'auth/popup-blocked') {
    toast('El navegador ha bloqueado la ventana de Google. Permite ventanas emergentes y vuelve a intentarlo.', 'error');
    return true;
  }
  return false;
}

function onUserSignedIn(user) {
  currentUser = user;
  hideLoginScreen();

  // Show user avatar
  const avatar = document.getElementById('user-avatar');
  if (user.photoURL) {
    avatar.src = user.photoURL;
    avatar.style.display = '';
  }

  // Start real-time listener — this keeps castings synced across devices
  store.listen((data) => {
    castings = data;
    // Migrate old statuses
    castings.forEach(c => {
      if (c.status === 'casting') c.status = 'pending';
    });
    renderAll();
    if (!uiStateRestored) restoreUIState();
    if (!autoArchiveDone) setTimeout(autoArchiveStale, 3000);
  });

  // Ideas de contenido y datos de años anteriores (sincronizados entre dispositivos)
  listenExtras();

  // Gmail: reuse the saved token if still valid, sync right away
  if ((gmailToken && gmailConnected) || restoreGmailToken()) {
    startAutoSync();
    setTimeout(() => gmailAutoSync(true), 2000);
  } else if (localStorage.getItem('gmail_auto_connect')) {
    setTimeout(() => toast('Toca el icono de correo para reconectar Gmail', 'info'), 2000);
  }

  // Check birthday
  checkBirthday();

  console.log("Dickmanns' CastBoard initialized for", user.displayName || user.email);
}

function onUserSignedOut() {
  currentUser = null;
  autoArchiveDone = false;
  castings = [];
  gmailToken = null;
  gmailConnected = false;
  store.stopListening();
  stopExtras();
  ideas = [];
  yearHistory = {};
  stopAutoSync();
  showLoginScreen();

  const avatar = document.getElementById('user-avatar');
  avatar.style.display = 'none';
}

// ---- Main Init ----

async function init() {
  // Apply saved theme
  const savedTheme = localStorage.getItem('castboard_theme');
  if (savedTheme) applyTheme(savedTheme);

  setupEvents();
  registerSW();

  // Check if returning from a Gmail redirect (Safari fallback)
  try {
    const redirectResult = await auth.getRedirectResult();
    if (redirectResult && redirectResult.credential) {
      console.log('Got redirect result with credential');
      if (sessionStorage.getItem('castboard_gmail_redirect')) {
        sessionStorage.removeItem('castboard_gmail_redirect');
        handleGmailResult(redirectResult);
      }
    }
  } catch (err) {
    console.warn('getRedirectResult error:', err);
  }

  // Listen for auth state changes
  auth.onAuthStateChanged((user) => {
    if (user) {
      onUserSignedIn(user);
    } else {
      onUserSignedOut();
    }
  });
}

init();
