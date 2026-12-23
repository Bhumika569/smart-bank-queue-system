/*
 * app.js — Smart Bank Queue & Customer Service Management Frontend
 * -------------------------------------------------------------------
 * Connects to server.js REST APIs backed by SQLite (node:sqlite) and
 * the original compiled C Circular Queue binary (queue.exe).
 */

(function () {
    'use strict';

    const state = {
        user: null,
        services: [],
        counters: [],
        staff: [],
        currentView: 'dashboard',
        selectedTicket: null,
        voiceMuted: localStorage.getItem('sbq_voice_muted') === 'true',
        voiceVolume: Number(localStorage.getItem('sbq_voice_vol') ?? '1'),
        voiceName: localStorage.getItem('sbq_voice_name') || '',
        toastTimer: null
    };

    const liveBroadcast = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('smart_bank_queue') : null;
    function notifyLiveDisplay() {
        if (liveBroadcast) liveBroadcast.postMessage({ updatedAt: Date.now() });
    }

    const VIEW_META = {
        'dashboard': ['Dashboard', 'Real-time branch queue & service overview'],
        'new-customer': ['New Customer', 'Register walk-in customers & issue FIFO tokens'],
        'generate-token': ['Generate Token', 'Express self-service token kiosk'],
        'waiting-queue': ['Waiting Queue', 'Manage FIFO queues, statuses & C engine check'],
        'counters': ['Counter Management', 'Assign customers & configure banking counters'],
        'history': ['Customer History', 'Searchable log of all tokens & completions'],
        'appointments': ['Appointments', 'Schedule & check in branch appointments'],
        'reports': ['Reports and Analytics', 'Daily, weekly, monthly volume & CSV export'],
        'feedback': ['Feedback', 'Post-service customer ratings & reviews'],
        'staff': ['Staff Management', 'Branch staff directory & counter assignments'],
        'about': ['About Us', 'DSA Queue / Circular Queue architecture & system guide'],
        'settings': ['Settings', 'Branch configuration & system diagnostics']
    };

    const SERVICE_ICONS = {
        deposit: '₹+',
        withdraw: '₹-',
        account: 'AC',
        passbook: 'PB',
        transfer: '⇄',
        cheque: 'CQ',
        clearance: '✓',
        balance: '?',
        loan: '%',
        card: '💳',
        other: '★'
    };

    const $ = (id) => document.getElementById(id);

    /* ---------- Helpers ---------- */
    function showToast(msg, type = 'info') {
        const t = $('toast');
        t.textContent = msg;
        t.className = 'toast';
        if (type === 'error') t.classList.add('toast-error');
        if (type === 'success') t.classList.add('toast-success');
        t.classList.remove('hidden');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
    }

    async function api(url, options = {}) {
        const res = await fetch(url, {
            headers: { 'Content-Type': 'application/json' },
            ...options
        });
        let data = {};
        try { data = await res.json(); } catch { data = {}; }
        if (!res.ok) {
            if (res.status === 401 && state.user) {
                state.user = null;
                showLoginScreen();
            }
            throw new Error(data.error || `Request failed (${res.status})`);
        }
        return data;
    }

    function fmtTime(iso) {
        if (!iso) return '—';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '—';
        return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    }

    function statusBadge(status) {
        const span = document.createElement('span');
        span.className = 'badge ';
        const map = {
            'Waiting': 'badge-waiting',
            'Called': 'badge-called',
            'In Service': 'badge-service',
            'Skipped': 'badge-skipped',
            'Completed': 'badge-completed',
            'Available': 'badge-completed',
            'Busy': 'badge-called',
            'Offline': 'badge-offline',
            'Scheduled': 'badge-waiting',
            'Checked In': 'badge-service',
            'Cancelled': 'badge-offline'
        };
        span.className += map[status] || 'badge-offline';
        span.textContent = status;
        return span;
    }

    function createCell(text, isCode = false) {
        const td = document.createElement('td');
        if (isCode) {
            const c = document.createElement('code');
            c.textContent = text;
            td.appendChild(c);
        } else {
            td.textContent = text;
        }
        return td;
    }

    /* ---------- Auth & Navigation ---------- */
    function showLoginScreen() {
        $('loginScreen').classList.remove('hidden');
        $('appShell').classList.add('hidden');
    }

    function showAppShell() {
        $('loginScreen').classList.add('hidden');
        $('appShell').classList.remove('hidden');
        $('userFullName').textContent = state.user.fullName;
        $('userRoleBadge').textContent = state.user.role === 'admin' ? 'Administrator' : 'Bank Staff';
        $('userAvatar').textContent = state.user.fullName.charAt(0).toUpperCase();

        const isAdmin = state.user.role === 'admin';
        document.querySelectorAll('.admin-only').forEach((el) => {
            el.classList.toggle('hidden', !isAdmin);
        });
        $('adminDashboardRow').classList.toggle('hidden', !isAdmin);
        $('staffSettingsNote').classList.toggle('hidden', isAdmin);
    }

    function switchView(viewName) {
        if (!VIEW_META[viewName]) return;
        state.currentView = viewName;

        document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.view === viewName);
        });
        document.querySelectorAll('.view').forEach((v) => {
            v.classList.toggle('active', v.id === `view-${viewName}`);
        });

        const [title, sub] = VIEW_META[viewName];
        $('pageTitle').textContent = title;
        $('pageSubtitle').textContent = sub;

        /* Close mobile sidebar if open */
        $('sidebar').classList.remove('open');
        $('sidebarBackdrop').classList.add('hidden');

        loadViewData(viewName);
    }

    async function loadViewData(viewName) {
        try {
            if (viewName === 'dashboard') await loadDashboard();
            else if (viewName === 'new-customer') updateRegClock();
            else if (viewName === 'waiting-queue') await loadWaitingQueue();
            else if (viewName === 'counters') await loadCounters();
            else if (viewName === 'history') await loadHistory();
            else if (viewName === 'appointments') await loadAppointments();
            else if (viewName === 'reports') await loadReports();
            else if (viewName === 'feedback') await loadFeedback();
            else if (viewName === 'staff') await loadStaff();
            else if (viewName === 'settings') await loadSettings();
        } catch (err) {
            showToast(err.message, 'error');
        }
    }

    /* ---------- Services Hydration ---------- */
    async function loadServices() {
        const data = await api('/api/services');
        state.services = data.services || [];
        renderServiceSelectors();
    }

    function renderServiceSelectors() {
        const ncGrid = $('ncServiceGrid');
        const kioskGrid = $('kioskServiceCards');
        ncGrid.replaceChildren();
        kioskGrid.replaceChildren();

        /* Select dropdowns */
        const dropdownIds = ['kioskService', 'wqServiceFilter', 'histServiceFilter', 'apptService', 'fbService'];
        dropdownIds.forEach((id) => {
            const sel = $(id);
            if (!sel) return;
            sel.replaceChildren();
            if (id === 'wqServiceFilter' || id === 'histServiceFilter') {
                const allOpt = document.createElement('option');
                allOpt.value = 'ALL';
                allOpt.textContent = 'All Banking Services';
                sel.appendChild(allOpt);
            }
            state.services.forEach((s) => {
                const opt = document.createElement('option');
                opt.value = id === 'fbService' ? s.name : s.code;
                opt.textContent = `${s.name} (${s.prefix})`;
                sel.appendChild(opt);
            });
        });

        /* Service Cards for New Customer & Express Kiosk */
        state.services.forEach((s, idx) => {
            const makeTile = (forKiosk) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'service-tile' + (!forKiosk && idx === 0 ? ' selected' : '');
                btn.dataset.code = s.code;

                const top = document.createElement('div');
                top.className = 'service-tile-top';
                const icon = document.createElement('span');
                icon.className = 'service-icon';
                icon.textContent = SERVICE_ICONS[s.icon_key] || 'BK';
                const pref = document.createElement('span');
                pref.className = 'service-prefix';
                pref.textContent = s.prefix;
                top.append(icon, pref);

                const name = document.createElement('div');
                name.className = 'service-tile-name';
                name.textContent = s.name;

                const eta = document.createElement('div');
                eta.className = 'service-tile-eta';
                eta.textContent = `Est. ~${s.estimated_minutes} min`;

                btn.append(top, name, eta);

                btn.addEventListener('click', () => {
                    if (forKiosk) {
                        $('kioskService').value = s.code;
                        $('kioskName').focus();
                        showToast(`Selected ${s.name}. Enter name & click Generate Token.`);
                    } else {
                        $('ncServiceCode').value = s.code;
                        ncGrid.querySelectorAll('.service-tile').forEach((t) => t.classList.remove('selected'));
                        btn.classList.add('selected');
                    }
                });
                return btn;
            };

            ncGrid.appendChild(makeTile(false));
            kioskGrid.appendChild(makeTile(true));
        });

        if (state.services.length > 0) {
            $('ncServiceCode').value = state.services[0].code;
        }
    }

    /* ---------- 1. Dashboard ---------- */
    async function loadDashboard() {
        const data = await api('/api/dashboard');
        const k = data.kpis;
        $('kpiToday').textContent = k.totalToday;
        $('kpiWaiting').textContent = k.waitingCount;
        $('kpiServing').textContent = k.servingCount;
        $('kpiCompleted').textContent = k.completedCount;
        $('kpiAvailCounters').textContent = k.availableCounters;
        $('kpiAvgWait').textContent = `${k.avgWaitMinutes}m`;

        /* Service-wise Bar Chart */
        const chart = $('dashServiceChart');
        chart.replaceChildren();
        const maxVal = Math.max(1, ...data.serviceStats.map((s) => s.total));
        data.serviceStats.forEach((s) => {
            const row = document.createElement('div');
            row.className = 'bar-row';
            const lbl = document.createElement('span');
            lbl.textContent = s.name;
            const track = document.createElement('div');
            track.className = 'bar-track';
            const fill = document.createElement('div');
            fill.className = 'bar-fill';
            fill.style.width = `${Math.round((s.total / maxVal) * 100)}%`;
            track.appendChild(fill);
            const val = document.createElement('strong');
            val.textContent = String(s.total);
            row.append(lbl, track, val);
            chart.appendChild(row);
        });

        /* Recent Activity Table */
        const tbody = $('dashRecentBody');
        tbody.replaceChildren();
        data.recentActivity.forEach((r) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(r.token_number, true));
            const nameTd = document.createElement('td');
            nameTd.textContent = r.customer_name;
            if (r.is_sample) {
                const tag = document.createElement('span');
                tag.className = 'badge-sample';
                tag.textContent = 'Sample';
                nameTd.appendChild(tag);
            }
            tr.appendChild(nameTd);
            tr.appendChild(createCell(r.service_name));
            const stTd = document.createElement('td');
            stTd.appendChild(statusBadge(r.status));
            tr.appendChild(stTd);
            tbody.appendChild(tr);
        });

        /* Admin-only Appointments & Feedback highlights */
        if (state.user.role === 'admin') {
            const apptBox = $('dashAppointmentsList');
            apptBox.replaceChildren();
            (data.upcomingAppointments || []).forEach((a) => {
                const div = document.createElement('div');
                div.className = 'mini-item';
                const left = document.createElement('div');
                const strong = document.createElement('strong');
                strong.textContent = a.customer_name;
                const sub = document.createElement('div');
                sub.className = 'muted';
                sub.textContent = `${a.service_name} • ${a.preferred_date} (${a.time_slot})`;
                left.append(strong, sub);
                div.append(left, statusBadge(a.status));
                apptBox.appendChild(div);
            });

            const fbBox = $('dashFeedbackList');
            fbBox.replaceChildren();
            (data.recentFeedback || []).forEach((f) => {
                const div = document.createElement('div');
                div.className = 'mini-item';
                const left = document.createElement('div');
                const strong = document.createElement('strong');
                strong.textContent = `${f.customer_name} (${f.service_name})`;
                const sub = document.createElement('div');
                sub.className = 'muted';
                sub.textContent = f.comment || f.experience;
                left.append(strong, sub);
                const stars = document.createElement('span');
                stars.className = 'feedback-stars';
                stars.textContent = '★'.repeat(f.rating);
                div.append(left, stars);
                fbBox.appendChild(div);
            });
        }
    }

    /* ---------- 2 & 3. Registration & Token Generation ---------- */
    function updateRegClock() {
        const el = $('ncDateTime');
        if (el) el.value = new Date().toLocaleString();
    }

    async function registerCustomer(customerName, mobile, serviceCode, fromKiosk = false) {
        const data = await api('/api/tickets', {
            method: 'POST',
            body: JSON.stringify({ customerName, mobile, serviceCode })
        });
        const t = data.ticket;

        /* Update Token Slip */
        $('ncTokenSlip').classList.remove('token-slip-empty');
        $('ncTokenSlip').classList.add('token-slip-issued');
        $('ncSlipNumber').textContent = t.token_number;
        $('ncSlipName').textContent = t.customer_name;
        $('ncSlipService').textContent = t.service_name;
        $('ncSlipMeta').textContent = `Queue Position: #${data.positionInServiceQueue} • ${fmtTime(t.registered_at)}`;

        showToast(data.message, 'success');
        if (fromKiosk) {
            $('kioskName').value = '';
        } else {
            $('ncName').value = '';
            $('ncMobile').value = '';
            updateRegClock();
        }
    }

    /* ---------- Voice Announcement & Bell Chime ---------- */
    function playBellChime() {
        if (state.voiceMuted || state.voiceVolume <= 0) return;
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            const ctx = new Ctx();
            const vol = Math.max(0.05, Math.min(1, state.voiceVolume)) * 0.25;
            [880, 1174.66].forEach((freq, idx) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.value = freq;
                const t0 = ctx.currentTime + idx * 0.16;
                gain.gain.setValueAtTime(0.001, t0);
                gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.03);
                gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.42);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(t0);
                osc.stop(t0 + 0.45);
            });
        } catch {
            /* Graceful fallback if Web Audio is unavailable */
        }
    }

    function populateVoices() {
        const sel = $('voiceSelect');
        if (!sel || !('speechSynthesis' in window)) return;
        const voices = window.speechSynthesis.getVoices().filter((v) => v.lang && v.lang.toLowerCase().startsWith('en'));
        sel.replaceChildren();
        if (voices.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = 'Default English Voice';
            sel.appendChild(opt);
            return;
        }
        voices.forEach((v) => {
            const opt = document.createElement('option');
            opt.value = v.name;
            opt.textContent = `${v.name} (${v.lang})`;
            if (state.voiceName === v.name) opt.selected = true;
            sel.appendChild(opt);
        });
    }

    function announceToken(tokenNumber, counterNumber) {
        if (state.voiceMuted) return;
        playBellChime();
        if (!('speechSynthesis' in window)) {
            showToast(`Announcement: Token ${tokenNumber} -> Counter ${counterNumber || 'Desk'} (TTS unavailable in this browser).`);
            return;
        }
        try {
            window.speechSynthesis.cancel();
            const spokenToken = String(tokenNumber).replace('-', ' ').split('').join(' ');
            const counterText = counterNumber ? `Counter ${counterNumber}` : 'the service desk';
            const utter = new SpeechSynthesisUtterance(`Token number ${spokenToken}, please proceed to ${counterText}.`);
            utter.lang = 'en-US';
            utter.rate = 0.92;
            utter.volume = Math.max(0, Math.min(1, state.voiceVolume));
            const voices = window.speechSynthesis.getVoices();
            const chosen = voices.find((v) => v.name === state.voiceName) || voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en'));
            if (chosen) utter.voice = chosen;
            setTimeout(() => window.speechSynthesis.speak(utter), 420);
        } catch {
            /* Graceful fallback */
        }
    }

    /* ---------- In-App Customer Notifications ---------- */
    async function loadNotifications() {
        try {
            const data = await api('/api/notifications');
            const badge = $('notifBadge');
            const unread = Number(data.unreadCount || 0);
            badge.textContent = String(unread);
            badge.classList.toggle('hidden', unread === 0);

            const list = $('notifList');
            list.replaceChildren();
            if (!data.notifications || data.notifications.length === 0) {
                const empty = document.createElement('p');
                empty.className = 'muted';
                empty.textContent = 'No notifications yet.';
                list.appendChild(empty);
                return;
            }
            data.notifications.forEach((n) => {
                const item = document.createElement('div');
                item.className = 'notif-item' + (n.is_read ? '' : ' unread');
                const title = document.createElement('strong');
                title.textContent = n.title;
                const msg = document.createElement('div');
                msg.textContent = n.message;
                const time = document.createElement('div');
                time.className = 'muted';
                time.textContent = fmtTime(n.created_at);
                item.append(title, msg, time);
                list.appendChild(item);
            });
        } catch {}
    }

    /* ---------- 4. Waiting Queue ---------- */
    async function loadWaitingQueue() {
        const search = $('wqSearch').value.trim();
        const service = $('wqServiceFilter').value || 'ALL';
        const status = $('wqStatusFilter').value || 'ALL';

        const qs = new URLSearchParams({ search, service, status }).toString();
        const [data, cData] = await Promise.all([api(`/api/queue?${qs}`), api('/api/counters')]);
        state.counters = cData.counters || [];
        const tickets = data.tickets || [];

        /* Populate counter selector */
        const cSel = $('wqCounterSelect');
        const prevC = cSel.value;
        cSel.replaceChildren();
        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = 'Auto-Assign Matching Counter';
        cSel.appendChild(autoOpt);
        state.counters.forEach((c) => {
            const opt = document.createElement('option');
            opt.value = String(c.id);
            opt.textContent = `Counter ${c.counterNumber} (${c.status})`;
            if (prevC === String(c.id)) opt.selected = true;
            cSel.appendChild(opt);
        });

        if (data.nextWaiting) {
            $('wqPeekToken').textContent = data.nextWaiting.token_number;
            $('wqPeekMeta').textContent = `${data.nextWaiting.customer_name} • ${data.nextWaiting.service_name}`;
        } else {
            $('wqPeekToken').textContent = 'Queue Empty';
            $('wqPeekMeta').textContent = 'No customers waiting';
        }

        /* Sync selectedTicket */
        if (state.selectedTicket) {
            state.selectedTicket = tickets.find((t) => t.id === state.selectedTicket.id) || null;
        }
        if (!state.selectedTicket) {
            state.selectedTicket = tickets.find((t) => t.status === 'Called' || t.status === 'In Service') || tickets[0] || null;
        }
        $('wqActiveTokenLabel').textContent = state.selectedTicket
            ? `${state.selectedTicket.token_number} (${state.selectedTicket.status})`
            : 'None selected';

        $('wqCountBadge').textContent = `${tickets.length} Active`;
        $('wqEmptyState').classList.toggle('hidden', tickets.length > 0);
        $('wqTable').classList.toggle('hidden', tickets.length === 0);

        const tbody = $('wqTableBody');
        tbody.replaceChildren();

        tickets.forEach((t) => {
            const tr = document.createElement('tr');
            if (state.selectedTicket && state.selectedTicket.id === t.id) {
                tr.className = 'queue-row-selected';
            }
            tr.style.cursor = 'pointer';
            tr.addEventListener('click', (ev) => {
                if (ev.target.closest('button')) return;
                state.selectedTicket = t;
                $('wqActiveTokenLabel').textContent = `${t.token_number} (${t.status})`;
                tbody.querySelectorAll('tr').forEach((r) => r.classList.remove('queue-row-selected'));
                tr.classList.add('queue-row-selected');
            });

            tr.appendChild(createCell(t.token_number, true));
            tr.appendChild(createCell(t.customer_name));
            tr.appendChild(createCell(t.service_name));

            const stTd = document.createElement('td');
            stTd.appendChild(statusBadge(t.status));
            tr.appendChild(stTd);

            tr.appendChild(createCell(t.counter_name || 'Unassigned'));
            tr.appendChild(createCell(fmtTime(t.registered_at)));

            const actTd = document.createElement('td');
            const grp = document.createElement('div');
            grp.className = 'btn-group';

            const addAction = (label, nextStatus, cls = 'btn-outline') => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `btn btn-sm ${cls}`;
                b.textContent = label;
                b.addEventListener('click', async () => {
                    try {
                        const cId = $('wqCounterSelect').value ? Number($('wqCounterSelect').value) : null;
                        const res = await api(`/api/tickets/${t.id}/status`, {
                            method: 'POST',
                            body: JSON.stringify({ status: nextStatus, counterId: cId })
                        });
                        showToast(res.message, 'success');
                        notifyLiveDisplay();
                        await loadWaitingQueue();
                        await loadNotifications();
                    } catch (err) {
                        showToast(err.message, 'error');
                    }
                });
                grp.appendChild(b);
            };

            if (t.status === 'Waiting') {
                addAction('Serve', 'In Service', 'btn-primary');
                addAction('Skip', 'Skipped', 'btn-danger-soft');
            } else if (t.status === 'Called') {
                const recB = document.createElement('button');
                recB.type = 'button';
                recB.className = 'btn btn-sm btn-gold';
                recB.textContent = 'Recall';
                recB.addEventListener('click', () => recallTicket(t));
                grp.appendChild(recB);
                addAction('Start Service', 'In Service', 'btn-primary');
                addAction('Skip', 'Skipped', 'btn-danger-soft');
            } else if (t.status === 'In Service') {
                addAction('Complete', 'Completed', 'btn-success');
            } else if (t.status === 'Skipped') {
                const recB = document.createElement('button');
                recB.type = 'button';
                recB.className = 'btn btn-sm btn-gold';
                recB.textContent = 'Recall';
                recB.addEventListener('click', () => recallTicket(t));
                grp.appendChild(recB);
                addAction('Back to Queue', 'Waiting', 'btn-outline');
            }

            actTd.appendChild(grp);
            tr.appendChild(actTd);
            tbody.appendChild(tr);
        });
    }

    async function recallTicket(ticket) {
        if (!ticket) {
            showToast('Select a Called or Skipped token first.', 'error');
            return;
        }
        try {
            const cId = $('wqCounterSelect').value ? Number($('wqCounterSelect').value) : null;
            const res = await api(`/api/tickets/${ticket.id}/recall`, {
                method: 'POST',
                body: JSON.stringify({ counterId: cId })
            });
            showToast(res.message, 'success');
            const cNum = res.counter ? res.counter.counter_number : null;
            announceToken(res.ticket.token_number, cNum);
            notifyLiveDisplay();
            await loadWaitingQueue();
            await loadNotifications();
        } catch (err) {
            showToast(err.message, 'error');
        }
    }

    /* ---------- 5. Counter Management ---------- */
    async function loadCounters() {
        const [cData, sData] = await Promise.all([api('/api/counters'), api('/api/staff')]);
        state.counters = cData.counters || [];
        state.staff = sData.staff || [];

        const grid = $('countersGrid');
        grid.replaceChildren();
        const serviceMap = Object.fromEntries(state.services.map((s) => [s.code, s.name]));

        state.counters.forEach((c) => {
            const card = document.createElement('article');
            card.className = 'counter-card';

            const top = document.createElement('div');
            top.className = 'counter-top';
            const titleWrap = document.createElement('div');
            const h4 = document.createElement('h3');
            h4.textContent = c.name;
            const staffP = document.createElement('p');
            staffP.className = 'muted';
            staffP.textContent = `Staff: ${c.staffName}`;
            titleWrap.append(h4, staffP);
            top.append(titleWrap, statusBadge(c.status));

            const servBox = document.createElement('div');
            servBox.className = 'counter-serving-box';
            if (c.currentToken) {
                const tok = document.createElement('strong');
                tok.textContent = `Serving ${c.currentToken} — ${c.currentCustomer}`;
                const srv = document.createElement('div');
                srv.className = 'muted';
                srv.textContent = c.currentService;
                servBox.append(tok, srv);
            } else {
                const idle = document.createElement('span');
                idle.className = 'muted';
                idle.textContent = 'No customer currently assigned';
                servBox.appendChild(idle);
            }

            const tags = document.createElement('div');
            tags.className = 'service-tags';
            c.serviceCodes.forEach((code) => {
                const sp = document.createElement('span');
                sp.className = 'service-tag';
                sp.textContent = serviceMap[code] || code;
                tags.appendChild(sp);
            });

            const btns = document.createElement('div');
            btns.className = 'btn-group';

            if (!c.currentToken && c.status !== 'Offline') {
                const assignBtn = document.createElement('button');
                assignBtn.type = 'button';
                assignBtn.className = 'btn btn-sm btn-primary';
                assignBtn.textContent = 'Assign Next Suitable';
                assignBtn.addEventListener('click', async () => {
                    try {
                        const res = await api(`/api/counters/${c.id}/assign-next`, { method: 'POST' });
                        showToast(res.message, 'success');
                        await loadCounters();
                    } catch (err) {
                        showToast(err.message, 'error');
                    }
                });
                btns.appendChild(assignBtn);
            }

            if (c.currentToken) {
                const doneBtn = document.createElement('button');
                doneBtn.type = 'button';
                doneBtn.className = 'btn btn-sm btn-success';
                doneBtn.textContent = 'Complete Service';
                doneBtn.addEventListener('click', async () => {
                    try {
                        const res = await api(`/api/counters/${c.id}/complete`, { method: 'POST' });
                        showToast(res.message, 'success');
                        await loadCounters();
                    } catch (err) {
                        showToast(err.message, 'error');
                    }
                });
                btns.appendChild(doneBtn);
            }

            const toggleOfflineBtn = document.createElement('button');
            toggleOfflineBtn.type = 'button';
            toggleOfflineBtn.className = 'btn btn-sm btn-outline';
            toggleOfflineBtn.textContent = c.status === 'Offline' ? 'Set Available' : 'Set Offline';
            toggleOfflineBtn.addEventListener('click', async () => {
                try {
                    const nextSt = c.status === 'Offline' ? 'Available' : 'Offline';
                    const res = await api(`/api/counters/${c.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ status: nextSt })
                    });
                    showToast(res.message);
                    await loadCounters();
                } catch (err) {
                    showToast(err.message, 'error');
                }
            });
            btns.appendChild(toggleOfflineBtn);

            if (state.user.role === 'admin') {
                const cfgBtn = document.createElement('button');
                cfgBtn.type = 'button';
                cfgBtn.className = 'btn btn-sm btn-outline';
                cfgBtn.textContent = 'Configure';
                cfgBtn.addEventListener('click', () => openCounterConfig(c));
                btns.appendChild(cfgBtn);
            }

            card.append(top, servBox, tags, btns);
            grid.appendChild(card);
        });
    }

    function openCounterConfig(counter = null) {
        $('counterConfigPanel').classList.remove('hidden');
        $('counterConfigTitle').textContent = counter ? `Configure ${counter.name}` : 'Add New Counter';
        $('cfgCounterId').value = counter ? String(counter.id) : '';
        $('cfgCounterName').value = counter ? counter.name : `Counter ${state.counters.length + 1} — Service Desk`;
        $('cfgCounterStatus').value = counter ? counter.status : 'Available';

        const staffSel = $('cfgCounterStaff');
        staffSel.replaceChildren();
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'Unassigned';
        staffSel.appendChild(noneOpt);
        state.staff.forEach((st) => {
            const opt = document.createElement('option');
            opt.value = String(st.id);
            opt.textContent = `${st.full_name} (${st.staff_code})`;
            if (counter && counter.staffId === st.id) opt.selected = true;
            staffSel.appendChild(opt);
        });

        const chkBox = $('cfgServicesCheckboxes');
        chkBox.replaceChildren();
        const selectedSet = new Set(counter ? counter.serviceCodes : ['OTHER_SERVICES']);
        state.services.forEach((s) => {
            const lbl = document.createElement('label');
            lbl.className = 'check-item';
            const inp = document.createElement('input');
            inp.type = 'checkbox';
            inp.value = s.code;
            inp.checked = selectedSet.has(s.code);
            const sp = document.createElement('span');
            sp.textContent = s.name;
            lbl.append(inp, sp);
            chkBox.appendChild(lbl);
        });

        $('counterConfigPanel').scrollIntoView({ behavior: 'smooth' });
    }

    /* ---------- 6. Customer History ---------- */
    async function loadHistory() {
        const search = $('histSearch').value.trim();
        const service = $('histServiceFilter').value || 'ALL';
        const status = $('histStatusFilter').value || 'ALL';
        const qs = new URLSearchParams({ search, service, status }).toString();
        const data = await api(`/api/history?${qs}`);

        const tbody = $('histTableBody');
        tbody.replaceChildren();
        (data.records || []).forEach((r) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(r.token_number, true));
            tr.appendChild(createCell(r.customer_name));
            tr.appendChild(createCell(r.service_name));
            tr.appendChild(createCell(r.counter_name || '—'));
            tr.appendChild(createCell(fmtTime(r.registered_at)));
            tr.appendChild(createCell(fmtTime(r.completed_at)));
            const stTd = document.createElement('td');
            stTd.appendChild(statusBadge(r.status));
            tr.appendChild(stTd);
            tbody.appendChild(tr);
        });
    }

    /* ---------- 7. Appointments ---------- */
    async function loadAppointments() {
        if (!$('apptDate').value) {
            $('apptDate').value = new Date().toISOString().slice(0, 10);
        }
        const data = await api('/api/appointments');
        const tbody = $('apptTableBody');
        tbody.replaceChildren();
        (data.appointments || []).forEach((a) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(a.customer_name));
            tr.appendChild(createCell(a.service_name));
            tr.appendChild(createCell(`${a.preferred_date} • ${a.time_slot}`));
            const stTd = document.createElement('td');
            stTd.appendChild(statusBadge(a.status));
            tr.appendChild(stTd);

            const actTd = document.createElement('td');
            if (a.status === 'Scheduled') {
                const grp = document.createElement('div');
                grp.className = 'btn-group';
                const chkBtn = document.createElement('button');
                chkBtn.type = 'button';
                chkBtn.className = 'btn btn-sm btn-primary';
                chkBtn.textContent = 'Check In & Issue Token';
                chkBtn.addEventListener('click', async () => {
                    try {
                        const res = await api(`/api/appointments/${a.id}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ status: 'Checked In' })
                        });
                        showToast(res.message, 'success');
                        await loadAppointments();
                    } catch (err) {
                        showToast(err.message, 'error');
                    }
                });
                const canBtn = document.createElement('button');
                canBtn.type = 'button';
                canBtn.className = 'btn btn-sm btn-danger-soft';
                canBtn.textContent = 'Cancel';
                canBtn.addEventListener('click', async () => {
                    await api(`/api/appointments/${a.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ status: 'Cancelled' })
                    });
                    await loadAppointments();
                });
                grp.append(chkBtn, canBtn);
                actTd.appendChild(grp);
            } else {
                actTd.textContent = '—';
            }
            tr.appendChild(actTd);
            tbody.appendChild(tr);
        });
    }

    /* ---------- 8. Reports & Analytics ---------- */
    async function loadReports() {
        const data = await api('/api/reports');
        const s = data.summary;
        $('repDaily').textContent = s.dailyTotal;
        $('repWeekly').textContent = s.weeklyTotal;
        $('repMonthly').textContent = s.monthlyTotal;
        $('repAvgWait').textContent = `${s.avgWaitMinutes}m`;
        $('repCompleted').textContent = s.completedTotal;
        $('repPending').textContent = s.pendingTotal;

        const chart = $('repServicesChart');
        chart.replaceChildren();
        const maxT = Math.max(1, ...(data.topServices || []).map((x) => x.total));
        (data.topServices || []).forEach((item) => {
            const row = document.createElement('div');
            row.className = 'bar-row';
            const lbl = document.createElement('span');
            lbl.textContent = item.service_name;
            const track = document.createElement('div');
            track.className = 'bar-track';
            const fill = document.createElement('div');
            fill.className = 'bar-fill';
            fill.style.width = `${Math.round((item.total / maxT) * 100)}%`;
            track.appendChild(fill);
            const val = document.createElement('strong');
            val.textContent = String(item.total);
            row.append(lbl, track, val);
            chart.appendChild(row);
        });

        const totalAll = Math.max(1, s.completedTotal + s.pendingTotal);
        const donePct = Math.round((s.completedTotal / totalAll) * 100);
        const ratioBox = $('repRatioBox');
        ratioBox.replaceChildren();
        const track = document.createElement('div');
        track.className = 'ratio-track';
        const doneBar = document.createElement('div');
        doneBar.className = 'ratio-done';
        doneBar.style.width = `${donePct}%`;
        track.appendChild(doneBar);
        const legend = document.createElement('p');
        legend.className = 'muted';
        legend.textContent = `Completed: ${s.completedTotal} (${donePct}%) • Pending / Active: ${s.pendingTotal} (${100 - donePct}%)`;
        ratioBox.append(track, legend);

        const cBody = $('repCounterBody');
        cBody.replaceChildren();
        (data.counterPerf || []).forEach((c) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(c.name));
            tr.appendChild(createCell(c.staff_name));
            const stTd = document.createElement('td');
            stTd.appendChild(statusBadge(c.status));
            tr.appendChild(stTd);
            tr.appendChild(createCell(String(c.total_handled)));
            tr.appendChild(createCell(String(c.completed_count || 0)));
            cBody.appendChild(tr);
        });
    }

    /* ---------- 9. Feedback ---------- */
    async function loadFeedback() {
        const data = await api('/api/feedback');
        $('fbAvgRating').textContent = String(data.averageRating || 0);
        const list = $('feedbackList');
        list.replaceChildren();
        (data.feedback || []).forEach((f) => {
            const item = document.createElement('div');
            item.className = 'feedback-item';
            const top = document.createElement('div');
            top.className = 'card-head';
            const who = document.createElement('strong');
            who.textContent = `${f.customer_name}${f.token_number ? ` (${f.token_number})` : ''}`;
            const stars = document.createElement('span');
            stars.className = 'feedback-stars';
            stars.textContent = '★'.repeat(f.rating) + '☆'.repeat(5 - f.rating);
            top.append(who, stars);

            const meta = document.createElement('div');
            meta.className = 'muted';
            meta.textContent = `${f.service_name} • ${f.experience} • ${fmtTime(f.created_at)}`;

            const msg = document.createElement('p');
            msg.className = 'mt-sm';
            msg.style.marginBottom = '0';
            msg.textContent = f.comment || 'No additional comment.';

            item.append(top, meta, msg);
            list.appendChild(item);
        });
    }

    /* ---------- 10. Staff Management ---------- */
    async function loadStaff() {
        const [stData, cData] = await Promise.all([api('/api/staff'), api('/api/counters')]);
        state.staff = stData.staff || [];
        state.counters = cData.counters || [];

        const stCounter = $('stCounter');
        stCounter.replaceChildren();
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'No Counter Assigned';
        stCounter.appendChild(noneOpt);
        state.counters.forEach((c) => {
            const opt = document.createElement('option');
            opt.value = String(c.id);
            opt.textContent = c.name;
            stCounter.appendChild(opt);
        });

        const tbody = $('staffTableBody');
        tbody.replaceChildren();
        const isAdmin = state.user.role === 'admin';

        state.staff.forEach((s) => {
            const tr = document.createElement('tr');
            tr.appendChild(createCell(s.staff_code, true));
            tr.appendChild(createCell(s.full_name));
            tr.appendChild(createCell(s.username));
            tr.appendChild(createCell(s.role === 'admin' ? 'Administrator' : 'Bank Staff'));
            tr.appendChild(createCell(s.counter_name || 'Unassigned'));

            const avTd = document.createElement('td');
            avTd.appendChild(statusBadge(s.availability === 'On Break' ? 'Skipped' : s.availability));
            tr.appendChild(avTd);

            if (isAdmin) {
                const admTd = document.createElement('td');
                const sel = document.createElement('select');
                sel.className = 'input';
                sel.style.padding = '5px 8px';
                ['Available', 'Busy', 'On Break', 'Offline'].forEach((av) => {
                    const o = document.createElement('option');
                    o.value = av;
                    o.textContent = av;
                    if (s.availability === av) o.selected = true;
                    sel.appendChild(o);
                });
                sel.addEventListener('change', async () => {
                    try {
                        const res = await api(`/api/staff/${s.id}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ availability: sel.value })
                        });
                        showToast(res.message, 'success');
                        await loadStaff();
                    } catch (err) {
                        showToast(err.message, 'error');
                    }
                });
                admTd.appendChild(sel);
                tr.appendChild(admTd);
            }
            tbody.appendChild(tr);
        });
    }

    /* ---------- 12. Settings ---------- */
    async function loadSettings() {
        const data = await api('/api/settings');
        $('setBranchName').value = data.settings.branch_name || '';
        $('setBranchCode').value = data.settings.branch_code || '';
        $('setSmsEnabled').checked = data.settings.sms_notifications_enabled === 'true';
        $('setWhatsappEnabled').checked = data.settings.whatsapp_notifications_enabled === 'true';
        const isAdmin = state.user.role === 'admin';
        $('setBranchName').readOnly = !isAdmin;
        $('setBranchCode').readOnly = !isAdmin;
        $('setSmsEnabled').disabled = !isAdmin;
        $('setWhatsappEnabled').disabled = !isAdmin;

        const diag = $('sysDiagnostics');
        diag.replaceChildren();
        const rows = [
            ['Database Engine', `SQLite (${data.cEngine.databaseFile})`],
            ['C Source File', `${data.cEngine.sourceFile} (Preserved Unchanged)`],
            ['Compiled C Binary', `${data.cEngine.binaryFile} (${data.cEngine.binaryExists ? 'Ready' : 'Missing'})`],
            ['Circular Queue Capacity', `${data.settings.circular_queue_capacity || 50} slots`]
        ];
        rows.forEach(([k, v]) => {
            const r = document.createElement('div');
            r.className = 'diag-row';
            const kEl = document.createElement('strong');
            kEl.textContent = k;
            const vEl = document.createElement('span');
            vEl.textContent = v;
            r.append(kEl, vEl);
            diag.appendChild(r);
        });
    }

    /* ---------- Event Bindings ---------- */
    function bindEvents() {
        /* Login Role Tabs */
        document.querySelectorAll('.role-tab').forEach((tab) => {
            tab.addEventListener('click', () => {
                document.querySelectorAll('.role-tab').forEach((t) => t.classList.remove('active'));
                tab.classList.add('active');
            });
        });

        /* Demo Credential Quick-Fill */
        document.querySelectorAll('.demo-fill-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                $('loginUsername').value = btn.dataset.user;
                $('loginPassword').value = btn.dataset.pass;
                document.querySelectorAll('.role-tab').forEach((t) => {
                    t.classList.toggle('active', t.dataset.role === btn.dataset.role);
                });
            });
        });

        /* Show / Hide Password */
        $('togglePasswordBtn').addEventListener('click', () => {
            const inp = $('loginPassword');
            const isHidden = inp.type === 'password';
            inp.type = isHidden ? 'text' : 'password';
            $('eyeIconOpen').classList.toggle('hidden', isHidden);
            $('eyeIconClosed').classList.toggle('hidden', !isHidden);
        });

        /* Login Submit */
        $('loginForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            $('loginError').classList.add('hidden');
            const username = $('loginUsername').value.trim();
            const password = $('loginPassword').value;
            try {
                const res = await api('/api/auth/login', {
                    method: 'POST',
                    body: JSON.stringify({ username, password })
                });
                state.user = res.user;
                await loadServices();
                showAppShell();
                switchView('dashboard');
                showToast(`Welcome, ${state.user.fullName}!`, 'success');
            } catch (err) {
                $('loginError').textContent = err.message;
                $('loginError').classList.remove('hidden');
            }
        });

        /* Logout */
        $('logoutBtn').addEventListener('click', async () => {
            try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
            state.user = null;
            $('loginPassword').value = '';
            showLoginScreen();
            showToast('Logged out safely.');
        });

        /* Sidebar Navigation & Jump Buttons */
        document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
            btn.addEventListener('click', () => switchView(btn.dataset.view));
        });
        document.querySelectorAll('[data-jump]').forEach((btn) => {
            btn.addEventListener('click', () => switchView(btn.dataset.jump));
        });

        /* Mobile Sidebar Toggle */
        $('mobileMenuBtn').addEventListener('click', () => {
            $('sidebar').classList.add('open');
            $('sidebarBackdrop').classList.remove('hidden');
        });
        $('sidebarBackdrop').addEventListener('click', () => {
            $('sidebar').classList.remove('open');
            $('sidebarBackdrop').classList.add('hidden');
        });

        /* New Customer Registration */
        $('newCustomerForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            $('ncError').classList.add('hidden');
            try {
                await registerCustomer($('ncName').value, $('ncMobile').value, $('ncServiceCode').value, false);
            } catch (err) {
                $('ncError').textContent = err.message;
                $('ncError').classList.remove('hidden');
            }
        });

        /* Express Kiosk Form */
        $('kioskForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                await registerCustomer($('kioskName').value, '', $('kioskService').value, true);
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        /* Notification Bell & Dropdown */
        $('notifBellBtn').addEventListener('click', () => {
            $('notifDropdown').classList.toggle('hidden');
            loadNotifications();
        });
        $('notifMarkReadBtn').addEventListener('click', async () => {
            await api('/api/notifications/read', { method: 'POST' });
            await loadNotifications();
        });

        /* Voice Controls */
        $('voiceMuteBtn').textContent = state.voiceMuted ? 'Voice: MUTED' : 'Voice: ON';
        $('voiceVolume').value = String(state.voiceVolume);
        if ('speechSynthesis' in window) {
            populateVoices();
            window.speechSynthesis.onvoiceschanged = populateVoices;
        }
        $('voiceMuteBtn').addEventListener('click', () => {
            state.voiceMuted = !state.voiceMuted;
            localStorage.setItem('sbq_voice_muted', String(state.voiceMuted));
            $('voiceMuteBtn').textContent = state.voiceMuted ? 'Voice: MUTED' : 'Voice: ON';
        });
        $('voiceVolume').addEventListener('input', () => {
            state.voiceVolume = Number($('voiceVolume').value);
            localStorage.setItem('sbq_voice_vol', String(state.voiceVolume));
        });
        $('voiceSelect').addEventListener('change', () => {
            state.voiceName = $('voiceSelect').value;
            localStorage.setItem('sbq_voice_name', state.voiceName);
        });
        $('testVoiceBtn').addEventListener('click', () => {
            announceToken('CD-025', 2);
        });

        /* Waiting Queue Filters & 5 Staff Calling Controls */
        ['wqSearch', 'wqServiceFilter', 'wqStatusFilter'].forEach((id) => {
            $(id).addEventListener('input', () => loadWaitingQueue());
            $(id).addEventListener('change', () => loadWaitingQueue());
        });

        $('wqCallNextBtn').addEventListener('click', async () => {
            try {
                const cId = $('wqCounterSelect').value ? Number($('wqCounterSelect').value) : null;
                const res = await api('/api/queue/call-next', {
                    method: 'POST',
                    body: JSON.stringify({ serviceCode: $('wqServiceFilter').value, counterId: cId })
                });
                state.selectedTicket = res.ticket;
                showToast(res.message, 'success');
                const cNum = res.counter ? res.counter.counter_number : null;
                announceToken(res.ticket.token_number, cNum);
                notifyLiveDisplay();
                await loadWaitingQueue();
                await loadNotifications();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        $('wqRecallBtn').addEventListener('click', () => recallTicket(state.selectedTicket));

        const transitionSelected = async (nextStatus) => {
            if (!state.selectedTicket) {
                showToast('Select a token row in the queue first.', 'error');
                return;
            }
            try {
                const cId = $('wqCounterSelect').value ? Number($('wqCounterSelect').value) : null;
                const res = await api(`/api/tickets/${state.selectedTicket.id}/status`, {
                    method: 'POST',
                    body: JSON.stringify({ status: nextStatus, counterId: cId })
                });
                showToast(res.message, 'success');
                notifyLiveDisplay();
                await loadWaitingQueue();
                await loadNotifications();
            } catch (err) {
                showToast(err.message, 'error');
            }
        };

        $('wqSkipBtn').addEventListener('click', () => transitionSelected('Skipped'));
        $('wqStartBtn').addEventListener('click', () => transitionSelected('In Service'));
        $('wqCompleteBtn').addEventListener('click', () => transitionSelected('Completed'));

        /* Run Real C Circular Queue Binary */
        $('runCEngineBtn').addEventListener('click', async () => {
            $('cEngineOutput').textContent = 'Executing queue.exe...';
            try {
                const res = await api('/api/c-engine/run', {
                    method: 'POST',
                    body: JSON.stringify({ names: ['Aarav Mehta', 'Priya Sharma'] })
                });
                $('cEngineOutput').textContent = res.stdout;
                showToast('Executed queue.exe successfully.', 'success');
            } catch (err) {
                $('cEngineOutput').textContent = `Error: ${err.message}`;
                showToast(err.message, 'error');
            }
        });

        /* Counter Configuration */
        $('addCounterBtn').addEventListener('click', () => openCounterConfig(null));
        $('closeCounterConfigBtn').addEventListener('click', () => $('counterConfigPanel').classList.add('hidden'));
        $('counterConfigForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const id = $('cfgCounterId').value;
            const name = $('cfgCounterName').value.trim();
            const staffId = $('cfgCounterStaff').value ? Number($('cfgCounterStaff').value) : null;
            const status = $('cfgCounterStatus').value;
            const serviceCodes = Array.from($('cfgServicesCheckboxes').querySelectorAll('input:checked')).map((i) => i.value);

            try {
                if (id) {
                    const res = await api(`/api/counters/${id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ name, staffId, status, serviceCodes })
                    });
                    showToast(res.message, 'success');
                } else {
                    const res = await api('/api/counters', {
                        method: 'POST',
                        body: JSON.stringify({ name, staffId, serviceCodes })
                    });
                    showToast(res.message, 'success');
                }
                $('counterConfigPanel').classList.add('hidden');
                await loadCounters();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        /* History Filters */
        ['histSearch', 'histServiceFilter', 'histStatusFilter'].forEach((id) => {
            $(id).addEventListener('input', () => loadHistory());
            $(id).addEventListener('change', () => loadHistory());
        });

        /* Appointments */
        $('apptForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api('/api/appointments', {
                    method: 'POST',
                    body: JSON.stringify({
                        customerName: $('apptName').value,
                        mobile: $('apptMobile').value,
                        serviceCode: $('apptService').value,
                        preferredDate: $('apptDate').value,
                        timeSlot: $('apptSlot').value
                    })
                });
                showToast(res.message, 'success');
                $('apptName').value = '';
                $('apptMobile').value = '';
                await loadAppointments();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        /* Reports Print */
        $('printReportBtn').addEventListener('click', () => window.print());

        /* Star Picker & Feedback */
        document.querySelectorAll('.star-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const val = Number(btn.dataset.val);
                $('fbRating').value = String(val);
                document.querySelectorAll('.star-btn').forEach((b) => {
                    b.classList.toggle('active', Number(b.dataset.val) <= val);
                });
            });
        });

        $('feedbackForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api('/api/feedback', {
                    method: 'POST',
                    body: JSON.stringify({
                        tokenNumber: $('fbToken').value,
                        customerName: $('fbName').value,
                        serviceName: $('fbService').value,
                        rating: Number($('fbRating').value),
                        experience: $('fbExperience').value,
                        comment: $('fbComment').value
                    })
                });
                showToast(res.message, 'success');
                $('fbToken').value = '';
                $('fbName').value = '';
                $('fbComment').value = '';
                await loadFeedback();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        /* Staff Management */
        $('toggleAddStaffBtn').addEventListener('click', () => {
            $('addStaffCard').classList.toggle('hidden');
        });
        $('addStaffForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api('/api/staff', {
                    method: 'POST',
                    body: JSON.stringify({
                        fullName: $('stFullName').value,
                        staffCode: $('stCode').value,
                        username: $('stUsername').value,
                        password: $('stPassword').value,
                        role: $('stRole').value,
                        assignedCounterId: $('stCounter').value ? Number($('stCounter').value) : null
                    })
                });
                showToast(res.message, 'success');
                $('addStaffForm').reset();
                $('addStaffCard').classList.add('hidden');
                await loadStaff();
            } catch (err) {
                showToast(err.message, 'error');
            }
        });

        /* Settings */
        $('settingsForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const res = await api('/api/settings', {
                    method: 'PATCH',
                    body: JSON.stringify({
                        branch_name: $('setBranchName').value,
                        branch_code: $('setBranchCode').value,
                        sms_notifications_enabled: String($('setSmsEnabled').checked),
                        whatsapp_notifications_enabled: String($('setWhatsappEnabled').checked)
                    })
                });
                showToast(res.message, 'success');
            } catch (err) {
                showToast(err.message, 'error');
            }
        });
    }

    /* ---------- Init ---------- */
    async function init() {
        bindEvents();
        try {
            const me = await api('/api/auth/me');
            state.user = me.user;
            await loadServices();
            showAppShell();
            switchView('dashboard');
            loadNotifications();
            setInterval(loadNotifications, 8000);
        } catch {
            showLoginScreen();
        }
    }

    init();
})();
