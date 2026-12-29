(function(){

  // Same Firebase project as Day Chain — public web config, safe to expose
  // client-side; access is enforced by firestore.rules, not by keeping this
  // secret. Reusing it means one Google account signs into both apps.
  const firebaseConfig = {
    apiKey: "AIzaSyBG3JD5KPXzr4zSuTZMElD4jDulTxgCCzg",
    authDomain: "day-chain.firebaseapp.com",
    projectId: "day-chain",
    storageBucket: "day-chain.firebasestorage.app",
    messagingSenderId: "874734696407",
    appId: "1:874734696407:web:f1e7aacbaa89705a1a7d92"
  };
  firebase.initializeApp(firebaseConfig);
  const auth = firebase.auth();
  const db = firebase.firestore();
  // iPhone Safari can buffer Firestore's default live-update stream, so
  // changes made elsewhere (e.g. resuming the timer on the laptop) arrive in
  // delayed batches — we saw up to ~50s. Long polling delivers each update
  // promptly. Must be set before Firestore is used for anything else.
  db.settings({ experimentalForceLongPolling: true });

  // ---------- data model ----------
  // users/{uid}/activities/{activityId}   - real subcollection, one doc per activity
  // users/{uid}/timeEntries/{entryId}     - real subcollection, one doc per logged entry
  // users/{uid}/meta/activeTimer          - singleton doc (absent = no timer running)
  // users/{uid}/meta/settings             - singleton doc
  //
  // activeTimer/settings are modeled as two fixed-id docs inside a "meta"
  // subcollection rather than fields on users/{uid} itself, since
  // users/{uid} is a document and Firestore paths must alternate
  // collection/document — this keeps them at a stable, individually
  // gettable/settable location while staying under users/{uid}/**, which
  // the existing security rule already covers.

  // Activities no longer have goals of their own — an activity is just a name
  // you track time against (goals are a separate concept, assigned activities).
  // Older activity docs may still carry cadence, goalMinutes, scheduleRule and
  // minSessionMinutes fields from earlier versions. Nothing reads or writes
  // them anymore; they're left in Firestore untouched until the user decides
  // whether to clean them up.
  const SEED_ACTIVITIES = [
    'Video ideas & notes', 'Video recording & editing', 'Newsletter', 'ASMR Healing',
    'Story', 'Household needs', 'Learning', 'Budget', 'Budget Review',
  ];

  function activitiesCol(uid){ return db.collection('users').doc(uid).collection('activities'); }
  function timeEntriesCol(uid){ return db.collection('users').doc(uid).collection('timeEntries'); }
  function metaDoc(uid, id){ return db.collection('users').doc(uid).collection('meta').doc(id); }

  // Idempotent: only seeds if the activities subcollection is empty, so this
  // is safe to call every sign-in without duplicating rows or clobbering
  // edits made later.
  async function seedActivitiesIfEmpty(uid){
    const snap = await activitiesCol(uid).limit(1).get();
    if(!snap.empty) return;
    const batch = db.batch();
    SEED_ACTIVITIES.forEach((name, idx) => {
      const ref = activitiesCol(uid).doc();
      batch.set(ref, {
        name,
        sortOrder: idx,
        active: true,
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      });
    });
    await batch.commit();
  }

  // Safety net for any activity doc that somehow lacks a sortOrder: gives
  // them one (alphabetical) so the shared drag order always has a value.
  // No-ops once every activity has a real sortOrder.
  async function backfillSortOrderIfNeeded(uid, docs){
    if(!docs.some(d => typeof d.sortOrder !== 'number')) return;
    const ordered = [...docs].sort((a, b) => a.name.localeCompare(b.name));
    const batch = db.batch();
    ordered.forEach((d, idx) => batch.update(activitiesCol(uid).doc(d.id), { sortOrder: idx }));
    await batch.commit();
  }

  // Ensures the settings singleton exists with sensible defaults; leaves it
  // alone if already present.
  async function ensureSettingsDoc(uid){
    const ref = metaDoc(uid, 'settings');
    const snap = await ref.get();
    if(!snap.exists){
      await ref.set({ notificationsEnabled: false, notificationTime: '07:00' });
    }
  }

  function showConnectionError(msg){
    const el = document.getElementById('connectionError');
    if(msg){ el.textContent = msg; el.hidden = false; }
    else { el.hidden = true; el.textContent = ''; }
  }

  // The one display format for durations: "45 min", "1 hr 30 min", "4 hr".
  // Whole minutes only; exact hours omit the "0 min". (Live stopwatch-style
  // readouts like the running timer stay H:MM:SS — those are clocks, not
  // durations.)
  function fmtDuration(totalMinutes){
    const mins = Math.max(0, Math.round(totalMinutes));
    if(mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
  }

  // ---------- undo is turned off ----------
  // The app has no Undo button or shortcut of its own. These switch off what
  // the browser/OS adds on top: Cmd/Ctrl+Z (and redo/Ctrl+Y), and the
  // "historyUndo"/"historyRedo" edit that the Edit menu and iOS shake-to-undo
  // send into text fields (tested on an iPhone simulator: choosing Undo from
  // the shake prompt leaves the text untouched).
  // What a page can't do: iOS still shows its "Undo Typing" prompt when the
  // phone is shaken in a field you've typed in — it just does nothing now.
  // Removing the prompt itself is an iPhone setting
  // (Settings > Accessibility > Touch > Shake to Undo).
  document.addEventListener('keydown', e => {
    const k = (e.key || '').toLowerCase();
    if((e.metaKey || e.ctrlKey) && !e.altKey && (k === 'z' || k === 'y')) e.preventDefault();
  }, true);
  document.addEventListener('beforeinput', e => {
    if(e.inputType === 'historyUndo' || e.inputType === 'historyRedo') e.preventDefault();
  }, true);

  // ---------- number fields: select the whole value on focus ----------
  // One shared behavior for every <input type="number"> (including fields
  // created later), via delegated listeners, so tapping in lets you type a new
  // number straight away. Browsers fight this in different ways: desktop
  // Safari/Chrome clear the selection on mouseup, and iOS Safari places the
  // caret after touchend, so we select on focus, re-select shortly after
  // (while still focused), and again on the click/touch that follows the
  // focus. Only taps right after focusing are intercepted; once you're in the
  // field, later taps place the caret normally.
  let freshNumberFocus = null;
  let freshNumberFocusTimer = null;
  const isNumberField = el => !!(el && el.matches && el.matches('input[type="number"]'));
  function selectNumberField(el){
    if(document.activeElement !== el) return;
    try{ el.select(); }catch(e){ /* not selectable in this browser; nothing to do */ }
  }
  document.addEventListener('focusin', e => {
    const el = e.target;
    if(!isNumberField(el)) return;
    freshNumberFocus = el;
    clearTimeout(freshNumberFocusTimer);
    freshNumberFocusTimer = setTimeout(()=>{ freshNumberFocus = null; }, 700);
    selectNumberField(el);
    requestAnimationFrame(()=> selectNumberField(el));
    [0, 60, 200].forEach(ms => setTimeout(()=> selectNumberField(el), ms));
  }, true);
  document.addEventListener('mouseup', e => {
    if(e.target === freshNumberFocus){ e.preventDefault(); selectNumberField(e.target); }
  }, true);
  ['touchend', 'click'].forEach(type => document.addEventListener(type, e => {
    if(e.target === freshNumberFocus) selectNumberField(e.target);
  }, true));

  function escapeHtml(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

  const WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const MONTHS_SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  // Local-timezone YYYY-MM-DD (avoids the UTC-shift bugs that
  // toISOString() has for anyone not at UTC+0).
  function dateToStr(d){
    const mm = String(d.getMonth()+1).padStart(2,'0');
    const dd = String(d.getDate()).padStart(2,'0');
    return `${d.getFullYear()}-${mm}-${dd}`;
  }
  function todayDateStr(){ return dateToStr(new Date()); }
  // Appending T00:00:00 forces the date string to parse in local time
  // instead of UTC, so the weekday matches the calendar date the user picked.
  function weekdayFromDateStr(dateStr){
    return WEEKDAYS[new Date(dateStr + 'T00:00:00').getDay()];
  }
  function mondayOfDateStr(dateStr){
    const d = new Date(dateStr + 'T00:00:00');
    const dowMonBased = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - dowMonBased);
    return d;
  }
  function nowTimeStr(){
    const d = new Date();
    return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
  }
  function fmt12h(hhmm){
    const [h, m] = hhmm.split(':').map(Number);
    const ampm = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2,'0')} ${ampm}`;
  }
  function msToDateStr(ms){ return dateToStr(new Date(ms)); }
  function msToHHMM(ms){
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
  }
  // Combines the calendar date of baseMs with a "HH:MM" time-of-day —
  // used to turn an edited end-time input back into a real timestamp.
  function combineDateWithTime(baseMs, hhmm){
    const base = new Date(baseMs);
    const [h, m] = hhmm.split(':').map(Number);
    return new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0, 0).getTime();
  }
  function fmtElapsed(ms){
    const totalSec = Math.max(0, Math.floor(ms/1000));
    const h = Math.floor(totalSec/3600);
    const m = Math.floor((totalSec%3600)/60);
    const s = totalSec%60;
    if(h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
    return `${m}:${String(s).padStart(2,'0')}`;
  }
  // Always H:MM:SS — the big timer readout (0:00:06, 1:23:45).
  function fmtHMS(ms){
    const totalSec = Math.max(0, Math.floor(ms/1000));
    const h = Math.floor(totalSec/3600);
    const m = Math.floor((totalSec%3600)/60);
    const s = totalSec%60;
    return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  }

  // ---------- home header + period boundaries ----------
  // Weekly = Monday-Sunday, monthly = calendar month, per the spec. Computed
  // fresh on each sign-in so a day/week/month rollover is picked up on
  // reload even if the tab was left open across the boundary.
  function computePeriodBounds(){
    const now = new Date();
    const dowMonBased = (now.getDay() + 6) % 7; // 0=Mon ... 6=Sun
    const monday = new Date(now); monday.setDate(now.getDate() - dowMonBased);
    const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6);
    return {
      today: dateToStr(now),
      weekStart: dateToStr(monday),
      weekEnd: dateToStr(sunday),
      daysLeftInWeek: 7 - dowMonBased,
    };
  }
  let periodBounds = computePeriodBounds();

  function renderHomeHeader(){
    const now = new Date();
    document.getElementById('homeDate').textContent =
      `${WEEKDAYS[now.getDay()]}, ${MONTHS_SHORT[now.getMonth()]} ${now.getDate()}`;
  }

  // periodBounds is a snapshot of "now" taken when listeners start (sign-in
  // or reload). Without this check, a tab left open across a day/week
  // boundary would keep showing the old week's numbers indefinitely —
  // Home and History are both computed from periodBounds, not from a
  // separate "finalize the week" write, so refreshing it is what makes a
  // rollover actually visible.
  let periodRolloverIntervalHandle = null;
  function checkForPeriodRollover(){
    if(!currentUid) return;
    const fresh = computePeriodBounds();
    if(fresh.today === periodBounds.today) return; // still the same day
    periodBounds = fresh;
    renderHomeHeader();
    renderHomeActivities(); renderHomeGoals();
    if(currentPage === 'history') renderHistoryPage();
  }
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) checkForPeriodRollover(); });

  // Time tracked on an activity this week (Monday–Sunday, local time).
  function loggedMinutesThisWeek(activityId){
    const b = periodBounds;
    return periodEntries
      .filter(e => e.activityId === activityId && e.date >= b.weekStart && e.date <= b.weekEnd)
      .reduce((sum, e) => sum + e.durationMinutes, 0);
  }

  // ---------- week schedule rules ----------
  // Retired from activities (they no longer have goals or schedules); kept
  // here because a goal can optionally use a rule, e.g. "only the first full
  // week of the month". Add new rule types as new `case`s in
  // weekMatchesScheduleRule.
  function firstFullWeekMondayOfMonth(year, monthIndex){
    const firstOfMonth = new Date(year, monthIndex, 1);
    const dowMonBased = (firstOfMonth.getDay() + 6) % 7; // 0=Mon ... 6=Sun
    const daysUntilMonday = dowMonBased === 0 ? 0 : 7 - dowMonBased;
    return new Date(year, monthIndex, 1 + daysUntilMonday);
  }

  function weekMatchesScheduleRule(rule, weekStartDate){
    if(!rule) return true;
    switch(rule.type){
      case 'firstFullWeekOfMonth': {
        const target = firstFullWeekMondayOfMonth(weekStartDate.getFullYear(), weekStartDate.getMonth());
        return dateToStr(weekStartDate) === dateToStr(target);
      }
      default:
        return true; // unrecognized rule types stay active rather than silently vanishing
    }
  }

  // ---------- shared activity state ----------
  let currentUid = null;
  let activities = [];        // kept in sync via onSnapshot
  let unsubscribeActivities = null;

  // User-controlled order (drag-reordered on the home screen), shared across
  // Home/Activities/History so position stays consistent everywhere.
  function sortedActivities(){
    return [...activities].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  }

  function activityName(activityId){
    const a = activities.find(x => x.id === activityId);
    return a ? a.name : '(deleted activity)';
  }

  function populateActivitySelect(sel){
    const prevValue = sel.value;
    sel.innerHTML = sortedActivities().map(a => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
    if(activities.some(a => a.id === prevValue)) sel.value = prevValue;
  }

  // ---------- PAGE: HOME ----------
  // Drag-to-reorder. One shared order for activities (every list that shows
  // them) and one for goals, stored as `sortOrder` on each doc, so reordering
  // anywhere reorders everywhere and syncs across devices. Drag is confined to
  // the handle so it doesn't fight Timer taps or page scrolling. Lists are
  // rebuilt on every render, so each render re-creates its Sortable; a render
  // that arrives mid-drag is held until the drop so it can't tear down the
  // element being dragged.
  const sortables = {};
  let dragActive = false;
  let renderAfterDrag = false;

  function renderAllOrdered(){
    renderHomeActivities(); renderHomeGoals(); renderActivitiesPage(); renderGoalsPage();
  }
  function deferIfDragging(){
    if(!dragActive) return false;
    renderAfterDrag = true;
    return true;
  }

  function initSortable(key, listEl, colFn, toFullOrder){
    if(sortables[key]){ sortables[key].destroy(); delete sortables[key]; }
    if(typeof Sortable === 'undefined' || !listEl || !listEl.children.length) return;
    sortables[key] = new Sortable(listEl, {
      handle: '.drag-handle',
      animation: 150,
      onStart: ()=>{ dragActive = true; },
      onEnd: async (evt)=>{
        dragActive = false;
        lastPlannerHtml = '';   // the DOM was moved by hand; redraw it
        if(!currentUid || evt.oldIndex === evt.newIndex){
          if(renderAfterDrag){ renderAfterDrag = false; renderAllOrdered(); }
          return;
        }
        const moved = [...listEl.children].map(el => el.dataset.id).filter(Boolean);
        const ids = toFullOrder ? toFullOrder(moved) : moved;
        const batch = db.batch();
        ids.forEach((id, idx) => {
          batch.update(colFn(currentUid).doc(id), { sortOrder: idx });
          if(colFn !== goalsCol) return;
          const g = goals.find(x => x.id === id);
          if(g && g.sortOrder !== idx) recordGoalVersion(batch, id, goalDef({ ...g, sortOrder: idx }), g);
        });
        try{ await batch.commit(); }
        catch(err){ console.error('save reorder failed', err); alert('Could not save the new order — see console.'); }
        if(renderAfterDrag){ renderAfterDrag = false; renderAllOrdered(); }
      },
    });
  }
  function destroyAllSortables(){
    Object.keys(sortables).forEach(k => { sortables[k].destroy(); delete sortables[k]; });
  }


  function renderHomeActivities(){
    if(deferIfDragging()) return;
    const list = document.getElementById('homeActivityList');
    list.innerHTML = '';
    // Every activity, every week: name, time tracked this week, Timer button.
    sortedActivities().forEach(a => {
      const logged = loggedMinutesThisWeek(a.id);
      const li = document.createElement('li');
      li.className = 'activity-item home-activity-item';
      li.dataset.id = a.id;
      li.innerHTML = `
        <div class="activity-item-top">
          <div>
            <div class="name">${escapeHtml(a.name)}</div>
            <div class="meta">${fmtDuration(logged)} this week</div>
          </div>
          <div class="home-row-right">
            <button class="btn-pill-icon timer-row-btn" data-id="${a.id}" type="button"${activeTimer ? ' disabled' : ''}>▶ Timer</button>
            <div class="drag-handle" title="Drag to reorder">⠿</div>
          </div>
        </div>
      `;
      list.appendChild(li);
    });
    initSortable('homeActivities', list, activitiesCol);
  }

  // A Timer tap on Home scrolls up to the new running clock, once it has
  // actually started (see setActiveTimer). Only the tap that started it does
  // this: not pause, resume, stop, a page load, or a timer started elsewhere.
  let scrollForStart = null;   // startTime of the timer just started here

  // How far down the iPhone's status bar reaches (0 elsewhere).
  function statusBarHeight(){
    const probe = document.createElement('div');
    probe.className = 'safe-top-probe';
    document.body.appendChild(probe);
    const height = probe.offsetHeight;
    probe.remove();
    return height;
  }
  function scrollTimerIntoView(){
    if(currentPage !== 'home') return;
    const card = timerBannerEl.getBoundingClientRect();
    if(card.top >= statusBarHeight() && card.bottom <= window.innerHeight) return;
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
  }

  async function onTimerButtonClick(e){
    const btn = e.target.closest('.timer-row-btn');
    if(!btn || btn.disabled || !currentUid || activeTimer) return;
    const timer = newTimerDoc(btn.dataset.id);
    scrollForStart = timer.startTime;
    try{
      await metaDoc(currentUid, 'activeTimer').set(timer);
    }catch(err){
      scrollForStart = null;
      console.error('start timer failed', err);
      alert('Could not start timer — see console.');
    }
  }
  document.getElementById('homeActivityList').addEventListener('click', onTimerButtonClick);
  document.getElementById('homeGoals').addEventListener('click', onTimerButtonClick);

  // ---------- PAGE: ACTIVITIES (management — shows every activity,
  // regardless of this week's scheduled visibility) ----------
  function renderActivitiesPage(){
    if(deferIfDragging()) return;
    const list = document.getElementById('activityList');
    list.innerHTML = '';
    sortedActivities().forEach(a => {
      const li = document.createElement('li');
      li.className = 'activity-item';
      li.dataset.id = a.id;
      li.innerHTML = `
        <div class="activity-item-top">
          <div>
            <div class="name">${escapeHtml(a.name)}</div>
          </div>
          <div class="item-right">
            <div class="item-actions">
              <button class="icon-btn edit-btn" data-id="${a.id}" title="Edit" type="button">✎</button>
              <button class="icon-btn danger delete-btn" data-id="${a.id}" title="Delete" type="button">✕</button>
            </div>
            <div class="drag-handle" title="Drag to reorder">⠿</div>
          </div>
        </div>
      `;
      list.appendChild(li);
    });
    initSortable('activitiesPage', list, activitiesCol);
  }

  document.getElementById('activityList').addEventListener('click', (e)=>{
    const editBtn = e.target.closest('.edit-btn');
    const delBtn = e.target.closest('.delete-btn');
    if(editBtn){
      const a = activities.find(x => x.id === editBtn.dataset.id);
      if(a) openActivityForm(a);
    } else if(delBtn){
      const a = activities.find(x => x.id === delBtn.dataset.id);
      if(a) deleteActivity(a);
    }
  });

  function startActivitiesListener(uid){
    if(unsubscribeActivities) unsubscribeActivities();
    unsubscribeActivities = activitiesCol(uid).orderBy('createdAt').onSnapshot(
      snap => {
        activities = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderHomeActivities(); renderHomeGoals();
        renderActivitiesPage();
        renderGoalsPage();
        populateActivitySelect(document.getElementById('logActivityId'));
        renderTimerBanner(); // activity names/goal may have changed
        if(currentPage === 'history') renderHistoryPage();
        backfillSortOrderIfNeeded(uid, activities).catch(err => console.error('sortOrder backfill failed', err));
      },
      err => {
        console.error('activities listener failed', err);
        showConnectionError('Firestore connection failed — see console.');
      }
    );
  }

  // ---------- activity add/edit form ----------
  const formEl = document.getElementById('activityForm');
  const formIdEl = document.getElementById('formActivityId');
  const formNameEl = document.getElementById('formName');
  const formErrorEl = document.getElementById('formError');

  function setFormError(msg){
    if(msg){ formErrorEl.textContent = msg; formErrorEl.hidden = false; }
    else { formErrorEl.hidden = true; formErrorEl.textContent = ''; }
  }

  function openActivityForm(activity){
    setFormError(null);
    if(activity){
      formIdEl.value = activity.id;
      formNameEl.value = activity.name;
    } else {
      formIdEl.value = '';
      formNameEl.value = '';
    }
    formEl.hidden = false;
    formNameEl.focus();
  }

  function closeActivityForm(){
    formEl.hidden = true;
    setFormError(null);
  }

  document.getElementById('addActivityBtn').addEventListener('click', ()=> openActivityForm(null));
  document.getElementById('formCancelBtn').addEventListener('click', closeActivityForm);

  formEl.addEventListener('submit', async (e)=>{
    e.preventDefault();
    if(!currentUid) return;
    const name = formNameEl.value.trim();
    if(!name){ setFormError('Name is required.'); return; }

    const id = formIdEl.value;
    const saveBtn = document.getElementById('formSaveBtn');
    saveBtn.disabled = true;
    try{
      if(id){
        // Only the name changes; any old goal/cadence fields on the doc are left alone.
        await activitiesCol(currentUid).doc(id).update({ name });
      } else {
        await activitiesCol(currentUid).add({
          name, active: true, sortOrder: Date.now(),
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
      }
      closeActivityForm();
    }catch(err){
      console.error('save activity failed', err);
      setFormError('Save failed — see console.');
    }finally{
      saveBtn.disabled = false;
    }
  });

  async function deleteActivity(activity){
    const ok = confirm(`Delete "${activity.name}"? This can't be undone.`);
    if(!ok) return;
    try{
      await activitiesCol(currentUid).doc(activity.id).delete();
    }catch(err){
      console.error('delete activity failed', err);
      alert('Delete failed — see console.');
    }
  }

  // ---------- GOALS ----------
  // users/{uid}/goals/{goalId}:
  //   { name, type: 'daily'|'weekly', targetMinutes, workingDays: [dayKey,...],
  //     activityIds: [...], sortOrder, createdAt }
  // Daily goal: targetMinutes is per working day; the weekly target is derived
  // (daily x number of working days) and never stored. Weekly goal:
  // targetMinutes is the weekly total and workingDays is unused. Results are
  // always computed from time entries, never stored, so past weeks recalc if
  // entries or goals change.
  function goalsCol(uid){ return db.collection('users').doc(uid).collection('goals'); }

  let goals = [];
  let unsubscribeGoals = null;
  let vacations = [];
  let unsubscribeVacations = null;

  function sortedGoals(){
    return [...goals].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  }

  const DAY_SHORT = { monday:'Mon', tuesday:'Tue', wednesday:'Wed', thursday:'Thu', friday:'Fri', saturday:'Sat', sunday:'Sun' };

  // A goal's assigned activities in the shared activity order.
  function goalActivities(goal){
    const ids = new Set(goal.activityIds || []);
    return sortedActivities().filter(a => ids.has(a.id));
  }

  function goalWorkingDays(goal){
    return DAY_KEYS.filter(d => (goal.workingDays || []).includes(d));
  }
  function goalWeeklyTargetMinutes(goal){
    return goal.type === 'daily' ? goal.targetMinutes * goalWorkingDays(goal).length : goal.targetMinutes;
  }

  // "Every day", "Mon–Fri", "Mon, Wed, Fri".
  function fmtWorkingDays(days){
    if(days.length === 7) return 'Every day';
    const idx = days.map(d => DAY_KEYS.indexOf(d));
    const consecutive = idx.length > 2 && idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
    if(consecutive) return `${DAY_SHORT[days[0]]}–${DAY_SHORT[days[days.length - 1]]}`;
    return days.map(d => DAY_SHORT[d]).join(', ');
  }

  function goalSummary(goal){
    if(goal.type === 'daily'){
      const days = goalWorkingDays(goal);
      return `${fmtDuration(goal.targetMinutes)}/day · ${fmtWorkingDays(days)} · ${fmtDuration(goalWeeklyTargetMinutes(goal))}/week`;
    }
    return `${fmtDuration(goal.targetMinutes)}/week`;
  }

  // ---------- goal history: how each goal was on each past day ----------
  // users/{uid}/goalHistory/{goalId}:
  //   { startDate, versions: { 'YYYY-MM-DD': def, ... } }
  // where def is { name, type, targetMinutes, workingDays, activityIds,
  // sortOrder } or { deleted: true }. A version is saved under the date of the
  // change, in the same batch as the change (add, edit, reorder, delete). A
  // past day uses the latest version dated on or before it, so nothing has to
  // run at midnight: it doesn't matter when the app is next opened. Past days
  // are never rewritten. Tracked time and vacations are still read live, so
  // corrections to them count.
  function goalHistoryCol(uid){ return db.collection('users').doc(uid).collection('goalHistory'); }

  let goalHistory = {};
  let unsubscribeGoalHistory = null;
  let goalsFromServer = false;
  let goalHistoryFromServer = false;

  function goalDef(g){
    return {
      name: g.name, type: g.type, targetMinutes: g.targetMinutes,
      workingDays: g.workingDays || [], activityIds: g.activityIds || [],
      sortOrder: g.sortOrder ?? 0,
    };
  }
  function sameDef(a, b){
    if(!a || !b) return false;
    if(a.deleted || b.deleted) return !!(a.deleted && b.deleted);
    const norm = d => stableJson({ ...d, workingDays: [...d.workingDays].sort(), activityIds: [...d.activityIds].sort() });
    return norm(a) === norm(b);
  }

  // The version in force on a date (the earliest one for dates before it).
  function versionOn(history, date){
    const dates = Object.keys(history.versions || {}).sort();
    if(!dates.length) return null;
    let pick = dates[0];
    for(const d of dates){ if(d <= date) pick = d; else break; }
    return history.versions[pick];
  }
  function latestVersion(history){ return versionOn(history, '9999-12-31'); }

  // A goal's definition on a day, or null if it had been deleted by then.
  // Today and later follow the goal as it is now; past days follow history.
  function goalDefOn(goalId, date){
    const history = goalHistory[goalId];
    if(date < periodBounds.today && history){
      const v = versionOn(history, date);
      return v && !v.deleted ? v : null;
    }
    const live = goals.find(g => g.id === goalId);
    return live ? goalDef(live) : null;
  }

  // The first day a goal counts, deleted or not.
  function goalStartOn(goalId){
    const live = goals.find(g => g.id === goalId);
    return live ? goalStartDate(live) : goalHistory[goalId]?.startDate || '';
  }

  // Deleted goals, as they last were (they still show in past weeks).
  function deletedGoals(){
    return Object.entries(goalHistory)
      .filter(([id, h]) => latestVersion(h)?.deleted && !goals.some(g => g.id === id))
      .map(([id, h]) => {
        const last = Object.keys(h.versions).sort().reverse().map(d => h.versions[d]).find(v => !v.deleted);
        return last ? { id, ...last, startDate: h.startDate, deleted: true } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }

  // Adds a goal change to `batch` under today's date. `previous` is the goal
  // as it was before the change (absent for a new goal).
  function recordGoalVersion(batch, goalId, version, previous){
    const today = todayDateStr();
    const data = { versions: { [today]: version }, startDate: today };
    if(previous){
      const start = goalStartDate(previous);
      data.startDate = start;
      // No history yet for this goal: keep how it was until today, too.
      if(goalHistoryFromServer && !goalHistory[goalId] && start < today) data.versions[start] = goalDef(previous);
    }
    batch.set(goalHistoryCol(currentUid).doc(goalId), data, { merge: true });
  }

  // Safety net: gives a goal that has no history its first version (from the
  // day it was created), and picks up a change made by a device still running
  // an older version of the app. A transaction reads both docs from the
  // server, so a half-loaded screen can never overwrite newer history.
  const historySyncing = new Set();
  function syncGoalHistory(){
    if(!currentUid || !goalsFromServer || !goalHistoryFromServer) return;
    const uid = currentUid;
    new Set([...goals.map(g => g.id), ...Object.keys(goalHistory)]).forEach(id => {
      const goal = goals.find(g => g.id === id);
      const latest = goalHistory[id] && latestVersion(goalHistory[id]);
      const inStep = goal ? sameDef(latest, goalDef(goal)) : !!(latest && latest.deleted);
      if(inStep || historySyncing.has(id)) return;
      historySyncing.add(id);
      db.runTransaction(async tx => {
        const goalRef = goalsCol(uid).doc(id), historyRef = goalHistoryCol(uid).doc(id);
        const [goalSnap, historySnap] = await Promise.all([tx.get(goalRef), tx.get(historyRef)]);
        const today = todayDateStr();
        const saved = historySnap.exists ? latestVersion(historySnap.data()) : null;
        if(goalSnap.exists){
          const def = goalDef(goalSnap.data());
          const start = goalStartDate(goalSnap.data());
          if(!historySnap.exists) tx.set(historyRef, { startDate: start, versions: { [start]: def } });
          else if(!sameDef(saved, def)) tx.update(historyRef, { [`versions.${today}`]: def });
        } else if(saved && !saved.deleted){
          tx.update(historyRef, { [`versions.${today}`]: { deleted: true } });
        }
      })
        .catch(err => console.error('goal history sync failed', err))
        .finally(() => historySyncing.delete(id));
    });
  }

  function startGoalHistoryListener(uid){
    if(unsubscribeGoalHistory) unsubscribeGoalHistory();
    unsubscribeGoalHistory = goalHistoryCol(uid).onSnapshot({ includeMetadataChanges: true },
      snap => {
        goalHistory = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
        if(!snap.metadata.fromCache) goalHistoryFromServer = true;
        syncGoalHistory();
        renderHomeGoals();
        if(currentPage === 'history') renderHistoryPage();
      },
      err => {
        console.error('goal history listener failed', err);
        showConnectionError('Firestore connection failed — see console.');
      }
    );
  }

  // Scores one goal for one Monday–Sunday week. weekMondayStr is the week's
  // Monday as YYYY-MM-DD. Each day's time comes from entries whose `date` is
  // that day (a timed entry is dated the day it started). The weekly total
  // counts every day Mon–Sun, working or not, vacation or not; daily hit/miss
  // is only judged on scored days (working days not on vacation). Extra time
  // on one day never carries over to another.
  //
  // Vacation (see `vacations`): a day is on vacation for this goal if a
  // vacation covering that date lists the goal.
  //  - daily goal: vacation working days aren't scored and drop out of the
  //    weekly target (daily target x scored days). No scored days left = the
  //    week is skipped.
  //  - weekly goal: skipped only when all 7 days are covered. Otherwise the
  //    target is unchanged, unless a covering vacation has scalePartialWeeks,
  //    in which case it shrinks by (days off / 7).
  //
  // Past days use the goal as it was that day (see goal history): a daily
  // goal's weekly target is the sum of each day's own target, and a weekly
  // goal's target is the one in force at the end of the week.
  //
  // Days before the goal existed are never judged and don't add to the target,
  // though time tracked on them still counts toward the weekly total. A daily
  // goal with no working days since it started is skipped (`noDays`), and
  // `none` means it didn't exist at all that week.
  function scoreGoalForWeek(goal, weekMondayStr, entries, vacs = vacations){
    const start = goalStartDate(goal);
    const monday = new Date(weekMondayStr + 'T00:00:00');
    const days = DAY_KEYS.map((dayKey, i) => {
      const d = new Date(monday); d.setDate(monday.getDate() + i);
      const date = dateToStr(d);
      const def = goalDefOn(goal.id, date);   // null once deleted
      const ids = new Set(def ? def.activityIds : []);
      const started = date >= start;
      const target = def && started ? def.targetMinutes : 0;
      const minutes = entries
        .filter(e => e.date === date && ids.has(e.activityId))
        .reduce((sum, e) => sum + e.durationMinutes, 0);
      const covering = vacs.filter(v => (v.goalIds || []).includes(goal.id) && date >= v.startDate && date <= v.endDate);
      const onVacation = covering.length > 0;
      const scaledOff = covering.some(v => v.scalePartialWeeks);
      const isWorking = started && !!def && def.type === 'daily' && def.workingDays.includes(dayKey);
      const scored = isWorking && !onVacation;
      return { dayKey, date, def, started, target, minutes, isWorking, onVacation, scaledOff, scored, hit: scored ? minutes >= target : null };
    });
    const lastDay = [...days].reverse().find(d => d.def);
    const { type, targetMinutes: fullTarget } = lastDay ? lastDay.def : goalDef(goal);
    const weeklyMinutes = days.reduce((sum, d) => sum + d.minutes, 0);
    const scoredDays = days.filter(d => d.scored);
    let weeklyTarget, skipped;
    if(type === 'daily'){
      weeklyTarget = scoredDays.reduce((sum, d) => sum + d.target, 0);
      skipped = scoredDays.length === 0;
    } else {
      skipped = days.every(d => d.onVacation);
      const scaledOffDays = days.filter(d => d.scaledOff).length;
      weeklyTarget = skipped ? 0 : Math.round(fullTarget * (7 - scaledOffDays) / 7);
    }
    return {
      type, fullTarget,
      days, weeklyMinutes, weeklyTarget, skipped,
      noDays: type === 'daily' && !days.some(d => d.isWorking),
      none: !days.some(d => d.def && d.started),
      weeklyHit: skipped ? null : weeklyMinutes >= weeklyTarget,
      workingDayCount: scoredDays.length,
      daysHit: scoredDays.filter(d => d.hit).length,
    };
  }

  // ---------- HOME: goals + this week's results ----------
  // Compact duration for the 7-day strip only ("4h 5m", "35m", "4h"); every
  // other place uses fmtDuration's "4 hr 5 min".
  function fmtDurationShort(totalMinutes){
    const mins = Math.max(0, Math.round(totalMinutes));
    if(mins === 0) return '–';
    const h = Math.floor(mins / 60), m = mins % 60;
    if(h === 0) return `${m}m`;
    return m === 0 ? `${h}h` : `${h}h ${m}m`;
  }

  // One progress row, kept to two thin lines so several goal cards fit on
  // screen: label + left/reached status + "done / target", then the bar.
  // Bar: sage while in progress, white once full, blue only at double the target.
  function goalProgressHtml(label, minutes, target){
    const reached = minutes >= target;
    const over = minutes - target;
    const status = !reached
      ? `${fmtDuration(target - minutes)} left`
      : (over > 0 ? `✓ ${fmtDuration(over)} over` : '✓ Goal reached');
    const pct = Math.min(100, (minutes / target) * 100);
    const cls = minutes >= target * 2 ? ' is-over' : (reached ? ' is-full' : '');
    return `
      <div class="goal-progress">
        <div class="goal-progress-line">
          <span class="goal-progress-label">${label}</span>
          <span class="goal-progress-status${reached ? ' is-reached' : ''}">${status}</span>
          <span class="goal-progress-amount">${fmtDuration(minutes)} / ${fmtDuration(target)}</span>
        </div>
        <div class="progress-track"><div class="progress-fill${cls}" style="width:${pct}%"></div></div>
      </div>`;
  }

  // "Wed–Fri, Sun" from a list of day keys (Mon-first order).
  function fmtDayRanges(keys){
    const idx = DAY_KEYS.map((d, i) => keys.includes(d) ? i : -1).filter(i => i >= 0);
    const runs = [];
    idx.forEach(i => {
      const last = runs[runs.length - 1];
      if(last && last[1] === i - 1) last[1] = i; else runs.push([i, i]);
    });
    return runs.map(([a, b]) => a === b ? DAY_SHORT[DAY_KEYS[a]] : `${DAY_SHORT[DAY_KEYS[a]]}–${DAY_SHORT[DAY_KEYS[b]]}`).join(', ');
  }

  // Small line under a goal's result when any day this week is on vacation.
  function vacationNoteHtml(g, r){
    const off = r.days.filter(d => d.onVacation && d.started).map(d => d.dayKey);
    if(!off.length) return '';
    let text = off.length === 7 ? 'Vacation all week' : `Vacation: ${fmtDayRanges(off)}`;
    if(r.type !== 'daily' && !r.skipped && r.weeklyTarget !== r.fullTarget){
      text += ` · target reduced to ${fmtDuration(r.weeklyTarget)}`;
    }
    return `<div class="goal-vacation-note">🌴 ${text}</div>`;
  }

  // Mon–Sun strip for one daily goal. A filled box is a working day, an empty
  // one is a day off (or before the goal existed); today has a green outline.
  // Past days show ✓ or ✗, vacation days say so.
  function goalStripHtml(r, today){
    const cells = r.days.map(d => {
      const isToday = d.date === today;
      const tracked = d.minutes ? fmtDurationShort(d.minutes) : '';
      let icon = '', time = tracked, cls, spoken = '';
      if(!d.isWorking){ cls = 'is-off'; spoken = 'off'; }
      else if(d.onVacation){ cls = 'is-vacation'; icon = 'Vacation'; time = fmtDurationShort(d.minutes); }
      else if(d.hit){ cls = 'is-hit'; icon = '✓'; }
      else if(d.date < today){ cls = 'is-miss'; icon = '✗'; time = fmtDurationShort(d.minutes); }
      else {
        cls = 'is-upcoming';
        spoken = isToday ? 'not met yet' : 'working day';
        if(isToday) time = tracked || '0m';
      }
      return `<div class="strip-cell ${cls}${isToday ? ' is-today' : ''}">
        <div class="strip-day">${DAY_SHORT[d.dayKey]}${isToday ? '<span class="sr-only">, today</span>' : ''}</div>
        <div class="strip-icon">${icon}${spoken ? `<span class="sr-only">${spoken}</span>` : ''}</div>
        <div class="strip-time">${time}</div>
      </div>`;
    }).join('');
    return `<div class="day-strip">${cells}</div>`;
  }

  function renderHomeGoals(){
    updateGoalsDoneLine();
    if(deferIfDragging()) return;
    const box = document.getElementById('homeGoals');
    if(!box) return;
    const list = sortedGoals();
    renderDayOffMenu();
    if(!list.length){
      box.innerHTML = '<div class="empty-note">No goals yet — add one on the Goals page.</div>';
      renderPlanner();
      return;
    }
    const today = periodBounds.today;
    const scored = list.map(g => ({ g, r: scoreGoalForWeek(g, periodBounds.weekStart, periodEntries) }));

    box.innerHTML = scored.map(({ g, r }) => {
      const textRow = (label, text) => `<div class="goal-progress"><div class="goal-progress-line"><span class="goal-progress-label">${label}</span><span class="goal-progress-amount">${text}</span></div></div>`;
      const weekRow = r.noDays ? textRow('This week', r.weeklyMinutes ? `${fmtDuration(r.weeklyMinutes)} tracked` : 'No working days')
        : r.skipped ? textRow('This week', 'Vacation')
        : goalProgressHtml('This week', r.weeklyMinutes, r.weeklyTarget);
      let progress;
      if(g.type === 'daily'){
        const t = r.days.find(d => d.date === today);
        if(!t || !t.isWorking) progress = textRow('Today', 'Not a working day');
        else if(t.onVacation) progress = textRow('Today', 'Vacation');
        else progress = goalProgressHtml('Today', t.minutes, g.targetMinutes);
        progress += weekRow + goalStripHtml(r, today);
      } else {
        progress = weekRow;
      }
      progress += vacationNoteHtml(g, r);

      const acts = goalActivities(g);
      const actsHtml = acts.length ? `<div class="goal-activity-list">${acts.map(a => `
          <div class="goal-activity-row">
            <span class="goal-activity-name">${escapeHtml(a.name)}</span>
            <button class="btn-pill-icon timer-row-btn" data-id="${a.id}" type="button"${activeTimer ? ' disabled' : ''}>▶ Timer</button>
          </div>`).join('')}</div>` : '';
      return `<div class="goal-card" data-id="${g.id}"><div class="goal-card-head"><div class="goal-card-name">${escapeHtml(g.name)}</div><div class="drag-handle" title="Drag to reorder">⠿</div></div>${progress}${actsHtml}</div>`;
    }).join('');
    initSortable('homeGoals', box, goalsCol);
    renderPlanner();
  }

  // ---------- HOME: today's goals done, under the date ----------
  // Counts daily goals that are on today (a working day, not on vacation). One
  // is done once saved time plus any running session reaches today's target.
  // The line and its green are worked out fresh each time, so a deleted entry
  // or a new goal changes them back.
  const homeDayEl = document.getElementById('homeDay');
  const homeDateEl = document.getElementById('homeDate');
  const homeDoneLineEl = document.getElementById('homeDoneLine');
  // Nothing shows until each of these has arrived from the server, so a
  // half-loaded screen can't look like a goal was just finished.
  const todayDataIn = { goals: false, entries: false, vacations: false, timer: false };
  let goalsDoneSeen = null;     // the count as it was last seen on Home
  let glowDue = false;          // waiting until the date is on screen
  let stoppedSession = null;    // a timer stopped here, not yet judged for a glow
  let glowOnHold = false;       // while catching up after being in the background
  let glowSessionStart = null;  // the timer that was running when it glowed
  let glowAnimation = null;

  function todayGoalTally(withRunning = true){
    let total = 0, done = 0;
    goals.forEach(g => {
      if(g.type !== 'daily') return;
      const t = scoreGoalForWeek(g, periodBounds.weekStart, periodEntries).days.find(d => d.date === periodBounds.today);
      if(!t || !t.scored) return;
      total++;
      // A session being stopped can show up as a saved entry a moment before
      // the timer clears; don't count it twice.
      const saved = activeTimer && periodEntries.some(e => e.sessionStart === activeTimer.startTime);
      const runningMs = withRunning && !saved ? runningMsForGoal(g, t.date) : 0;
      if(t.minutes * 60000 + runningMs >= g.targetMinutes * 60000) done++;
    });
    return { total, done, allDone: total > 0 && done === total };
  }

  // The whole background glows soft green: in over half a second, held for two,
  // out over two. It rises from whatever is showing now, so replaying one that
  // is still on screen never blinks.
  function playDayGlow(){
    const page = document.documentElement;
    const from = Number(getComputedStyle(page).getPropertyValue('--day-glow')) || 0;
    stopDayGlow();
    glowAnimation = page.animate([
      { '--day-glow': from, easing: 'ease-in-out' },
      { '--day-glow': 1, offset: 500 / 4500 },
      { '--day-glow': 1, offset: 2500 / 4500, easing: 'ease-in-out' },
      { '--day-glow': 0 }
    ], { duration: 4500 });
  }

  function stopDayGlow(){
    glowAnimation?.cancel();
    glowAnimation = null;
  }

  function updateGoalsDoneLine(){
    const ready = Object.values(todayDataIn).every(Boolean);
    const tally = ready ? todayGoalTally() : null;
    const show = !!tally && tally.total > 0;
    homeDoneLineEl.hidden = !show;
    homeDayEl.classList.toggle('is-done', show && tally.allDone);
    if(!ready) return;
    if(show) homeDoneLineEl.textContent = tally.allDone
      ? '✓ All done for today'
      : `${tally.done} of ${tally.total} goal${tally.total === 1 ? '' : 's'} done today`;

    // The glow waits until the date can be seen: not while the app is in the
    // background, on another page, or behind the "Stop timer?" pop-up.
    if(document.hidden || glowOnHold || currentPage !== 'home' || !document.getElementById('stopTimerModal').hidden) return;
    // After a stop, wait until the saved entry is in and the timer is gone,
    // so the judgement is on what was actually saved.
    const stopped = stoppedSession;
    if(stopped && msToDateStr(stopped.start) === periodBounds.today){
      if(activeTimer?.startTime === stopped.start || !periodEntries.some(e => e.sessionStart === stopped.start)) return;
      // Glow again if this session is what finished the goals, or if the glow
      // showed while it was running, and they're all still done.
      if((stopped.neededIt || glowSessionStart === stopped.start) && tally.allDone) glowDue = true;
    }
    stoppedSession = null;
    const seen = goalsDoneSeen;
    // Glow when a goal being finished completes the set (not when an
    // unfinished goal is merely removed, and not on opening the app).
    if(seen && seen.date === periodBounds.today && !seen.allDone && tally.allDone && tally.done > seen.done) glowDue = true;
    goalsDoneSeen = { date: periodBounds.today, done: tally.done, allDone: tally.allDone };
    if(!glowDue) return;
    glowDue = false;
    if(!tally.allDone) return;
    if(activeTimer) glowSessionStart = activeTimer.startTime;
    playDayGlow();
  }

  function noteSessionBeforeStop(){
    stoppedSession = { start: activeTimer.startTime, neededIt: !todayGoalTally(false).allDone };
  }

  homeDateEl.addEventListener('click', ()=>{
    if(!homeDoneLineEl.hidden && homeDayEl.classList.contains('is-done')) playDayGlow();
  });
  // Coming back to the app, check the timer with the server first: one stopped
  // on another device would otherwise look like hours of tracked time.
  document.addEventListener('visibilitychange', ()=>{
    if(document.hidden){ glowOnHold = true; return; }
    const resume = ()=>{ glowOnHold = false; updateGoalsDoneLine(); };
    setTimeout(resume, 4000);
    refreshTimerFromServer().finally(resume);
  });

  function renderGoalsPage(){
    if(deferIfDragging()) return;
    const list = document.getElementById('goalList');
    list.innerHTML = '';
    document.getElementById('goalsEmpty').hidden = goals.length > 0;
    sortedGoals().forEach(g => {
      const names = goalActivities(g).map(a => a.name);
      const li = document.createElement('li');
      li.className = 'activity-item';
      li.dataset.id = g.id;
      li.innerHTML = `
        <div class="activity-item-top">
          <div>
            <div class="name">${escapeHtml(g.name)}</div>
            <div class="goal-summary">${escapeHtml(goalSummary(g))}</div>
            <div class="goal-activities">${names.length ? escapeHtml(names.join(', ')) : 'No activities assigned'}</div>
          </div>
          <div class="item-right">
            <div class="item-actions">
              <button class="icon-btn edit-btn" data-id="${g.id}" title="Edit" type="button">✎</button>
              <button class="icon-btn danger delete-btn" data-id="${g.id}" title="Delete" type="button">✕</button>
            </div>
            <div class="drag-handle" title="Drag to reorder">⠿</div>
          </div>
        </div>
      `;
      list.appendChild(li);
    });
    initSortable('goalsPage', list, goalsCol);
  }

  function startGoalsListener(uid){
    if(unsubscribeGoals) unsubscribeGoals();
    unsubscribeGoals = goalsCol(uid).orderBy('createdAt').onSnapshot({ includeMetadataChanges: true },
      snap => {
        goals = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        if(!snap.metadata.fromCache) goalsFromServer = todayDataIn.goals = true;
        syncGoalHistory();
        renderGoalsPage();
        renderHomeGoals();
        renderVacationList();
        if(currentPage === 'history') renderHistoryPage();
      },
      err => {
        console.error('goals listener failed', err);
        showConnectionError('Firestore connection failed — see console.');
      }
    );
  }

  // ---------- goal add/edit form ----------
  const goalFormEl = document.getElementById('goalForm');
  const goalErrorEl = document.getElementById('goalFormError');
  let goalFormType = 'daily';

  function setGoalFormError(msg){
    if(msg){ goalErrorEl.textContent = msg; goalErrorEl.hidden = false; }
    else { goalErrorEl.hidden = true; goalErrorEl.textContent = ''; }
  }

  function goalFormTargetMinutes(){
    const h = parseInt(document.getElementById('goalHours').value, 10) || 0;
    const m = parseInt(document.getElementById('goalMinutes').value, 10) || 0;
    return h * 60 + m;
  }
  function goalFormSelectedDays(){
    return DAY_KEYS.filter(d => document.querySelector(`#goalDayChips input[value="${d}"]`).checked);
  }

  // The "4 hr × 6 days = 24 hr per week" line under the working days.
  function updateGoalWeekTotal(){
    const el = document.getElementById('goalWeekTotal');
    const mins = goalFormTargetMinutes();
    const n = goalFormSelectedDays().length;
    if(goalFormType !== 'daily' || mins <= 0 || n === 0){ el.textContent = ''; return; }
    el.textContent = `${fmtDuration(mins)} × ${n} ${n === 1 ? 'day' : 'days'} = ${fmtDuration(mins * n)} per week`;
  }

  function setGoalFormType(type){
    goalFormType = type;
    document.getElementById('goalTypeDailyBtn').classList.toggle('is-active', type === 'daily');
    document.getElementById('goalTypeWeeklyBtn').classList.toggle('is-active', type === 'weekly');
    document.getElementById('goalTargetLabel').textContent = type === 'daily' ? 'Daily target' : 'Weekly target';
    document.getElementById('goalDaysField').hidden = type !== 'daily';
    updateGoalWeekTotal();
  }

  function openGoalForm(goal){
    setGoalFormError(null);
    document.getElementById('goalFormId').value = goal ? goal.id : '';
    document.getElementById('goalName').value = goal ? goal.name : '';
    const mins = goal ? goal.targetMinutes : 0;
    document.getElementById('goalHours').value = mins ? Math.floor(mins / 60) : '';
    document.getElementById('goalMinutes').value = mins % 60 ? mins % 60 : '';
    // New daily goals start on Mon–Fri; change as needed.
    const days = goal ? goalWorkingDays(goal) : ['monday','tuesday','wednesday','thursday','friday'];
    document.getElementById('goalDayChips').innerHTML = DAY_KEYS.map(d => `
      <label class="day-chip"><input type="checkbox" value="${d}" ${days.includes(d) ? 'checked' : ''}><span>${DAY_SHORT[d]}</span></label>`).join('');
    const picked = new Set(goal ? goal.activityIds || [] : []);
    document.getElementById('goalActivityChecks').innerHTML = sortedActivities().map(a => `
      <label class="check-row"><input type="checkbox" value="${a.id}" ${picked.has(a.id) ? 'checked' : ''}><span>${escapeHtml(a.name)}</span></label>`).join('');
    setGoalFormType(goal ? goal.type : 'daily');
    goalFormEl.hidden = false;
    document.getElementById('goalName').focus();
  }

  function closeGoalForm(){
    goalFormEl.hidden = true;
    setGoalFormError(null);
  }

  document.getElementById('addGoalBtn').addEventListener('click', ()=> openGoalForm(null));
  document.getElementById('goalCancelBtn').addEventListener('click', closeGoalForm);
  document.getElementById('goalTypeDailyBtn').addEventListener('click', ()=> setGoalFormType('daily'));
  document.getElementById('goalTypeWeeklyBtn').addEventListener('click', ()=> setGoalFormType('weekly'));
  document.getElementById('goalHours').addEventListener('input', updateGoalWeekTotal);
  document.getElementById('goalMinutes').addEventListener('input', updateGoalWeekTotal);
  document.getElementById('goalDayChips').addEventListener('change', updateGoalWeekTotal);

  goalFormEl.addEventListener('submit', async (e)=>{
    e.preventDefault();
    if(!currentUid) return;
    const name = document.getElementById('goalName').value.trim();
    const targetMinutes = goalFormTargetMinutes();
    const workingDays = goalFormSelectedDays();
    const activityIds = [...document.querySelectorAll('#goalActivityChecks input:checked')].map(i => i.value);
    if(!name){ setGoalFormError('Name is required.'); return; }
    if(targetMinutes <= 0){ setGoalFormError('Enter a target greater than zero.'); return; }
    if(goalFormType === 'daily' && workingDays.length === 0){ setGoalFormError('Choose at least one working day.'); return; }
    if(activityIds.length === 0){ setGoalFormError('Choose at least one activity.'); return; }

    const fields = {
      name, type: goalFormType, targetMinutes, activityIds,
      workingDays: goalFormType === 'daily' ? workingDays : [],
    };
    const id = document.getElementById('goalFormId').value;
    const saveBtn = document.getElementById('goalSaveBtn');
    saveBtn.disabled = true;
    try{
      const batch = db.batch();
      const previous = id ? goals.find(g => g.id === id) : null;
      if(id){
        batch.update(goalsCol(currentUid).doc(id), fields);
        recordGoalVersion(batch, id, goalDef({ ...previous, ...fields }), previous);
      } else {
        const ref = goalsCol(currentUid).doc();
        const goal = { ...fields, sortOrder: Date.now(), startDate: todayDateStr() };
        batch.set(ref, { ...goal, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
        recordGoalVersion(batch, ref.id, goalDef(goal));
      }
      await batch.commit();
      closeGoalForm();
    }catch(err){
      console.error('save goal failed', err);
      setGoalFormError('Save failed — see console.');
    }finally{
      saveBtn.disabled = false;
    }
  });

  document.getElementById('goalList').addEventListener('click', (e)=>{
    const editBtn = e.target.closest('.edit-btn');
    const delBtn = e.target.closest('.delete-btn');
    const g = goals.find(x => x.id === (editBtn || delBtn || {dataset:{}}).dataset.id);
    if(!g) return;
    if(editBtn) openGoalForm(g);
    else deleteGoal(g);
  });

  // Deleting a goal removes only the goal; activities and logged time are untouched.
  async function deleteGoal(goal){
    const ok = confirm(`Delete the goal "${goal.name}"? Your activities and logged time are not affected, and past days keep showing it.`);
    if(!ok) return;
    try{
      const batch = db.batch();
      batch.delete(goalsCol(currentUid).doc(goal.id));
      recordGoalVersion(batch, goal.id, { deleted: true }, goal);
      await batch.commit();
    }catch(err){
      console.error('delete goal failed', err);
      alert('Delete failed — see console.');
    }
  }

  // ---------- VACATIONS ----------
  // users/{uid}/vacations/{id}:
  //   { startDate, endDate (YYYY-MM-DD, inclusive), goalIds: [...],
  //     scalePartialWeeks: bool, createdAt }
  // The goal list is explicit: a goal created later is NOT on an existing
  // vacation until you edit that vacation and tick it. scoreGoalForWeek reads
  // these; nothing about a vacation is ever written into entries or goals.
  function vacationsCol(uid){ return db.collection('users').doc(uid).collection('vacations'); }

  function fmtVacationDate(dateStr, withYear){
    const d = new Date(dateStr + 'T00:00:00');
    return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}${withYear ? `, ${d.getFullYear()}` : ''}`;
  }
  function fmtVacationRange(v){
    const thisYear = new Date().getFullYear();
    const sameYear = v.startDate.slice(0, 4) === v.endDate.slice(0, 4);
    const showYear = v.startDate.slice(0, 4) !== String(thisYear) || v.endDate.slice(0, 4) !== String(thisYear);
    if(v.startDate === v.endDate){
      const d = new Date(v.startDate + 'T00:00:00');
      return `${DAY_SHORT[DAY_KEYS[(d.getDay() + 6) % 7]]}, ${fmtVacationDate(v.startDate, showYear)}`;
    }
    return `${fmtVacationDate(v.startDate, showYear && !sameYear)} – ${fmtVacationDate(v.endDate, showYear)}`;
  }

  function renderVacationList(){
    const box = document.getElementById('vacationList');
    if(!box) return;
    const today = todayDateStr();
    const current = vacations.filter(v => v.endDate >= today).sort((a, b) => a.startDate.localeCompare(b.startDate));
    const past = vacations.filter(v => v.endDate < today).sort((a, b) => b.startDate.localeCompare(a.startDate));
    if(!vacations.length){
      box.innerHTML = '<div class="empty-note">No vacations yet.</div>';
      return;
    }
    const row = v => {
      const live = (v.goalIds || []).map(id => goals.find(g => g.id === id)).filter(Boolean);
      const allGoals = goals.length > 0 && live.length === goals.length;
      const names = !live.length ? 'No goals' : (allGoals ? 'All goals' : live.map(g => g.name).join(', '));
      return `
        <li class="activity-item">
          <div class="activity-item-top">
            <div>
              <div class="name">${escapeHtml(fmtVacationRange(v))}</div>
              <div class="goal-summary">${escapeHtml(names)}${v.scalePartialWeeks ? ' · reduces weekly goals' : ''}</div>
            </div>
            <div class="item-right"><div class="item-actions">
              <button class="icon-btn vac-edit-btn" data-id="${v.id}" title="Edit" type="button">✎</button>
              <button class="icon-btn danger vac-delete-btn" data-id="${v.id}" title="Delete" type="button">✕</button>
            </div></div>
          </div>
        </li>`;
    };
    box.innerHTML =
      (current.length ? `<div class="vac-group-label">Current &amp; upcoming</div><ul class="activity-list">${current.map(row).join('')}</ul>` : '') +
      (past.length ? `<div class="vac-group-label">Past</div><ul class="activity-list">${past.map(row).join('')}</ul>` : '');
  }

  function startVacationsListener(uid){
    if(unsubscribeVacations) unsubscribeVacations();
    unsubscribeVacations = vacationsCol(uid).onSnapshot({ includeMetadataChanges: true },
      snap => {
        if(!snap.metadata.fromCache) todayDataIn.vacations = true;
        vacations = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderVacationList();
        renderHomeGoals();
        if(activeTimer) tickTimerBanner();
        if(currentPage === 'history') renderHistoryPage();
      },
      err => {
        console.error('vacations listener failed', err);
        showConnectionError('Firestore connection failed — see console.');
      }
    );
  }

  // ---------- vacation add/edit form (Settings) ----------
  const vacationFormEl = document.getElementById('vacationForm');
  const vacationErrorEl = document.getElementById('vacationFormError');

  function setVacationError(msg){
    if(msg){ vacationErrorEl.textContent = msg; vacationErrorEl.hidden = false; }
    else { vacationErrorEl.hidden = true; vacationErrorEl.textContent = ''; }
  }

  function openVacationForm(v){
    setVacationError(null);
    const today = todayDateStr();
    document.getElementById('vacationFormId').value = v ? v.id : '';
    document.getElementById('vacationStart').value = v ? v.startDate : today;
    document.getElementById('vacationEnd').value = v ? v.endDate : today;
    const picked = new Set(v ? v.goalIds || [] : sortedGoals().map(g => g.id));   // new: all checked
    document.getElementById('vacationGoalChecks').innerHTML = sortedGoals().length
      ? sortedGoals().map(g => `<label class="check-row"><input type="checkbox" value="${g.id}" ${picked.has(g.id) ? 'checked' : ''}><span>${escapeHtml(g.name)}</span></label>`).join('')
      : '<div class="empty-note">Add a goal first.</div>';
    document.getElementById('vacationScale').checked = !!(v && v.scalePartialWeeks);
    vacationFormEl.hidden = false;
    vacationFormEl.scrollIntoView({ block: 'nearest' });
  }
  function closeVacationForm(){
    vacationFormEl.hidden = true;
    setVacationError(null);
  }

  document.getElementById('addVacationBtn').addEventListener('click', ()=> openVacationForm(null));
  document.getElementById('vacationCancelBtn').addEventListener('click', closeVacationForm);

  vacationFormEl.addEventListener('submit', async (e)=>{
    e.preventDefault();
    if(!currentUid) return;
    const startDate = document.getElementById('vacationStart').value;
    const endDate = document.getElementById('vacationEnd').value;
    const goalIds = [...document.querySelectorAll('#vacationGoalChecks input:checked')].map(i => i.value);
    if(!startDate || !endDate){ setVacationError('Choose a start and end date.'); return; }
    if(endDate < startDate){ setVacationError('The end date can’t be before the start date.'); return; }
    if(goalIds.length === 0){ setVacationError('Choose at least one goal.'); return; }
    const fields = { startDate, endDate, goalIds, scalePartialWeeks: document.getElementById('vacationScale').checked };
    const id = document.getElementById('vacationFormId').value;
    const saveBtn = document.getElementById('vacationSaveBtn');
    saveBtn.disabled = true;
    try{
      if(id) await vacationsCol(currentUid).doc(id).update(fields);
      else await vacationsCol(currentUid).add({ ...fields, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
      closeVacationForm();
    }catch(err){
      console.error('save vacation failed', err);
      setVacationError('Save failed — see console.');
    }finally{
      saveBtn.disabled = false;
    }
  });

  document.getElementById('vacationList').addEventListener('click', async (e)=>{
    const editBtn = e.target.closest('.vac-edit-btn');
    const delBtn = e.target.closest('.vac-delete-btn');
    const v = vacations.find(x => x.id === (editBtn || delBtn || { dataset: {} }).dataset.id);
    if(!v) return;
    if(editBtn){ openVacationForm(v); return; }
    if(!confirm(`Delete the vacation ${fmtVacationRange(v)}? Your goals recalculate without it.`)) return;
    try{ await vacationsCol(currentUid).doc(v.id).delete(); }
    catch(err){ console.error('delete vacation failed', err); alert('Delete failed — see console.'); }
  });

  // ---------- quick "Day off" on Home ----------
  let toastTimer = null;
  function showToast(message, actions){
    const el = document.getElementById('toast');
    el.innerHTML = `<span class="toast-msg"></span>`;
    el.querySelector('.toast-msg').textContent = message;
    actions.forEach(a => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = a.label;
      b.addEventListener('click', ()=>{ hideToast(); a.fn(); });
      el.appendChild(b);
    });
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 9000);
  }
  function hideToast(){
    clearTimeout(toastTimer);
    document.getElementById('toast').hidden = true;
  }

  function dayOffDate(offset){
    const d = new Date(); d.setDate(d.getDate() + offset);
    return dateToStr(d);
  }
  // True when every current goal is already on vacation that day.
  function dayFullyOff(date){
    return goals.length > 0 && goals.every(g =>
      vacations.some(v => (v.goalIds || []).includes(g.id) && date >= v.startDate && date <= v.endDate));
  }
  function renderDayOffMenu(){
    const toggle = document.getElementById('dayOffToggle');
    if(!toggle) return;
    toggle.hidden = goals.length === 0;
    if(goals.length === 0) document.getElementById('dayOffMenu').hidden = true;
    [['dayOffToday', 0, 'Today'], ['dayOffYesterday', -1, 'Yesterday']].forEach(([id, offset, label]) => {
      const b = document.getElementById(id);
      const off = dayFullyOff(dayOffDate(offset));
      b.disabled = off;
      b.textContent = off ? `${label} ✓` : label;
    });
  }

  async function markDayOff(offset, label){
    if(!currentUid || !goals.length) return;
    const fields = { startDate: dayOffDate(offset), endDate: dayOffDate(offset), goalIds: goals.map(g => g.id), scalePartialWeeks: false };
    const d = new Date(fields.startDate + 'T00:00:00');
    if(!confirm(`Mark ${label.toLowerCase()} (${WEEKDAYS[d.getDay()]}, ${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}) as a day off for all goals?`)) return;
    document.getElementById('dayOffMenu').hidden = true;
    try{
      const ref = await vacationsCol(currentUid).add({ ...fields, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
      showToast(`${label} marked as a day off for all goals.`, [
        { label: 'Choose goals', fn: ()=>{ navigateTo('settings'); openVacationForm({ id: ref.id, ...fields }); } },
      ]);
    }catch(err){
      console.error('day off failed', err);
      alert('Could not save the day off — see console.');
    }
  }

  document.getElementById('dayOffToggle').addEventListener('click', ()=>{
    const menu = document.getElementById('dayOffMenu');
    menu.hidden = !menu.hidden;
  });
  document.getElementById('dayOffToday').addEventListener('click', ()=> markDayOff(0, 'Today'));
  document.getElementById('dayOffYesterday').addEventListener('click', ()=> markDayOff(-1, 'Yesterday'));

  // ---------- PAGE: PLANNER ----------
  // This week, Monday to Sunday, filled in from the daily goals: each one
  // appears on its working days, starting the day it was created. Goals are
  // changed on the Goals page; here they can only be dragged into a new order
  // (today and later). Weekly-only goals don't appear.
  const DAY_KEYS = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
  const DAY_LABELS = { monday:'Monday', tuesday:'Tuesday', wednesday:'Wednesday', thursday:'Thursday', friday:'Friday', saturday:'Saturday', sunday:'Sunday' };

  // The first day a goal counts: the local date it was created on.
  function goalStartDate(goal){
    if(goal.startDate) return goal.startDate;
    if(goal.createdAt && typeof goal.createdAt.toDate === 'function') return dateToStr(goal.createdAt.toDate());
    return todayDateStr();   // just added, server time not back yet
  }

  // The running session's time for a goal on a date (a session counts toward
  // the day it started).
  function runningMsForGoal(goal, date){
    if(!activeTimer || msToDateStr(activeTimer.startTime) !== date) return 0;
    return (goal.activityIds || []).includes(activeTimer.activityId) ? timerActiveMs(activeTimer) : 0;
  }

  // One goal on one day. `def` is the goal as it was (or is) that day. A day
  // is only "not met" once it's over, and a vacation day never is.
  function plannerGoalHtml(id, def, date, today){
    // The week listener only holds the current week onward.
    const tracked = (date < periodBounds.weekStart ? allEntries : periodEntries)
      .filter(e => e.date === date && def.activityIds.includes(e.activityId))
      .reduce((sum, e) => sum + e.durationMinutes, 0);
    const onVacation = vacations.some(v => (v.goalIds || []).includes(id) && date >= v.startDate && date <= v.endDate);
    const ms = tracked * 60000 + runningMsForGoal(def, date);
    const minutes = Math.floor(ms / 60000);   // never shows the target before it's reached
    let state, value = `${fmtDuration(minutes)} / ${fmtDuration(def.targetMinutes)}`, mark = '', markLabel = '';
    if(onVacation){
      state = 'vacation';
      value = minutes ? `${fmtDuration(minutes)} · Vacation` : 'Vacation';
    } else if(ms >= def.targetMinutes * 60000){
      state = 'met'; mark = '✓'; markLabel = 'met';
    } else if(date < today){
      state = 'missed'; mark = '✗'; markLabel = 'not met';
    } else if(date > today){
      state = 'future';
      if(!minutes) value = fmtDuration(def.targetMinutes);
    } else {
      state = 'pending';
    }
    const canDrag = date >= today;
    return `<li class="wk-goal is-${state}${canDrag ? '' : ' no-handle'}" data-id="${id}">
      ${canDrag ? '<span class="drag-handle" title="Drag to reorder">⠿</span>' : ''}
      <span class="wk-goal-name">${escapeHtml(def.name)}</span>
      <span class="wk-goal-value">${mark ? `<span class="wk-mark" aria-hidden="true">${mark}</span><span class="sr-only">${markLabel}: </span>` : ''}${value}</span>
    </li>`;
  }

  // A day shows only some goals, so dragging there rearranges just those
  // within the full shared order and leaves every other goal where it was.
  function mergeGoalOrder(visibleIds){
    const moving = new Set(visibleIds);
    const queue = [...visibleIds];
    return sortedGoals().map(g => moving.has(g.id) ? queue.shift() : g.id);
  }

  // ---------- commitments ----------
  // users/{uid}/commitments/{id}: things that happen on a day, never timed.
  //   name, date        first (or only) day
  //   repeat            true = same weekday every week from `date`
  //   until             last day the weekly rule applies (null = no end)
  //   next              the doc that took over after a "this and all future"
  //                     change, so a later one reaches the whole chain
  //   skip, names,      "only this one" changes: removed, renamed, or moved
  //   moved             to another day
  //   done              which occurrences are checked
  //   orders            position within a day, from that day forward
  //   createdMs         default position (new ones go last)
  // The four per-occurrence maps are keyed by the day the weekly rule puts it
  // on ("slot"); `orders` by the day it's shown. Past days are never edited
  // (only checked), and "this and all future" ends the old doc and starts a
  // new one, so past weeks stay as they were.
  function commitmentsCol(uid){ return db.collection('users').doc(uid).collection('commitments'); }
  let commitments = [];
  let unsubscribeCommitments = null;

  function addDays(dateStr, n){
    const d = new Date(dateStr + 'T00:00:00'); d.setDate(d.getDate() + n);
    return dateToStr(d);
  }
  function ruleHits(c, date){
    if(!c.repeat) return date === c.date;
    return date >= c.date && (!c.until || date <= c.until) && weekdayFromDateStr(date) === weekdayFromDateStr(c.date);
  }
  function commitmentOrderOn(c, date){
    const keys = Object.keys(c.orders || {}).filter(k => k <= date).sort();
    return keys.length ? c.orders[keys[keys.length - 1]] : (c.createdMs || 0);
  }
  function commitmentsOn(date){
    const out = [];
    commitments.forEach(c => {
      const skip = c.skip || {}, moved = c.moved || {};
      const add = slot => out.push({
        id: c.id, slot, date,
        name: (c.names || {})[slot] || c.name,
        done: !!(c.done || {})[slot],
        // Still coming back after this one? A day that's over just keeps the
        // icon it had, whatever happened to the series since.
        repeats: !!c.repeat && (date < periodBounds.today || !c.until || addDays(slot, 7) <= c.until
          || laterSeries(c).some(n => !n.until || n.until >= n.date)),
        order: commitmentOrderOn(c, date),
        createdMs: c.createdMs || 0,
      });
      if(ruleHits(c, date) && !skip[date] && !moved[date]) add(date);
      Object.keys(moved).forEach(slot => { if(moved[slot] === date && !skip[slot]) add(slot); });
    });
    return out.sort((a, b) => a.order - b.order || a.createdMs - b.createdMs || a.id.localeCompare(b.id));
  }

  // Names used before, most recently added first (for quick picking).
  function savedCommitmentNames(){
    const seen = new Map();
    [...commitments].sort((a, b) => (b.createdMs || 0) - (a.createdMs || 0)).forEach(c => {
      [c.name, ...Object.values(c.names || {})].forEach(n => {
        const key = n.trim().toLowerCase();
        if(!seen.has(key)) seen.set(key, n);
      });
    });
    return [...seen.values()];
  }

  function newCommitment(name, date, repeat){
    return { name, date, repeat: !!repeat, until: null, next: null, skip: {}, names: {}, moved: {}, done: {}, orders: {}, createdMs: Date.now() };
  }

  // The doc with nothing from `slot` on. Days that are already over are never
  // touched, including occurrences moved onto them. `empty` means it no longer
  // puts anything on the calendar.
  function cutSeries(c, slot){
    const until = addDays(slot > periodBounds.today ? slot : periodBounds.today, -1);
    const moved = {};
    Object.entries(c.moved || {}).forEach(([k, v]) => { if(k < slot || v < periodBounds.today) moved[k] = v; });
    const keptUntil = c.until && c.until < until ? c.until : until;
    return { patch: { until: keptUntil, moved, next: null }, empty: keptUntil < c.date && !Object.keys(moved).length };
  }
  function laterSeries(c){
    const out = [], seen = new Set([c.id]);
    let next = c.next;
    while(next && !seen.has(next)){
      seen.add(next);
      const n = commitments.find(x => x.id === next);
      if(!n) break;
      out.push(n);
      next = n.next;
    }
    return out;
  }
  // Removes this occurrence and every later one (including the docs that
  // took over later). `replacement`, if given, takes their place.
  function changeAllFuture(batch, c, slot, replacement){
    const col = commitmentsCol(currentUid);
    laterSeries(c).forEach(n => {
      const cut = cutSeries(n, n.date);
      if(cut.empty) batch.delete(col.doc(n.id));
      else batch.update(col.doc(n.id), cut.patch);
    });
    const cut = cutSeries(c, slot);
    if(replacement){
      // Keep "only this one" removals, moves and ticks on later weeks, as
      // long as they're still on the same weekday.
      if(weekdayFromDateStr(replacement.date) === weekdayFromDateStr(slot)){
        // and its place in the day
        replacement.orders[replacement.date] = commitmentOrderOn(c, replacement.date);
        [c, ...laterSeries(c)].forEach(src => {
          ['skip', 'done', 'moved', 'orders'].forEach(map => {
            Object.entries(src[map] || {}).forEach(([k, v]) => {
              if(k >= replacement.date && !(map === 'moved' && v < periodBounds.today)) replacement[map][k] = v;
            });
          });
        });
      }
      replacement.createdMs = c.createdMs || replacement.createdMs;
    }
    if(cut.empty){
      // nothing earlier to keep: reuse the doc, so whatever points at it still does
      if(replacement) batch.set(col.doc(c.id), replacement);
      else batch.delete(col.doc(c.id));
    } else if(replacement){
      const ref = col.doc();
      batch.set(ref, replacement);
      batch.update(col.doc(c.id), { ...cut.patch, next: ref.id });
    } else {
      batch.update(col.doc(c.id), cut.patch);
    }
  }

  // "This and all future ones", chosen on the occurrence at `slot`. Usually
  // that's simply from `slot` on. But it may have been moved here from a day
  // that's already over; then it's this one plus the rule from today on.
  // `edit` is null to delete, or { name, date } (date = null if not moved).
  function changeThisAndFuture(batch, c, slot, shownDate, edit){
    let from = slot;
    while(from < periodBounds.today) from = addDays(from, 7);
    const ref = commitmentsCol(currentUid).doc(c.id);
    let replacement = null;
    if(edit){
      replacement = newCommitment(edit.name, edit.date || from, true);
      if(!edit.date && from === slot && shownDate !== slot) replacement.moved[slot] = shownDate;
    }
    if(from !== slot && edit && edit.date){
      const moved = { ...(c.moved || {}) }; delete moved[slot];
      c = { ...c, moved };
    }
    changeAllFuture(batch, c, from, replacement);
    if(from !== slot){
      if(!edit) batch.update(ref, { [`skip.${slot}`]: true });
      else if(!edit.date) batch.update(ref, { [`names.${slot}`]: edit.name });
    }
  }

  async function commitBatch(batch){
    try{ await batch.commit(); }
    catch(err){
      console.error('save commitment failed', err);
      alert('Could not save the commitment — see console.');
    }
  }

  // ----- add / edit dialog -----
  const commitModalEl = document.getElementById('commitModal');
  const commitFormEl = document.getElementById('commitForm');
  const commitNameEl = document.getElementById('commitName');
  const commitDateEl = document.getElementById('commitDate');
  const commitRepeatEl = document.getElementById('commitRepeat');
  const commitScopeEl = document.getElementById('commitScope');
  const commitErrorEl = document.getElementById('commitError');
  let commitEditing = null;   // { id, slot, date, name, repeats } when editing
  let commitAddDate = null;
  let commitPending = null;   // the change awaiting "only this / all future"

  function fmtDayLong(dateStr){
    const d = new Date(dateStr + 'T00:00:00');
    return `${WEEKDAYS[d.getDay()]}, ${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
  }
  function setCommitError(msg){
    commitErrorEl.textContent = msg || '';
    commitErrorEl.hidden = !msg;
  }
  function renderSavedNames(){
    const box = document.getElementById('commitSaved');
    const typed = commitNameEl.value.trim().toLowerCase();
    const names = commitEditing ? [] : savedCommitmentNames()
      .filter(n => n.toLowerCase().includes(typed) && n.toLowerCase() !== typed).slice(0, 12);
    box.innerHTML = names.map(n => `<button type="button" class="commit-chip">${escapeHtml(n)}</button>`).join('');
    box.hidden = !names.length;
  }
  function openCommitForm(date, occurrence){
    commitEditing = occurrence || null;
    commitAddDate = date;
    commitPending = null;
    document.getElementById('commitTitle').textContent = occurrence ? 'Edit commitment' : 'Add commitment';
    document.getElementById('commitSub').textContent = fmtDayLong(date);
    commitNameEl.value = occurrence ? occurrence.name : '';
    commitDateEl.value = date;
    commitDateEl.min = periodBounds.today;
    document.getElementById('commitDateField').hidden = !occurrence;
    document.getElementById('commitDelete').hidden = !occurrence;
    commitRepeatEl.checked = !!(occurrence && occurrence.repeats);
    commitFormEl.hidden = false;
    commitScopeEl.hidden = true;
    setCommitError('');
    renderSavedNames();
    commitModalEl.hidden = false;
    if(!occurrence) commitNameEl.focus();
  }
  function closeCommitForm(){
    commitModalEl.hidden = true;
    commitEditing = commitPending = commitAddDate = null;
  }
  function askCommitScope(text, apply){
    commitPending = apply;
    document.getElementById('commitScopeText').textContent = text;
    commitFormEl.hidden = true;
    commitScopeEl.hidden = false;
  }
  // The doc behind the occurrence being edited, re-read in case another
  // device changed it while the dialog was open.
  function editingDoc(){
    const c = commitments.find(x => x.id === commitEditing.id);
    if(!c){ closeCommitForm(); alert('That commitment was just deleted on another device.'); }
    return c;
  }

  function saveCommitment(){
    if(!currentUid) return;
    const name = commitNameEl.value.trim();
    const date = commitEditing ? commitDateEl.value : commitAddDate;
    const repeat = commitRepeatEl.checked;
    if(!name) return setCommitError('Enter a name.');
    if(!date || date < periodBounds.today) return setCommitError('Choose today or a later day.');
    const col = commitmentsCol(currentUid);
    const batch = db.batch();

    if(!commitEditing){
      batch.set(col.doc(), newCommitment(name, date, repeat));
      closeCommitForm();
      return commitBatch(batch);
    }

    const c = editingDoc();
    if(!c) return;
    const { slot } = commitEditing;
    const oldDate = commitEditing.date, moved = date !== oldDate, renamed = name !== commitEditing.name;
    const ref = col.doc(c.id);
    const done = !!(c.done || {})[slot];

    if(!c.repeat){
      const patch = { name, repeat };
      if(moved) Object.assign(patch, { date, done: done ? { [date]: true } : {}, orders: {} });
      batch.update(ref, patch);
    } else if(commitEditing.repeats){
      const onlyThis = b => {
        const patch = {};
        if(renamed) patch[`names.${slot}`] = name;
        if(moved) patch[`moved.${slot}`] = date === slot ? firebase.firestore.FieldValue.delete() : date;
        b.update(ref, patch);
      };
      if(!repeat){
        // Stop repeating: this one stays (with any edits), later ones go.
        const cut = cutSeries(c, addDays(slot, 1));
        laterSeries(c).forEach(n => {
          const later = cutSeries(n, n.date);
          if(later.empty) batch.delete(col.doc(n.id)); else batch.update(col.doc(n.id), later.patch);
        });
        if(date === slot) delete cut.patch.moved[slot]; else cut.patch.moved[slot] = date;
        const patch = { ...cut.patch };
        if(renamed) patch.names = { ...(c.names || {}), [slot]: name };
        batch.update(ref, patch);
      } else if(moved || renamed){
        return askCommitScope(`Apply this change to “${commitEditing.name}” on ${fmtDayLong(oldDate)}:`, all => {
          const b = db.batch();
          if(all){
            const current = commitments.find(x => x.id === c.id) || c;
            changeThisAndFuture(b, current, slot, oldDate, { name, date: moved ? date : null });
          } else onlyThis(b);
          return commitBatch(b);
        });
      } else return closeCommitForm();
    } else if(repeat){
      // the last one of a stopped series starts repeating again, as a new one
      batch.update(ref, { [`skip.${slot}`]: true });
      const next = newCommitment(name, date, true);
      if(done) next.done[date] = true;
      batch.set(col.doc(), next);
    } else {
      const patch = {};
      if(renamed) patch[`names.${slot}`] = name;
      if(moved) patch[`moved.${slot}`] = date === slot ? firebase.firestore.FieldValue.delete() : date;
      if(!Object.keys(patch).length) return closeCommitForm();
      batch.update(ref, patch);
    }
    closeCommitForm();
    return commitBatch(batch);
  }

  function deleteCommitment(){
    if(!currentUid || !commitEditing) return;
    const c = editingDoc();
    if(!c) return;
    const { slot, date, name, repeats } = commitEditing;
    const ref = commitmentsCol(currentUid).doc(c.id);
    if(repeats){
      return askCommitScope(`Delete “${name}” on ${fmtDayLong(date)}:`, all => {
        const b = db.batch();
        if(all) changeThisAndFuture(b, commitments.find(x => x.id === c.id) || c, slot, date, null);
        else b.update(ref, { [`skip.${slot}`]: true });
        return commitBatch(b);
      });
    }
    if(!confirm(`Delete “${name}” on ${fmtDayLong(date)}?`)) return;
    const batch = db.batch();
    if(c.repeat) batch.update(ref, { [`skip.${slot}`]: true });
    else batch.delete(ref);
    closeCommitForm();
    return commitBatch(batch);
  }

  commitFormEl.addEventListener('submit', e => { e.preventDefault(); saveCommitment(); });
  commitNameEl.addEventListener('input', renderSavedNames);
  document.getElementById('commitSaved').addEventListener('click', e => {
    const chip = e.target.closest('.commit-chip');
    if(!chip) return;
    commitNameEl.value = chip.textContent;
    renderSavedNames();
  });
  document.getElementById('commitDelete').addEventListener('click', deleteCommitment);
  [['commitScopeOne', false], ['commitScopeAll', true]].forEach(([id, all]) => {
    document.getElementById(id).addEventListener('click', ()=>{
      const apply = commitPending;
      closeCommitForm();
      if(apply && currentUid) apply(all);
    });
  });
  document.getElementById('commitScopeBack').addEventListener('click', ()=>{
    commitPending = null;
    commitScopeEl.hidden = true;
    commitFormEl.hidden = false;
  });
  // Same dismissals as the other pop-ups: X, tap outside, Escape.
  let commitPressOnBackdrop = false;
  commitModalEl.addEventListener('pointerdown', e => { commitPressOnBackdrop = (e.target === commitModalEl); });
  commitModalEl.addEventListener('click', e => {
    if(e.target === commitModalEl && commitPressOnBackdrop) closeCommitForm();
  });
  document.getElementById('commitClose').addEventListener('click', closeCommitForm);
  document.addEventListener('keydown', e => { if(e.key === 'Escape' && !commitModalEl.hidden) closeCommitForm(); });

  // ----- rows on the Planner -----
  const REPEAT_ICON = '<svg class="wk-repeat" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8V7a3 3 0 0 1 3-3h7M11 2l2 2-2 2M13 8v1a3 3 0 0 1-3 3H3M5 14l-2-2 2-2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  // Past days: the checkbox still works, nothing else does.
  function commitmentRowHtml(o, today){
    const editable = o.date >= today;
    const name = escapeHtml(o.name);
    const repeat = o.repeats ? `${REPEAT_ICON}<span class="sr-only">, repeats weekly</span>` : '';
    return `<li class="wk-commit${o.done ? ' is-done' : ''}" data-id="${o.id}" data-slot="${o.slot}">
      ${editable ? '<span class="drag-handle" title="Drag to reorder">⠿</span>' : ''}
      <input type="checkbox" class="wk-check" aria-label="Done: ${name}"${o.done ? ' checked' : ''}>
      ${editable
        ? `<button type="button" class="wk-commit-name">${name}${repeat}</button>`
        : `<span class="wk-commit-name">${name}${repeat}</span>`}
    </li>`;
  }

  function initCommitmentSortable(date, listEl){
    if(typeof Sortable === 'undefined' || !listEl.children.length) return;
    sortables[`planner:c:${date}`] = new Sortable(listEl, {
      handle: '.drag-handle',
      animation: 150,
      onStart: ()=>{ dragActive = true; },
      onEnd: evt => {
        dragActive = false;
        lastPlannerHtml = '';
        if(currentUid && evt.oldIndex !== evt.newIndex){
          const batch = db.batch();
          [...listEl.children].forEach((li, idx) => {
            batch.update(commitmentsCol(currentUid).doc(li.dataset.id), { [`orders.${date}`]: idx });
          });
          commitBatch(batch);
        }
        if(renderAfterDrag){ renderAfterDrag = false; renderAllOrdered(); }
        else renderPlanner();
      },
    });
  }

  const plannerWeekEl = document.getElementById('plannerWeek');
  plannerWeekEl.addEventListener('click', e => {
    const add = e.target.closest('.wk-add');
    if(add) return openCommitForm(add.dataset.date);
    const name = e.target.closest('button.wk-commit-name');
    if(!name) return;
    const li = name.closest('.wk-commit');
    const date = li.parentElement.dataset.date;
    const o = commitmentsOn(date).find(x => x.id === li.dataset.id && x.slot === li.dataset.slot);
    if(o) openCommitForm(date, o);
  });
  plannerWeekEl.addEventListener('change', async e => {
    const box = e.target.closest('.wk-check');
    if(!box || !currentUid) return;
    const li = box.closest('.wk-commit');
    lastPlannerHtml = '';
    try{
      await commitmentsCol(currentUid).doc(li.dataset.id).update({
        [`done.${li.dataset.slot}`]: box.checked ? true : firebase.firestore.FieldValue.delete(),
      });
    }catch(err){
      console.error('check commitment failed', err);
      alert('Could not save the checkbox — see console.');
      renderPlanner();
    }
  });

  function startCommitmentsListener(uid){
    if(unsubscribeCommitments) unsubscribeCommitments();
    unsubscribeCommitments = commitmentsCol(uid).onSnapshot(
      snap => {
        commitments = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderPlanner();
      },
      err => console.error('commitments listener failed', err)
    );
  }

  // ----- which week is showing -----
  // Past weeks are saved from the week this Planner was released; there's
  // nothing to page back to before it. Goals there come from goal history,
  // tracked time and vacations are read live, and only the commitment
  // checkboxes can be changed.
  const FIRST_PLANNER_WEEK = '2026-12-21';
  let plannerWeekStart = null;   // null = the current week
  function shownWeekStart(){
    if(!plannerWeekStart) return periodBounds.weekStart;
    return plannerWeekStart < FIRST_PLANNER_WEEK ? FIRST_PLANNER_WEEK : plannerWeekStart;
  }
  function showWeek(weekStart){
    plannerWeekStart = weekStart && weekStart !== periodBounds.weekStart ? weekStart : null;
    renderPlanner();
  }
  document.getElementById('wkPrev').addEventListener('click', ()=> showWeek(addDays(shownWeekStart(), -7)));
  document.getElementById('wkNext').addEventListener('click', ()=> showWeek(addDays(shownWeekStart(), 7)));
  document.getElementById('wkThis').addEventListener('click', ()=> showWeek(null));

  // Re-rendered every second while a timer runs, so the DOM is only touched
  // when something visible actually changed.
  let lastPlannerHtml = '';
  function renderPlanner(){
    if(deferIfDragging()) return;
    const weekEl = document.getElementById('plannerWeek');
    const weekStart = shownWeekStart();
    const isThisWeek = weekStart === periodBounds.weekStart;
    document.getElementById('plannerWeekRange').textContent = fmtWeekRange(weekStart);
    document.getElementById('wkPrev').disabled = weekStart <= FIRST_PLANNER_WEEK;
    document.getElementById('wkThis').hidden = isThisWeek;
    const today = periodBounds.today;
    const monday = new Date(weekStart + 'T00:00:00');
    // Every goal there is or was: a deleted one still shows on its past days.
    const ids = [...new Set([...goals.map(g => g.id), ...Object.keys(goalHistory)])];

    const html = DAY_KEYS.map((dayKey, i) => {
      const d = new Date(monday); d.setDate(monday.getDate() + i);
      const date = dateToStr(d);
      const rows = ids
        .map(id => {
          const def = goalDefOn(id, date);
          if(!def || def.type !== 'daily' || !def.workingDays.includes(dayKey)) return null;
          return date >= goalStartOn(id) ? { id, def } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.def.sortOrder - b.def.sortOrder)
        .map(x => plannerGoalHtml(x.id, x.def, date, today)).join('');
      return `<section class="wk-day${date === today ? ' is-today' : ''}">
        <h3 class="wk-day-head">${DAY_SHORT[dayKey]}, ${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}${date === today ? '<span class="wk-today-tag">Today</span>' : ''}</h3>
        <ul class="wk-goals" data-date="${date}">${rows}</ul>
        <ul class="wk-commits" data-date="${date}" aria-label="Commitments">${commitmentsOn(date).map(o => commitmentRowHtml(o, today)).join('')}</ul>
        ${date >= today ? `<button type="button" class="wk-add" data-date="${date}" aria-label="Add commitment on ${fmtDayLong(date)}">+ Add</button>` : ''}
      </section>`;
    }).join('');

    if(html === lastPlannerHtml) return;
    lastPlannerHtml = html;
    Object.keys(sortables).filter(k => k.startsWith('planner:')).forEach(k => { sortables[k].destroy(); delete sortables[k]; });
    weekEl.innerHTML = html;
    weekEl.querySelectorAll('.wk-goals').forEach(ul => {
      if(ul.dataset.date >= today) initSortable(`planner:${ul.dataset.date}`, ul, goalsCol, mergeGoalOrder);
    });
    // Separate lists, so commitments and goals can't be dragged into each other.
    weekEl.querySelectorAll('.wk-commits').forEach(ul => {
      if(ul.dataset.date >= today) initCommitmentSortable(ul.dataset.date, ul);
    });
  }

  // ---------- PAGE: LOG TIME ----------
  // Most-recently-created 15 entries, editable/deletable in place.
  let timeEntries = [];
  let unsubscribeTimeEntries = null;

  function renderTimeEntries(){
    const list = document.getElementById('timeEntryList');
    list.innerHTML = '';
    if(!timeEntries.length){
      list.innerHTML = '<div class="empty-note">No time logged yet.</div>';
      return;
    }
    timeEntries.forEach(e => {
      const li = document.createElement('li');
      li.className = 'time-entry-item';
      const range = e.startTime && e.endTime ? ` · ${fmt12h(e.startTime)}–${fmt12h(e.endTime)}` : '';
      li.innerHTML = `
        <div>
          <div class="name">${escapeHtml(activityName(e.activityId))}</div>
          <div class="meta">${e.date} · ${e.weekday}${range} · ${fmtDuration(e.durationMinutes)}</div>
        </div>
        <div class="item-right">
          <span class="source-tag">${e.source}</span>
          <div class="item-actions">
            <button class="icon-btn edit-entry-btn" data-id="${e.id}" title="Edit" type="button">✎</button>
            <button class="icon-btn danger delete-entry-btn" data-id="${e.id}" title="Delete" type="button">✕</button>
          </div>
        </div>
      `;
      list.appendChild(li);
    });
  }

  document.getElementById('timeEntryList').addEventListener('click', (e)=>{
    const editBtn = e.target.closest('.edit-entry-btn');
    const delBtn = e.target.closest('.delete-entry-btn');
    if(editBtn){
      const entry = timeEntries.find(x => x.id === editBtn.dataset.id);
      if(entry) openLogTimeFormForEdit(entry);
    } else if(delBtn){
      const entry = timeEntries.find(x => x.id === delBtn.dataset.id);
      if(entry) deleteTimeEntry(entry);
    }
  });

  async function deleteTimeEntry(entry){
    const ok = confirm(`Delete this ${activityName(entry.activityId)} entry? This can't be undone.`);
    if(!ok) return;
    try{
      await timeEntriesCol(currentUid).doc(entry.id).delete();
      if(logEntryIdEl.value === entry.id) resetLogTimeForm(); // was mid-edit on the now-deleted entry
    }catch(err){
      console.error('delete time entry failed', err);
      alert('Delete failed — see console.');
    }
  }

  function startTimeEntriesListener(uid){
    if(unsubscribeTimeEntries) unsubscribeTimeEntries();
    unsubscribeTimeEntries = timeEntriesCol(uid).orderBy('createdAt', 'desc').limit(15).onSnapshot(
      snap => {
        timeEntries = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderTimeEntries();
      },
      err => console.error('time entries listener failed', err)
    );
  }

  // ---------- period entries: powers the home-screen progress bars ----------
  // Separate from the "recent 15" feed above — this pulls every entry from
  // the earlier of this week's or this month's start, since a week can span
  // two calendar months (e.g. a Monday in late July for an early-August
  // "today"). That's enough range to compute daily/weekly/monthly totals.
  let periodEntries = [];
  let unsubscribePeriodEntries = null;

  function startPeriodEntriesListener(uid){
    if(unsubscribePeriodEntries) unsubscribePeriodEntries();
    periodBounds = computePeriodBounds();
    renderHomeHeader();
    unsubscribePeriodEntries = timeEntriesCol(uid).where('date', '>=', periodBounds.weekStart).onSnapshot({ includeMetadataChanges: true },
      snap => {
        if(!snap.metadata.fromCache) todayDataIn.entries = true;
        periodEntries = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderHomeActivities(); renderHomeGoals();
      },
      err => console.error('period entries listener failed', err)
    );
  }

  // ---------- all-time entries: powers the History page ----------
  let allEntries = [];
  let unsubscribeAllEntries = null;

  function startAllEntriesListener(uid){
    if(unsubscribeAllEntries) unsubscribeAllEntries();
    unsubscribeAllEntries = timeEntriesCol(uid).onSnapshot(
      snap => {
        allEntries = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        renderPlanner();   // past weeks
        if(currentPage === 'history') renderHistoryPage();
      },
      err => console.error('all-entries listener failed', err)
    );
  }

  // ---------- log time form ----------
  // Doubles as the edit form: logEntryIdEl set = editing that entry
  // in-place (update, preserving its original source); empty = logging a
  // new one (add, source: 'manual') — same pattern as the Activities form.
  const logFormEl = document.getElementById('logTimeForm');
  const logEntryIdEl = document.getElementById('logEntryId');
  const logActivityEl = document.getElementById('logActivityId');
  const logDurationEl = document.getElementById('logDuration');
  const logStartTimeEl = document.getElementById('logStartTime');
  const logEndTimeEl = document.getElementById('logEndTime');
  const logDateEl = document.getElementById('logDate');
  const logFormErrorEl = document.getElementById('logFormError');
  const durationFieldEl = document.getElementById('durationField');
  const startEndFieldsEl = document.getElementById('startEndFields');
  const modeDurationBtn = document.getElementById('modeDurationBtn');
  const modeStartEndBtn = document.getElementById('modeStartEndBtn');
  const logSaveBtnEl = document.getElementById('logSaveBtn');
  const logCancelEditBtnEl = document.getElementById('logCancelEditBtn');
  let logMode = 'duration'; // 'duration' | 'startEnd'

  function setLogFormError(msg){
    if(msg){ logFormErrorEl.textContent = msg; logFormErrorEl.hidden = false; }
    else { logFormErrorEl.hidden = true; logFormErrorEl.textContent = ''; }
  }

  function setLogMode(mode){
    logMode = mode;
    const isDuration = mode === 'duration';
    durationFieldEl.hidden = !isDuration;
    startEndFieldsEl.hidden = isDuration;
    modeDurationBtn.classList.toggle('is-active', isDuration);
    modeStartEndBtn.classList.toggle('is-active', !isDuration);
  }
  modeDurationBtn.addEventListener('click', ()=> setLogMode('duration'));
  modeStartEndBtn.addEventListener('click', ()=> setLogMode('startEnd'));

  // Resets the Log Time form to fresh "add a new entry" defaults — called
  // every time the page is navigated to, and after every successful save.
  function resetLogTimeForm(presetActivityId){
    logEntryIdEl.value = '';
    logSaveBtnEl.textContent = 'Save';
    logCancelEditBtnEl.hidden = true;
    setLogFormError(null);
    setLogMode('duration');
    logDurationEl.value = '';
    logStartTimeEl.value = nowTimeStr();
    logEndTimeEl.value = nowTimeStr();
    logDateEl.value = todayDateStr();
    if(presetActivityId && activities.some(a => a.id === presetActivityId)) logActivityEl.value = presetActivityId;
    else if(activities.length) logActivityEl.value = activities[0].id;
  }

  function openLogTimeFormForEdit(entry){
    logEntryIdEl.value = entry.id;
    logSaveBtnEl.textContent = 'Update';
    logCancelEditBtnEl.hidden = false;
    setLogFormError(null);
    logActivityEl.value = entry.activityId;
    logDateEl.value = entry.date;
    if(entry.startTime && entry.endTime){
      setLogMode('startEnd');
      logStartTimeEl.value = entry.startTime;
      logEndTimeEl.value = entry.endTime;
    } else {
      setLogMode('duration');
      logDurationEl.value = entry.durationMinutes;
    }
    logFormEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  logCancelEditBtnEl.addEventListener('click', ()=> resetLogTimeForm());

  logFormEl.addEventListener('submit', async (e)=>{
    e.preventDefault();
    if(!currentUid) return;
    if(!activities.length){ setLogFormError('Add an activity first.'); return; }

    const activityId = logActivityEl.value;
    const date = logDateEl.value;
    if(!date){ setLogFormError('Date is required.'); return; }

    let startTime = null, endTime = null, durationMinutes;
    if(logMode === 'duration'){
      durationMinutes = parseInt(logDurationEl.value, 10);
      if(!durationMinutes || durationMinutes <= 0){ setLogFormError('Enter a duration greater than 0.'); return; }
    } else {
      startTime = logStartTimeEl.value;
      endTime = logEndTimeEl.value;
      if(!startTime || !endTime){ setLogFormError('Enter both a start and end time.'); return; }
      const [sh, sm] = startTime.split(':').map(Number);
      const [eh, em] = endTime.split(':').map(Number);
      durationMinutes = (eh*60+em) - (sh*60+sm);
      if(durationMinutes <= 0){ setLogFormError('End time must be after start time.'); return; }
    }

    const editingId = logEntryIdEl.value;
    logSaveBtnEl.disabled = true;
    try{
      if(editingId){
        await timeEntriesCol(currentUid).doc(editingId).update({
          activityId, date, weekday: weekdayFromDateStr(date), startTime, endTime, durationMinutes,
        });
      } else {
        await timeEntriesCol(currentUid).add({
          activityId,
          date,
          weekday: weekdayFromDateStr(date),
          startTime, endTime,
          durationMinutes,
          source: 'manual',
          createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        });
      }
      resetLogTimeForm();
    }catch(err){
      console.error('save time entry failed', err);
      setLogFormError('Save failed — see console.');
    }finally{
      logSaveBtnEl.disabled = false;
    }
  });

  // ---------- PAGE: HISTORY ----------
  // Only past, completed weeks — "last week" is the most recent column — and
  // none before FIRST_PLANNER_WEEK (older entries stay stored, just unlisted).
  // High/low/avg are computed across every applicable week since the
  // activity was created, not just the columns currently in view.
  function weekTotalMinutes(activityId, weekMondayStr){
    const endDate = new Date(weekMondayStr + 'T00:00:00'); endDate.setDate(endDate.getDate() + 6);
    const end = dateToStr(endDate);
    return allEntries
      .filter(e => e.activityId === activityId && e.date >= weekMondayStr && e.date <= end)
      .reduce((sum, e) => sum + e.durationMinutes, 0);
  }

  function activityCreatedWeekMonday(activity){
    if(!activity.createdAt || typeof activity.createdAt.toDate !== 'function') return null;
    return dateToStr(mondayOfDateStr(dateToStr(activity.createdAt.toDate())));
  }

  // A week counts for an activity once the activity exists. (No per-activity
  // schedule rule anymore — every week since creation counts, zeros included.)
  function weekAppliesToActivity(weekMondayStr, createdWeekStr){
    return !(createdWeekStr && weekMondayStr < createdWeekStr);
  }

  // A goal's result for a completed week, or null if it wasn't there to be
  // scored: before it existed, after it was deleted, or (weekly goals) deleted
  // before the week ended.
  function historyGoalResult(goal, weekMondayStr, entries){
    const r = scoreGoalForWeek(goal, weekMondayStr, entries, vacations);
    if(r.none) return null;
    if(goal.deleted && r.type !== 'daily' && !r.days[6].def) return null;
    return r;
  }

  // Goal results per completed week, using the same Mon–Sun maths as Home
  // (scoreGoalForWeek) and the same saved goal versions as the Planner, so
  // the pages agree. Deleted goals keep their past weeks. The Overall column
  // covers every counted week since the goal was created; vacation weeks and
  // weeks with no working days are left out of it.
  function renderHistoryGoals(weekMondays){
    const block = document.getElementById('historyGoalsBlock');
    const titleEl = document.getElementById('historyActivitiesTitle');

    const weekEntries = {};
    weekMondays.forEach(w => {
      const end = new Date(w + 'T00:00:00'); end.setDate(end.getDate() + 6);
      const endStr = dateToStr(end);
      weekEntries[w] = allEntries.filter(e => e.date >= w && e.date <= endStr);
    });

    let html = '<thead><tr><th class="hist-activity-col">Goal</th><th>Overall</th>';
    weekMondays.forEach(w => {
      const m = new Date(w + 'T00:00:00');
      html += `<th>${MONTHS_SHORT[m.getMonth()]} ${m.getDate()}</th>`;
    });
    html += '</tr></thead><tbody>';

    const rows = [...sortedGoals(), ...deletedGoals()]
      .map(g => ({ g, results: weekMondays.map(w => historyGoalResult(g, w, weekEntries[w])) }))
      .filter(x => !x.g.deleted || x.results.some(Boolean));
    block.hidden = rows.length === 0;
    titleEl.hidden = rows.length === 0;   // the "Activities" label only when there are two tables
    if(!rows.length) return;

    rows.forEach(({ g, results }) => {
      const counted = results.filter(r => r && !r.skipped);
      const weeksMet = counted.filter(r => r.weeklyHit).length;
      const daysHit = counted.reduce((n, r) => n + r.daysHit, 0);
      const daysScored = counted.reduce((n, r) => n + r.workingDayCount, 0);

      html += `<tr><td class="hist-activity-col">${escapeHtml(g.name)}${g.deleted ? '<div class="hist-sub">deleted</div>' : ''}</td>`;
      if(!counted.length){
        html += '<td class="hist-na">–</td>';
      } else {
        html += `<td><div class="hist-main">${weeksMet} of ${counted.length} wks</div>${g.type === 'daily' ? `<div class="hist-sub">${daysHit} of ${daysScored} days</div>` : ''}</td>`;
      }
      results.forEach((r, i) => {
        const tap = `data-goal="${g.id}" data-week="${weekMondays[i]}"`;
        if(!r){ html += '<td class="hist-na">–</td>'; return; }
        if(r.noDays){
          html += `<td class="hist-na hist-tap" ${tap}><div>–</div>${r.weeklyMinutes ? `<div class="hist-sub">${fmtDuration(r.weeklyMinutes)}</div>` : ''}</td>`;
          return;
        }
        if(r.skipped){
          html += `<td class="hist-cell-vac hist-tap" ${tap}><div class="hist-main">Vacation</div><div class="hist-sub">${fmtDuration(r.weeklyMinutes)}</div></td>`;
          return;
        }
        const total = `${fmtDuration(r.weeklyMinutes)} / ${fmtDuration(r.weeklyTarget)}`;
        const offDays = r.days.filter(d => d.onVacation && (r.type !== 'daily' || d.isWorking)).length;
        const vac = offDays ? `<div class="hist-vac">🌴 ${offDays} off</div>` : '';
        let main, cls;
        if(r.type === 'daily'){
          main = `${r.daysHit} of ${r.workingDayCount} days`;
          cls = r.daysHit === r.workingDayCount ? 'good' : (r.daysHit === 0 ? 'bad' : 'mid');
        } else {
          main = r.weeklyHit ? '✓' : '✗';
          cls = r.weeklyHit ? 'good' : 'bad';
        }
        html += `<td class="hist-cell-${cls} hist-tap" ${tap}><div class="hist-main">${main}</div><div class="hist-sub">${total}</div>${vac}</td>`;
      });
      html += '</tr>';
    });
    html += '</tbody>';
    document.getElementById('historyGoalsTable').innerHTML = html;
  }

  function renderHistoryPage(){
    const tableEl = document.getElementById('historyTable');
    const emptyEl = document.getElementById('historyEmpty');

    const currentMonday = new Date(periodBounds.weekStart + 'T00:00:00');
    const lastWeekMonday = new Date(currentMonday); lastWeekMonday.setDate(currentMonday.getDate() - 7);
    const lastWeekStr = dateToStr(lastWeekMonday);

    const goalsBlockEl = document.getElementById('historyGoalsBlock');
    const activitiesTitleEl = document.getElementById('historyActivitiesTitle');

    if(!allEntries.length){
      goalsBlockEl.hidden = true; activitiesTitleEl.hidden = true;
      tableEl.innerHTML = '';
      emptyEl.hidden = false;
      emptyEl.textContent = 'No completed weeks yet.';
      return;
    }

    const earliestEntryDate = allEntries.reduce((min, e) => e.date < min ? e.date : min, allEntries[0].date);
    const entryMondayStr = dateToStr(mondayOfDateStr(earliestEntryDate));
    const earliestMondayStr = entryMondayStr < FIRST_PLANNER_WEEK ? FIRST_PLANNER_WEEK : entryMondayStr;

    if(earliestMondayStr > lastWeekStr){
      goalsBlockEl.hidden = true; activitiesTitleEl.hidden = true;
      tableEl.innerHTML = '';
      emptyEl.hidden = false;
      emptyEl.textContent = 'No completed weeks yet — check back after this week ends.';
      return;
    }
    emptyEl.hidden = true;

    const weekMondays = [];
    let cursor = new Date(lastWeekMonday);
    while(dateToStr(cursor) >= earliestMondayStr){
      weekMondays.push(dateToStr(cursor));
      cursor.setDate(cursor.getDate() - 7);
    }

    renderHistoryGoals(weekMondays);

    let html = '<thead><tr><th class="hist-activity-col">Activity</th><th>High</th><th>Low</th><th>Avg</th>';
    weekMondays.forEach(w => {
      const m = new Date(w + 'T00:00:00');
      html += `<th>${MONTHS_SHORT[m.getMonth()]} ${m.getDate()}</th>`;
    });
    html += '</tr></thead><tbody>';

    sortedActivities().forEach(a => {
      const createdWeekStr = activityCreatedWeekMonday(a);
      const applicableWeeks = weekMondays.filter(w => weekAppliesToActivity(w, createdWeekStr));
      const totals = applicableWeeks.map(w => weekTotalMinutes(a.id, w));
      const high = totals.length ? Math.max(...totals) : null;
      const low = totals.length ? Math.min(...totals) : null;
      const avg = totals.length ? Math.round(totals.reduce((s, x) => s + x, 0) / totals.length) : null;

      html += `<tr><td class="hist-activity-col">${escapeHtml(a.name)}</td>`;
      html += `<td>${high === null ? '–' : fmtDuration(high)}</td><td>${low === null ? '–' : fmtDuration(low)}</td><td>${avg === null ? '–' : fmtDuration(avg)}</td>`;
      weekMondays.forEach(w => {
        if(!weekAppliesToActivity(w, createdWeekStr)){ html += '<td class="hist-na">–</td>'; return; }
        html += `<td class="hist-tap" data-activity="${a.id}" data-week="${w}">${fmtDuration(weekTotalMinutes(a.id, w))}</td>`;
      });
      html += '</tr>';
    });
    html += '</tbody>';
    tableEl.innerHTML = html;
  }

  // ---------- History: tap a week cell for its Mon–Sun breakdown ----------
  const historyDetailEl = document.getElementById('historyDetailModal');

  function weekEntriesFor(weekMondayStr){
    const end = new Date(weekMondayStr + 'T00:00:00'); end.setDate(end.getDate() + 6);
    const endStr = dateToStr(end);
    return allEntries.filter(e => e.date >= weekMondayStr && e.date <= endStr);
  }
  function fmtWeekRange(weekMondayStr){
    const a = new Date(weekMondayStr + 'T00:00:00');
    const b = new Date(a); b.setDate(a.getDate() + 6);
    return `${MONTHS_SHORT[a.getMonth()]} ${a.getDate()} – ${MONTHS_SHORT[b.getMonth()]} ${b.getDate()}`;
  }
  function dayLabel(dateStr, dayKey){
    const d = new Date(dateStr + 'T00:00:00');
    return `${DAY_SHORT[dayKey]}, ${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
  }

  function showHistoryDetail(title, weekMondayStr, rows, footLines){
    document.getElementById('historyDetailTitle').textContent = title;
    document.getElementById('historyDetailSub').textContent = `Week of ${fmtWeekRange(weekMondayStr)}`;
    document.getElementById('historyDetailRows').innerHTML = rows.map(r => `
      <div class="detail-row${r.cls ? ' ' + r.cls : ''}">
        <span class="detail-day">${escapeHtml(r.label)}</span>
        <span class="detail-time">${escapeHtml(r.time)}</span>
        <span class="detail-status">${escapeHtml(r.status || '')}</span>
      </div>`).join('');
    document.getElementById('historyDetailFoot').innerHTML = footLines.map(l => `<div>${l}</div>`).join('');
    historyDetailEl.hidden = false;
  }
  function closeHistoryDetail(){ historyDetailEl.hidden = true; }

  function openGoalWeekDetail(goalId, weekMondayStr){
    const g = goals.find(x => x.id === goalId) || deletedGoals().find(x => x.id === goalId);
    if(!g) return;
    const r = scoreGoalForWeek(g, weekMondayStr, weekEntriesFor(weekMondayStr), vacations);
    const lastDef = [...r.days].reverse().find(d => d.def)?.def;
    const rows = r.days.map(d => {
      let status = '', cls = '';
      if(!d.started){ status = ''; }
      else if(!d.def){ status = 'Deleted'; cls = 'is-off'; }
      else if(r.type === 'daily'){
        if(!d.isWorking){ status = 'Day off'; cls = 'is-off'; }
        else if(d.onVacation){ status = 'Vacation'; cls = 'is-vacation'; }
        else if(d.hit){ status = '✓ Hit'; cls = 'is-hit'; }
        else { status = '✗ Missed'; cls = 'is-miss'; }
      } else if(d.onVacation){ status = 'Vacation'; cls = 'is-vacation'; }
      return { label: dayLabel(d.date, d.dayKey), time: d.minutes ? fmtDuration(d.minutes) : '–', status, cls };
    });
    const foot = [];
    if(r.skipped){
      foot.push(r.noDays ? `<strong>No working days</strong> — not scored` : `<strong>Vacation week</strong> — not scored`);
      foot.push(`${fmtDuration(r.weeklyMinutes)} tracked`);
    } else {
      foot.push(`<strong>Week total:</strong> ${fmtDuration(r.weeklyMinutes)} / ${fmtDuration(r.weeklyTarget)}${r.weeklyHit ? ' ✓' : ''}`);
      if(r.type === 'daily') foot.push(`${r.daysHit} of ${r.workingDayCount} days hit`);
      if(r.type !== 'daily' && r.weeklyTarget !== r.fullTarget) foot.push(`Target reduced from ${fmtDuration(r.fullTarget)} for days off`);
    }
    // Under the name it had that week, as on the Planner.
    showHistoryDetail(lastDef ? lastDef.name : g.name, weekMondayStr, rows, foot);
  }

  function openActivityWeekDetail(activityId, weekMondayStr){
    const monday = new Date(weekMondayStr + 'T00:00:00');
    const entries = weekEntriesFor(weekMondayStr).filter(e => e.activityId === activityId);
    const rows = DAY_KEYS.map((dayKey, i) => {
      const d = new Date(monday); d.setDate(monday.getDate() + i);
      const date = dateToStr(d);
      const mins = entries.filter(e => e.date === date).reduce((sum, e) => sum + e.durationMinutes, 0);
      return { label: dayLabel(date, dayKey), time: mins ? fmtDuration(mins) : '–' };
    });
    const total = entries.reduce((sum, e) => sum + e.durationMinutes, 0);
    showHistoryDetail(activityName(activityId), weekMondayStr, rows, [`<strong>Week total:</strong> ${fmtDuration(total)}`]);
  }

  function onHistoryCellTap(e){
    const td = e.target.closest('td[data-week]');
    if(!td) return;
    if(td.dataset.goal) openGoalWeekDetail(td.dataset.goal, td.dataset.week);
    else if(td.dataset.activity) openActivityWeekDetail(td.dataset.activity, td.dataset.week);
  }
  document.getElementById('historyGoalsTable').addEventListener('click', onHistoryCellTap);
  document.getElementById('historyTable').addEventListener('click', onHistoryCellTap);

  // Same dismissals as the Stop pop-up: X, tap outside, Escape.
  let historyPressOnBackdrop = false;
  historyDetailEl.addEventListener('pointerdown', e => { historyPressOnBackdrop = (e.target === historyDetailEl); });
  historyDetailEl.addEventListener('click', e => {
    if(e.target === historyDetailEl && historyPressOnBackdrop) closeHistoryDetail();
  });
  document.getElementById('historyDetailClose').addEventListener('click', closeHistoryDetail);
  document.addEventListener('keydown', e => { if(e.key === 'Escape' && !historyDetailEl.hidden) closeHistoryDetail(); });

  // ---------- timer: shared state across devices ----------
  // users/{uid}/meta/activeTimer is a single doc; its absence means no
  // timer is running. Every signed-in device subscribes to it, so starting
  // on the phone shows the banner on the laptop within a snapshot round trip.
  // Fields:
  //   activityId
  //   startTime      ms the session first started (used for the saved entry's
  //                  date and start time)
  //   status         'running' | 'paused'
  //   accumulatedMs  active time banked before the current run segment
  //   runStartedAt   ms of the last start/resume (null while paused)
  //   pausedAt       ms the current pause began (null while running)
  // Active time = accumulatedMs + (now - runStartedAt) while running, or just
  // accumulatedMs while paused, so paused time never counts and the math
  // stays correct across refreshes and devices. Docs written before pause
  // existed only have { activityId, startTime } and are read as running.
  let activeTimer = null;
  let unsubscribeTimer = null;
  let timerTickHandle = null;

  const timerBannerEl = document.getElementById('timerBanner');
  const timerActivityNameEl = document.getElementById('timerActivityName');
  const timerStartedLabelEl = document.getElementById('timerStartedLabel');
  const timerElapsedEl = document.getElementById('timerElapsed');
  const timerWarningEl = document.getElementById('timerWarning');
  const timerPausedLineEl = document.getElementById('timerPausedLine');
  const timerRunningActionsEl = document.getElementById('timerRunningActions');
  const timerPausedActionsEl = document.getElementById('timerPausedActions');

  function timerStatus(t){ return t.status === 'paused' ? 'paused' : 'running'; }
  function timerActiveMs(t, now = Date.now()){
    const banked = t.accumulatedMs ?? 0;
    if(timerStatus(t) === 'paused') return banked;
    return banked + Math.max(0, now - (t.runStartedAt ?? t.startTime));
  }
  // Total time spent paused so far this session (all pauses added up).
  function timerPausedMs(t, now = Date.now()){
    return Math.max(0, (now - t.startTime) - timerActiveMs(t, now));
  }
  function newTimerDoc(activityId){
    const now = Date.now();
    return { activityId, startTime: now, status: 'running', accumulatedMs: 0, runStartedAt: now, pausedAt: null };
  }

  // Read-modify-write in a transaction so two devices tapping at once can't
  // corrupt the banked time.
  // After the server confirms the change, apply it to this screen right away
  // instead of waiting for the live listener to echo it back — that echo can
  // lag on a flaky mobile connection, and a tap should respond immediately.
  async function pauseTimer(){
    const ref = metaDoc(currentUid, 'activeTimer');
    let applied = null;
    await db.runTransaction(async tx => {
      applied = null;
      const snap = await tx.get(ref);
      if(!snap.exists) return;
      const t = snap.data();
      if(timerStatus(t) === 'paused') return;
      const now = Date.now();
      const change = { status: 'paused', accumulatedMs: timerActiveMs(t, now), runStartedAt: null, pausedAt: now };
      tx.update(ref, change);
      applied = { ...t, ...change };
    });
    if(applied) setActiveTimer(applied);
  }
  async function resumeTimer(){
    const ref = metaDoc(currentUid, 'activeTimer');
    let applied = null;
    await db.runTransaction(async tx => {
      applied = null;
      const snap = await tx.get(ref);
      if(!snap.exists) return;
      const t = snap.data();
      if(timerStatus(t) !== 'paused') return;
      const change = { status: 'running', runStartedAt: Date.now(), pausedAt: null };
      tx.update(ref, change);
      applied = { ...t, ...change };
    });
    if(applied) setActiveTimer(applied);
  }

  document.getElementById('pauseTimerBtn').addEventListener('click', async ()=>{
    if(!currentUid || !activeTimer) return;
    try{ await pauseTimer(); }
    catch(err){ console.error('pause failed', err); alert('Could not pause — see console.'); }
  });
  document.getElementById('resumeTimerBtn').addEventListener('click', async ()=>{
    if(!currentUid || !activeTimer) return;
    // Short guard so a fast double-tap on Pause can't land on the Resume
    // button that replaces it in the same spot.
    if(activeTimer.pausedAt && Date.now() - activeTimer.pausedAt < 700) return;
    try{ await resumeTimer(); }
    catch(err){ console.error('resume failed', err); alert('Could not resume — see console.'); }
  });

  // One fixed limit for every activity: more than 4 hours of ACTIVE time
  // (paused time doesn't count) and we ask whether you forgot to stop it.
  const STALE_TIMER_MS = 4 * 60 * 60 * 1000;
  function isTimerStale(activeMs){
    return activeMs > STALE_TIMER_MS;
  }

  // ---------- goal countdowns under the running timer ----------
  // One entry per line to show for the running activity: a daily goal gives
  // "<name> today" and "<name> this week"; a weekly goal gives just "this
  // week". Remaining = target minus everything tracked toward the goal (saved
  // entries plus the running session). The session counts toward the day it
  // started; if that day isn't in the current week it doesn't count to it.
  function goalCountdownLines(activityId, activeMs){
    const sessionDate = msToDateStr(activeTimer.startTime);
    const today = periodBounds.today;
    const lines = [];
    sortedGoals().filter(g => (g.activityIds || []).includes(activityId)).forEach(g => {
      const r = scoreGoalForWeek(g, periodBounds.weekStart, periodEntries);
      const sessionInWeek = sessionDate >= periodBounds.weekStart && sessionDate <= periodBounds.weekEnd;
      const weekMs = r.weeklyMinutes * 60000 + (sessionInWeek ? activeMs : 0);
      if(g.type === 'daily'){
        const t = r.days.find(d => d.date === today);
        if(!t || !t.isWorking){
          lines.push({ label: `${g.name} today`, text: 'Day off', kind: 'off' });
        } else if(t.onVacation){
          lines.push({ label: `${g.name} today`, text: 'Vacation', kind: 'off' });
        } else {
          const dayMs = t.minutes * 60000 + (sessionDate === today ? activeMs : 0);
          lines.push({ label: `${g.name} today`, ...countdownValue(g.targetMinutes * 60000 - dayMs) });
        }
      }
      lines.push(r.skipped
        ? { label: `${g.name} this week`, text: r.noDays ? 'No working days' : 'Vacation', kind: 'off' }
        : { label: `${g.name} this week`, ...countdownValue(r.weeklyTarget * 60000 - weekMs) });
    });
    return lines;
  }

  // "3:42:10 left", or "Goal reached" plus "+0:12:00 over" once past the
  // target — never a negative number.
  function countdownValue(remainingMs){
    if(remainingMs > 0) return { text: `${fmtHMS(remainingMs)} left`, kind: 'left' };
    const over = -remainingMs;
    return { text: over >= 1000 ? `Goal reached · +${fmtHMS(over)} over` : 'Goal reached', kind: 'reached' };
  }

  function renderTimerGoalLines(activeMs){
    const el = document.getElementById('timerGoals');
    const lines = goalCountdownLines(activeTimer.activityId, activeMs);
    el.hidden = lines.length === 0;
    el.innerHTML = lines.map(l =>
      `<div class="timer-goal-line is-${l.kind}"><span class="timer-goal-label">${escapeHtml(l.label)}:</span> <span class="timer-goal-value">${l.text}</span></div>`
    ).join('');
  }

  function tickTimerBanner(){
    if(!activeTimer) return;
    const now = Date.now();
    const paused = timerStatus(activeTimer) === 'paused';
    const activeMs = timerActiveMs(activeTimer, now);

    timerElapsedEl.textContent = fmtHMS(activeMs);
    renderTimerGoalLines(activeMs);
    updateGoalsDoneLine();
    if(currentPage === 'planner') renderPlanner();
    if(paused){
      timerPausedLineEl.textContent = `Paused for ${fmtElapsed(now - (activeTimer.pausedAt ?? now))}`;
    }

    const stale = !paused && isTimerStale(activeMs);
    timerWarningEl.hidden = !stale;
    timerBannerEl.classList.toggle('is-stale', stale);
  }

  function renderTimerBanner(){
    if(activeTimer){
      const paused = timerStatus(activeTimer) === 'paused';
      timerBannerEl.hidden = false;
      timerBannerEl.classList.toggle('is-paused', paused);
      timerRunningActionsEl.hidden = paused;   // while paused, Resume is the ONLY button
      timerPausedActionsEl.hidden = !paused;
      timerPausedLineEl.hidden = !paused;
      timerActivityNameEl.textContent = activityName(activeTimer.activityId);
      timerStartedLabelEl.textContent = ` · started ${fmt12h(msToHHMM(activeTimer.startTime))}`;
      tickTimerBanner();
      if(!timerTickHandle) timerTickHandle = setInterval(tickTimerBanner, 1000);
      if(!timerPollHandle) timerPollHandle = setInterval(()=>{ if(!document.hidden) refreshTimerFromServer(); }, 10000);
    } else {
      if(timerPollHandle){ clearInterval(timerPollHandle); timerPollHandle = null; }
      timerBannerEl.hidden = true;
      timerBannerEl.classList.remove('is-paused');
      closeStopModal(); // timer ended elsewhere — don't leave its pop-up stranded
      if(timerTickHandle){ clearInterval(timerTickHandle); timerTickHandle = null; }
    }
  }

  // Key-order-insensitive compare, so the same state arriving from the server
  // (keys in a different order) isn't mistaken for a change.
  function stableJson(o){
    return JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v))
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
  }
  function setActiveTimer(next){
    if(stableJson(next) === stableJson(activeTimer)) return; // nothing changed
    activeTimer = next;
    renderTimerBanner();
    renderHomeActivities(); renderHomeGoals(); // per-row Timer buttons enable/disable with activeTimer
    if(next && next.startTime === scrollForStart){
      scrollForStart = null;
      requestAnimationFrame(scrollTimerIntoView);   // after the page has its new layout
    }
  }
  function applyTimerSnapshot(snap){
    if(!snap.metadata.fromCache) todayDataIn.timer = true;
    setActiveTimer(snap.exists ? snap.data() : null);
    updateGoalsDoneLine();
  }

  function startTimerListener(uid){
    if(unsubscribeTimer) unsubscribeTimer();
    unsubscribeTimer = metaDoc(uid, 'activeTimer').onSnapshot({ includeMetadataChanges: true },
      snap => applyTimerSnapshot(snap),
      err => console.error('timer listener failed', err)
    );
  }

  // Safety net for flaky live connections. iPhones suspend a web app's
  // connection when it's backgrounded or the screen locks, and the live
  // listener above can then sit on stale state (e.g. a paused screen after
  // the timer was resumed on another device). So also ask the server
  // directly: when the app comes back to the foreground, when the network
  // returns, and every 10s while a timer is active and the app is visible.
  async function refreshTimerFromServer(){
    if(!currentUid) return;
    try{
      applyTimerSnapshot(await metaDoc(currentUid, 'activeTimer').get({ source: 'server' }));
    }catch(e){ /* offline — the live listener will catch up when it reconnects */ }
  }
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) refreshTimerFromServer(); });
  window.addEventListener('pageshow', refreshTimerFromServer);
  window.addEventListener('online', refreshTimerFromServer);
  window.addEventListener('focus', refreshTimerFromServer);
  let timerPollHandle = null;

  // ---------- stop-timer confirmation modal ----------
  const stopModalEl = document.getElementById('stopTimerModal');
  const stopModalSummaryEl = document.getElementById('stopModalSummary');
  const stopModalWarningEl = document.getElementById('stopModalWarning');
  const stopChoiceButtonsEl = document.getElementById('stopChoiceButtons');
  const stopEditEndPanelEl = document.getElementById('stopEditEndPanel');
  const stopEditEndTimeEl = document.getElementById('stopEditEndTime');
  const stopEditEndErrorEl = document.getElementById('stopEditEndError');

  function setStopEditEndError(msg){
    if(msg){ stopEditEndErrorEl.textContent = msg; stopEditEndErrorEl.hidden = false; }
    else { stopEditEndErrorEl.hidden = true; stopEditEndErrorEl.textContent = ''; }
  }

  function showStopChoice(){
    stopChoiceButtonsEl.hidden = false;
    stopEditEndPanelEl.hidden = true;
    setStopEditEndError(null);
  }

  function openStopModal(){
    if(!activeTimer) return;
    const activeMs = timerActiveMs(activeTimer);
    stopModalSummaryEl.textContent =
      `${activityName(activeTimer.activityId)} — started ${fmt12h(msToHHMM(activeTimer.startTime))}, ${fmtElapsed(activeMs)} active.`;
    stopModalWarningEl.hidden = !isTimerStale(activeMs);
    stopEditEndTimeEl.value = nowTimeStr();
    showStopChoice();
    stopModalEl.hidden = false;
  }
  function closeStopModal(){
    if(stopModalEl.hidden) return;
    stopModalEl.hidden = true;
    updateGoalsDoneLine();
  }

  // Dismissing (X, tapping outside, Escape) only hides the pop-up — it never
  // touches the timer, so a running or paused timer carries on with no time
  // lost. "Outside" only counts if the press both started and ended on the
  // dark backdrop, so dragging a text selection out of the card can't close it.
  document.getElementById('stopCloseBtn').addEventListener('click', closeStopModal);
  let stopPressStartedOnBackdrop = false;
  stopModalEl.addEventListener('pointerdown', e => { stopPressStartedOnBackdrop = (e.target === stopModalEl); });
  stopModalEl.addEventListener('click', e => {
    if(e.target === stopModalEl && stopPressStartedOnBackdrop) closeStopModal();
    stopPressStartedOnBackdrop = false;
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && !stopModalEl.hidden) closeStopModal();
  });

  document.getElementById('stopTimerBtn').addEventListener('click', openStopModal);

  // durationMs is active time only — paused time is never part of it.
  async function finalizeTimerEntry(endMs, durationMs){
    const { activityId, startTime } = activeTimer;
    await timeEntriesCol(currentUid).add({
      activityId,
      date: msToDateStr(startTime),
      weekday: weekdayFromDateStr(msToDateStr(startTime)),
      startTime: msToHHMM(startTime),
      endTime: msToHHMM(endMs),
      durationMinutes: Math.round(durationMs / 60000),
      source: 'timer',
      sessionStart: startTime,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
    await metaDoc(currentUid, 'activeTimer').delete();
  }

  document.getElementById('stopKeepBtn').addEventListener('click', async ()=>{
    if(!activeTimer) return;
    try{
      const now = Date.now();
      noteSessionBeforeStop();
      await finalizeTimerEntry(now, timerActiveMs(activeTimer, now));
      closeStopModal();
      updateGoalsDoneLine();
    }catch(err){
      stoppedSession = null;
      console.error('stop (keep as-is) failed', err);
      alert('Could not save — see console.');
    }
  });

  document.getElementById('stopEditEndBtn').addEventListener('click', ()=>{
    stopChoiceButtonsEl.hidden = true;
    stopEditEndPanelEl.hidden = false;
  });
  document.getElementById('stopEditEndBackBtn').addEventListener('click', showStopChoice);

  document.getElementById('stopEditEndSaveBtn').addEventListener('click', async ()=>{
    if(!activeTimer) return;
    const hhmm = stopEditEndTimeEl.value;
    if(!hhmm){ setStopEditEndError('Enter an end time.'); return; }
    let endMs = combineDateWithTime(activeTimer.startTime, hhmm);
    if(endMs <= activeTimer.startTime) endMs += 24*60*60*1000; // crossed midnight
    if(endMs <= activeTimer.startTime){ setStopEditEndError('End time must be after the start time.'); return; }
    // The edited span minus any time spent paused (pauses are never counted).
    const durationMs = (endMs - activeTimer.startTime) - timerPausedMs(activeTimer);
    if(durationMs <= 0){ setStopEditEndError('That end time leaves no tracked time once pauses are removed.'); return; }
    try{
      noteSessionBeforeStop();
      await finalizeTimerEntry(endMs, durationMs);
      closeStopModal();
      updateGoalsDoneLine();
    }catch(err){
      stoppedSession = null;
      console.error('stop (edit end) failed', err);
      setStopEditEndError('Save failed — see console.');
    }
  });

  document.getElementById('stopDiscardBtn').addEventListener('click', async ()=>{
    if(!activeTimer) return;
    const activityId = activeTimer.activityId;
    try{
      await metaDoc(currentUid, 'activeTimer').delete();
      closeStopModal();
      pendingLogTimePreset = activityId;
      navigateTo('logtime');
    }catch(err){
      console.error('discard timer failed', err);
      alert('Could not discard — see console.');
    }
  });

  // Shows which build this device is actually running (read from the ?v=N on
  // the script tag), so a stale cached copy on a phone is easy to spot.
  const RUNNING_VERSION = (()=>{
    const s = [...document.scripts].find(x => x.src.includes('app.js'));
    return Number(s && new URL(s.src).searchParams.get('v')) || 0;
  })();
  document.getElementById('appVersion').textContent = RUNNING_VERSION ? `Version ${RUNNING_VERSION}` : '';

  // ---------- self-update ----------
  // A home-screen app that stays suspended in the background keeps running
  // whatever code it loaded days ago, and the host lets pages be cached for
  // 10 minutes besides. So when the app comes back to the foreground (and
  // every few minutes while it's visible) it asks the server which version
  // is deployed, bypassing every cache, and reloads itself if it's newer.
  // The timer lives in Firestore, so a reload never loses it.
  let lastUpdateCheck = 0;
  function reloadForUpdate(){
    // Cache-busted URL so the reload can't be served a stale cached page;
    // the param is stripped again on load.
    const url = new URL(location.href);
    url.searchParams.set('r', String(Date.now()));
    location.replace(url.toString());
  }
  function safeToReloadNow(){
    const a = document.activeElement;
    const typing = a && ['INPUT','TEXTAREA','SELECT'].includes(a.tagName);
    const modalOpen = [...document.querySelectorAll('.modal-backdrop')].some(m => !m.hidden);
    return !typing && !modalOpen;
  }
  async function checkForNewVersion(){
    if(!RUNNING_VERSION || document.hidden) return;
    if(Date.now() - lastUpdateCheck < 30000) return;   // at most every 30s
    lastUpdateCheck = Date.now();
    try{
      const res = await fetch(new URL('index.html', location.href).pathname + '?c=' + Date.now(), { cache: 'no-store' });
      const m = (await res.text()).match(/app\.js\?v=(\d+)/);
      if(!m || Number(m[1]) <= RUNNING_VERSION) return;
      // Loop guard: never auto-reload more than once a minute.
      const last = Number(sessionStorage.getItem('tgLastAutoReload') || 0);
      if(safeToReloadNow() && Date.now() - last > 60000){
        sessionStorage.setItem('tgLastAutoReload', String(Date.now()));
        reloadForUpdate();
      } else {
        document.getElementById('updateBanner').hidden = false;
      }
    }catch(e){ /* offline — try again next time */ }
  }
  document.getElementById('updateReloadBtn').addEventListener('click', reloadForUpdate);
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) checkForNewVersion(); });
  window.addEventListener('pageshow', checkForNewVersion);
  window.addEventListener('focus', checkForNewVersion);
  setInterval(checkForNewVersion, 5 * 60 * 1000);
  checkForNewVersion();
  if(new URLSearchParams(location.search).has('r')){
    history.replaceState(null, '', location.pathname + location.hash);
  }

  // ---------- keep the screen awake on the home page ----------
  // Ported from Day Chain (same two strategies, same fallback logic, same
  // status line). The native Screen Wake Lock API is tried first; a silent
  // looping 1px <video> (muted + loop + playsinline — all required or iOS
  // no-ops or fullscreens it) is started alongside it as a fallback and
  // paused if the native lock succeeds. On iPhone BOTH only work when started
  // synchronously inside a real tap (before any await), so the first tap on
  // the home page engages it. It stays on while the timer runs, is paused or
  // isn't running at all, is released when you leave the home page, and is
  // re-acquired whenever the app returns to the foreground (iOS drops it when
  // the app is backgrounded or the screen locks).
  let wakeLock = null;
  let keepAwakeVideo = null;
  let keepAwakeMode = null; // 'wakelock' | 'video' | 'failed' | null

  // Uses the page we're navigating TO (set synchronously in navigateTo), not
  // the one currently shown, so a lock requested by the tap that heads home
  // isn't mistaken for a request made off the home page.
  function onHomePage(){ return !!currentUid && intendedPage === 'home'; }
  function keepAwakeEngaged(){
    return keepAwakeMode === 'wakelock' || (keepAwakeMode === 'video' && keepAwakeVideo && !keepAwakeVideo.paused);
  }

  function ensureKeepAwakeVideoEl(){
    if(keepAwakeVideo) return keepAwakeVideo;
    const v = document.createElement('video');
    v.src = 'keepawake.mp4';
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.muted = true;
    v.defaultMuted = true;
    v.loop = true;
    v.setAttribute('aria-hidden', 'true');
    v.style.cssText = 'position:fixed; top:0; left:0; width:1px; height:1px; opacity:0; pointer-events:none;';
    document.body.appendChild(v);
    keepAwakeVideo = v;
    return v;
  }

  function updateKeepAwakeIndicator(){
    const el = document.getElementById('keepAwakeStatus');
    if(!onHomePage()){ el.hidden = true; return; }
    if(keepAwakeMode === 'wakelock') el.textContent = 'Screen staying awake · Wake Lock API';
    else if(keepAwakeMode === 'video') el.textContent = 'Screen staying awake · video fallback';
    else if(keepAwakeMode === 'failed') el.textContent = 'Couldn’t keep the screen awake on this device';
    else el.textContent = 'Screen may sleep · tap anywhere to keep it awake';   // waiting for a tap (iPhone needs one)
    el.hidden = false;
  }

  function adoptWakeLock(lock){
    // A request can resolve after we've already left the home page: don't
    // hold the screen awake anywhere else.
    if(!onHomePage()){ lock.release().catch(()=>{}); return; }
    // Never leave an earlier lock orphaned (it would outlive release).
    if(wakeLock && wakeLock !== lock) wakeLock.release().catch(()=>{});
    wakeLock = lock;
    keepAwakeMode = 'wakelock';
    lock.addEventListener('release', ()=>{
      if(wakeLock === lock) wakeLock = null;
      if(keepAwakeMode === 'wakelock') keepAwakeMode = null;
      updateKeepAwakeIndicator();
    });
    if(keepAwakeVideo && !keepAwakeVideo.paused) keepAwakeVideo.pause(); // native lock is enough
    updateKeepAwakeIndicator();
  }

  // Call SYNCHRONOUSLY from a tap, before any await — that's the only way
  // iOS reliably grants either mechanism.
  function engageKeepAwakeFromGesture(){
    if(keepAwakeEngaged()) return;
    let wakeLockPromise = null;
    if('wakeLock' in navigator){
      try{ wakeLockPromise = navigator.wakeLock.request('screen'); }
      catch(e){ wakeLockPromise = Promise.reject(e); }
    }
    const video = ensureKeepAwakeVideoEl();
    let videoPlay;
    try{ videoPlay = video.play(); }   // synchronous, inside the tap — required on iOS
    catch(e){ videoPlay = Promise.reject(e); }
    const videoPlayPromise = Promise.resolve(videoPlay).then(
      () => true,
      e => { console.warn('[keep-awake] video fallback failed to start', e); return false; }
    );
    const fellBack = async (why)=>{
      console.warn('[keep-awake]', why);
      const playing = await videoPlayPromise;
      keepAwakeMode = playing ? 'video' : 'failed';
      if(keepAwakeMode === 'failed') console.error('[keep-awake] both mechanisms failed — screen may still auto-lock');
      updateKeepAwakeIndicator();
    };
    if(wakeLockPromise){
      wakeLockPromise.then(adoptWakeLock).catch(e => fellBack('native Wake Lock unavailable/denied — using video fallback: ' + e));
    } else {
      fellBack('Wake Lock API not supported here — using video fallback');
    }
  }

  // Quiet attempt with no tap (works on desktop browsers; iPhone will refuse,
  // which just leaves the "tap anywhere" hint showing — never marks failure).
  function tryWakeLockWithoutGesture(){
    if(!onHomePage() || keepAwakeEngaged() || !('wakeLock' in navigator)) return;
    if(document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(adoptWakeLock).catch(()=>{});
  }

  async function releaseKeepAwake(){
    if(wakeLock){
      const lock = wakeLock;
      wakeLock = null;
      try{ await lock.release(); }catch(e){}
    }
    if(keepAwakeVideo && !keepAwakeVideo.paused) keepAwakeVideo.pause();
    keepAwakeMode = null;
    updateKeepAwakeIndicator();
  }

  // Back in the foreground: both mechanisms were force-stopped by the OS.
  // Re-acquiring needs no fresh tap (documented pattern for wake locks; a
  // video that already played once from a tap may resume freely).
  function reacquireKeepAwake(){
    if(!onHomePage() || document.visibilityState !== 'visible') return;
    if(keepAwakeMode === 'wakelock' && wakeLock) return;   // still holding it
    const resumeVideo = ()=>{
      if(keepAwakeVideo && keepAwakeVideo.paused){
        keepAwakeVideo.play().then(()=>{ keepAwakeMode = 'video'; updateKeepAwakeIndicator(); })
          .catch(e => console.warn('[keep-awake] resume video failed', e));
      }
    };
    if('wakeLock' in navigator){
      navigator.wakeLock.request('screen').then(adoptWakeLock).catch(resumeVideo);
    } else resumeVideo();
  }
  document.addEventListener('visibilitychange', reacquireKeepAwake);
  window.addEventListener('pageshow', reacquireKeepAwake);

  // The first tap anywhere on the home page (and any later tap if it isn't
  // currently engaged — e.g. after Resume, or after the OS dropped it)
  // engages it, since a tap is the one thing iOS will honor.
  document.addEventListener('click', ()=>{
    if(onHomePage() && !keepAwakeEngaged()) engageKeepAwakeFromGesture();
  }, true);

  // ---------- page navigation ----------
  const PAGES = ['home', 'activities', 'goals', 'planner', 'logtime', 'history', 'settings'];
  let currentPage = 'home';
  let intendedPage = 'home';   // set the instant navigation starts (see onHomePage)
  let pendingLogTimePreset = null;

  function showPage(page){
    if(!PAGES.includes(page)) page = 'home';
    currentPage = page;
    PAGES.forEach(p => { document.getElementById('page-' + p).hidden = (p !== page); });
    document.querySelectorAll('.nav-btn, .nav-icon-btn').forEach(b => b.classList.toggle('is-active', b.dataset.page === page));
    intendedPage = page;
    if(page === 'home') tryWakeLockWithoutGesture();   // keep the screen awake on home only
    else releaseKeepAwake();
    updateKeepAwakeIndicator();
    if(page === 'home') updateGoalsDoneLine();
    else stopDayGlow();
    if(page === 'logtime'){
      resetLogTimeForm(pendingLogTimePreset);
      pendingLogTimePreset = null;
    } else if(page === 'history'){
      renderHistoryPage();
    } else if(page === 'planner'){
      showWeek(null);   // always opens on the current week
    }
  }

  function navigateTo(page){
    intendedPage = page;
    // Heading to home from a tap: engage right here, synchronously, while we
    // still have the tap's user gesture (iPhone ignores it otherwise).
    if(page === 'home') engageKeepAwakeFromGesture();
    const newHash = page === 'home' ? '' : page;
    if(location.hash.slice(1) !== newHash) location.hash = newHash;
    else showPage(page); // hash unchanged, so hashchange won't fire on its own
  }

  document.getElementById('homeLink').addEventListener('click', ()=> navigateTo('home'));
  document.getElementById('homeLink').addEventListener('keydown', (e)=>{ if(e.key === 'Enter') navigateTo('home'); });
  document.getElementById('settingsNavBtn').addEventListener('click', ()=> navigateTo('settings'));
  document.querySelectorAll('.nav-btn, .nav-icon-btn').forEach(b => b.addEventListener('click', ()=> navigateTo(b.dataset.page)));
  window.addEventListener('hashchange', ()=> showPage(location.hash.slice(1) || 'home'));

  // ---------- AUTH ----------
  function setSigninError(msg){
    const el = document.getElementById('signinError');
    if(msg){ el.textContent = msg; el.hidden = false; }
    else { el.hidden = true; el.textContent = ''; }
  }

  document.getElementById('googleSigninBtn').addEventListener('click', async ()=>{
    setSigninError(null);
    const provider = new firebase.auth.GoogleAuthProvider();
    try{
      await auth.signInWithPopup(provider);
    }catch(e){
      console.error('sign-in failed', e);
      setSigninError('Sign-in failed. Please try again.');
    }
  });

  document.getElementById('signoutBtn').addEventListener('click', ()=> auth.signOut());

  auth.onAuthStateChanged(async (user)=>{
    if(user){
      currentUid = user.uid;
      document.getElementById('screen-signin').hidden = true;
      document.getElementById('appShell').hidden = false;
      showConnectionError(null);
      showPage(location.hash.slice(1) || 'home');

      // Listeners start immediately — they don't need seeding to finish
      // first, since a live onSnapshot naturally picks up seed writes
      // whenever they land. Blocking on three sequential seed-check round
      // trips before the list could even start loading was adding real,
      // needless delay.
      startActivitiesListener(user.uid);
      startTimeEntriesListener(user.uid);
      startPeriodEntriesListener(user.uid);
      startAllEntriesListener(user.uid);
      startTimerListener(user.uid);
      startGoalsListener(user.uid);
      startGoalHistoryListener(user.uid);
      startVacationsListener(user.uid);
      startCommitmentsListener(user.uid);
      periodRolloverIntervalHandle = setInterval(checkForPeriodRollover, 60 * 1000);

      (async ()=>{
        try{
          await seedActivitiesIfEmpty(user.uid);
          await ensureSettingsDoc(user.uid);
        }catch(e){
          console.error('Firestore seeding failed', e);
          showConnectionError('Firestore connection failed — see console.');
        }
      })();
    } else {
      currentUid = null;
      activities = [];
      timeEntries = [];
      periodEntries = [];
      allEntries = [];
      activeTimer = null;
      goals = [];
      goalHistory = {};
      goalsFromServer = false;
      goalHistoryFromServer = false;
      Object.keys(todayDataIn).forEach(k => todayDataIn[k] = false);
      goalsDoneSeen = null;
      glowDue = false;
      stoppedSession = null;
      vacations = [];
      commitments = [];
      plannerWeekStart = null;
      lastPlannerHtml = '';
      if(unsubscribeActivities){ unsubscribeActivities(); unsubscribeActivities = null; }
      if(unsubscribeTimeEntries){ unsubscribeTimeEntries(); unsubscribeTimeEntries = null; }
      if(unsubscribePeriodEntries){ unsubscribePeriodEntries(); unsubscribePeriodEntries = null; }
      if(unsubscribeAllEntries){ unsubscribeAllEntries(); unsubscribeAllEntries = null; }
      if(unsubscribeTimer){ unsubscribeTimer(); unsubscribeTimer = null; }
      if(unsubscribeGoals){ unsubscribeGoals(); unsubscribeGoals = null; }
      if(unsubscribeGoalHistory){ unsubscribeGoalHistory(); unsubscribeGoalHistory = null; }
      if(unsubscribeVacations){ unsubscribeVacations(); unsubscribeVacations = null; }
      if(unsubscribeCommitments){ unsubscribeCommitments(); unsubscribeCommitments = null; }
      if(timerTickHandle){ clearInterval(timerTickHandle); timerTickHandle = null; }
      if(timerPollHandle){ clearInterval(timerPollHandle); timerPollHandle = null; }
      if(periodRolloverIntervalHandle){ clearInterval(periodRolloverIntervalHandle); periodRolloverIntervalHandle = null; }
      destroyAllSortables();
      closeActivityForm();
      closeGoalForm();
      closeVacationForm();
      hideToast();
      closeStopModal();
      closeHistoryDetail();
      closeCommitForm();
      releaseKeepAwake();
      document.getElementById('appShell').hidden = true;
      document.getElementById('screen-signin').hidden = false;
    }
  });

})();
