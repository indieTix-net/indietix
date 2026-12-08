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

    function render(data) {
        if (data.venueName) {
            $('mr-venue').textContent = `Reserve a seat at ${data.venueName}`;
            document.title = `Reserve a seat · ${data.venueName}`;
        }
        const m = data.member;
        $('mr-member').textContent = `${m.firstName ? `${m.firstName} · ` : ''}${m.planName} · ${m.allowanceText}`;
        show('mr-loading', false);
        if (data.problem) return problem(`You can't reserve right now: ${data.problem.message}.`);
        show('mr-main', true);
        const list = $('mr-list');
        list.innerHTML = '';
        const usable = data.showings.filter((s) => !s.blocked);
        if (usable.length === 0) {
            $('mr-empty').textContent = `No showings to reserve through ${dateWords(m.paidThrough)}. Check back once new showtimes are posted.`;
            show('mr-empty', true);
            return;
        }
        show('mr-empty', false);
        let lastDay = '';
        for (const s of usable) {
            const day = dayWords(s.startsAt);
            if (day !== lastDay) { list.appendChild(el('div', 'mr-day', day)); lastDay = day; }
            const row = el('div', `mr-show${s.reserved ? ' is-reserved' : ''}`);
            const text = el('div', 'mr-show-text');
            text.appendChild(el('div', 'mr-show-title', `${s.title} · ${timeWords(s.startsAt)}`));
            let note;
            if (s.reserved) note = s.guestReserved ? 'Reserved for you and a guest' : 'Reserved';
            else if (s.soldOut) note = 'Sold out';
            else if (s.remaining < 1) note = 'No admissions left that period';
            else note = `${s.remaining} admission${s.remaining === 1 ? '' : 's'} left that period${s.seatsLeft !== null && s.seatsLeft <= 10 ? ` · ${s.seatsLeft} seat${s.seatsLeft === 1 ? '' : 's'} left` : ''}`;
            text.appendChild(el('div', 'mr-show-note', note));
            row.appendChild(text);
            if (!s.reserved && !s.soldOut && s.remaining > 0) {
                const actions = el('div', 'mr-show-actions');
                actions.appendChild(reserveButton(s, false, 'Reserve'));
                if (m.guestsAllowed && s.remaining > 1 && (s.seatsLeft === null || s.seatsLeft > 1)) actions.appendChild(reserveButton(s, true, 'Reserve + guest'));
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
