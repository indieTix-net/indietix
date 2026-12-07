// header-loader.js - Dynamic header injection with client branding and role-based menu
(function() {
    'use strict';

    const API_URL = window.INDIETIX_API_URL;
    const CACHE_KEY = 'client_branding_cache';
    const CACHE_DURATION = 30 * 60 * 1000; // 30 minutes in milliseconds
    
    /**
     * Page access map.
     *
     * Each entry describes who can access that page.
     *   clientOnly: true   → only clients (userType === 'client'), regardless of
     *                        permissions -- UNLESS perms is also present, in
     *                        which case sub-users with any of those perms get
     *                        in too (client OR matching perm).
     *   public: true       → no auth required (e.g. login page)
     *   perms: [...]       → sub-users need ANY of these permission flags set true.
     *                        Clients always have access to non-clientOnly pages.
     *
     * Keep the keys in sync with files in /public.
     */
    const PAGE_ACCESS = {
        '/':                       { perms: ['view', 'edit', 'checkIn'] },
        '/index.html':             { perms: ['view', 'edit', 'checkIn'] },
        '/products.html':          { perms: ['view', 'edit', 'checkIn'] },
        '/dashboard.html':         { perms: ['view', 'edit', 'checkIn'] },
        '/order.html':             { perms: ['view', 'edit'] },
        '/reports.html':           { perms: ['view', 'edit'] },
        '/box-office-reports.html': { perms: ['edit'] },
        '/memberships.html':       { perms: ['edit'] },
        '/insights.html':          { perms: ['admin'] },
        '/getMovieInfo.html':      { perms: ['edit'] },
        '/getEventInfo.html':      { perms: ['edit'] },
        '/showtimes.html':         { perms: ['edit'] },
        '/marketing.html':         { perms: ['marketing'] },
        '/marketing-posts.html':   { perms: ['marketing'] },
        '/email-list.html':        { perms: ['marketing'] },
        '/user-management.html':   { clientOnly: true },
        '/client.html':            { clientOnly: true },
        '/privacy-requests.html':  { clientOnly: true },
        '/login.html':             { public: true },
        '/login':                  { public: true },
        '/reset-password.html':    { public: true }
    };
    
    /**
     * Master menu definition: five groups, then Help on its own. The header
     * builder filters each group by the current user's access and drops a
     * group with nothing left in it. Order here is the display order.
     */
    const MENU_GROUPS = [
        { id: 'ticketing', label: 'Ticketing', items: [
            { href: '/dashboard.html',        label: 'Today\u2019s Dashboard',         perms: ['view', 'edit', 'checkIn'] },
            { href: '/',                      label: 'Ticket Scanner',                perms: ['view', 'edit', 'checkIn'] },
            { href: '/products.html',         label: 'Manual Checkin / List Tickets', perms: ['view', 'edit', 'checkIn'] },
            { href: '/order.html',            label: 'List Orders',                   perms: ['view', 'edit'] },
            { href: '/memberships.html',      label: 'Memberships',                   perms: ['edit'] }
        ] },
        { id: 'reporting', label: 'Reporting', items: [
            { href: '/reports.html',          label: 'Event Report',                  perms: ['view', 'edit'] },
            { href: '/box-office-reports.html', label: 'Box Office Reports',          perms: ['edit'] },
            { href: '/insights.html',         label: 'Insights',                      perms: ['admin'] }
        ] },
        { id: 'events', label: 'Events', items: [
            { href: '/showtimes.html',        label: 'Showtimes',                     perms: ['edit'] },
            { href: '/getMovieInfo.html',     label: 'Movie Info Lookup',             perms: ['edit'] },
            { href: '/getEventInfo.html',     label: 'Event Info Entry',              perms: ['edit'] }
        ] },
        { id: 'marketing', label: 'Marketing', items: [
            { href: '/marketing.html',        label: 'Marketing Schedule',            perms: ['marketing'] },
            { href: '/marketing-posts.html',  label: 'Marketing Posts',               perms: ['marketing'] },
            { href: '/email-list.html',       label: 'Email List',                    perms: ['marketing'] }
        ] },
        { id: 'admin', label: 'Admin', items: [
            { href: '/user-management.html',  label: 'User Management',               clientOnly: true },
            { href: '/client.html',           label: 'Client Settings',               clientOnly: true },
            { href: '/privacy-requests.html', label: 'Privacy Requests',              clientOnly: true }
        ] }
    ];
    const MENU_LINKS = [
        { href: '/help/index.html',       label: 'Help' }                         // public guide, for everyone
    ];
    
    /**
     * Get authentication headers for API calls
     */
    function getAuthHeaders() {
        const token = localStorage.getItem('authToken');
        return {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        };
    }
    
    /**
     * Decode JWT token to get user type
     */
    function getUserType() {
        const token = localStorage.getItem('authToken');
        if (!token) return null;
        
        try {
            const payload = JSON.parse(atob(token.split('.')[1]));
            return payload.userType || null; // 'client' or 'user'
        } catch (error) {
            console.error('Error decoding token:', error);
            return null;
        }
    }
    
    /**
     * Decode JWT token to get sub-user permissions.
     * Returns a normalized object — missing flags read as false.
     * For client users (who don't carry per-permission flags), this still
     * returns all-false; callers should check isClientUser() first.
     */
    function getPermissions() {
        const defaults = { view: false, edit: false, checkIn: false, marketing: false, admin: false };
        const token = localStorage.getItem('authToken');
        if (!token) return defaults;

        try {
            const payload = JSON.parse(atob(token.split('.')[1]));
            const perms = payload.permissions || {};
            return {
                view:      perms.view      === true,
                edit:      perms.edit      === true,
                checkIn:   perms.checkIn   === true,
                marketing: perms.marketing === true,
                admin:     perms.admin     === true
            };
        } catch (error) {
            console.error('Error decoding permissions from token:', error);
            return defaults;
        }
    }
    
    /**
     * Check if current user is a client (not a sub-user)
     */
    function isClientUser() {
        return getUserType() === 'client';
    }
    
    /**
     * Determine the appropriate landing page for the current user based on
     * their userType + permissions. Used both for the page guard's redirect
     * target and for login.js's post-login redirect.
     *
     * Rules:
     *   - Clients land on /order.html
     *   - Sub-users with edit OR view land on /order.html
     *   - Sub-users with only checkIn land on /index.html
     *   - Anyone without any of the above (shouldn't happen, but defensive)
     *     gets sent back to /login.html
     */
    function getLandingPage() {
        if (!localStorage.getItem('authToken')) return '/login.html';
        
        if (isClientUser()) return '/order.html';
        
        const perms = getPermissions();
        if (perms.edit || perms.view) return '/order.html';
        if (perms.checkIn) return '/index.html';
        
        return '/login.html';
    }
    
    /**
     * Look up a page's access rule by path. Handles trailing slashes and
     * unknown paths gracefully (unknown paths default to "allow" — change
     * the default below if you'd rather lock down by default).
     */
    function getPageRule(path) {
        // Normalize: strip query/hash, keep just the path
        const clean = path.split('?')[0].split('#')[0];
        if (PAGE_ACCESS[clean]) return PAGE_ACCESS[clean];
        
        // '/index.html' and '/' are equivalent in practice
        if (clean === '/' || clean === '') return PAGE_ACCESS['/'];
        
        // Unknown page → permissive default. Switch to a deny rule
        // ({perms:['edit']} etc.) if you want strict allow-listing.
        return null;
    }
    
    /**
     * Decide whether the current user can access a given page rule.
     */
    function canAccessRule(rule) {
        if (!rule) return true;             // unknown page → allow (see getPageRule)
        if (rule.public) return true;
        
        // Anything past here requires a token
        if (!localStorage.getItem('authToken')) return false;
        
        if (rule.clientOnly) {
            if (isClientUser()) return true;
            // A clientOnly page can still list perms as an additional allowed
            // path for sub-users (e.g. clientOnly + perms: ['admin']) -- fall
            // through to the perms check below instead of denying outright.
            if (!rule.perms || rule.perms.length === 0) return false;
        } else if (isClientUser()) {
            // Clients see everything that isn't explicitly clientOnly
            return true;
        }
        
        // Sub-users: must have at least one matching permission flag
        if (!rule.perms || rule.perms.length === 0) return true;
        const perms = getPermissions();
        return rule.perms.some(p => perms[p] === true);
    }
    
    /**
     * Page guard: if the current page is off-limits for this user, bounce
     * them to their landing page. Runs synchronously at script load so it
     * fires before the page paints content.
     */
    function enforcePageAccess() {
        const path = window.location.pathname;
        const rule = getPageRule(path);
        
        // Public pages (login, reset-password): never bounce
        if (rule && rule.public) return;
        
        // No token at all on a protected page? Let the page's own auth
        // helper handle login redirect — don't double-redirect here.
        if (!localStorage.getItem('authToken')) return;
        
        if (!canAccessRule(rule)) {
            const target = getLandingPage();
            // Avoid redirect loops if landing page somehow points at the
            // current page (shouldn't happen with the rules above, but
            // defensive).
            if (target && target !== path) {
                console.warn(`Page ${path} not accessible for this user — redirecting to ${target}`);
                window.location.replace(target);
            }
        }
    }
    
    // Run the guard immediately, before any header injection or content paint.
    // Skip on the login page itself so we don't fight with login flow.
    enforcePageAccess();
    
    // ---- BRANDING CACHE + FALLBACKS ----
    // The header's logo and venue name come from /api/client/branding,
    // kept in localStorage for CACHE_DURATION. The saved copy is tied to
    // the logged-in venue (the token's dbName), so another venue's login
    // never sees it. A failed request (expired login, the database waking,
    // spotty signal) never saves anything: the header keeps the venue's
    // last good branding, even if older than CACHE_DURATION, and tries the
    // API again on the next page. With nothing saved, it uses the logo
    // published for this address (venue-sites/<name>/site.json, as the
    // login page does), and the IndieTix default only as a last resort.
    // Saved copies from before this change have no venue and are ignored.

    /** The logged-in venue's ID from the token, or null. */
    function getTokenVenue() {
        const token = localStorage.getItem('authToken');
        if (!token) return null;
        try {
            const payload = JSON.parse(atob(token.split('.')[1]));
            return payload.dbName || payload.username || null;
        } catch (error) {
            return null;
        }
    }

    /**
     * This venue's saved branding as { data, fresh }, or null when there's
     * none (or it belongs to a different venue).
     */
    function getCachedBranding() {
        try {
            const cached = localStorage.getItem(CACHE_KEY);
            if (!cached) return null;
            const { data, timestamp, venue } = JSON.parse(cached);
            const currentVenue = getTokenVenue();
            if (!data || !data.logoFile || !venue || !currentVenue || venue !== currentVenue) return null;
            return { data, fresh: Date.now() - timestamp < CACHE_DURATION };
        } catch (error) {
            console.warn('Error reading branding cache:', error);
            return null;
        }
    }

    /** Save branding the API returned for the logged-in venue. */
    function cacheBranding(data) {
        const venue = getTokenVenue();
        if (!venue) return;
        try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({ data, timestamp: Date.now(), venue }));
        } catch (error) {
            console.warn('Error caching branding data:', error);
        }
    }

    const DEFAULT_BRANDING = {
        webHeaderCompany: 'IndieTix',
        logoFile: 'indieTixLogo.png',
        theaterName: '',
        clientID: 'default'
    };

    /**
     * The branding published for this venue address (<name>.<domain>), or
     * null on any other address or failure. Same checks as login.html.
     */
    async function fetchVenueSiteBranding() {
        try {
            const domain = String(window.INDIETIX_VENUE_SITE_DOMAIN || '').toLowerCase();
            const host = window.location.hostname.toLowerCase();
            if (!domain || !host.endsWith(`.${domain}`)) return null;
            const name = host.slice(0, -(domain.length + 1));
            if (!/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/.test(name)) return null;
            const response = await fetch(`venue-sites/${name}/site.json`, { cache: 'no-cache' });
            if (!response.ok) return null;
            const site = await response.json();
            const logoFile = site && site.logoFile;
            if (!logoFile || !/^[A-Za-z0-9._\/-]+$/.test(logoFile) || logoFile.includes('..')) return null;
            return {
                webHeaderCompany: site.venueName || DEFAULT_BRANDING.webHeaderCompany,
                logoFile,
                theaterName: '',
                clientID: site.clientId || 'default'
            };
        } catch (error) {
            return null;
        }
    }

    /**
     * Branding for the header. options.fresh skips a still-fresh saved copy
     * (used when the logo file itself failed to load).
     */
    async function fetchBrandingConfig(options = {}) {
        const cached = getCachedBranding();
        if (cached && cached.fresh && !options.fresh) {
            return cached.data;
        }

        try {
            const response = await fetch(`${API_URL}/api/client/branding`, {
                headers: getAuthHeaders()
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }
            const data = await response.json();
            if (data.success && data.branding) {
                cacheBranding(data.branding);
                return data.branding;
            }
            throw new Error(data.message || 'Failed to load branding configuration');
        } catch (error) {
            console.error('Error fetching branding config:', error);
            if (cached) {
                console.log('Using the last saved branding until the next page load');
                return cached.data;
            }
            return (await fetchVenueSiteBranding()) || DEFAULT_BRANDING;
        }
    }

    /**
     * If the header logo can't load (e.g. it was replaced and the old file
     * deleted while this device still had the old name saved), fetch fresh
     * branding once and swap it in; then the venue address's logo; then
     * the IndieTix default. Each step runs at most once per page.
     */
    function watchHeaderLogo(container) {
        const logoImg = container.querySelector('#header-logo');
        if (!logoImg) return;
        const tried = new Set([logoImg.getAttribute('src')]);
        let refetched = false;
        let siteTried = false;
        const use = (logoFile) => {
            if (!logoFile || tried.has(logoFile)) return false;
            tried.add(logoFile);
            logoImg.src = logoFile;
            return true;
        };
        logoImg.addEventListener('error', async () => {
            if (!refetched) {
                refetched = true;
                const branding = await fetchBrandingConfig({ fresh: true });
                if (use(branding && branding.logoFile)) return;
            }
            if (!siteTried) {
                siteTried = true;
                const site = await fetchVenueSiteBranding();
                if (use(site && site.logoFile)) return;
            }
            use(DEFAULT_BRANDING.logoFile);
        });
    }
    // ---- END BRANDING CACHE + FALLBACKS ----
    
    /**
     * Can the current user open this menu item?
     */
    function canSeeItem(item, isClient, perms) {
        if (item.clientOnly) {
            if (isClient) return true;
            // clientOnly items can still list perms as an additional
            // allowed path for sub-users (e.g. clientOnly + perms: ['admin']).
            if (!item.perms || item.perms.length === 0) return false;
        } else if (isClient) {
            return true;                                         // clients see all non-clientOnly
        }
        if (!item.perms || item.perms.length === 0) return true;
        return item.perms.some(p => perms[p] === true);
    }
    
    // ---- GROUPED MENU ----
    // Each group is a header button with a dropdown of its pages (on a
    // phone, the hamburger lists every group's pages under its name). The
    // group holding the current page is marked, and so is the page.
    function isCurrentPage(href) {
        const path = window.location.pathname;
        if (href === '/') return path === '/' || path === '/index.html';
        return path === href;
    }
    
    function buildMenuHtml() {
        const isClient = isClientUser();
        const perms = getPermissions();
        const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const link = (item, extra) => {
            const current = isCurrentPage(item.href);
            return `<a href="${item.href}" class="nav-link${extra ? ' ' + extra : ''}${current ? ' is-current' : ''}"${current ? ' aria-current="page"' : ''}>${esc(item.label)}</a>`;
        };
        
        const groups = MENU_GROUPS.map(group => {
            const items = group.items.filter(item => canSeeItem(item, isClient, perms));
            if (items.length === 0) return '';
            const current = items.some(item => isCurrentPage(item.href));
            return `
                <div class="nav-group${current ? ' is-current' : ''}" data-group="${group.id}">
                    <button type="button" class="nav-link nav-group-toggle" aria-expanded="false" aria-controls="nav-menu-${group.id}">${esc(group.label)}<span class="nav-caret" aria-hidden="true">&#9662;</span></button>
                    <div class="nav-group-menu" id="nav-menu-${group.id}">
                        ${items.map(item => link(item, 'nav-sublink')).join('\n')}
                    </div>
                </div>`;
        }).join('\n');
        
        const links = MENU_LINKS
            .filter(item => canSeeItem(item, isClient, perms))
            .map(item => link(item))
            .join('\n');
        return groups + '\n' + links;
    }
    
    /**
     * Open and close the group dropdowns: hover (with a mouse) or click,
     * one open at a time, Escape or a click elsewhere closes them. On a
     * phone the groups are always expanded inside the hamburger, so none
     * of this applies there.
     */
    function initializeMenuGroups() {
        const nav = document.getElementById('main-nav');
        if (!nav) return;
        const groups = [...nav.querySelectorAll('.nav-group')];
        const isPhone = () => window.matchMedia('(max-width: 768px)').matches;
        const canHover = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;
        
        function setOpen(group, open) {
            group.classList.toggle('is-open', open);
            const btn = group.querySelector('.nav-group-toggle');
            if (btn) btn.setAttribute('aria-expanded', String(open));
        }
        function closeAll(except) {
            groups.forEach(g => { if (g !== except) setOpen(g, false); });
        }
        
        groups.forEach(group => {
            const btn = group.querySelector('.nav-group-toggle');
            let closeTimer = null;
            btn.addEventListener('click', (e) => {
                if (isPhone()) return;
                e.stopPropagation();
                // Hovering just opened it: the click that follows keeps it
                // open rather than closing it again.
                const justHovered = Date.now() - (group.__hoverOpenedAt || 0) < 700;
                const open = justHovered || !group.classList.contains('is-open');
                closeAll(group);
                setOpen(group, open);
                if (open) {
                    const first = group.querySelector('.nav-sublink');
                    if (first && e.detail === 0) first.focus();  // keyboard (Enter/Space) opens into the list
                }
            });
            group.addEventListener('mouseenter', () => {
                if (isPhone() || !canHover()) return;
                clearTimeout(closeTimer);
                closeAll(group);
                if (!group.classList.contains('is-open')) group.__hoverOpenedAt = Date.now();
                setOpen(group, true);
            });
            group.addEventListener('mouseleave', () => {
                if (isPhone() || !canHover()) return;
                closeTimer = setTimeout(() => setOpen(group, false), 180);
            });
            group.addEventListener('focusout', (e) => {
                if (!group.contains(e.relatedTarget)) setOpen(group, false);
            });
            group.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape' || !group.classList.contains('is-open')) return;
                setOpen(group, false);
                btn.focus();
            });
        });
        
        if (!document.__navGroupsOutsideClick) {
            document.__navGroupsOutsideClick = true;
            document.addEventListener('click', (e) => {
                document.querySelectorAll('#main-nav .nav-group.is-open').forEach(g => {
                    if (!g.contains(e.target)) {
                        g.classList.remove('is-open');
                        const b = g.querySelector('.nav-group-toggle');
                        if (b) b.setAttribute('aria-expanded', 'false');
                    }
                });
            });
        }
    }
    
    /**
     * Styles for the grouped menu. Injected like the collapse styles so
     * every page gets them without its own stylesheet changing. Colors come
     * from the theme's --lh-* tokens.
     */
    function injectMenuStyles() {
        if (document.getElementById('header-menu-styles')) return;
        const style = document.createElement('style');
        style.id = 'header-menu-styles';
        style.textContent = `
            #main-nav { align-items: center; row-gap: 6px; }
            #main-nav .nav-group { position: relative; display: inline-block; }
            
            /* The group header looks like the other menu links (style.css
               gives every .nav-link its color and underline), minus the
               browser's button chrome. */
            #main-nav .nav-group-toggle {
                background: none;
                border: 0;
                border-bottom: 1px solid rgba(255, 255, 255, 0.12);
                font: inherit;
                cursor: pointer;
                padding: 8px 16px;
                display: inline-flex !important;
                align-items: center;
                gap: 6px;
            }
            #main-nav .nav-caret {
                font-size: 0.75em;
                display: inline-block;
                transition: transform 0.15s ease;
                text-decoration: none;
            }
            #main-nav .nav-group.is-open .nav-caret { transform: rotate(180deg); }
            #main-nav .nav-group.is-current > .nav-group-toggle { font-weight: 600; }
            
            #main-nav .nav-group-menu {
                display: none;
                position: absolute;
                top: calc(100% + 6px);
                left: 50%;
                transform: translateX(-50%);
                min-width: 230px;
                padding: 6px;
                background: var(--lh-panel-grad, #fff);
                border: 1px solid var(--lh-border, #dee2e6);
                border-radius: var(--lh-radius, 12px);
                box-shadow: var(--lh-shadow, 0 10px 28px rgba(0, 0, 0, 0.2));
                z-index: 1000;
                text-align: left;
            }
            /* A bridge across the gap, so moving the mouse down to the list
               doesn't close it. */
            #main-nav .nav-group-menu::before {
                content: '';
                position: absolute;
                left: 0; right: 0; top: -8px; height: 8px;
            }
            #main-nav .nav-group.is-open .nav-group-menu { display: block; }
            #main-nav .nav-sublink {
                display: block !important;
                padding: 9px 12px;
                border-radius: 8px;
                white-space: nowrap;
            }
            #main-nav .nav-sublink:hover,
            #main-nav .nav-sublink:focus-visible { background: rgba(255, 255, 255, 0.06); }
            #main-nav .nav-sublink.is-current {
                background: rgba(255, 255, 255, 0.08);
                font-weight: 600;
            }
            
            /* Phone: the hamburger lists every group, its name as a small
               heading over its pages. */
            @media (max-width: 768px) {
                #main-nav .nav-group { display: block; width: 100%; }
                #main-nav .nav-group-toggle {
                    width: 100%;
                    justify-content: center;
                    cursor: default;
                    pointer-events: none;
                    text-decoration: none !important;
                    text-transform: uppercase;
                    letter-spacing: 0.08em;
                    font-size: 12px;
                    font-weight: 600;
                    color: var(--lh-muted, #6c757d) !important;
                    padding: 14px 16px 6px !important;
                    border-bottom: 0 !important;
                }
                #main-nav .nav-caret { display: none; }
                #main-nav .nav-group-toggle::after { display: none; }
                #main-nav .nav-group-menu {
                    display: block;
                    position: static;
                    transform: none;
                    min-width: 0;
                    padding: 0;
                    background: none;
                    border: 0;
                    box-shadow: none;
                    text-align: center;
                }
                #main-nav .nav-group-menu::before { display: none; }
                #main-nav .nav-sublink { border-radius: 0; white-space: normal; }
            }
        `;
        document.head.appendChild(style);
    }
    // ---- END GROUPED MENU ----
    
    /**
     * Get inline header template with role-based menu items
     */
    function getHeaderTemplate() {
        const menuItems = buildMenuHtml();
        
        return `
            <div id="app-header" style="background: white; border-radius: 8px; padding: 0 0 0 0; padding-top: 20px; margin-bottom: 20px; border-bottom: 3px solid #000; position: relative;">
                <button id="header-collapse-toggle" class="header-collapse-toggle" type="button" aria-label="Collapse header" title="Collapse header">
                    <span class="collapse-label">Hide</span>
                    <span class="collapse-icon" aria-hidden="true">&#9650;</span>
                </button>
                
                <div id="header-content-wrapper">
                    <div style="text-align: center; padding-bottom: 15px;">	
                        <img id="header-logo" src="indieTixLogo.png" alt="Company Logo" style="max-width: 200px; margin-bottom: 15px;">
                        <h2 id="header-title" style="margin-bottom: 2px; color: var(--lh-heading, #333);">Event Scanner</h2>
                        <h5 id="header-company" style="margin-top: 0px; color: var(--lh-muted, #666);">IndieTix</h5>
                    </div>
                    
                    <div style="padding-top: 0px; margin-top: 10px;"></div>
                    
                    <button id="mobile-menu-toggle" class="mobile-menu-toggle" aria-label="Toggle menu">
                        <span></span>
                        <span></span>
                        <span></span>
                    </button>
                    
                    <div class="header-controls" id="main-nav" style="display: flex; flex-wrap: wrap; justify-content: center; gap: 5px; padding: 0 15px;">
                        <div id="user-info" style="display: none;"></div>
                        ${menuItems}
                    </div>
                </div>
                
                <div id="header-collapsed-bar" class="header-collapsed-bar">
                    <span class="collapsed-page-title">${getPageTitle()}</span>
                </div>
            </div>
        `;
    }
    
    /**
     * Determine page title based on current URL
     */
    function getPageTitle() {
        const path = window.location.pathname;
        const pageTitle = {
            '/': 'Event Scanner',
            '/index.html': 'Event Scanner',
            '/dashboard.html': 'Today\u2019s Shows',
            '/products.html': 'Manual Checkin',
            '/order.html': 'Orders',
            '/reports.html': 'Event Report',
            '/client.html': 'Client Settings',
            '/user-management.html': 'User Management',
            '/getMovieInfo.html': 'Movie Info Lookup',
	    '/getEventInfo.html': 'Event Info Creation',
            '/showtimes.html': 'Showtimes',
            '/insights.html': 'Reporting Insights',
            '/marketing.html': 'Marketing Schedule',
            '/marketing-posts.html': 'Marketing Posts',
            '/box-office-reports.html': 'Box Office Reports',
            '/memberships.html': 'Memberships',
            '/email-list.html': 'Email List',
            '/privacy-requests.html': 'Privacy Requests'
        };
        
        return pageTitle[path] || 'Event Scanner';
    }
    
    /**
     * Populate header template with branding data
     */
    function populateHeader(template, branding) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(template, 'text/html');
        
        // Update logo
        const logoImg = doc.querySelector('#header-logo');
        if (logoImg) {
            logoImg.src = branding.logoFile;
            logoImg.alt = `${branding.webHeaderCompany} Logo`;
        }
        
        // Update page title 
        const titleElement = doc.querySelector('#header-title');
        if (titleElement) {
            const pageTitle = getPageTitle();
            titleElement.textContent = branding.webHeaderCompany? 
                `${branding.webHeaderCompany} ${pageTitle}` : pageTitle;
        }
        
        // Update company name
        const companyElement = doc.querySelector('#header-company');
        if (companyElement) {
            //companyElement.textContent = branding.webHeaderCompany;
            companyElement.textContent = "IndieTix";
        }
        
        return doc.body.innerHTML;
    }
    
    
    /**
     * Inject the CSS rules that drive the collapse/expand behaviour. Self-
     * contained in this file so we don't have to edit every page's
     * stylesheet — matches the existing pattern of the loader being
     * standalone. Idempotent: only adds the <style> block once even if
     * injectHeader runs multiple times.
     */
    function injectCollapseStyles() {
        if (document.getElementById('header-collapse-styles')) return;
        
        const style = document.createElement('style');
        style.id = 'header-collapse-styles';
        style.textContent = `
            #app-header {
                transition: padding 0.2s ease, margin-bottom 0.2s ease;
            }
            
            .header-collapse-toggle {
                position: absolute;
                top: 8px;
                right: 10px;
                background: transparent;
                border: 1px solid #ccc;
                border-radius: 4px;
                padding: 4px 10px;
                cursor: pointer;
                font-size: 12px;
                color: var(--lh-muted, #555);
                display: inline-flex;
                align-items: center;
                gap: 6px;
                line-height: 1;
                z-index: 10;
                user-select: none;
            }
            .header-collapse-toggle:hover {
                background: rgba(255, 255, 255, 0.08);
                border-color: #999;
                color: var(--lh-heading, #222);
            }
            .header-collapse-toggle .collapse-icon {
                font-size: 9px;
                display: inline-block;
                transition: transform 0.2s ease;
            }
            
            /* Collapsed bar is hidden by default; only shown when the header
               carries the .collapsed class. Symmetric horizontal padding
               leaves room for the absolute-positioned toggle button on the
               right while keeping the centered title visually centered. */
            .header-collapsed-bar {
                display: none;
                text-align: center;
                padding: 8px 90px;
                color: var(--lh-text, #444);
                font-size: 14px;
                font-weight: 500;
            }
            
            #app-header.collapsed {
                padding-top: 0 !important;
                margin-bottom: 8px !important;
            }
            #app-header.collapsed #header-content-wrapper {
                display: none;
            }
            #app-header.collapsed .header-collapsed-bar {
                display: block;
            }
            #app-header.collapsed .header-collapse-toggle {
                top: 6px;
            }
            #app-header.collapsed .header-collapse-toggle .collapse-icon {
                transform: rotate(180deg);
            }
            
            /* On very narrow screens, the "Hide"/"Show" word eats space we
               don't have. Drop it and let the icon carry the meaning. */
            @media (max-width: 480px) {
                .header-collapse-toggle .collapse-label {
                    display: none;
                }
                .header-collapsed-bar {
                    padding: 8px 50px;
                    font-size: 13px;
                }
            }
        `;
        document.head.appendChild(style);
    }
    
    /**
     * Wire up the collapse toggle: read the saved preference from
     * localStorage, apply it, and bind the click handler. Called every time
     * a header is injected (since the header DOM is replaced on each page
     * load), but the persisted state means the user's choice carries over
     * across pages and reloads.
     */
    function initializeCollapseToggle() {
        const COLLAPSE_KEY = 'header_collapsed';
        
        const header = document.getElementById('app-header');
        const toggleBtn = document.getElementById('header-collapse-toggle');
        
        if (!header || !toggleBtn) {
            console.log('Header collapse elements not found');
            return;
        }
        
        function applyState(isCollapsed) {
            header.classList.toggle('collapsed', isCollapsed);
            const label = toggleBtn.querySelector('.collapse-label');
            if (label) label.textContent = isCollapsed ? 'Show' : 'Hide';
            const newTitle = isCollapsed ? 'Expand header' : 'Collapse header';
            toggleBtn.title = newTitle;
            toggleBtn.setAttribute('aria-label', newTitle);
            toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
        }
        
        // Apply saved preference on each injection.
        applyState(localStorage.getItem(COLLAPSE_KEY) === 'true');
        
        toggleBtn.addEventListener('click', function() {
            const willCollapse = !header.classList.contains('collapsed');
            applyState(willCollapse);
            try {
                localStorage.setItem(COLLAPSE_KEY, String(willCollapse));
            } catch (e) {
                // localStorage can fail in private mode / quota; the
                // toggle still works for this session even if we can't
                // remember the preference.
                console.warn('Could not persist header collapse state:', e);
            }
        });
        
        console.log('Header collapse toggle initialized');
    }
    
    /**
     * Initialize mobile menu toggle functionality
     */
    function initializeMobileMenuToggle() {
        const toggleButton = document.getElementById('mobile-menu-toggle');
        const mainNav = document.getElementById('main-nav');
        
        if (!toggleButton || !mainNav) {
            console.log('Mobile menu elements not found');
            return;
        }
        
        // Toggle menu visibility
        toggleButton.addEventListener('click', function() {
            const isOpen = mainNav.classList.contains('mobile-menu-open');
            
            if (isOpen) {
                mainNav.classList.remove('mobile-menu-open');
                toggleButton.classList.remove('menu-open');
            } else {
                mainNav.classList.add('mobile-menu-open');
                toggleButton.classList.add('menu-open');
            }
        });
        
        // Close menu when clicking a nav link (mobile only)
        const navLinks = mainNav.querySelectorAll('a.nav-link');
        navLinks.forEach(link => {
            link.addEventListener('click', function() {
                if (window.innerWidth <= 768) {
                    mainNav.classList.remove('mobile-menu-open');
                    toggleButton.classList.remove('menu-open');
                }
            });
        });
        
        console.log('Mobile menu toggle initialized');
    }
    
    /**
     * Inject header into the specified container
     */
    async function injectHeader(containerId = 'header-container') {
        console.log('Loading dynamic header...');
        
        const container = document.getElementById(containerId);
        if (!container) {
            console.error(`Header container '${containerId}' not found`);
            return false;
        }
        
        // Make sure the collapse styles are present in <head> before any
        // header markup is injected. Function is idempotent.
        injectCollapseStyles();
        injectMenuStyles();
        
        try {
            // Get branding config (from cache or API)
            const branding = await fetchBrandingConfig();
            console.log('Branding config loaded:', branding);
            console.log('User type:', getUserType());
            console.log('Is client user:', isClientUser());
            console.log('Permissions:', getPermissions());
            
            // Get template and populate with branding data
            const template = getHeaderTemplate();
            const populatedHeader = populateHeader(template, branding);
            
            // Inject into container
            container.innerHTML = populatedHeader;
            watchHeaderLogo(container);
            
            // Show the header (in case it was hidden)
            const headerElement = container.querySelector('#app-header');
            if (headerElement) {
                headerElement.style.display = 'block';
            }
            
            // Initialize mobile menu toggle and the group dropdowns
            initializeMobileMenuToggle();
            initializeMenuGroups();
            
            // Wire up collapse/expand toggle and apply saved preference.
            initializeCollapseToggle();
            
            console.log('Dynamic header loaded successfully');
            return true;
            
        } catch (error) {
            console.error('Error loading header:', error);
            
            // Fallback header — also permission-aware so a sub-user without
            // edit doesn't see Movie/Event entry links even in the fallback.
            const fallbackMenuItems = buildMenuHtml();
            
            container.innerHTML = `
                <div id="app-header" style="background: white; padding: 0 0 0 0; border-radius: 8px; padding-top: 20px; margin-bottom: 20px; border-bottom: 3px solid #000; position: relative;">
                    <button id="header-collapse-toggle" class="header-collapse-toggle" type="button" aria-label="Collapse header" title="Collapse header">
                        <span class="collapse-label">Hide</span>
                        <span class="collapse-icon" aria-hidden="true">&#9650;</span>
                    </button>
                    
                    <div id="header-content-wrapper">
                        <div style="text-align: center; padding-bottom: 15px;">	
                            <img src="indieTixLogo.png" alt="Logo" style="max-width: 200px; margin-bottom: 15px;">
                            <h2 style="margin-bottom: 2px; color: var(--lh-heading, #333);">${getPageTitle()}</h2>
                            <h5 style="margin-top: 0px; color: var(--lh-muted, #666);">IndieTix</h5>
                        </div>
                        
                        <div style="padding-top: 0px; margin-top: 10px;"></div>
                        
                        <button id="mobile-menu-toggle" class="mobile-menu-toggle" aria-label="Toggle menu">
                            <span></span>
                            <span></span>
                            <span></span>
                        </button>
                        
                        <div class="header-controls" id="main-nav" style="display: flex; flex-wrap: wrap; justify-content: center; gap: 5px; padding: 0 15px;">
                            <div id="user-info" style="display: none;"></div>
                            ${fallbackMenuItems}
                        </div>
                    </div>
                    
                    <div id="header-collapsed-bar" class="header-collapsed-bar">
                        <span class="collapsed-page-title">${getPageTitle()}</span>
                    </div>
                </div>
            `;
            
            // Initialize mobile menu toggle and the group dropdowns
            initializeMobileMenuToggle();
            initializeMenuGroups();
            
            // Wire up collapse/expand toggle and apply saved preference.
            initializeCollapseToggle();
            
            return false;
        }
    }
    
    /**
     * Ensure every protected page has a working logout button in its
     * footer. Several pages already build their own (index.html,
     * order.html, client.html, products.html, dashboard.html,
     * reports.html) -- this only fills the gap on pages that don't,
     * without creating a duplicate on the ones that do.
     */
    function ensureLogoutButton() {
        const rule = getPageRule(window.location.pathname);
        if (rule && rule.public) return;               // no logout needed on public pages
        if (!localStorage.getItem('authToken')) return; // nothing to log out of

        let footer = document.querySelector('.footer');
        if (!footer) {
            footer = document.createElement('div');
            footer.className = 'footer';
            footer.style.textAlign = 'center';
            document.body.appendChild(footer);
        }

        if (footer.querySelector('.logout-button')) return; // page already has its own

        const logoutButton = document.createElement('button');
        logoutButton.textContent = 'Logout';
        logoutButton.className = 'logout-button';
        logoutButton.onclick = () => {
            if (window.authHelper) {
                window.authHelper.logout('Manual logout');
            } else {
                localStorage.removeItem('authToken');
                window.location.href = 'login.html';
            }
        };
        footer.appendChild(logoutButton);
    }

    /**
     * Initialize header when DOM is ready
     */
    function initializeHeader(containerId) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => {
                injectHeader(containerId);
                ensureLogoutButton();
            });
        } else {
            injectHeader(containerId);
            ensureLogoutButton();
        }
    }
    
    /**
     * Clear the branding cache (useful when client updates settings)
     */
    function clearCache() {
        localStorage.removeItem(CACHE_KEY);
        console.log('Branding cache cleared');
    }
    
    // ---- MODALS TO BODY ----
    // .page-wrapper (style.css) is position:relative + z-index:1, which makes
    // it a stacking context: any Bootstrap modal inside it can never paint
    // above Bootstrap's backdrop, which is appended to <body> at z-index
    // ~1040. The modal shows through the dim layer but every click lands on
    // the backdrop, so OK/close can't be pressed. Moving each modal to be a
    // direct child of <body> restores Bootstrap's normal stacking. Moving
    // keeps the element, its listeners, and any Modal instance intact.
    function moveModalsToBody() {
        document.querySelectorAll('.modal').forEach((modal) => {
            if (modal.parentElement !== document.body) {
                document.body.appendChild(modal);
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', moveModalsToBody);
    } else {
        moveModalsToBody();
    }
    // ---- END MODALS TO BODY ----

    // Expose functions globally
    window.HeaderLoader = {
        injectHeader,
        initializeHeader,
        fetchBrandingConfig,
        watchHeaderLogo,
        clearCache,
        getUserType,
        isClientUser,
        getPermissions,
        getLandingPage,
        // Whether this user may open a page (e.g. before linking to it).
        canAccessPage: (path) => canAccessRule(getPageRule(path))
    };
    
    console.log('Header loader initialized with persistent caching and role-based menus');
})();
