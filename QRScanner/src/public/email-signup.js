// email-signup.js — public, no-login email list signup page.
//
// URL contract: /email-signup.html?client={clientId}
// The emailed confirmation link adds &confirm={token}: nobody is added to
// the list until they open it.
// Reached via a QR code at the box office -- no per-user token, since
// nobody's been identified yet (they're about to submit their own email).
// Same public-route family as opt-in.html: the client is required because
// this page has no JWT and the API is multi-tenant.
(function () {
    'use strict';

    const API_URL = window.INDIETIX_API_URL;

    function getClientIdFromUrl() {
        return new URLSearchParams(window.location.search).get('client');
    }

    const els = {
        form:         document.getElementById('signup-form'),
        emailInput:   document.getElementById('email-input'),
        emailError:   document.getElementById('email-error'),
        submitButton: document.getElementById('submit-button'),
        submitError:  document.getElementById('submit-error'),
        stateForm:    document.getElementById('state-form'),
        stateSuccess: document.getElementById('state-success'),
        venueName:    document.getElementById('signup-venue-name')
    };

    const clientId = getClientIdFromUrl();
    const confirmToken = new URLSearchParams(window.location.search).get('confirm');

    function showDone(heading, text) {
        document.getElementById('success-heading').textContent = heading;
        document.getElementById('success-text').textContent = text;
        els.stateForm.classList.add('d-none');
        els.stateSuccess.classList.remove('d-none');
    }

    // ---- CONFIRMATION LINK ----
    if (confirmToken && clientId) {
        els.stateForm.classList.add('d-none');
        fetch(`${API_URL}/api/public/email-signup/confirm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client: clientId, token: confirmToken })
        }).then(r => r.json()).then(data => {
            if (data.venueName) els.venueName.textContent = `Get ${data.venueName} updates by email`;
            if (data.success) return showDone("You're on the list!", "We'll let you know what's playing. Every email includes a one-click unsubscribe link.");
            els.stateForm.classList.remove('d-none');
            showError(els.submitError, data.message || 'That confirmation link is not valid. Sign up again to get a new one.');
        }).catch(() => {
            els.stateForm.classList.remove('d-none');
            showError(els.submitError, 'Something went wrong. Please try again.');
        });
    }
    // ---- END CONFIRMATION LINK ----

    function showError(el, message) {
        el.textContent = message;
        el.classList.remove('d-none');
    }
    function hideError(el) {
        el.classList.add('d-none');
    }

    els.form.addEventListener('submit', async function (e) {
        e.preventDefault();
        hideError(els.emailError);
        hideError(els.submitError);

        const email = els.emailInput.value.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            showError(els.emailError, 'Please enter a valid email address.');
            return;
        }
        if (!clientId) {
            showError(els.submitError, 'This link is missing required information. Please use the QR code or link from the theater.');
            return;
        }

        els.submitButton.disabled = true;
        els.submitButton.textContent = 'Signing up…';

        try {
            const response = await fetch(`${API_URL}/api/public/email-signup`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ client: clientId, email })
            });
            const data = await response.json();

            if (!data.success) {
                showError(els.submitError, data.message || 'Something went wrong. Please try again.');
                els.submitButton.disabled = false;
                els.submitButton.textContent = 'Sign Up';
                return;
            }

            if (data.venueName) {
                els.venueName.textContent = `Get ${data.venueName} updates by email`;
            }
            showDone('Check your email', `We sent a link to ${email}. Open it to confirm, and you're on the list. Every email includes a one-click unsubscribe link.`);
        } catch (error) {
            console.error('Signup failed:', error);
            showError(els.submitError, 'Something went wrong. Please try again.');
            els.submitButton.disabled = false;
            els.submitButton.textContent = 'Sign Up';
        }
    });
})();
