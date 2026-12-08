// member-reserve.js -- the members' Reserve a seat page. Reads ?client=,
// ?pass= and ?t= (the signed link from the pass email), lists the upcoming
// showings the membership covers through its paid-through date, and
// reserves one (optionally with a guest). API: /api/public/member-reserve.
(function () {
    'use strict';

    const API_URL = window.INDIETIX_API_URL;
    const $ = (id) => document.getElementById(id);
    const params = new URLSearchParams(window.location.search);
    const key = { client: params.get('client') || '', pass: params.get('pass') || '', t: params.get('t') || '' };

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }
    const show = (id, on) => $(id).classList.toggle('d-none', !on);
    function problem(message) {
        show('mr-loading', false);
        show('mr-main', false);
        $('mr-problem').textContent = message;
        show('mr-problem', true);
    }
    const dayWords = (startsAt) => {
        const [y, m, d] = startsAt.slice(0, 10).split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    };
    const timeWords = (startsAt) => {
        const [h, min] = startsAt.slice(11, 16).split(':').map(Number);
        return new Date(2000, 0, 1, h, min).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    };
    const dateWords = (s) => {
        const [y, m, d] = s.slice(0, 10).split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
    };

    async function request(method, body) {
        const url = method === 'GET'
            ? `${API_URL}/api/public/member-reserve?${new URLSearchParams(key)}`
            : `${API_URL}/api/public/member-reserve`;
        const response = await fetch(url, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify({ ...key, ...body }) : undefined
        });
        let data = {};
        try { data = await response.json(); } catch (e) { /* no body */ }
        if (!response.ok) throw new Error(data.error || 'Something went wrong. Please try again in a moment.');
        return data;
    }

    const shortDate = (s) => {
        const [y, m, d] = s.slice(0, 10).split('-').map(Number);
        return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    };
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    // The plan's rules, as the server applies them when Reserve is pressed.
    function rulesText(m) {
        const parts = [`${plural(m.allowanceCount, 'admission')} ${m.periodRule}`];
        if (m.dailyCap) parts.push(`up to ${m.dailyCap} a day`);
        parts.push(m.guestsAllowed ? 'a guest can come with you (uses one of your admissions)' : 'no guests on this plan');
        parts.push(`showings through ${dateWords(m.paidThrough)} (paid through)`);
        return `${m.planName}: ${parts.join('; ')}.`;
    }

    // Why a showing can't be reserved, or null when it can.
    function notReservable(s) {
        if (s.reserved) return s.guestReserved ? 'Reserved for you and a guest' : 'Reserved';
        if (s.soldOut) return 'Sold out';
        if (s.remaining < 1) return 'No admissions left in this period';
        if (s.dailyFull) return 'You already have a show this day (daily limit)';
        return null;
    }

    function render(data) {
        if (data.venueName) {
            $('mr-venue').textContent = `Reserve a seat at ${data.venueName}`;
            document.title = `Reserve a seat · ${data.venueName}`;
        }
        const m = data.member;
        $('mr-member').textContent = m.firstName ? `Hi ${m.firstName}` : '';
        show('mr-loading', false);
        if (data.problem) return problem(`You can't reserve right now: ${data.problem.message}.`);
        show('mr-main', true);
        $('mr-rules').textContent = rulesText(m);
        const list = $('mr-list');
        list.innerHTML = '';
        const usable = data.showings.filter((s) => !s.blocked);
        if (usable.length === 0) {
            $('mr-empty').textContent = `No showings to reserve through ${dateWords(m.paidThrough)}. Check back once new showtimes are posted.`;
            show('mr-empty', true);
            return;
        }
        show('mr-empty', false);
        let lastPeriod = '';
        let lastDay = '';
        for (const s of usable) {
            const period = `${s.periodStart}|${s.periodEnd}`;
            if (period !== lastPeriod) {
                const head = el('div', 'mr-period');
                head.appendChild(el('span', 'mr-period-dates', s.periodEnd && s.periodEnd !== s.periodStart ? `${shortDate(s.periodStart)} – ${shortDate(s.periodEnd)}` : shortDate(s.periodStart)));
                head.appendChild(el('span', `mr-period-left${s.remaining < 1 ? ' is-empty' : ''}`, `${s.remaining} of ${m.allowanceCount} admissions left`));
                list.appendChild(head);
                lastPeriod = period;
                lastDay = '';
            }
            const day = dayWords(s.startsAt);
            if (day !== lastDay) { list.appendChild(el('div', 'mr-day', day)); lastDay = day; }
            const why = notReservable(s);
            const row = el('div', `mr-show${s.reserved ? ' is-reserved' : ''}${why && !s.reserved ? ' is-off' : ''}`);
            const text = el('div', 'mr-show-text');
            text.appendChild(el('div', 'mr-show-title', `${s.title} · ${timeWords(s.startsAt)}`));
            const fewSeats = s.seatsLeft !== null && s.seatsLeft <= 10 ? plural(s.seatsLeft, 'seat') + ' left' : '';
            text.appendChild(el('div', 'mr-show-note', why || fewSeats || ' '));
            row.appendChild(text);
            if (!why) {
                const actions = el('div', 'mr-show-actions');
                actions.appendChild(reserveButton(s, false, 'Reserve'));
                // A guest takes a second admission and a second seat.
                if (m.guestsAllowed) {
                    const guestWhy = s.remaining < 2 ? 'Only 1 admission left in this period' : (s.seatsLeft !== null && s.seatsLeft < 2 ? 'Only 1 seat left' : null);
                    const g = reserveButton(s, true, 'Reserve + guest');
                    if (guestWhy) { g.disabled = true; g.title = guestWhy; }
                    actions.appendChild(g);
                }
                row.appendChild(actions);
            }
            list.appendChild(row);
        }
    }

    function reserveButton(s, guest, label) {
        const b = el('button', `btn btn-sm ${guest ? 'btn-outline-primary' : 'btn-primary'}`, label);
        b.type = 'button';
        b.addEventListener('click', async () => {
            const sure = await UIDialogs.showConfirm({
                title: 'Reserve this showing?',
                message: `${s.title}, ${dayWords(s.startsAt)} at ${timeWords(s.startsAt)}${guest ? ', for you and a guest' : ''}. This uses ${guest ? 'two admissions' : 'one admission'} now, and reservations are final.`,
                confirmText: 'Reserve'
            });
            if (!sure) return;
            document.querySelectorAll('.mr-show button').forEach((x) => { x.disabled = true; });
            show('mr-done', false);
            try {
                const r = await request('POST', { showingId: s.id, guest });
                const done = $('mr-done');
                done.textContent = `Reserved: ${r.showing.title}, ${dayWords(r.showing.startsAt)} at ${timeWords(r.showing.startsAt)}${guest ? ', with a guest' : ''}.${r.emailed ? ' A confirmation is on its way by email.' : ''}`;
                show('mr-done', true);
                render(await request('GET'));
                done.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } catch (error) {
                await UIDialogs.showMessage({ type: 'error', title: 'Not reserved', message: error.message });
                render(await request('GET').catch(() => ({ member: {}, showings: [], problem: { message: error.message } })));
            }
        });
        return b;
    }

    if (!key.client || !key.pass || !key.t) {
        problem('This reservation link isn\'t complete. Open it from your member pass email.');
        return;
    }
    request('GET').then(render).catch((error) => problem(error.message));
})();
