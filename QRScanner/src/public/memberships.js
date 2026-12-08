// memberships.js -- the Memberships page: plans (what a membership covers
// and its admissions per period) and members (one pass QR each, its status,
// paid-through date and admissions). Backed by /api/memberships/* (see
// "MEMBERSHIPS" in app.mjs and utils/memberships.mjs).
(function() {
    'use strict';

    const API_URL = window.INDIETIX_API_URL;
    const $ = (id) => document.getElementById(id);
    const STATUS_WORDS = { active: 'Active', past_due: 'Payment overdue', paused: 'Paused', cancelled: 'Cancelled', ended: 'Ended' };
    const COVERS_WORDS = { movie: 'Movies', event: 'Events', both: 'Movies and events' };
    let plans = [];
    let page = 1;
    let total = 0;
    const PAGE_SIZE = 50;

    async function api(method, path, body) {
        const response = await fetch(`${API_URL}${path}`, {
            method,
            headers: { 'Authorization': `Bearer ${localStorage.getItem('authToken')}`, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        let data = {};
        try { data = await response.json(); } catch (e) { /* no body */ }
        if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
        return data;
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }
    const TEXT_REASONS = {
        sms_disabled: 'Not texted: texting is off for this venue.',
        no_consent: 'Not texted: this phone hasn\'t agreed to texts from the venue.'
    };
    function button(label, className, onClick) {
        const b = el('button', `btn btn-sm ${className}`, label);
        b.type = 'button';
        b.addEventListener('click', onClick);
        return b;
    }
    const intOrBlank = (v) => (v === '' || v === null ? null : Number(v));
    const dateWords = (s) => {
        if (!s) return '';
        const [y, m, d] = s.slice(0, 10).split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    };
    function venueToday() {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    }
    function addMonths(s, n) {
        const [y, m, d] = s.split('-').map(Number);
        const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
        return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
    }
    const fail = (error) => UIDialogs.showMessage({ type: 'error', title: 'Memberships', message: error.message });

    // ---- plans ----
    function planSummary(p) {
        const bits = [COVERS_WORDS[p.covers], p.allowanceText];
        if (p.dailyCap) bits.push(`at most ${p.dailyCap} a day`);
        if (p.guestsAllowed) bits.push('guest allowed');
        if (p.termMonths) bits.push(`${p.termMonths}-month term`);
        if (p.squarePlanId) bits.push('billed by Square');
        return bits.join(' · ');
    }

    async function loadPlans() {
        const data = await api('GET', '/api/memberships/plans');
        plans = data.plans;
        $('ms-off').hidden = data.enabled;
        const list = $('ms-plans');
        list.innerHTML = '';
        if (plans.length === 0) list.appendChild(el('p', 'text-muted', 'No plans yet. Add one to start making member passes.'));
        for (const p of plans) {
            const row = el('div', `ms-row${p.active ? '' : ' inactive'}`);
            const main = el('div', 'ms-row-main');
            const title = el('div', 'ms-row-title', p.name);
            if (!p.active) title.appendChild(el('span', 'ms-badge ended', 'Off'));
            main.appendChild(title);
            main.appendChild(el('div', 'ms-row-sub', `${planSummary(p)} · ${p.passCount} member${p.passCount === 1 ? '' : 's'}`));
            row.appendChild(main);
            row.appendChild(button('Edit', 'btn-outline-secondary', () => openPlanForm(p)));
            list.appendChild(row);
        }
        for (const select of [$('pass-plan'), $('ms-filter-plan')]) {
            const keep = select.value;
            const first = select.id === 'ms-filter-plan' ? '<option value="">All plans</option>' : '';
            select.innerHTML = first;
            for (const p of plans) {
                if (select.id === 'pass-plan' && !p.active) continue;
                const o = el('option', null, p.name);
                o.value = p.id;
                select.appendChild(o);
            }
            select.value = keep;
        }
    }

    // ---- Square subscription plans (MEMBERSHIP SQUARE SYNC) ----
    let squarePlans = null;
    async function loadSquarePlans(selected) {
        const select = $('plan-square');
        if (squarePlans === null) {
            try {
                const data = await api('GET', '/api/memberships/square-plans');
                squarePlans = data.plans;
                $('plan-square-note').textContent = data.problem || 'Members who buy this Square subscription get a pass automatically, within 15 minutes.';
            } catch (error) { squarePlans = []; $('plan-square-note').textContent = error.message; }
        }
        select.innerHTML = '<option value="">None (members added by hand)</option>';
        for (const sp of squarePlans) {
            const o = el('option', null, `${sp.name}${sp.variations.length ? ` (${sp.variations.map((v) => v.name).join(', ')})` : ''}`);
            o.value = sp.id;
            select.appendChild(o);
        }
        if (selected && !squarePlans.some((sp) => sp.id === selected)) {
            const o = el('option', null, `${selected} (not found in Square)`);
            o.value = selected;
            select.appendChild(o);
        }
        select.value = selected || '';
    }

    function openPlanForm(p) {
        $('ms-plan-form').hidden = false;
        $('ms-plan-form-title').textContent = p ? `Edit ${p.name}` : 'Add plan';
        $('plan-id').value = p ? p.id : '';
        $('plan-name').value = p ? p.name : '';
        $('plan-covers').value = p ? p.covers : 'movie';
        $('plan-count').value = p ? p.allowanceCount : 2;
        $('plan-period').value = p ? p.allowancePeriod : 'month';
        $('plan-cap').value = p && p.dailyCap ? p.dailyCap : '';
        $('plan-term').value = p && p.termMonths ? p.termMonths : '';
        $('plan-description').value = p ? p.description : '';
        $('plan-guests').checked = p ? p.guestsAllowed : false;
        $('plan-active').checked = p ? p.active : true;
        loadSquarePlans(p ? p.squarePlanId : null);
        $('plan-name').focus();
    }

    $('ms-add-plan').addEventListener('click', () => openPlanForm(null));
    $('ms-plan-cancel').addEventListener('click', () => { $('ms-plan-form').hidden = true; });
    $('ms-plan-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = $('plan-id').value;
        const body = {
            name: $('plan-name').value.trim(), covers: $('plan-covers').value,
            allowanceCount: intOrBlank($('plan-count').value), allowancePeriod: $('plan-period').value,
            dailyCap: intOrBlank($('plan-cap').value), termMonths: intOrBlank($('plan-term').value),
            description: $('plan-description').value.trim(), guestsAllowed: $('plan-guests').checked, active: $('plan-active').checked,
            squarePlanId: $('plan-square').value || null
        };
        if (!body.name) return UIDialogs.fieldError($('plan-name'), 'Give the plan a name');
        try {
            await api(id ? 'PUT' : 'POST', id ? `/api/memberships/plans/${id}` : '/api/memberships/plans', body);
            $('ms-plan-form').hidden = true;
            await loadPlans();
        } catch (error) { fail(error); }
    });

    // ---- members ----
    async function loadPasses() {
        const params = new URLSearchParams({ page, pageSize: PAGE_SIZE });
        if ($('ms-search').value.trim()) params.set('search', $('ms-search').value.trim());
        if ($('ms-filter-plan').value) params.set('planId', $('ms-filter-plan').value);
        if ($('ms-filter-status').value) params.set('status', $('ms-filter-status').value);
        const data = await api('GET', `/api/memberships/passes?${params}`);
        total = data.total;
        const list = $('ms-passes');
        list.innerHTML = '';
        if (data.passes.length === 0) list.appendChild(el('p', 'text-muted', total === 0 && !params.has('search') ? 'No members yet.' : 'No members match.'));
        for (const m of data.passes) {
            const row = el('div', 'ms-row');
            const main = el('div', 'ms-row-main');
            const title = el('div', 'ms-row-title', m.holderName);
            title.appendChild(el('span', `ms-badge ${m.status}`, STATUS_WORDS[m.status] || m.status));
            main.appendChild(title);
            main.appendChild(el('div', 'ms-row-sub', [m.planName, `paid through ${dateWords(m.paidThrough)}`, m.holderEmail, m.holderPhone].filter(Boolean).join(' · ')));
            row.appendChild(main);
            row.appendChild(button('Open', 'btn-outline-secondary', () => openPass(m.id)));
            list.appendChild(row);
        }
        const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        $('ms-page-info').textContent = `Page ${page} of ${pages} · ${total} member${total === 1 ? '' : 's'}`;
        $('ms-prev').disabled = page <= 1;
        $('ms-next').disabled = page >= pages;
    }

    let searchTimer = null;
    $('ms-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { page = 1; loadPasses().catch(fail); }, 300); });
    $('ms-filter-plan').addEventListener('change', () => { page = 1; loadPasses().catch(fail); });
    $('ms-filter-status').addEventListener('change', () => { page = 1; loadPasses().catch(fail); });
    $('ms-prev').addEventListener('click', () => { page -= 1; loadPasses().catch(fail); });
    $('ms-next').addEventListener('click', () => { page += 1; loadPasses().catch(fail); });

    $('ms-sync').addEventListener('click', async (e) => {
        e.target.disabled = true;
        try {
            const r = await api('POST', '/api/memberships/sync');
            const sent = r.passes && r.passes.sent ? `; ${r.passes.sent} pass${r.passes.sent === 1 ? '' : 'es'} sent` : '';
            const words = r.skipped ? r.skipped : `${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged${sent}`;
            await UIDialogs.showMessage({ type: 'success', title: 'Synced with Square', message: `Members from Square subscriptions: ${words}.` });
            await Promise.all([loadPasses(), loadPlans()]);
        } catch (error) { fail(error); } finally { e.target.disabled = false; }
    });

    $('ms-add-pass').addEventListener('click', () => {
        if (!plans.some((p) => p.active)) return UIDialogs.showMessage({ type: 'info', title: 'Add a plan first', message: 'A member needs a plan. Add one under Plans.' });
        const form = $('ms-pass-form');
        form.hidden = false;
        form.reset();
        $('pass-start').value = venueToday();
        $('pass-paid').value = addMonths(venueToday(), 1);
        $('pass-name').focus();
    });
    $('ms-pass-cancel').addEventListener('click', () => { $('ms-pass-form').hidden = true; });
    $('ms-pass-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!$('pass-name').value.trim()) return UIDialogs.fieldError($('pass-name'), 'The member’s name is required');
        try {
            const { pass } = await api('POST', '/api/memberships/passes', {
                planId: Number($('pass-plan').value), holderName: $('pass-name').value.trim(), holderEmail: $('pass-email').value.trim(),
                holderPhone: $('pass-phone').value.trim(), startsOn: $('pass-start').value, paidThrough: $('pass-paid').value, notes: $('pass-notes').value.trim()
            });
            $('ms-pass-form').hidden = true;
            await Promise.all([loadPasses(), loadPlans()]);
            openPass(pass.id);
        } catch (error) { fail(error); }
    });

    // ---- one member ----
    async function openPass(id) {
        let pass, qr;
        try {
            [{ pass }, qr] = await Promise.all([api('GET', `/api/memberships/passes/${id}`), api('GET', `/api/memberships/passes/${id}/qr`)]);
        } catch (error) { return fail(error); }
        const box = $('ms-detail');
        box.hidden = false;
        box.innerHTML = '';
        const header = el('div', 'section-header');
        header.appendChild(el('h4', null, pass.holderName));
        header.appendChild(el('p', 'text-muted', [pass.planName, pass.plan ? pass.plan.allowanceText : '', pass.source === 'manual' ? 'added by hand' : 'Square subscription'].filter(Boolean).join(' · ')));
        box.appendChild(header);

        const grid = el('div', 'ms-detail-grid');
        const qrBox = el('div', 'ms-qr');
        const img = el('img');
        img.src = qr.dataUrl;
        img.alt = `Member pass QR code for ${pass.holderName}`;
        qrBox.appendChild(img);
        const dl = el('div');
        dl.appendChild(button('Download QR', 'btn-outline-secondary', () => {
            const a = document.createElement('a');
            a.href = qr.dataUrl;
            a.download = `member-pass-${pass.holderName.replace(/[^A-Za-z0-9]+/g, '-')}.png`;
            a.click();
        }));
        // ---- PASS DELIVERY: email (PDF) + text when they've agreed to texts ----
        const sendButton = button(pass.passSentAt ? 'Resend pass' : 'Send pass', 'btn-outline-primary', async () => {
            sendButton.disabled = true;
            try {
                const r = await api('POST', `/api/memberships/passes/${pass.id}/send`);
                const how = [r.emailed && `emailed to ${pass.holderEmail}`, r.texted && `texted to ${pass.holderPhone}`].filter(Boolean).join(' and ');
                const notes = [];
                if (r.emailError) notes.push(`Not emailed: ${r.emailError}.`);
                if (pass.holderPhone && !r.texted) notes.push(TEXT_REASONS[r.textReason] || 'Not texted.');
                await UIDialogs.showMessage({ type: 'success', title: 'Pass sent', message: `The pass was ${how}.`, details: notes.join(' ') || undefined });
                openPass(pass.id);
            } catch (error) { fail(error); } finally { sendButton.disabled = false; }
        });
        if (!pass.holderEmail && !pass.holderPhone) sendButton.disabled = true;
        dl.appendChild(sendButton);
        qrBox.appendChild(dl);
        qrBox.appendChild(el('p', 'text-muted ms-sent', pass.passSentAt
            ? `Sent ${new Date(pass.passSentAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} by ${pass.passSentVia === 'email+text' ? 'email and text' : pass.passSentVia}`
            : (pass.holderEmail || pass.holderPhone ? 'Pass not sent yet' : 'Add an email or phone to send the pass')));
        grid.appendChild(qrBox);

        const fields = el('div', 'ms-detail-fields');
        const standing = pass.problem ? pass.problem.message : `Works at the door. ${pass.thisPeriod ? `${pass.thisPeriod.used} used, ${pass.thisPeriod.remaining} left this period (since ${dateWords(pass.thisPeriod.periodStart)}).` : ''}`;
        fields.appendChild(el('p', pass.problem ? 'text-danger' : '', standing));
        const form = el('form', 'row g-2');
        form.innerHTML = `
            <div class="col-md-6"><label class="form-label" for="d-name">Name</label><input class="form-control form-control-sm" id="d-name" maxlength="200"></div>
            <div class="col-md-6"><label class="form-label" for="d-status">Status</label><select class="form-select form-select-sm" id="d-status"></select></div>
            <div class="col-md-6"><label class="form-label" for="d-email">Email</label><input type="email" class="form-control form-control-sm" id="d-email"></div>
            <div class="col-md-6"><label class="form-label" for="d-phone">Phone</label><input type="tel" class="form-control form-control-sm" id="d-phone"></div>
            <div class="col-6"><label class="form-label" for="d-start">Starts</label><input type="date" class="form-control form-control-sm" id="d-start"></div>
            <div class="col-6"><label class="form-label" for="d-paid">Paid through</label><input type="date" class="form-control form-control-sm" id="d-paid"></div>
            <div class="col-12"><label class="form-label" for="d-notes">Notes</label><input class="form-control form-control-sm" id="d-notes" maxlength="2000"></div>
            <div class="col-12 ms-form-buttons"><button type="submit" class="btn btn-sm btn-primary">Save</button></div>`;
        fields.appendChild(form);
        grid.appendChild(fields);
        box.appendChild(grid);
        const status = form.querySelector('#d-status');
        for (const [value, label] of Object.entries(STATUS_WORDS)) { const o = el('option', null, label); o.value = value; status.appendChild(o); }
        form.querySelector('#d-name').value = pass.holderName;
        status.value = pass.status;
        form.querySelector('#d-email').value = pass.holderEmail;
        form.querySelector('#d-phone').value = pass.holderPhone;
        form.querySelector('#d-start').value = pass.startsOn;
        form.querySelector('#d-paid').value = pass.paidThrough;
        form.querySelector('#d-notes').value = pass.notes;
        const squareBilled = pass.source === 'square';
        if (squareBilled) {
            for (const id of ['#d-status', '#d-start', '#d-paid']) form.querySelector(id).disabled = true;
            fields.insertBefore(el('p', 'text-muted', 'Billed through Square: pause, cancel or change it in Square, and IndieTix follows within 15 minutes (or use Sync now).'), form);
        }
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const body = {
                    holderName: form.querySelector('#d-name').value.trim(),
                    holderEmail: form.querySelector('#d-email').value.trim(), holderPhone: form.querySelector('#d-phone').value.trim(),
                    notes: form.querySelector('#d-notes').value.trim()
                };
                if (!squareBilled) Object.assign(body, { status: status.value, startsOn: form.querySelector('#d-start').value, paidThrough: form.querySelector('#d-paid').value });
                await api('PUT', `/api/memberships/passes/${pass.id}`, body);
                await loadPasses();
                await openPass(pass.id);
            } catch (error) { fail(error); }
        });

        // ---- RESERVATIONS: hold a seat at an upcoming showing (paid period only) ----
        box.appendChild(await reservePanel(pass));

        const uses = el('div', 'ms-uses');
        uses.appendChild(el('h5', null, 'Admissions and reservations'));
        if (pass.uses.length === 0) uses.appendChild(el('p', 'text-muted', 'None yet.'));
        for (const u of pass.uses) {
            const row = el('div', `ms-use${u.voidedAt ? ' voided' : ''}`);
            const pending = u.reserved && !u.checkedIn;
            const state = u.voidedAt ? `undone by ${u.voidedBy || 'staff'}` : (u.reserved ? (u.checkedIn ? 'reserved, checked in' : 'reserved') : '');
            row.appendChild(el('div', 'ms-use-main', [u.title, u.showing, u.guest ? 'guest' : 'member', state].filter(Boolean).join(' · ')));
            if (!u.voidedAt) {
                row.appendChild(button(pending ? 'Cancel reservation' : 'Undo', 'btn-outline-danger', async () => {
                    const ok = await UIDialogs.showConfirm(pending
                        ? { title: 'Cancel this reservation?', message: 'Reservations are final for members; only the main login can cancel one. The admission goes back to the member and the seat is released.', confirmText: 'Cancel reservation', danger: true }
                        : { title: 'Undo this admission?', message: 'The admission goes back to the member and its $0 ticket is cancelled.', confirmText: 'Undo admission', danger: true });
                    if (!ok) return;
                    try { await api('POST', `/api/memberships/uses/${u.id}/void`); await openPass(pass.id); } catch (error) { fail(error); }
                }));
            }
            uses.appendChild(row);
        }
        box.appendChild(uses);
        box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // The upcoming showings this member can reserve, as a short form under
    // their record. The server re-checks everything (seats, admissions,
    // paid period) when Reserve is pressed.
    const periodWords = (s) => (s.periodEnd && s.periodEnd !== s.periodStart ? `${dateWords(s.periodStart)} to ${dateWords(s.periodEnd)}` : 'that day');
    const showingWords = (s) => {
        const notes = [];
        if (s.reservedMember || s.admittedAt) notes.push('already reserved');
        else if (s.blocked) notes.push(s.blocked);
        else if (s.seatsLeft !== null && s.seatsLeft < 1) notes.push('sold out');
        else if (s.remaining < 1) notes.push(`no admissions left ${periodWords(s)}`);
        else if (s.dailyFull) notes.push('daily limit reached that day');
        else {
            if (s.seatsLeft !== null) notes.push(`${s.seatsLeft} seat${s.seatsLeft === 1 ? '' : 's'} left`);
            notes.push(`${s.remaining} admission${s.remaining === 1 ? '' : 's'} left ${periodWords(s)}`);
        }
        return `${s.title} · ${s.label}${notes.length ? ` (${notes.join(', ')})` : ''}`;
    };
    async function reservePanel(pass) {
        const panel = el('div', 'ms-reserve');
        panel.appendChild(el('h5', null, 'Reserve a seat'));
        let data;
        try { data = await api('GET', `/api/memberships/passes/${pass.id}/reservable`); } catch (error) {
            panel.appendChild(el('p', 'text-muted', error.message));
            return panel;
        }
        if (data.problem) { panel.appendChild(el('p', 'text-muted', `Can't reserve: ${data.problem.message}.`)); return panel; }
        const open = data.showings.filter((s) => !s.blocked && !s.reservedMember && !s.admittedAt && !(s.seatsLeft !== null && s.seatsLeft < 1) && s.remaining > 0 && !s.dailyFull);
        if (open.length === 0) {
            panel.appendChild(el('p', 'text-muted', `No showings to reserve through ${dateWords(data.member.paidThrough)} (paid through).`));
            return panel;
        }
        const row = el('div', 'ms-reserve-row');
        const select = el('select', 'form-select form-select-sm');
        select.setAttribute('aria-label', 'Showing to reserve');
        for (const s of data.showings) {
            const o = el('option', null, showingWords(s));
            o.value = s.id;
            o.disabled = !open.includes(s);
            select.appendChild(o);
        }
        select.value = String(open[0].id);
        row.appendChild(select);
        let guestBox = null;
        if (data.member.guestsAllowed) {
            const label = el('label', 'ms-reserve-guest');
            guestBox = el('input');
            guestBox.type = 'checkbox';
            label.appendChild(guestBox);
            label.appendChild(document.createTextNode(' With a guest'));
            row.appendChild(label);
        }
        const go = button('Reserve', 'btn-primary', async () => {
            const s = data.showings.find((x) => String(x.id) === select.value);
            const guest = Boolean(guestBox && guestBox.checked);
            const ok = await UIDialogs.showConfirm({
                title: 'Reserve this showing?',
                message: `${s.title}, ${s.label}, for ${pass.holderName}${guest ? ' and a guest' : ''}. This uses ${guest ? 'two admissions' : 'one admission'} now, and reservations are final.`,
                confirmText: 'Reserve'
            });
            if (!ok) return;
            go.disabled = true;
            try {
                const r = await api('POST', `/api/memberships/passes/${pass.id}/reservations`, { showingId: s.id, guest });
                await UIDialogs.showMessage({ type: 'success', title: 'Reserved', message: `${r.showing.title}, ${r.showing.label}${guest ? ', with a guest' : ''}. ${r.emailed ? `Confirmation emailed to ${pass.holderEmail}.` : 'No confirmation email (no email on file, or no sender email set).'}` });
                await openPass(pass.id);
            } catch (error) { fail(error); } finally { go.disabled = false; }
        });
        row.appendChild(go);
        // A guest needs a second admission in that period and a second seat.
        const syncGuest = () => {
            if (!guestBox) return;
            const s = data.showings.find((x) => String(x.id) === select.value);
            const can = s && s.remaining >= 2 && (s.seatsLeft === null || s.seatsLeft >= 2);
            guestBox.disabled = !can;
            if (!can) guestBox.checked = false;
        };
        select.addEventListener('change', syncGuest);
        syncGuest();
        panel.appendChild(row);
        const m = data.member;
        panel.appendChild(el('p', 'text-muted small', `${m.allowanceCount} admission${m.allowanceCount === 1 ? '' : 's'} ${m.periodRule}${m.dailyCap ? `, up to ${m.dailyCap} a day` : ''}, ${m.guestsAllowed ? 'guest allowed (uses an admission)' : 'no guests'}. Only showings through ${dateWords(m.paidThrough)} (paid through). Members can also reserve from the link in their pass email.`));
        return panel;
    }

    Promise.all([loadPlans(), loadPasses()]).catch(fail);
})();
