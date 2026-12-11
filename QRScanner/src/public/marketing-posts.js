// marketing-posts.js -- the Posts page: every marketing post, one page at a
// time, in four tabs (Needs review, Scheduled, Sent, Problems), grouped by
// show. Drafts can be approved one at a time, a page's worth by checkbox, or
// every draft for a show at once. Backed by /api/marketing/posts (see
// "MARKETING POSTS PAGE" in app.mjs) plus the single-post routes the
// Marketing page always used.
(function() {
    'use strict';

    const API_URL = window.INDIETIX_API_URL;
    const TABS = ['review', 'scheduled', 'sent', 'problems'];
    const CHANNEL_LABELS = { email: 'Email', facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok' };
    const EMPTY_MESSAGES = {
        review: 'No drafts waiting for review.',
        scheduled: 'Nothing approved and waiting to go out.',
        sent: 'Nothing has been sent yet.',
        problems: 'No failed or skipped posts.'
    };

    const params = new URLSearchParams(window.location.search);
    let tab = TABS.includes(params.get('tab')) ? params.get('tab') : 'review';
    let posts = [];
    let itemNames = {};
    let draftCounts = {};
    const selected = new Set();
    const pager = window.createListPager({ pageSize: 50, onChange: () => load() });

    function authHeaders() {
        return { 'Content-Type': 'application/json', ...window.getAuthHeaders() };
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str == null ? '' : String(str);
        return div.innerHTML;
    }

    // For text inside an HTML attribute value (quotes too).
    function escapeAttr(str) {
        return escapeHtml(str).replace(/"/g, '&quot;');
    }

    // ScheduledFor is the venue's wall-clock time. pg + JSON hand it back with
    // a trailing Z that does NOT mean UTC, so read the digits directly (same
    // as marketing.js's formatWallClockDateTime).
    function formatWallClock(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(value || '');
        if (!match) return value || '';
        const [, y, m, d, h, min] = match;
        return new Date(Number(y), Number(m) - 1, Number(d), Number(h), Number(min))
            .toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    }

    function itemName(id) {
        return itemNames[id] || id;
    }

    function plural(n, word) {
        return `${n} ${word}${n === 1 ? '' : 's'}`;
    }

    // "Email 3, Facebook 3, Instagram 3"
    function channelBreakdown(byChannel) {
        return Object.keys(CHANNEL_LABELS)
            .filter(c => byChannel[c])
            .map(c => `${CHANNEL_LABELS[c]} ${byChannel[c]}`)
            .join(', ');
    }

    // =====================================================
    // LOADING
    // =====================================================

    function filters() {
        return {
            item: document.getElementById('filter-item').value,
            channel: document.getElementById('filter-channel').value,
            from: document.getElementById('filter-from').value,
            to: document.getElementById('filter-to').value,
            search: document.getElementById('filter-search').value.trim()
        };
    }

    async function loadItems() {
        try {
            const response = await fetch(`${API_URL}/api/marketing/posts/items`, { headers: authHeaders() });
            const data = await response.json();
            if (!data.success) return;
            const select = document.getElementById('filter-item');
            const current = select.value;
            select.innerHTML = '<option value="">All shows</option>' + data.items
                .map(i => `<option value="${escapeAttr(i.id)}">${escapeHtml(i.name)}</option>`).join('');
            select.value = current;
        } catch (error) {
            console.error('Error loading show list:', error);
        }
    }

    async function load() {
        const container = document.getElementById('posts-container');
        const url = new URL(`${API_URL}/api/marketing/posts`);
        url.searchParams.set('tab', tab);
        url.searchParams.set('page', pager.page);
        url.searchParams.set('pageSize', pager.pageSize);
        for (const [key, value] of Object.entries(filters())) {
            if (value) url.searchParams.set(key, value);
        }

        try {
            const response = await fetch(url, { headers: authHeaders() });
            const data = await response.json();
            if (!data.success) {
                container.innerHTML = `<p class="text-danger">${escapeHtml(data.message || 'The posts could not be loaded.')}</p>`;
                return;
            }
            posts = data.posts;
            itemNames = data.itemNames || {};
            draftCounts = data.draftCounts || {};
            for (const id of [...selected]) {
                if (!posts.some(p => p.ID === id)) selected.delete(id);
            }
            renderCounts(data.counts || {});
            render();
            pager.update(data.total, data.page, data.pageSize);
        } catch (error) {
            console.error('Error loading posts:', error);
            container.innerHTML = '<p class="text-danger">The posts could not be loaded. Please try again.</p>';
        }
    }

    // A new tab or filter starts again at page 1.
    function reload() {
        pager.reset();
        selected.clear();
        load();
    }

    // =====================================================
    // RENDERING
    // =====================================================

    function renderCounts(counts) {
        for (const name of TABS) {
            const badge = document.querySelector(`[data-count="${name}"]`);
            const n = counts[name] || 0;
            badge.textContent = n ? n.toLocaleString('en-US') : '';
            badge.className = `badge ${name === 'problems' && n ? 'bg-danger' : 'bg-secondary'}`;
        }
    }

    function renderTabs() {
        document.querySelectorAll('#posts-tabs .posts-tab').forEach(link => {
            link.classList.toggle('active', link.dataset.tab === tab);
            link.setAttribute('aria-selected', String(link.dataset.tab === tab));
        });
        document.getElementById('selection-bar').hidden = tab !== 'review';
    }

    // Posts arrive in date order; each show becomes one block, in the order
    // its first post appears on this page.
    function groupByShow() {
        const groups = new Map();
        for (const post of posts) {
            if (!groups.has(post.SquareItemID)) groups.set(post.SquareItemID, []);
            groups.get(post.SquareItemID).push(post);
        }
        return [...groups.entries()];
    }

    function render() {
        renderTabs();
        const container = document.getElementById('posts-container');
        if (!posts.length) {
            const filtered = Object.values(filters()).some(Boolean);
            container.innerHTML = `<p class="text-muted posts-empty">${filtered ? 'No posts match these filters.' : EMPTY_MESSAGES[tab]}</p>`;
            renderSelection();
            return;
        }

        container.innerHTML = groupByShow().map(([itemId, groupPosts]) => {
            const drafts = draftCounts[itemId];
            const approveAll = tab === 'review' && drafts && drafts.total > 1
                ? `<button type="button" class="btn btn-sm btn-primary" data-action="approve-show" data-item="${escapeAttr(itemId)}">Approve all ${drafts.total} drafts for this show</button>`
                : '';
            const subtitle = tab === 'review' && drafts
                ? `${plural(drafts.total, 'draft')} in all (${channelBreakdown(drafts.byChannel)})`
                : plural(groupPosts.length, 'post') + ' on this page';
            return `
                <section class="post-group">
                    <header class="post-group-header">
                        <div>
                            <h5 class="post-group-title">${escapeHtml(itemName(itemId))}</h5>
                            <div class="text-muted small">${escapeHtml(subtitle)}</div>
                        </div>
                        ${approveAll}
                    </header>
                    ${groupPosts.map(postRowHtml).join('')}
                </section>`;
        }).join('');
        renderSelection();
    }

    function detailHtml(post) {
        const content = post.PostContent || {};
        if (post.Status === 'sent') {
            if (post.Channel === 'email' && content.recipientCount != null) {
                const failed = Array.isArray(content.failedRecipients) ? content.failedRecipients.length : 0;
                return `Sent to ${escapeHtml(plural(content.recipientCount, 'recipient'))}${failed ? `, ${failed} failed` : ''}`;
            }
            if (post.Channel === 'facebook' && post.PlatformPostID) {
                return `<a href="https://www.facebook.com/${encodeURIComponent(post.PlatformPostID)}" target="_blank" rel="noopener">View on Facebook</a>`;
            }
            return `Posted to ${escapeHtml(CHANNEL_LABELS[post.Channel] || post.Channel)}`;
        }
        if (post.FailureReason) return escapeHtml(post.FailureReason);
        if (content.instagramPending || content.tiktokPending) {
            return `${content.tiktokPending ? 'TikTok' : 'Instagram'} is processing the video; it posts when that's done.`;
        }
        if (content.dryRun) return 'Dry run: the sender isn’t set up yet';
        return '';
    }

    function postRowHtml(post) {
        const content = post.PostContent || {};
        const actions = [];
        if (post.Status === 'draft') {
            actions.push(`<button type="button" class="btn btn-sm btn-outline-primary" data-action="approve" data-id="${post.ID}">Approve</button>`);
            // AI touch-up assumes one show; a digest rounds up everything.
            if (post.PostType !== 'digest') {
                actions.push(`<button type="button" class="btn btn-sm btn-outline-secondary" data-action="regenerate" data-id="${post.ID}">Regenerate with AI</button>`);
            }
        }
        if (post.Status === 'approved' && post.Channel === 'email') {
            actions.push(`<button type="button" class="btn btn-sm btn-success" data-action="send-now" data-id="${post.ID}">Send Now</button>`);
        }
        // A video Instagram/TikTok is already processing can't be changed.
        const processing = !!(content.instagramPending || content.tiktokPending);
        if ((post.Status === 'draft' || post.Status === 'approved') && !processing) {
            actions.push(`<button type="button" class="btn btn-sm btn-outline-secondary" data-action="edit" data-id="${post.ID}">Edit</button>`);
        }
        if (post.Status !== 'sent') {
            actions.push(`<button type="button" class="btn btn-sm btn-outline-danger" data-action="delete" data-id="${post.ID}">Delete</button>`);
        }

        const checkbox = post.Status === 'draft'
            ? `<input type="checkbox" class="form-check-input post-select" data-id="${post.ID}" aria-label="Select this post"${selected.has(post.ID) ? ' checked' : ''}>`
            : '';
        const media = postMedia(content);
        const first = media[0];
        const thumbSrc = first ? (first.kind === 'video' ? first.stillUrl : first.url) : null;
        const hasVideo = media.some(m => m.kind === 'video');
        const thumb = media.length
            ? `<div class="post-thumb-wrap">${thumbSrc ? `<img class="post-thumb" src="${escapeAttr(thumbSrc)}" alt="" loading="lazy">` : '<div class="post-thumb post-thumb-empty"></div>'}${hasVideo ? '<span class="post-thumb-video" title="Has a video">&#9654;</span>' : ''}${media.length > 1 ? `<span class="post-thumb-count" title="${media.length} images and videos">${media.length}</span>` : ''}</div>`
            : '<div class="post-thumb post-thumb-empty"></div>';
        const tags = [
            `<span class="channel-badge post-channel">${escapeHtml(CHANNEL_LABELS[post.Channel] || post.Channel)}</span>`,
            post.PostType === 'low_inventory' ? '<span class="channel-badge">Low tickets</span>' : '',
            tab === 'problems' ? `<span class="channel-badge">${escapeHtml(post.Status)}</span>` : '',
            content.aiRegenerated ? '<span class="channel-badge enabled">AI</span>' : ''
        ].join('');
        const detail = detailHtml(post);

        return `
            <article class="post-row">
                <div class="post-check">${checkbox}</div>
                ${thumb}
                <div class="post-body">
                    <div class="post-meta"><strong>${escapeHtml(formatWallClock(post.ScheduledFor))}</strong>${tags}</div>
                    <div class="post-caption">${escapeHtml(content.caption || '')}</div>
                    ${detail ? `<div class="post-detail small text-muted">${detail}</div>` : ''}
                </div>
                <div class="post-actions">${actions.join('')}</div>
            </article>`;
    }

    function renderSelection() {
        const onPage = posts.filter(p => p.Status === 'draft');
        const selectPage = document.getElementById('select-page');
        selectPage.checked = onPage.length > 0 && onPage.every(p => selected.has(p.ID));
        selectPage.disabled = onPage.length === 0;
        document.getElementById('selection-count').textContent = selected.size ? `${plural(selected.size, 'post')} selected` : '';
        document.getElementById('approve-selected-btn').disabled = selected.size === 0;
    }

    // =====================================================
    // APPROVING
    // =====================================================

    async function bulkApprove(body, buttonEl) {
        buttonEl.disabled = true;
        try {
            const response = await fetch(`${API_URL}/api/marketing/posts/approve`, {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify(body)
            });
            const data = await response.json();
            if (!data.success) {
                UIDialogs.showMessage({ type: 'error', title: "Couldn't approve posts", message: data.message || 'The posts could not be approved.' });
                return;
            }
            selected.clear();
            UIDialogs.showMessage({ type: 'success', title: 'Posts approved', message: `${plural(data.approved, 'post')} approved. ${data.approved === 1 ? 'It goes' : 'They go'} out on schedule.` });
            await load();
        } catch (error) {
            console.error('Error approving posts:', error);
            UIDialogs.showMessage({ type: 'error', title: "Couldn't approve posts", message: 'Something went wrong. Please try again.', details: error.message });
        } finally {
            buttonEl.disabled = false;
        }
    }

    async function approveShow(itemId, buttonEl) {
        const drafts = draftCounts[itemId];
        if (!drafts) return;
        const ok = await UIDialogs.showConfirm({
            title: `Approve ${plural(drafts.total, 'post')}?`,
            message: `You're about to approve ${plural(drafts.total, 'draft')} for ${itemName(itemId)} (${channelBreakdown(drafts.byChannel)}), including any not on this page. Each one goes out at its scheduled time.`,
            confirmText: `Approve ${plural(drafts.total, 'Post')}`
        });
        if (ok) await bulkApprove({ squareItemId: itemId }, buttonEl);
    }

    async function approveSelected(buttonEl) {
        const ids = [...selected];
        if (!ids.length) return;
        const ok = await UIDialogs.showConfirm({
            title: `Approve ${plural(ids.length, 'post')}?`,
            message: `You're about to approve the ${plural(ids.length, 'selected post')}. Each one goes out at its scheduled time.`,
            confirmText: `Approve ${plural(ids.length, 'Post')}`
        });
        if (ok) await bulkApprove({ postIds: ids }, buttonEl);
    }

    // The human-review gate for one post.
    async function approvePost(postId, buttonEl) {
        buttonEl.disabled = true;
        try {
            const response = await fetch(`${API_URL}/api/marketing/posts/${postId}/approve`, { method: 'PUT', headers: authHeaders() });
            const data = await response.json();
            if (!data.success) {
                UIDialogs.showMessage({ type: 'error', title: "Couldn't approve post", message: data.message || 'The post could not be approved.' });
                buttonEl.disabled = false;
                return;
            }
            selected.delete(postId);
            await load();
        } catch (error) {
            console.error('Error approving post:', error);
            UIDialogs.showMessage({ type: 'error', title: "Couldn't approve post", message: 'Something went wrong. Please try again.', details: error.message });
            buttonEl.disabled = false;
        }
    }

    // =====================================================
    // OTHER POST ACTIONS (same routes as the Marketing page used)
    // =====================================================

    // One-off AI touch-up for a single draft. Only runs when someone clicks it.
    async function regenerateCaption(postId, buttonEl) {
        buttonEl.disabled = true;
        buttonEl.textContent = 'Regenerating…';
        try {
            const response = await fetch(`${API_URL}/api/marketing/posts/${postId}/regenerate-caption`, { method: 'POST', headers: authHeaders() });
            const data = await response.json();
            if (!data.success) {
                UIDialogs.showMessage({ type: 'error', title: "Couldn't regenerate caption", message: data.message || 'The caption could not be regenerated.' });
                buttonEl.disabled = false;
                buttonEl.textContent = 'Regenerate with AI';
                return;
            }
            await load();
        } catch (error) {
            console.error('Error regenerating caption:', error);
            UIDialogs.showMessage({ type: 'error', title: "Couldn't regenerate caption", message: 'Something went wrong. Please try again.', details: error.message });
            buttonEl.disabled = false;
            buttonEl.textContent = 'Regenerate with AI';
        }
    }

    // Email only: sends right now instead of waiting for the schedule.
    async function sendPostNow(postId, buttonEl) {
        if (!await UIDialogs.showConfirm({ title: 'Send email now?', message: 'This sends the email right now to every active contact on your Email List.', confirmText: 'Send Now', danger: true })) return;

        buttonEl.disabled = true;
        buttonEl.textContent = 'Sending…';
        try {
            const response = await fetch(`${API_URL}/api/marketing/posts/${postId}/send-now`, { method: 'POST', headers: authHeaders() });
            const data = await response.json();
            if (!data.success) {
                UIDialogs.showMessage({ type: 'error', title: "Couldn't send email", message: data.message || 'The email could not be sent.' });
                buttonEl.disabled = false;
                buttonEl.textContent = 'Send Now';
                return;
            }
            UIDialogs.showMessage(data.failed
                ? { type: 'warning', title: 'Email sent, with failures', message: `Sent to ${data.sent} recipient(s). ${data.failed} could not be sent.` }
                : { type: 'success', title: 'Email sent', message: `Sent to ${data.sent} recipient(s).` });
            await load();
        } catch (error) {
            console.error('Error sending post:', error);
            UIDialogs.showMessage({ type: 'error', title: "Couldn't send email", message: 'Something went wrong. Check the Sent tab before trying again, in case some emails went out.', details: error.message });
            buttonEl.disabled = false;
            buttonEl.textContent = 'Send Now';
        }
    }

    async function deletePost(postId) {
        if (!await UIDialogs.showConfirm({ title: 'Delete post?', message: "Delete this post? This can't be undone.", confirmText: 'Delete Post', danger: true })) return;
        try {
            const response = await fetch(`${API_URL}/api/marketing/posts/${postId}`, { method: 'DELETE', headers: authHeaders() });
            const data = await response.json();
            if (!data.success) {
                UIDialogs.showMessage({ type: 'error', title: "Couldn't delete post", message: data.message || 'The post could not be deleted.' });
                return;
            }
            selected.delete(postId);
            await load();
        } catch (error) {
            console.error('Error deleting post:', error);
            UIDialogs.showMessage({ type: 'error', title: "Couldn't delete post", message: 'Something went wrong. Please try again.', details: error.message });
        }
    }

    // ---- Edit post modal ----

    // A post's images in order: PostContent.imageUrls, else the single
    // imageUrl (what generated posts have). Same rule as the server.
    const MAX_POST_IMAGES = 10;
    function postImages(content) {
        const list = Array.isArray(content?.imageUrls) ? content.imageUrls.filter(Boolean) : [];
        if (list.length) return list.slice(0, MAX_POST_IMAGES);
        return content?.imageUrl ? [content.imageUrl] : [];
    }

    // Images and the one video in order (the video sits at videoPosition).
    // Same rule as the server's marketingPostMedia.
    function postMedia(content) {
        const media = postImages(content).map(url => ({ kind: 'image', url }));
        if (content?.videoUrl) {
            const wanted = Number.isInteger(content.videoPosition) ? content.videoPosition : 0;
            media.splice(Math.min(Math.max(wanted, 0), media.length), 0, {
                kind: 'video', url: content.videoUrl, stillUrl: content.videoStillUrl || null,
                durationSec: content.videoDurationSec, width: content.videoWidth, height: content.videoHeight
            });
        }
        return media.slice(0, MAX_POST_IMAGES);
    }

    // What each channel does with several images.
    const MULTI_IMAGE_NOTES = {
        facebook: 'Several images post as one Facebook post with all of them.',
        instagram: 'Several images post as a carousel people swipe through. Each one is fitted to the same tall shape (4:5), never cropped.',
        tiktok: 'Several images post as a TikTok photo post.',
        email: 'Every image appears in the email, in this order.'
    };
    // And with a video. Facebook and TikTok take images OR one video.
    const VIDEO_NOTES = {
        facebook: 'Posts as a Facebook video.',
        tiktok: 'Posts as a TikTok video. TikTok takes a few minutes to process it.',
        instagram: 'Posts as a Reel (tall 9:16 looks best). Instagram takes a few minutes to process a video, so it can post up to an hour after its time.',
        instagramMixed: 'Posts as a carousel with the video in it, in this order. Instagram takes a few minutes to process a video, so it can post up to an hour after its time.',
        email: 'Email can’t play video: it shows a picture from the video that opens it, plus a Watch the video link.'
    };
    const ONE_KIND_CHANNELS = new Set(['facebook', 'tiktok']);
    const CHANNEL_NAMES = { facebook: 'Facebook', tiktok: 'TikTok', instagram: 'Instagram', email: 'Email' };
    const VIDEO_TYPES = ['video/mp4', 'video/quicktime'];
    const VIDEO_MAX_BYTES = 300 * 1024 * 1024; // Instagram's Reel limit, the smallest of the three
    const VIDEO_MIN_SEC = 3;
    const VIDEO_MAX_SEC = { instagram: 15 * 60, tiktok: 10 * 60 };

    let editPostId = null;
    let editPostChannel = null;
    // Images: { kind: 'image', url } saved, { kind: 'image', dataUrl } picked.
    // Video: { kind: 'video', url, stillUrl, ... } saved, or picked:
    // { kind: 'video', file, objectUrl, stillDataUrl, durationSec, width, height }.
    let editMedia = [];
    let editMediaChanged = false;

    function editHasVideo() { return editMedia.some(m => m.kind === 'video'); }
    function editImageCount() { return editMedia.filter(m => m.kind === 'image').length; }

    function releaseVideoPreviews() {
        for (const entry of editMedia) if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    }

    function openEditPostModal(postId) {
        const post = posts.find(p => p.ID === postId);
        if (!post) return;
        releaseVideoPreviews();
        editPostId = postId;
        editPostChannel = post.Channel;
        editMedia = postMedia(post.PostContent);
        editMediaChanged = false;

        document.getElementById('edit-post-caption').value = post.PostContent?.caption || '';
        document.getElementById('edit-post-image-upload').value = '';
        document.getElementById('edit-post-video-upload').value = '';
        document.getElementById('edit-post-error').classList.add('d-none');
        setVideoProgress(null);
        renderEditImages();

        bootstrap.Modal.getOrCreateInstance(document.getElementById('edit-post-modal')).show();
    }

    function formatDuration(sec) {
        if (!Number.isFinite(sec)) return '';
        const total = Math.round(sec);
        return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }

    function renderEditImages() {
        const container = document.getElementById('edit-post-images');
        container.innerHTML = editMedia.map((entry, index) => {
            const label = entry.kind === 'video' ? 'the video' : `item ${index + 1}`;
            const preview = entry.kind === 'video'
                ? `<video src="${escapeAttr(entry.objectUrl || entry.url)}"${entry.stillUrl || entry.stillDataUrl ? ` poster="${escapeAttr(entry.stillUrl || entry.stillDataUrl)}"` : ''} muted playsinline preload="metadata"></video>
                   <span class="edit-image-video">Video${entry.durationSec ? ` ${formatDuration(entry.durationSec)}` : ''}</span>`
                : `<img src="${escapeAttr(entry.url || entry.dataUrl)}" alt="Image ${index + 1}">`;
            return `
            <div class="edit-image">
                ${preview}
                ${index === 0 && editMedia.length > 1 ? '<span class="edit-image-first">First</span>' : ''}
                <div class="edit-image-actions">
                    <button type="button" class="btn btn-outline-secondary" data-image-action="left" data-index="${index}" aria-label="Move ${label} earlier"${index === 0 ? ' disabled' : ''}>&lsaquo;</button>
                    <button type="button" class="btn btn-outline-danger" data-image-action="remove" data-index="${index}" aria-label="Remove ${label}">Remove</button>
                    <button type="button" class="btn btn-outline-secondary" data-image-action="right" data-index="${index}" aria-label="Move ${label} later"${index === editMedia.length - 1 ? ' disabled' : ''}>&rsaquo;</button>
                </div>
            </div>`;
        }).join('');
        document.getElementById('edit-post-image-empty').style.display = editMedia.length ? 'none' : 'block';
        document.getElementById('edit-post-image-count').textContent = editMedia.length
            ? `${editMedia.length} of ${MAX_POST_IMAGES}` : '';

        const hasVideo = editHasVideo();
        let note = '';
        if (hasVideo) {
            note = editPostChannel === 'instagram' && editMedia.length > 1 ? VIDEO_NOTES.instagramMixed : (VIDEO_NOTES[editPostChannel] || '');
        } else if (editMedia.length > 1) {
            note = MULTI_IMAGE_NOTES[editPostChannel] || '';
        }
        if (ONE_KIND_CHANNELS.has(editPostChannel)) {
            note = `${note} ${CHANNEL_NAMES[editPostChannel]} posts have images or one video, not both.`.trim();
        }
        document.getElementById('edit-post-image-note').textContent = note;

        const full = editMedia.length >= MAX_POST_IMAGES;
        document.querySelector('label[for="edit-post-image-upload"]').classList.toggle('disabled', full);
        document.getElementById('edit-post-image-upload').disabled = full;
        const videoFull = full && !hasVideo;
        document.querySelector('label[for="edit-post-video-upload"]').classList.toggle('disabled', videoFull);
        document.getElementById('edit-post-video-upload').disabled = videoFull;
        document.querySelector('label[for="edit-post-video-upload"]').textContent = hasVideo ? 'Replace Video…' : 'Add Video…';
    }

    function handleEditImageAction(event) {
        const button = event.target.closest('button[data-image-action]');
        if (!button) return;
        const index = Number(button.dataset.index);
        const action = button.dataset.imageAction;
        if (action === 'remove') {
            const [removed] = editMedia.splice(index, 1);
            if (removed?.objectUrl) URL.revokeObjectURL(removed.objectUrl);
        } else {
            const target = action === 'left' ? index - 1 : index + 1;
            if (target < 0 || target >= editMedia.length) return;
            [editMedia[index], editMedia[target]] = [editMedia[target], editMedia[index]];
        }
        editMediaChanged = true;
        renderEditImages();
    }

    function readAsDataUrl(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
        });
    }

    function showEditError(message) {
        const errorEl = document.getElementById('edit-post-error');
        errorEl.textContent = message;
        errorEl.classList.remove('d-none');
    }

    async function handleEditPostImageUpload(event) {
        const input = event.target;
        const files = [...input.files];
        input.value = '';
        if (!files.length) return;
        document.getElementById('edit-post-error').classList.add('d-none');
        // Facebook / TikTok: images replace the video (one or the other).
        if (ONE_KIND_CHANNELS.has(editPostChannel) && editHasVideo()) {
            const ok = await UIDialogs.showConfirm({
                title: 'Use images instead of the video?',
                message: `${CHANNEL_NAMES[editPostChannel]} posts have images or one video, not both. Adding images removes the video.`,
                confirmText: 'Use Images'
            });
            if (!ok) return;
            releaseVideoPreviews();
            editMedia = editMedia.filter(m => m.kind !== 'video');
            editMediaChanged = true;
        }
        const room = MAX_POST_IMAGES - editMedia.length;
        if (room <= 0) {
            renderEditImages();
            showEditError(`A post can have up to ${MAX_POST_IMAGES} images and videos together.`);
            return;
        }
        const problems = [];
        const accepted = [];
        for (const file of files) {
            // 4 MB raw: each is base64-encoded into its own request (the
            // server resizes it), which has to stay under Lambda's 6 MB limit.
            if (!file.type.startsWith('image/')) problems.push(`${file.name} isn't an image.`);
            else if (file.size > 4 * 1024 * 1024) problems.push(`${file.name} is over 4 MB.`);
            else accepted.push(file);
        }
        if (accepted.length > room) {
            problems.push(`Only ${room} more fit (${MAX_POST_IMAGES} images and videos at most); the rest were left out.`);
            accepted.length = room;
        }
        for (const file of accepted) {
            editMedia.push({ kind: 'image', dataUrl: await readAsDataUrl(file) });
        }
        if (accepted.length) editMediaChanged = true;
        renderEditImages();
        if (problems.length) showEditError(problems.join(' '));
    }

    // Reads the video's length and size in the browser and grabs a frame
    // (about a second in) as its picture for email. A browser that can't
    // play the file (some iPhone HEVC .mov files) still lets it through,
    // unchecked, with no picture.
    function inspectVideo(file) {
        return new Promise((resolve) => {
            const objectUrl = URL.createObjectURL(file);
            const video = document.createElement('video');
            video.muted = true;
            video.playsInline = true;
            video.preload = 'auto';
            let settled = false;
            const finish = (info) => {
                if (settled) return;
                settled = true;
                video.removeAttribute('src');
                video.load();
                resolve({ objectUrl, ...info });
            };
            const timer = setTimeout(() => finish({ readable: false }), 15000);
            video.addEventListener('error', () => { clearTimeout(timer); finish({ readable: false }); });
            video.addEventListener('loadedmetadata', () => {
                const info = { readable: true, durationSec: video.duration, width: video.videoWidth, height: video.videoHeight };
                if (!video.videoWidth) { clearTimeout(timer); finish(info); return; }
                video.addEventListener('seeked', () => {
                    clearTimeout(timer);
                    try {
                        const scale = Math.min(1, 1080 / Math.max(video.videoWidth, video.videoHeight));
                        const canvas = document.createElement('canvas');
                        canvas.width = Math.round(video.videoWidth * scale);
                        canvas.height = Math.round(video.videoHeight * scale);
                        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                        info.stillDataUrl = canvas.toDataURL('image/jpeg', 0.85);
                    } catch (error) {
                        console.warn('Could not grab a picture from the video:', error);
                    }
                    finish(info);
                }, { once: true });
                video.currentTime = Math.min(1, (video.duration || 2) / 2);
            });
            video.src = objectUrl;
        });
    }

    async function handleEditPostVideoUpload(event) {
        const input = event.target;
        const file = input.files[0];
        input.value = '';
        if (!file) return;
        document.getElementById('edit-post-error').classList.add('d-none');
        if (!VIDEO_TYPES.includes(file.type)) return showEditError(`${file.name} isn't an MP4 or MOV video.`);
        if (file.size > VIDEO_MAX_BYTES) return showEditError(`${file.name} is over 300 MB, Instagram's limit. Export a smaller copy.`);

        const info = await inspectVideo(file);
        const limit = VIDEO_MAX_SEC[editPostChannel];
        let problem = null;
        if (info.readable && info.durationSec < VIDEO_MIN_SEC) problem = 'Videos need to be at least 3 seconds long.';
        else if (info.readable && limit && info.durationSec > limit) problem = `${CHANNEL_NAMES[editPostChannel]} takes videos up to ${limit / 60} minutes; this one is ${formatDuration(info.durationSec)}.`;
        if (problem) {
            URL.revokeObjectURL(info.objectUrl);
            return showEditError(problem);
        }

        const imageCount = editImageCount();
        if (ONE_KIND_CHANNELS.has(editPostChannel) && imageCount) {
            const ok = await UIDialogs.showConfirm({
                title: 'Use a video instead of the images?',
                message: `${CHANNEL_NAMES[editPostChannel]} posts have images or one video, not both. Adding the video removes the ${imageCount === 1 ? 'image' : `${imageCount} images`}.`,
                confirmText: 'Use Video'
            });
            if (!ok) { URL.revokeObjectURL(info.objectUrl); return; }
            editMedia = editMedia.filter(m => m.kind !== 'image');
        }

        const entry = {
            kind: 'video', file, objectUrl: info.objectUrl, stillDataUrl: info.stillDataUrl || null,
            durationSec: info.readable ? info.durationSec : undefined,
            width: info.readable ? info.width : undefined,
            height: info.readable ? info.height : undefined
        };
        const existing = editMedia.findIndex(m => m.kind === 'video');
        if (existing > -1) {
            if (editMedia[existing].objectUrl) URL.revokeObjectURL(editMedia[existing].objectUrl);
            editMedia[existing] = entry;
        } else if (editMedia.length >= MAX_POST_IMAGES) {
            URL.revokeObjectURL(info.objectUrl);
            return showEditError(`A post can have up to ${MAX_POST_IMAGES} images and videos together.`);
        } else {
            editMedia.unshift(entry);
        }
        editMediaChanged = true;
        renderEditImages();
        if (!info.readable) showEditError('This browser can’t play that video, so its length wasn’t checked and the email won’t have a picture from it. It can still be posted.');
        else if (editPostChannel === 'instagram' && entry.width > entry.height) {
            document.getElementById('edit-post-image-note').textContent += ' This video is wide; Reels show best tall (9:16).';
        }
    }

    async function uploadImageData(dataUrl) {
        const response = await fetch(`${API_URL}/api/marketing/posts/${editPostId}/images`, {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ imageDataUrl: dataUrl })
        });
        const data = await response.json();
        if (!data.success) throw new Error(data.message || "Couldn't upload an image.");
        return data.imageUrl;
    }

    async function uploadPendingImages() {
        for (const entry of editMedia) {
            if (entry.kind !== 'image' || entry.url) continue;
            entry.url = await uploadImageData(entry.dataUrl);
            delete entry.dataUrl;
        }
    }

    function setVideoProgress(percent) {
        const wrap = document.getElementById('edit-post-video-progress');
        if (percent === null) { wrap.classList.add('d-none'); return; }
        wrap.classList.remove('d-none');
        const bar = wrap.querySelector('.progress-bar');
        bar.style.width = `${percent}%`;
        bar.textContent = `Uploading video ${percent}%`;
        wrap.setAttribute('aria-valuenow', String(percent));
    }

    // The video goes straight to the venue's storage (too big for the API);
    // the server signs an upload that's only good for this post, this type
    // and up to 300 MB.
    async function uploadPendingVideo() {
        const entry = editMedia.find(m => m.kind === 'video');
        if (!entry || entry.url) return;
        if (entry.stillDataUrl && !entry.stillUrl) {
            entry.stillUrl = await uploadImageData(entry.stillDataUrl);
        }
        const response = await fetch(`${API_URL}/api/marketing/posts/${editPostId}/video-upload`, {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ contentType: entry.file.type, size: entry.file.size })
        });
        const data = await response.json();
        if (!data.success) throw new Error(data.message || "Couldn't start the video upload.");

        const form = new FormData();
        for (const [key, value] of Object.entries(data.upload.fields)) form.append(key, value);
        form.append('file', entry.file); // S3 needs the file last
        setVideoProgress(0);
        await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', data.upload.url);
            xhr.upload.addEventListener('progress', (e) => {
                if (e.lengthComputable) setVideoProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
            });
            xhr.addEventListener('load', () => (xhr.status >= 200 && xhr.status < 300
                ? resolve()
                : reject(new Error(`The video upload was refused (${xhr.status}). Try again.`))));
            xhr.addEventListener('error', () => reject(new Error('The video upload stopped. Check the connection and try again.')));
            xhr.send(form);
        });
        setVideoProgress(100);
        entry.url = data.videoUrl;
    }

    async function saveEditPost() {
        const errorEl = document.getElementById('edit-post-error');
        errorEl.classList.add('d-none');
        const saveBtn = document.getElementById('edit-post-save-btn');
        saveBtn.disabled = true;

        try {
            const body = { caption: document.getElementById('edit-post-caption').value };
            if (editMediaChanged) {
                saveBtn.textContent = 'Uploading...';
                await uploadPendingImages();
                await uploadPendingVideo();
                body.imageUrls = editMedia.filter(m => m.kind === 'image').map(m => m.url);
                const videoIndex = editMedia.findIndex(m => m.kind === 'video');
                if (videoIndex > -1) {
                    const video = editMedia[videoIndex];
                    body.videoUrl = video.url;
                    body.videoStillUrl = video.stillUrl || null;
                    body.videoPosition = editMedia.slice(0, videoIndex).filter(m => m.kind === 'image').length;
                    if (video.durationSec) body.videoDurationSec = video.durationSec;
                    if (video.width) body.videoWidth = video.width;
                    if (video.height) body.videoHeight = video.height;
                } else {
                    body.videoUrl = null;
                }
            }
            saveBtn.textContent = 'Saving...';
            const response = await fetch(`${API_URL}/api/marketing/posts/${editPostId}`, {
                method: 'PUT',
                headers: authHeaders(),
                body: JSON.stringify(body)
            });
            const data = await response.json();
            if (!data.success) {
                errorEl.textContent = data.message || 'Could not save changes.';
                errorEl.classList.remove('d-none');
                return;
            }
            releaseVideoPreviews();
            bootstrap.Modal.getInstance(document.getElementById('edit-post-modal')).hide();
            await load();
        } catch (error) {
            console.error('Error saving post edit:', error);
            errorEl.textContent = error.message || 'Could not save changes.';
            errorEl.classList.remove('d-none');
        } finally {
            setVideoProgress(null);
            saveBtn.disabled = false;
            saveBtn.textContent = 'Save';
        }
    }

    // =====================================================
    // WIRING
    // =====================================================

    function setTab(name) {
        if (name === tab) return;
        tab = name;
        const url = new URL(window.location.href);
        url.searchParams.set('tab', tab);
        window.history.replaceState(null, '', url);
        reload();
    }

    document.addEventListener('DOMContentLoaded', function() {
        renderTabs();
        loadItems();
        load();

        document.getElementById('posts-tabs').addEventListener('click', (event) => {
            const link = event.target.closest('[data-tab]');
            if (link) setTab(link.dataset.tab);
        });

        document.getElementById('posts-filters').addEventListener('submit', (event) => {
            event.preventDefault();
            reload();
        });
        for (const id of ['filter-item', 'filter-channel', 'filter-from', 'filter-to']) {
            document.getElementById(id).addEventListener('change', reload);
        }
        document.getElementById('filter-clear').addEventListener('click', () => {
            document.getElementById('posts-filters').reset();
            reload();
        });

        document.getElementById('posts-container').addEventListener('click', (event) => {
            const button = event.target.closest('button[data-action]');
            if (!button) return;
            const id = Number(button.dataset.id);
            switch (button.dataset.action) {
                case 'approve-show': return approveShow(button.dataset.item, button);
                case 'approve': return approvePost(id, button);
                case 'regenerate': return regenerateCaption(id, button);
                case 'send-now': return sendPostNow(id, button);
                case 'edit': return openEditPostModal(id);
                case 'delete': return deletePost(id);
            }
        });
        // A post image that's gone shows as a blank square, not a broken icon.
        document.getElementById('posts-container').addEventListener('error', (event) => {
            if (event.target.tagName !== 'IMG') return;
            event.target.removeAttribute('src');
            event.target.classList.add('post-thumb-empty');
        }, true);
        document.getElementById('posts-container').addEventListener('change', (event) => {
            if (!event.target.classList.contains('post-select')) return;
            const id = Number(event.target.dataset.id);
            if (event.target.checked) selected.add(id); else selected.delete(id);
            renderSelection();
        });
        document.getElementById('select-page').addEventListener('change', (event) => {
            for (const post of posts) {
                if (post.Status !== 'draft') continue;
                if (event.target.checked) selected.add(post.ID); else selected.delete(post.ID);
            }
            document.querySelectorAll('.post-select').forEach(box => { box.checked = event.target.checked; });
            renderSelection();
        });
        document.getElementById('approve-selected-btn').addEventListener('click', (event) => approveSelected(event.currentTarget));

        document.getElementById('edit-post-save-btn').addEventListener('click', saveEditPost);
        document.getElementById('edit-post-image-upload').addEventListener('change', handleEditPostImageUpload);
        document.getElementById('edit-post-video-upload').addEventListener('change', handleEditPostVideoUpload);
        document.getElementById('edit-post-images').addEventListener('click', handleEditImageAction);
    });
})();
