/* =====================================================================
   ROBOTRONIX CLUB — SECURE ADMIN PORTAL SCRIPT
   Supports both Local Server Mode and Vercel + Supabase Database Mode.
   Includes Interactive Website-Size Cropper (4:5 Profile & 16:10 Gallery)
   ===================================================================== */

import {
    isSupabaseMode,
    getSession,
    signIn,
    signOut,
    changePassword,
    fetchTeamData,
    fetchGalleryData,
    uploadGalleryPhoto,
    deleteGalleryPhoto,
    saveTeamData,
    uploadTeamPhoto,
    removeTeamPhoto
} from "./db-adapter.js";

let SELECTED_FILES = []; // [{ file, previewUrl, croppedDataUrl? }]
let GALLERY_ITEMS = [];
let TEAM_DATA = [];

const PROFILE_SIZE = { width: 600, height: 750, label: "PROFILE · 600 × 750 (4:5)" };
const GALLERY_SIZE = { width: 1280, height: 800, label: "GALLERY · 1280 × 800 (16:10)" };

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function createInitialAvatar(name) {
    const cleanName = String(name || "Member").replace(/^(Mr\.?|Ms\.?|Mrs\.?|Dr\.?)\s+/i, "").trim();
    const parts = cleanName.split(/\s+/).filter(Boolean);
    const initials = parts.length >= 2 ? `${parts[0][0]}${parts[parts.length - 1][0]}` : cleanName.slice(0, 2);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 750"><rect width="600" height="750" fill="#f4f5f7"/><circle cx="300" cy="330" r="118" fill="#7fd1c1" stroke="#101010" stroke-width="8"/><text x="300" y="372" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="112" font-weight="700" fill="#101010">${escapeHtml(initials.toUpperCase())}</text></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function showToast(message, isError = false) {
    const toast = document.getElementById("admin-toast");
    if (!toast) return;
    toast.textContent = message;
    toast.style.background = isError ? "var(--danger)" : "var(--bg-black)";
    toast.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function configureLoginModeUI() {
    const label = document.getElementById("login-username-label");
    const input = document.getElementById("login-username");
    if (isSupabaseMode()) {
        if (label) label.textContent = "Admin Email";
        if (input) {
            input.type = "email";
            input.value = "";
            input.placeholder = "admin@robotronix.club";
            input.autocomplete = "email";
        }
    } else {
        if (label) label.textContent = "Username";
        if (input) {
            input.type = "text";
            input.value = "admin";
            input.autocomplete = "username";
        }
    }
}

function setLoggedInState(authenticated, user = "admin") {
    const bootEl = document.getElementById("admin-boot");
    const loginOverlay = document.getElementById("admin-login-overlay");
    const panel = document.getElementById("admin-panel");
    const whoEl = document.getElementById("admin-who");

    if (bootEl) bootEl.style.display = "none";

    if (authenticated) {
        if (loginOverlay) {
            loginOverlay.classList.remove("open");
            loginOverlay.setAttribute("aria-hidden", "true");
        }
        if (panel) panel.classList.add("open");
        const modeTag = isSupabaseMode() ? "Supabase DB" : "Local Server";
        if (whoEl) whoEl.textContent = `${user} · ${modeTag}`;
        loadAdminGallery();
        loadAdminTeam();
    } else {
        if (panel) panel.classList.remove("open");
        if (loginOverlay) {
            loginOverlay.classList.add("open");
            loginOverlay.setAttribute("aria-hidden", "false");
        }
    }
}

async function checkSession() {
    configureLoginModeUI();
    try {
        const res = await getSession();
        setLoggedInState(Boolean(res.authenticated), res.user || "admin");
    } catch {
        const bootEl = document.getElementById("admin-boot");
        if (bootEl) {
            bootEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Configure Supabase in <code>club-config.js</code> for Vercel, or run <code>python3 server.py</code> locally.`;
        }
    }
}

/* =====================================================================
   INTERACTIVE WEBSITE-SIZE IMAGE CROPPER
   ===================================================================== */
function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
        const objectUrl = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(objectUrl);
            resolve(img);
        };
        img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            reject(new Error(`Could not decode ${file.name}`));
        };
        img.src = objectUrl;
    });
}

function renderCroppedDataUrl(img, targetW, targetH, zoom, offsetXNorm, offsetYNorm) {
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);

    const baseScale = Math.max(targetW / img.width, targetH / img.height);
    const drawW = img.width * baseScale * zoom;
    const drawH = img.height * baseScale * zoom;

    const maxPanX = Math.max(0, (drawW - targetW) / 2);
    const maxPanY = Math.max(0, (drawH - targetH) / 2);

    const drawX = (targetW - drawW) / 2 + offsetXNorm * maxPanX;
    const drawY = (targetH - drawH) / 2 + offsetYNorm * maxPanY;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, drawX, drawY, drawW, drawH);

    return canvas.toDataURL("image/jpeg", 0.92);
}

async function autoCropToWebsiteSize(file, spec) {
    const img = await loadImageFromFile(file);
    return renderCroppedDataUrl(img, spec.width, spec.height, 1, 0, -0.2);
}

function openCropModal(file, spec, titleText = "CROP PHOTO") {
    return new Promise(async (resolve, reject) => {
        let img;
        try {
            img = await loadImageFromFile(file);
        } catch (err) {
            reject(err);
            return;
        }

        const modal = document.getElementById("crop-modal");
        const viewport = document.getElementById("crop-viewport");
        const canvas = document.getElementById("crop-canvas");
        const zoomInput = document.getElementById("crop-zoom");
        const zoomVal = document.getElementById("crop-zoom-val");
        const badge = document.getElementById("crop-size-badge");
        const titleEl = document.getElementById("crop-modal-title");
        const resetBtn = document.getElementById("crop-reset-btn");
        const confirmBtn = document.getElementById("crop-confirm-btn");
        const cancelBtn1 = document.getElementById("crop-cancel-btn");
        const cancelBtn2 = document.getElementById("crop-cancel-btn-2");

        if (!modal || !viewport || !canvas) {
            resolve(null);
            return;
        }

        if (badge) badge.textContent = spec.label;
        if (titleEl) titleEl.textContent = titleText;

        const maxPreviewW = Math.min(440, window.innerWidth - 96);
        const maxPreviewH = 380;
        const ratio = spec.width / spec.height;
        let viewW = maxPreviewW;
        let viewH = viewW / ratio;
        if (viewH > maxPreviewH) {
            viewH = maxPreviewH;
            viewW = viewH * ratio;
        }
        viewW = Math.round(viewW);
        viewH = Math.round(viewH);

        viewport.style.width = `${viewW}px`;
        viewport.style.height = `${viewH}px`;
        canvas.width = viewW;
        canvas.height = viewH;

        const ctx = canvas.getContext("2d");
        let zoom = 1;
        let offsetXNorm = 0;
        let offsetYNorm = 0;

        const drawPreview = () => {
            ctx.fillStyle = "#141414";
            ctx.fillRect(0, 0, viewW, viewH);

            const baseScale = Math.max(viewW / img.width, viewH / img.height);
            const drawW = img.width * baseScale * zoom;
            const drawH = img.height * baseScale * zoom;
            const maxPanX = Math.max(0, (drawW - viewW) / 2);
            const maxPanY = Math.max(0, (drawH - viewH) / 2);

            const drawX = (viewW - drawW) / 2 + offsetXNorm * maxPanX;
            const drawY = (viewH - drawH) / 2 + offsetYNorm * maxPanY;
            ctx.drawImage(img, drawX, drawY, drawW, drawH);

            if (zoomVal) zoomVal.textContent = `${zoom.toFixed(2)}×`;
        };

        if (zoomInput) zoomInput.value = "1";
        drawPreview();

        let dragging = false;
        let lastX = 0;
        let lastY = 0;

        const onPointerDown = e => {
            dragging = true;
            lastX = e.clientX;
            lastY = e.clientY;
            viewport.setPointerCapture?.(e.pointerId);
        };
        const onPointerMove = e => {
            if (!dragging) return;
            const dx = e.clientX - lastX;
            const dy = e.clientY - lastY;
            lastX = e.clientX;
            lastY = e.clientY;

            const baseScale = Math.max(viewW / img.width, viewH / img.height);
            const drawW = img.width * baseScale * zoom;
            const drawH = img.height * baseScale * zoom;
            const maxPanX = Math.max(0, (drawW - viewW) / 2);
            const maxPanY = Math.max(0, (drawH - viewH) / 2);

            if (maxPanX > 0) offsetXNorm = Math.max(-1, Math.min(1, offsetXNorm + dx / maxPanX));
            if (maxPanY > 0) offsetYNorm = Math.max(-1, Math.min(1, offsetYNorm + dy / maxPanY));
            drawPreview();
        };
        const onPointerUp = () => { dragging = false; };
        const onZoomInput = () => {
            zoom = Number(zoomInput.value || 1);
            drawPreview();
        };
        const onReset = () => {
            zoom = 1;
            offsetXNorm = 0;
            offsetYNorm = 0;
            if (zoomInput) zoomInput.value = "1";
            drawPreview();
        };

        const cleanup = () => {
            viewport.removeEventListener("pointerdown", onPointerDown);
            viewport.removeEventListener("pointermove", onPointerMove);
            viewport.removeEventListener("pointerup", onPointerUp);
            viewport.removeEventListener("pointercancel", onPointerUp);
            zoomInput?.removeEventListener("input", onZoomInput);
            resetBtn?.removeEventListener("click", onReset);
            confirmBtn?.removeEventListener("click", onConfirm);
            cancelBtn1?.removeEventListener("click", onCancel);
            cancelBtn2?.removeEventListener("click", onCancel);
            document.removeEventListener("keydown", onEsc);
            modal.classList.remove("open");
            modal.setAttribute("aria-hidden", "true");
        };

        const onCancel = () => {
            cleanup();
            resolve(null);
        };
        const onConfirm = () => {
            const dataUrl = renderCroppedDataUrl(img, spec.width, spec.height, zoom, offsetXNorm, offsetYNorm);
            cleanup();
            resolve(dataUrl);
        };
        const onEsc = e => {
            if (e.key === "Escape") onCancel();
        };

        viewport.addEventListener("pointerdown", onPointerDown);
        viewport.addEventListener("pointermove", onPointerMove);
        viewport.addEventListener("pointerup", onPointerUp);
        viewport.addEventListener("pointercancel", onPointerUp);
        zoomInput?.addEventListener("input", onZoomInput);
        resetBtn?.addEventListener("click", onReset);
        confirmBtn?.addEventListener("click", onConfirm);
        cancelBtn1?.addEventListener("click", onCancel);
        cancelBtn2?.addEventListener("click", onCancel);
        document.addEventListener("keydown", onEsc);

        modal.classList.add("open");
        modal.setAttribute("aria-hidden", "false");
    });
}

/* =====================================================================
   GALLERY UPLOADER & MANAGER
   ===================================================================== */
function renderSelectedPreviews() {
    const strip = document.getElementById("upload-preview-strip");
    if (!strip) return;
    if (!SELECTED_FILES.length) {
        strip.innerHTML = "";
        return;
    }
    strip.innerHTML = SELECTED_FILES.map((item, idx) => `
        <div class="admin-preview-item">
            <img src="${item.croppedDataUrl || item.previewUrl}" alt="${escapeHtml(item.file.name)}">
            <span>${escapeHtml(item.file.name)}</span>
            <button type="button" class="admin-preview-crop-btn" data-crop-idx="${idx}">
                <i class="fa-solid fa-crop-simple"></i> ${item.croppedDataUrl ? "RE-CROP 16:10" : "CROP 16:10"}
            </button>
        </div>
    `).join("");

    strip.querySelectorAll("[data-crop-idx]").forEach(btn => {
        btn.addEventListener("click", async () => {
            const idx = Number(btn.dataset.cropIdx);
            const item = SELECTED_FILES[idx];
            if (!item) return;
            const cropped = await openCropModal(item.file, GALLERY_SIZE, "CROP GALLERY PHOTO");
            if (cropped) {
                item.croppedDataUrl = cropped;
                renderSelectedPreviews();
            }
        });
    });
}

async function handlePickedFiles(fileList) {
    const allowed = new Set(["image/jpeg", "image/png", "image/webp"]);
    const maxBytes = 8 * 1024 * 1024;
    const next = [];

    SELECTED_FILES.forEach(item => URL.revokeObjectURL(item.previewUrl));

    for (const file of Array.from(fileList || [])) {
        if (!allowed.has(file.type)) {
            showToast(`Skipped ${file.name}: only JPG, PNG, WebP allowed`, true);
            continue;
        }
        if (file.size > maxBytes) {
            showToast(`Skipped ${file.name}: exceeds 8 MB limit`, true);
            continue;
        }
        next.push({ file, previewUrl: URL.createObjectURL(file), croppedDataUrl: null });
    }
    SELECTED_FILES = next;

    if (SELECTED_FILES.length === 1) {
        const cropped = await openCropModal(SELECTED_FILES[0].file, GALLERY_SIZE, "CROP EVENT PHOTO");
        if (cropped) {
            SELECTED_FILES[0].croppedDataUrl = cropped;
        }
    }
    renderSelectedPreviews();
}

async function loadAdminGallery() {
    try {
        GALLERY_ITEMS = await fetchGalleryData();
        renderAdminGallery();
    } catch (err) {
        showToast(err.message, true);
    }
}

function renderAdminGallery() {
    const grid = document.getElementById("admin-gallery-grid");
    const countEl = document.getElementById("admin-gallery-count");
    if (!grid) return;
    if (countEl) countEl.textContent = String(GALLERY_ITEMS.length);

    if (!GALLERY_ITEMS.length) {
        grid.innerHTML = `<div class="admin-empty" style="grid-column:1/-1;">No photos published yet. Upload your first event photo above!</div>`;
        return;
    }

    grid.innerHTML = GALLERY_ITEMS.map((item, idx) => `
        <article class="admin-gallery-item">
            <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.title)}" loading="lazy">
            <div class="admin-gallery-item-body">
                <div style="display:flex; justify-content:space-between; gap:8px; align-items:center;">
                    <span class="badge badge-lime">${escapeHtml(item.event)}</span>
                    <span class="admin-muted">${escapeHtml(item.date || "")}</span>
                </div>
                <strong style="font-size:0.98rem;">${escapeHtml(item.title)}</strong>
                ${item.caption ? `<p class="admin-muted">${escapeHtml(item.caption)}</p>` : ""}
                <div class="admin-gallery-item-actions">
                    <button type="button" class="admin-btn small danger" data-delete-idx="${idx}">
                        <i class="fa-solid fa-trash"></i> DELETE
                    </button>
                </div>
            </div>
        </article>
    `).join("");

    grid.querySelectorAll("[data-delete-idx]").forEach(btn => {
        btn.addEventListener("click", async () => {
            const item = GALLERY_ITEMS[Number(btn.dataset.deleteIdx)];
            if (!item) return;
            btn.disabled = true;
            try {
                await deleteGalleryPhoto(item);
                showToast("Photo removed from gallery");
                await loadAdminGallery();
            } catch (err) {
                showToast(err.message, true);
                btn.disabled = false;
            }
        });
    });
}

/* =====================================================================
   TEAM DIRECTORY EDITOR & PROFILE PHOTO UPLOADER (4:5 CROP)
   ===================================================================== */
async function loadAdminTeam() {
    try {
        TEAM_DATA = await fetchTeamData();
        renderAdminTeam();
    } catch {
        // ignore if unavailable
    }
}

async function handleTeamPhotoPick(file, headIdx, memberIdx = null, personName = "Member") {
    if (!file) return;
    const allowed = new Set(["image/jpeg", "image/png", "image/webp"]);
    if (!allowed.has(file.type)) {
        showToast("Only JPG, PNG, and WebP photos are allowed", true);
        return;
    }
    if (file.size > 8 * 1024 * 1024) {
        showToast("Photo exceeds 8 MB limit", true);
        return;
    }

    const croppedDataUrl = await openCropModal(file, PROFILE_SIZE, `CROP PHOTO · ${personName.toUpperCase()}`);
    if (!croppedDataUrl) return;

    try {
        const imgUrl = await uploadTeamPhoto({
            headIndex: headIdx,
            memberIndex: memberIdx,
            teamData: TEAM_DATA,
            dataUrl: croppedDataUrl
        });
        if (memberIdx === null) {
            TEAM_DATA[headIdx].img = imgUrl;
        } else {
            TEAM_DATA[headIdx].members[memberIdx].img = imgUrl;
        }
        renderAdminTeam();
        showToast(`Profile photo updated for ${personName}!`);
    } catch (err) {
        showToast(err.message, true);
    }
}

async function handleTeamPhotoRemove(headIdx, memberIdx = null) {
    try {
        await removeTeamPhoto({ headIndex: headIdx, memberIndex: memberIdx, teamData: TEAM_DATA });
        if (memberIdx === null) {
            TEAM_DATA[headIdx].img = "";
        } else {
            TEAM_DATA[headIdx].members[memberIdx].img = "";
        }
        renderAdminTeam();
        showToast("Profile photo removed");
    } catch (err) {
        showToast(err.message, true);
    }
}

function renderAdminTeam() {
    const container = document.getElementById("admin-team-list");
    if (!container) return;

    container.innerHTML = TEAM_DATA.map((head, idx) => {
        const headPreview = head.img ? escapeHtml(head.img) : createInitialAvatar(head.name);
        const membersHtml = (head.members || []).map((member, mIdx) => {
            const memPreview = member.img ? escapeHtml(member.img) : createInitialAvatar(member.name);
            return `
                <div class="admin-member-row" data-head-idx="${idx}" data-member-idx="${mIdx}">
                    <img src="${memPreview}" alt="${escapeHtml(member.name)}">
                    <div class="admin-member-fields">
                        <div class="admin-field" style="margin-bottom:0;">
                            <label>Member Name</label>
                            <input type="text" data-mfield="name" value="${escapeHtml(member.name)}">
                        </div>
                        <div class="admin-field" style="margin-bottom:0;">
                            <label>LinkedIn URL</label>
                            <input type="text" data-mfield="linkedin" value="${escapeHtml(member.linkedin || "#")}">
                        </div>
                        <div class="admin-field" style="margin-bottom:0;">
                            <label>Instagram URL</label>
                            <input type="text" data-mfield="instagram" value="${escapeHtml(member.instagram || "#")}">
                        </div>
                    </div>
                    <div class="admin-member-actions">
                        <button type="button" class="admin-btn small primary" data-pick-photo="${idx}:${mIdx}" data-person-name="${escapeHtml(member.name)}">
                            <i class="fa-solid fa-crop-simple"></i> UPLOAD &amp; CROP
                        </button>
                        ${member.img ? `
                        <button type="button" class="admin-btn small danger" data-remove-photo="${idx}:${mIdx}">
                            <i class="fa-solid fa-trash"></i> REMOVE
                        </button>` : ""}
                    </div>
                </div>`;
        }).join("");

        return `
        <div class="admin-position-card" data-head-idx="${idx}">
            <div class="admin-position-head">
                <strong>${escapeHtml(head.role)}</strong>
                <span class="badge bg-black text-white">${(head.members || []).length} MEMBERS</span>
            </div>
            <div class="admin-position-body">
                <div class="admin-photo-box">
                    <img class="admin-photo-preview" src="${headPreview}" alt="${escapeHtml(head.name)}">
                    <button type="button" class="admin-btn small primary" data-pick-photo="${idx}:" data-person-name="${escapeHtml(head.name)}">
                        <i class="fa-solid fa-crop-simple"></i> UPLOAD &amp; CROP
                    </button>
                    ${head.img ? `
                    <button type="button" class="admin-btn small danger" data-remove-photo="${idx}:">
                        <i class="fa-solid fa-trash"></i> REMOVE PHOTO
                    </button>` : ""}
                </div>
                <div class="admin-grid">
                    <div class="admin-field">
                        <label>Role Title</label>
                        <input type="text" data-field="role" value="${escapeHtml(head.role)}">
                    </div>
                    <div class="admin-field">
                        <label>Lead Name</label>
                        <input type="text" data-field="name" value="${escapeHtml(head.name)}">
                    </div>
                    <div class="admin-field">
                        <label>LinkedIn URL</label>
                        <input type="text" data-field="linkedin" value="${escapeHtml(head.linkedin || "#")}">
                    </div>
                    <div class="admin-field">
                        <label>Instagram URL</label>
                        <input type="text" data-field="instagram" value="${escapeHtml(head.instagram || "#")}">
                    </div>
                </div>
            </div>
            ${membersHtml ? `<div class="admin-members"><h5>Team Members</h5>${membersHtml}</div>` : ""}
        </div>`;
    }).join("");

    let hiddenPicker = document.getElementById("team-photo-hidden-input");
    if (!hiddenPicker) {
        hiddenPicker = document.createElement("input");
        hiddenPicker.type = "file";
        hiddenPicker.id = "team-photo-hidden-input";
        hiddenPicker.accept = "image/jpeg,image/png,image/webp";
        hiddenPicker.className = "file-input";
        document.body.appendChild(hiddenPicker);
    }

    container.querySelectorAll("[data-pick-photo]").forEach(btn => {
        btn.addEventListener("click", () => {
            const [hStr, mStr] = btn.dataset.pickPhoto.split(":");
            const headIdx = Number(hStr);
            const memberIdx = mStr === "" ? null : Number(mStr);
            const personName = btn.dataset.personName || "Member";

            hiddenPicker.value = "";
            hiddenPicker.onchange = () => {
                const file = hiddenPicker.files?.[0];
                if (file) handleTeamPhotoPick(file, headIdx, memberIdx, personName);
            };
            hiddenPicker.click();
        });
    });

    container.querySelectorAll("[data-remove-photo]").forEach(btn => {
        btn.addEventListener("click", () => {
            const [hStr, mStr] = btn.dataset.removePhoto.split(":");
            const headIdx = Number(hStr);
            const memberIdx = mStr === "" ? null : Number(mStr);
            handleTeamPhotoRemove(headIdx, memberIdx);
        });
    });
}

/* =====================================================================
   BOOT & EVENT WIRING
   ===================================================================== */
document.addEventListener("DOMContentLoaded", () => {
    checkSession();

    document.querySelectorAll(".admin-tab").forEach(tab => {
        tab.addEventListener("click", () => {
            const target = tab.dataset.tab;
            document.querySelectorAll(".admin-tab").forEach(t => {
                const active = t === tab;
                t.classList.toggle("active", active);
                t.setAttribute("aria-selected", String(active));
            });
            document.querySelectorAll(".admin-tab-pane").forEach(pane => {
                pane.style.display = pane.id === `tab-${target}` ? "" : "none";
            });
        });
    });

    const loginForm = document.getElementById("admin-login-form");
    const loginError = document.getElementById("login-error");
    const loginBtn = document.getElementById("login-submit-btn");
    if (loginForm) {
        loginForm.addEventListener("submit", async e => {
            e.preventDefault();
            if (loginError) loginError.textContent = "";
            if (loginBtn) loginBtn.disabled = true;
            try {
                const identifier = document.getElementById("login-username").value.trim();
                const password = document.getElementById("login-password").value;
                const res = await signIn(identifier, password);
                document.getElementById("login-password").value = "";
                setLoggedInState(true, res.user || identifier);
                showToast("Signed in securely");
            } catch (err) {
                if (loginError) loginError.textContent = err.message;
            } finally {
                if (loginBtn) loginBtn.disabled = false;
            }
        });
    }

    const logoutBtn = document.getElementById("logout-btn");
    if (logoutBtn) {
        logoutBtn.addEventListener("click", async () => {
            await signOut();
            setLoggedInState(false);
            showToast("Signed out");
        });
    }

    const dropzone = document.getElementById("upload-dropzone");
    const fileInput = document.getElementById("gallery-file-input");
    if (dropzone && fileInput) {
        dropzone.addEventListener("click", () => fileInput.click());
        dropzone.addEventListener("keydown", e => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                fileInput.click();
            }
        });
        dropzone.addEventListener("dragover", e => {
            e.preventDefault();
            dropzone.classList.add("dragover");
        });
        dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
        dropzone.addEventListener("drop", e => {
            e.preventDefault();
            dropzone.classList.remove("dragover");
            handlePickedFiles(e.dataTransfer?.files);
        });
        fileInput.addEventListener("change", () => handlePickedFiles(fileInput.files));
    }

    const uploadForm = document.getElementById("gallery-upload-form");
    const uploadBtn = document.getElementById("upload-submit-btn");
    if (uploadForm) {
        uploadForm.addEventListener("submit", async e => {
            e.preventDefault();
            if (!SELECTED_FILES.length) {
                showToast("Please select at least one photo first", true);
                return;
            }
            const eventName = document.getElementById("photo-event").value.trim();
            const customTitle = document.getElementById("photo-title").value.trim();
            const date = document.getElementById("photo-date").value.trim();
            const caption = document.getElementById("photo-caption").value.trim();
            if (!eventName) {
                showToast("Event name is required", true);
                return;
            }

            if (uploadBtn) uploadBtn.disabled = true;
            try {
                let uploadedCount = 0;
                for (let i = 0; i < SELECTED_FILES.length; i++) {
                    const item = SELECTED_FILES[i];
                    const dataUrl = item.croppedDataUrl || await autoCropToWebsiteSize(item.file, GALLERY_SIZE);
                    const defaultTitle = item.file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
                    const title = customTitle
                        ? (SELECTED_FILES.length > 1 ? `${customTitle} (${i + 1})` : customTitle)
                        : defaultTitle;

                    await uploadGalleryPhoto({
                        event: eventName,
                        title,
                        date,
                        caption,
                        filename: item.file.name,
                        dataUrl
                    });
                    uploadedCount++;
                }
                SELECTED_FILES.forEach(item => URL.revokeObjectURL(item.previewUrl));
                SELECTED_FILES = [];
                if (fileInput) fileInput.value = "";
                renderSelectedPreviews();
                uploadForm.reset();
                document.getElementById("photo-date").value = "2026";
                showToast(`Published ${uploadedCount} cropped photo${uploadedCount > 1 ? "s" : ""} to Gallery!`);
                await loadAdminGallery();
            } catch (err) {
                showToast(err.message, true);
            } finally {
                if (uploadBtn) uploadBtn.disabled = false;
            }
        });
    }

    const saveTeamBtn = document.getElementById("save-team-btn");
    if (saveTeamBtn) {
        saveTeamBtn.addEventListener("click", async () => {
            document.querySelectorAll(".admin-position-card[data-head-idx]").forEach(card => {
                const idx = Number(card.dataset.headIdx);
                const item = TEAM_DATA[idx];
                if (!item) return;
                card.querySelectorAll("[data-field]").forEach(input => {
                    item[input.dataset.field] = input.value.trim();
                });
                card.querySelectorAll(".admin-member-row[data-member-idx]").forEach(row => {
                    const mIdx = Number(row.dataset.memberIdx);
                    const mem = item.members?.[mIdx];
                    if (!mem) return;
                    row.querySelectorAll("[data-mfield]").forEach(input => {
                        mem[input.dataset.mfield] = input.value.trim();
                    });
                });
            });
            saveTeamBtn.disabled = true;
            try {
                await saveTeamData(TEAM_DATA);
                showToast("Team directory saved!");
            } catch (err) {
                showToast(err.message, true);
            } finally {
                saveTeamBtn.disabled = false;
            }
        });
    }

    const passForm = document.getElementById("change-password-form");
    if (passForm) {
        passForm.addEventListener("submit", async e => {
            e.preventDefault();
            const currentPassword = document.getElementById("current-pass").value;
            const newPassword = document.getElementById("new-pass").value;
            try {
                await changePassword(currentPassword, newPassword);
                passForm.reset();
                showToast("Admin password updated securely!");
            } catch (err) {
                showToast(err.message, true);
            }
        });
    }
});
